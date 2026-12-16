import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { serialize, parse } from '@/lib/markdown'
import { DEFAULT_DOCUMENT, findDocument, type LibraryDocument } from '@/lib/library'
import { generateDocument } from '@/lib/generate-document'
import { deriveTraps, deriveProbes } from '@/lib/traps'
import { locateEdit } from '@/lib/str-replace'
import { resolveTarget, findTextRanges, type EditTarget } from '@/lib/positions'
import type { Match } from '@/lib/str-replace'
import { streamHighlightKey, type HighlightRange } from '@/lib/stream-highlight'
import { DEFAULT_MODEL, findModel, DEFAULT_EFFORT, type EffortChoice } from '@/lib/models'
import {
  runEdit,
  describeFailure,
  type EditTiming,
  type ConversationTurn,
  type EditorTool,
} from '@/lib/agent'
import type { BufferState, TimelineEntry } from '@/lib/timeline'
import { instrument, dispatch, type RecordedCall } from '@/lib/recording'
import { afterPaint, countPaintFrames, type PaintCounter } from '@/lib/paint'
import type { AgentHandlers } from '@/lib/agent'
import { keyStore } from '@/lib/api-key'

export type ApplyPath = EditTarget['kind']

/**
 * How far a tool call has got.
 *
 * `buffering` and `streaming` are separated because the two waits are not the
 * same. While buffering, the fragments arriving say nothing yet: `old_str` is
 * still growing and no target can be located from a prefix. Once `old_str`
 * closes the target is known and the app has already acted on it, which is the
 * moment the apply path becomes visible.
 */
export type EditStatus = 'buffering' | 'streaming' | 'applied' | 'rejected' | 'incomplete'

export interface EditRecord {
  id: string
  /** What the buffer scanner has read so far, so a prefix is a real prefix. */
  oldStr: string
  oldStrComplete: boolean
  newStr: string
  newStrComplete: boolean
  status: EditStatus
  /** Which apply path ran. A table edit re-pads its column, so it cannot stream. */
  applyPath?: ApplyPath
  message?: string
  /** Set by an undo. The card stays in place, since the turn still happened. */
  reverted?: boolean
  /** Document snapshot from immediately before this edit, for one-click revert. */
  before: string
}

/** A call whose arguments are still entirely unknown. */
function blankEdit(id: string, before: string): EditRecord {
  return {
    id,
    before,
    status: 'buffering',
    oldStr: '',
    oldStrComplete: false,
    newStr: '',
    newStrComplete: false,
  }
}

/**
 * The conversation, in the order it arrived.
 *
 * A tool call is an item of its own because that is where it happened: the API
 * delivers a turn as ordered content blocks, and text before an edit and text
 * after it are separate blocks with the call between them.
 */
export type ConversationItem =
  | { kind: 'prompt'; id: string; text: string }
  | { kind: 'reply'; id: string; text: string }
  | { kind: 'edit'; id: string; edit: EditRecord }

const countOf = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** True once nothing more will arrive for this edit. */
export function isSettled(edit: EditRecord): boolean {
  return edit.status !== 'buffering' && edit.status !== 'streaming'
}

interface StreamState {
  target: EditTarget
  cursor: number
  anchor: number
  /** Set when the first replacement characters are handed to the editor. */
  textPainted: boolean
  /** Resolved a frame later, when those characters are known to be on screen. */
  textPaintedAtMs: number | null
  /**
   * Whether `new_str` has finished arriving. Paint entries read it inside their
   * frame callback, so the answer belongs to the frame the entry describes.
   */
  newStrClosed: boolean
}

/**
 * Why a run left the document alone.
 *
 * A closed set rather than the tool result's own wording. That text is written
 * for the model that has to recover from it, it is already printed in the
 * console beside the call it refused, and the summary needs a fact it can group
 * runs by rather than a sentence it has to reprint.
 */
export type NoEditReason =
  /** The model answered and never opened a tool call. */
  | 'never-called'
  /** `old_str` matched nothing, the one refusal a model cannot resolve by looking harder. */
  | 'no-target'
  /** `old_str` matched more than one place, so there was no single target to replace. */
  | 'ambiguous'
  /** Refused before the matcher saw a target: a command this document has no answer for, or input that never became valid JSON. */
  | 'refused'

/** One completed request, kept so configurations can be compared in a demo. */
export interface Run {
  /**
   * Stable for as long as the run is listed. Runs are prepended, so a position
   * names a different run after every run.
   */
  id: string
  model: string
  fastMode: boolean
  effort: EffortChoice['id']
  timeToFirstEditMs: number | null
  timing: EditTiming | null
  /**
   * Set on exactly the runs `timeToFirstEditMs` is null on. `timing` cannot
   * carry this: a refused run borrows the timing of the attempt that failed, so
   * the spans it holds are real and say nothing about whether anything landed.
   */
  noEdit: NoEditReason | null
  prompt: string
  /**
   * The turn the run ended on. A refused run borrows the timing of its last
   * refused call, which names that call's turn rather than the one the run gave
   * up on.
   */
  lastTurn: { turn: number; startedMs: number }
}

/**
 * The three apply paths, named once.
 *
 * `summary` is why the path was taken and `during` is what that means for the
 * document while the call is still open, which is the whole answer to "why is
 * nothing moving".
 */
export const APPLY_PATHS: Record<ApplyPath, { label: string; summary: string; during: string }> = {
  inline: {
    label: 'streamed inline',
    summary: 'The match sits inside one text block, so characters land in the document as they arrive.',
    during: 'Characters are landing in the document as they arrive.',
  },
  block: {
    label: 'block replaced',
    summary:
      'The match crosses Markdown syntax, so the whole node is replaced on commit. A table edit re-pads its column.',
    during: 'The node is replaced whole on commit, so the document holds still until then.',
  },
  document: {
    label: 'document reparsed',
    summary: 'The match spans blocks, so the document is reparsed on commit.',
    during: 'The document is reparsed on commit, so it holds still until then.',
  },
}

/**
 * Brings a document position on screen.
 *
 * The editor's own `scrollIntoView()` cannot: it walks up from the DOM
 * selection's node, and while the editor is unfocused that node is wherever the
 * user last clicked, which is the inspector button that asked for the scroll.
 * Scrolling the target's own node lets the browser find the right container.
 */
function scrollToPosition(editor: Editor, pos: number) {
  const { node, offset } = editor.view.domAtPos(pos)
  const at = node.nodeType === Node.ELEMENT_NODE ? (node.childNodes[offset] ?? node) : node
  const element = at.nodeType === Node.ELEMENT_NODE ? (at as Element) : at.parentElement
  element?.scrollIntoView({ block: 'center' })
}

export function useLiveDocument() {
  const editorRef = useRef<Editor | null>(null)
  const streams = useRef(new Map<string, StreamState>())

  const [document, setDocument] = useState<LibraryDocument>(DEFAULT_DOCUMENT)
  const [generated, setGenerated] = useState<LibraryDocument[]>([])
  const [conversation, setConversation] = useState<ConversationItem[]>([])
  const [running, setRunning] = useState(false)
  const [timeToFirstEdit, setTimeToFirstEdit] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [model, setModel] = useState(DEFAULT_MODEL)
  const [fastMode, setFastMode] = useState(false)
  const [effort, setEffort] = useState<EffortChoice['id']>(DEFAULT_EFFORT)
  const [guardrails, setGuardrails] = useState(true)
  const [oldStrFirst, setOldStrFirst] = useState(true)
  const [eagerStreaming, setEagerStreaming] = useState(true)
  const [editorTool, setEditorTool] = useState<EditorTool>('custom')
  const [runs, setRuns] = useState<Run[]>([])
  const [apiKey, setApiKeyState] = useState<string | null>(null)
  const [timeline, setTimeline] = useState<TimelineEntry[]>([])
  const [buffer, setBuffer] = useState<BufferState | null>(null)
  const [replaying, setReplaying] = useState(false)
  const [recorded, setRecorded] = useState(false)
  const history = useRef<ConversationTurn[]>([])
  const recording = useRef<{
    calls: RecordedCall[]
    handlers: AgentHandlers
    snapshot: string
    /** Where the run started. A replay rewinds the conversation here first. */
    promptId: string
  } | null>(null)
  const replayTimers = useRef<number[]>([])
  const abortRef = useRef<AbortController | null>(null)
  /**
   * Paint timestamps share a clock with `performance.now()`, so they need only
   * the run's origin to land on the same axis as the wire events.
   */
  const paintClock = useRef<(at: number) => number>(() => 0)
  const paintFrames = useRef<PaintCounter | null>(null)
  // When the first edit of the run finished landing. Held next to the counter
  // it is read from, and reset with it, because the two are one reading.
  const editSettle = useRef<number | null>(null)

  // Read once on mount. The Keychain answers asynchronously, so a stale reply
  // after the user has already typed a key would otherwise overwrite it.
  useEffect(() => {
    let current = true

    async function restoreStoredKey() {
      const stored = await keyStore.read()
      if (current && stored) setApiKeyState(stored)
    }

    void restoreStoredKey()

    return () => {
      current = false
    }
  }, [])

  const setApiKey = useCallback(async (key: string | null) => {
    setApiKeyState(key)
    if (key) await keyStore.write(key)
    else await keyStore.clear()
  }, [])

  // Fast mode is unavailable on most models, so a model change can invalidate it.
  const modelChoice = findModel(model)
  const fastAvailable = modelChoice?.supportsFast ?? false
  const fastEnabled = fastMode && fastAvailable
  const effortAvailable = modelChoice?.supportsEffort ?? false

  const setEditor = useCallback((editor: Editor | null) => {
    editorRef.current = editor
  }, [])

  const currentMarkdown = useCallback(() => {
    const editor = editorRef.current
    return editor ? serialize(editor.getJSON()) : ''
  }, [])

  const highlight = useCallback((ranges: HighlightRange | HighlightRange[] | null) => {
    const editor = editorRef.current
    if (!editor) return
    editor.view.dispatch(editor.state.tr.setMeta(streamHighlightKey, ranges))
  }, [])

  /** Paints every place an `old_str` matched, so "matched 4 times" becomes visible. */
  const showMatches = useCallback((matches: Match[]) => {
    const editor = editorRef.current
    if (!editor) return
    if (matches.length === 0) {
      highlight(null)
      return
    }

    const variant = matches.length > 1 ? ('ambiguous' as const) : ('target' as const)
    const canonical = serialize(editor.getJSON())
    const needle = canonical.slice(matches[0].start, matches[0].end)

    // Exact text ranges when the match is plain prose, block ranges when it is not.
    const exact = findTextRanges(editor.state.doc, needle)
    const ranges =
      exact.length === matches.length
        ? exact.map((range) => ({ ...range, variant }))
        : matches
            .map((match) => resolveTarget(editor.state.doc, canonical, match))
            .flatMap((target) =>
              target.kind === 'document' ? [] : [{ from: target.from, to: target.to, variant }],
            )

    if (ranges.length > 0) {
      highlight(ranges)
      scrollToPosition(editor, ranges[0].from)
    }
  }, [highlight])

  const itemSequence = useRef(0)
  const nextItemId = useCallback(() => `item-${itemSequence.current++}`, [])
  const runSequence = useRef(0)

  /**
   * Changes one card. `seed` creates it when the call never reached `onBuffer`:
   * a tool block that streams no input fragments at all is rejected on sight,
   * and the rejection would otherwise land on a card nobody made.
   */
  const changeEdit = useCallback((id: string, change: Partial<EditRecord>, seed?: EditRecord) => {
    setConversation((prior) => {
      const known = prior.some((item) => item.kind === 'edit' && item.edit.id === id)
      if (!known) {
        return seed ? [...prior, { kind: 'edit', id, edit: { ...seed, ...change } }] : prior
      }
      return prior.map((item) =>
        item.kind === 'edit' && item.edit.id === id
          ? { ...item, edit: { ...item.edit, ...change } }
          : item,
      )
    })
  }, [])

  /** App decisions, interleaved with wire events so the mapping between them reads. */
  const appSequence = useRef(0)
  const record = useCallback((entry: Omit<TimelineEntry, 'id' | 'source'>) => {
    setTimeline((prior) => [...prior, { ...entry, id: `app-${appSequence.current++}`, source: 'app' }])
  }, [])

  /**
   * Stamps an entry with the moment its change was on screen rather than the
   * moment it was dispatched. The gap between the two is the app's whole claim.
   */
  const recordPaint = useCallback(
    (build: (atMs: number) => Omit<TimelineEntry, 'id' | 'source' | 'atMs'>) => {
      afterPaint((at) => {
        const atMs = paintClock.current(at)
        record({ ...build(atMs), atMs })
      })
    },
    [record],
  )

  /** A paint timestamp as milliseconds into the run, or null when nothing painted. */
  const paintedAt = useCallback(
    (at: number | null | undefined) => (at == null ? null : paintClock.current(at)),
    [],
  )

  /**
   * Latches the settle of the run's first edit. Call from inside a paint.
   *
   * Both commit paths end here, so the reading means the same thing whether the
   * edit streamed or was replaced whole. It comes off the paint counter rather
   * than off the calling frame's own timestamp, because `paintMs` comes off that
   * counter too, and the two subtract to a render time only while both are on
   * the same clock. A frame that reports itself is a frame or two later than the
   * mutation it carried.
   *
   * First rather than last: `targetMs` describes the first edit to commit, and a
   * settle from any other one would put the two endpoints on different edits.
   */
  const settleFirstEdit = useCallback(() => {
    const atMs = paintedAt(paintFrames.current?.read().lastAtMs)
    if (atMs !== null) editSettle.current ??= atMs
  }, [paintedAt])

  /** Opens a hole at the target so replacement characters have somewhere to land. */
  const beginEdit = useCallback(
    (id: string, oldStr: string): EditTarget['kind'] | null => {
      const editor = editorRef.current
      if (!editor) return null

      const canonical = serialize(editor.getJSON())
      const located = locateEdit(canonical, oldStr)
      if (!located.ok) return null

      const target = resolveTarget(editor.state.doc, canonical, located.matches[0])
      if (target.kind !== 'inline') {
        // Structural edits are applied whole on commit. Nothing streams.
        streams.current.set(id, {
          target,
          cursor: 0,
          anchor: 0,
          textPainted: false,
          textPaintedAtMs: null,
          newStrClosed: false,
        })
        return target.kind
      }

      const { from, to } = target
      editor.view.dispatch(
        editor.state.tr.delete(from, to).setMeta('addToHistory', false).setMeta(streamHighlightKey, {
          from,
          to: from,
          variant: 'writing',
        }),
      )
      scrollToPosition(editor, from)

      paintFrames.current?.touched()
      streams.current.set(id, {
        target,
        cursor: from,
        anchor: from,
        textPainted: false,
        textPaintedAtMs: null,
        newStrClosed: false,
      })
      return target.kind
    },
    [],
  )

  const appendChunk = useCallback((id: string, chunk: string) => {
    const editor = editorRef.current
    const stream = streams.current.get(id)
    if (!editor || !stream || stream.target.kind !== 'inline') return

    const at = stream.cursor
    editor.view.dispatch(
      editor.state.tr
        .insertText(chunk, at)
        .setMeta('addToHistory', false)
        .setMeta(streamHighlightKey, { from: stream.anchor, to: at + chunk.length, variant: 'writing' }),
    )
    stream.cursor = at + chunk.length

    paintFrames.current?.touched()
    if (!stream.textPainted) {
      stream.textPainted = true
      afterPaint((at) => {
        // Kept on the stream so the commit can say how long the replacement
        // spent visibly landing, which is the whole case for streaming it.
        stream.textPaintedAtMs = paintClock.current(at)
        record({
          atMs: stream.textPaintedAtMs,
          label: 'paint · first replacement text',
          // Read at the paint the sentence describes. A single burst closes
          // new_str before this frame lands, and the entry then says so.
          detail: stream.newStrClosed
            ? 'Replacement characters are on screen. new_str had finished arriving before this frame painted.'
            : 'Replacement characters are on screen while new_str is still arriving.',
          tone: 'good',
        })
      })
    }
  }, [record])

  /**
   * Puts the authoritative document on screen and answers whether anything
   * moved. A streamed edit is already showing this text, so its reconcile costs
   * no paint. Every other path changes the document here and counts as one.
   */
  const reconcile = useCallback((document: string): boolean => {
    const editor = editorRef.current
    if (!editor) return false

    const onScreen = serialize(editor.getJSON())
    editor.commands.setContent(parse(document), { emitUpdate: false })
    if (onScreen === document) return false
    paintFrames.current?.touched()
    return true
  }, [])

  /**
   * Reconciles against the server's authoritative document once the edit is
   * validated. Answers whether this commit is the first time the edit was
   * visible, which is true of every path except the one that streamed.
   */
  const commitEdit = useCallback(
    (id: string, document: string): boolean => {
      const editor = editorRef.current
      const stream = streams.current.get(id)
      if (!editor) return false

      if (!stream || stream.target.kind !== 'inline') {
        const moved = reconcile(document)
        highlight(null)
        streams.current.delete(id)
        return Boolean(stream) && moved
      }

      highlight({ from: stream.anchor, to: stream.cursor, variant: 'settled' })
      streams.current.delete(id)
      return false
    },
    [highlight, reconcile],
  )

  /**
   * Lands every edit still open against the authoritative document.
   *
   * This runs at the end of the turn that produced those edits, which is as
   * early as a path that cannot stream can show anything: the edit is validated
   * and in the working document, and the next turn is a round trip away. Running
   * it per turn is also what keeps the editor's text current, so the next turn's
   * `beginEdit` resolves its target against the document the model was shown.
   */
  const settleEdits = useCallback(
    (document: string) => {
      // Several structural edits commit in the same frame, so they are one
      // paint and get one entry rather than a row each.
      let committed = 0
      for (const id of [...streams.current.keys()]) {
        if (commitEdit(id, document)) committed += 1
      }
      if (committed > 0) {
        recordPaint((atMs) => ({
          label: 'paint · edit settled',
          detail: `${countOf(committed, 'edit')} replaced whole on commit, so ${atMs}ms is the first moment any of them was visible.`,
          tone: 'good',
        }))
        afterPaint(settleFirstEdit)
      }

      reconcile(document)
    },
    [commitEdit, recordPaint, reconcile, settleFirstEdit],
  )

  // Unblocks the UI right away. The controller stays in `abortRef` so the run's
  // own cleanup still recognizes itself and marks the abandoned tool call.
  const stop = useCallback(() => {
    abortRef.current?.abort()
    setRunning(false)
    editorRef.current?.setEditable(true)
  }, [])

  const cancelReplay = useCallback(() => {
    for (const timer of replayTimers.current) window.clearTimeout(timer)
    replayTimers.current = []
    setReplaying(false)
  }, [])

  /**
   * Watches a finished run again at a fraction of its speed, through the same
   * handlers. The live path stays untouched, so nothing here can slow a real edit.
   */
  const replay = useCallback(
    (speed = 0.25) => {
      const editor = editorRef.current
      const take = recording.current
      if (!editor || !take || running) return

      cancelReplay()
      setReplaying(true)
      setTimeline([])
      setBuffer(null)

      // A replay paints for real, at a fraction of the original speed. Scaling
      // puts its paints back on the axis the recorded wire events are stamped
      // against, so the two still read as one run.
      const replayOrigin = performance.now()
      paintClock.current = (at) => Math.round((at - replayOrigin) * speed)
      paintFrames.current = countPaintFrames()
      editSettle.current = null
      // Rewind the conversation to the prompt this run answered. Replaying into
      // the replies it already produced would append the text a second time.
      setConversation((prior) => {
        const at = prior.findIndex((item) => item.id === take.promptId)
        return at === -1 ? prior : prior.slice(0, at + 1)
      })
      streams.current.clear()
      editor.commands.setContent(parse(take.snapshot), { emitUpdate: false })
      editor.setEditable(false)
      highlight(null)

      const timers = take.calls.map((call) =>
        window.setTimeout(() => dispatch(take.handlers, call), call.atMs / speed),
      )

      const last = take.calls[take.calls.length - 1]
      timers.push(
        window.setTimeout(() => {
          setReplaying(false)
          editor.setEditable(true)
        }, (last?.atMs ?? 0) / speed + 80),
      )

      replayTimers.current = timers
    },
    [running, cancelReplay, highlight],
  )

  const send = useCallback(
    async (prompt: string, selection?: string) => {
      const editor = editorRef.current
      if (!editor || running || !prompt.trim()) return

      if (!apiKey) {
        setError('Add your Anthropic API key to start editing.')
        return
      }

      // Where the run started, which is what a replay rewinds to. Each edit
      // keeps its own snapshot separately, since a run can land several.
      const snapshot = serialize(editor.getJSON())
      const framed = selection
        ? `Within this exact passage of the document:\n\n${selection}\n\n${prompt}`
        : prompt

      const promptId = nextItemId()

      cancelReplay()
      setError(null)
      setTimeToFirstEdit(null)
      setTimeline([])
      setBuffer(null)
      setRecorded(false)
      setRunning(true)
      setConversation((prior) => [...prior, { kind: 'prompt', id: promptId, text: prompt }])
      editor.setEditable(false)

      const controller = new AbortController()
      abortRef.current = controller
      // Whether this run is still the one the app belongs to. Stop leaves the
      // controller in place, so a stopped run keeps its claim until either a
      // newer prompt or `open` takes it.
      const current = () => abortRef.current === controller

      // Held locally because handlers run before state settles.
      let firstEditMs: number | null = null
      let firstTiming: EditTiming | null = null
      // The last attempt the matcher refused, so a run that landed nothing can
      // still say what it spent reaching a target. Each refusal overwrites it,
      // which leaves the final attempt, matching how `firstTiming` reads its
      // spans off the turn that did the work rather than the run's first turn.
      let lastRefused: EditTiming | null = null
      // Why that attempt was refused, on the same overwrite rule and for the
      // same reason: the last refusal is the one the run gave up on.
      let lastRefusal: NoEditReason | null = null
      // The stream itself rather than its id, because the end of its turn
      // commits and removes it well before the paint below is read.
      let firstStream: StreamState | null = null
      // When each open call closed its `old_str`, until that call either
      // commits or is rejected. A rejected `old_str` left the document where it
      // was, so its timestamp is not a time to first edit, and on an ambiguity
      // trap the rejected attempt is the one that arrives first.
      const started = new Map<string, { elapsedMs: number; timing: EditTiming }>()
      let turnHistory: ConversationTurn[] | null = null
      // Which cards this run put on screen, so its cleanup can settle its own
      // without reaching into a run that started after it.
      const ownEdits = new Set<string>()
      // The document as it stood just before each call touched it. Taken on
      // first sight of the call, which is while `old_str` is still arriving and
      // so before any of this call's characters can have landed.
      const beforeCall = new Map<string, string>()
      const documentBefore = (id: string) => {
        const taken = beforeCall.get(id)
        if (taken !== undefined) return taken
        const now = serialize(editor.getJSON())
        beforeCall.set(id, now)
        return now
      }

      const handlers: AgentHandlers = {
        onEvent(entry) {
          setTimeline((prior) => [...prior, { ...entry, source: 'wire' }])
        },

        /**
         * Creates the card, on the first fragment of the call. Between the tool
         * block opening and `old_str` closing, how much has arrived is the only
         * thing known about the edit, and on the `block` and `document` paths
         * the document itself does not move until commit.
         */
        onBuffer(state) {
          setBuffer(state)
          ownEdits.add(state.toolUseId)
          const before = documentBefore(state.toolUseId)
          const scanned = {
            oldStr: state.oldStr ?? '',
            oldStrComplete: state.oldStrComplete,
            newStr: state.newStr ?? '',
            newStrComplete: state.newStrComplete,
          }

          // Kept on the stream so a paint entry can say where its frame landed
          // relative to the arrival instead of assuming.
          const stream = streams.current.get(state.toolUseId)
          if (stream) stream.newStrClosed = state.newStrComplete

          setConversation((prior) => {
            const known = prior.some((item) => item.kind === 'edit' && item.edit.id === state.toolUseId)
            if (known) {
              return prior.map((item) =>
                item.kind === 'edit' && item.edit.id === state.toolUseId
                  ? { ...item, edit: { ...item.edit, ...scanned } }
                  : item,
              )
            }

            return [
              ...prior,
              {
                kind: 'edit',
                id: state.toolUseId,
                edit: { ...blankEdit(state.toolUseId, before), ...scanned },
              },
            ]
          })
        },

        onText(text) {
          setConversation((prior) => {
            const last = prior[prior.length - 1]
            // A tool call between two text blocks starts a new reply, because
            // that is how the turn arrived.
            if (last?.kind !== 'reply') {
              return [...prior, { kind: 'reply', id: nextItemId(), text }]
            }
            return [...prior.slice(0, -1), { ...last, text: last.text + text }]
          })
        },

        onEditStart(event) {
          const applyPath = beginEdit(event.id, event.oldStr) ?? undefined
          started.set(event.id, { elapsedMs: event.elapsedMs, timing: event.timing })

          record({
            atMs: event.elapsedMs,
            label: applyPath ? `target resolved · ${applyPath}` : 'target not found yet',
            detail: applyPath
              ? APPLY_PATHS[applyPath].summary
              : 'No unique match in the current document. The tool result will say so.',
            tone: applyPath ? 'good' : 'bad',
          })

          // Only the inline path moves anything yet. The other two hold the
          // document still until commit, so their first paint is the commit.
          if (applyPath === 'inline') {
            const stream = streams.current.get(event.id)
            recordPaint((atMs) => ({
              label: 'paint · target opened',
              // Read at the paint the sentence describes. A frame that lands
              // after new_str closed then says so.
              detail: stream?.newStrClosed
                ? `The hole is on screen ${atMs - event.elapsedMs}ms after old_str closed. new_str had already arrived in full.`
                : `The hole is on screen ${atMs - event.elapsedMs}ms after old_str closed, with new_str still arriving.`,
              tone: 'good',
            }))
          }

          changeEdit(event.id, {
            status: 'streaming',
            oldStr: event.oldStr,
            oldStrComplete: true,
            applyPath,
          })
        },

        // The card reads `new_str` off the buffer, which carries the same
        // characters this chunk does. Only the document needs the chunk.
        onEditDelta(event) {
          appendChunk(event.id, event.chunk)
        },

        onEditCommit(event) {
          const opened = started.get(event.id)
          started.delete(event.id)
          if (opened) {
            firstEditMs ??= opened.elapsedMs
            firstTiming ??= opened.timing
            firstStream ??= streams.current.get(event.id) ?? null
            setTimeToFirstEdit((prior) => prior ?? opened.elapsedMs)
          }

          changeEdit(event.id, {
            status: 'applied',
            oldStr: event.oldStr,
            newStr: event.newStr,
            newStrComplete: true,
          })

          const stream = streams.current.get(event.id)
          if (stream?.target.kind !== 'inline') return
          const openedAt = stream.textPaintedAtMs

          // The commit itself paints nothing on this path, since the characters
          // are already there. The frame the last of them landed in is the
          // settle, so this reads the counter rather than timing its own call.
          afterPaint(() => {
            settleFirstEdit()
            const atMs = paintedAt(paintFrames.current?.read().lastAtMs)
            if (atMs === null) return
            record({
              atMs,
              label: 'paint · edit settled',
              detail:
                openedAt === null
                  ? `The replacement is on screen at ${atMs}ms.`
                  : `The replacement finished landing ${atMs - openedAt}ms after its first characters appeared.`,
              tone: 'good',
            })
          })
        },

        onEditRejected(event) {
          lastRefused = started.get(event.id)?.timing ?? lastRefused
          // `matches` is every place `old_str` did match, so it is empty both
          // when the matcher found no target and when the call never reached the
          // matcher. `oldStr` separates those: the paths that refuse a call
          // outright have no target to report.
          lastRefusal =
            event.matches.length > 1 ? 'ambiguous' : event.oldStr ? 'no-target' : 'refused'
          started.delete(event.id)
          record({
            atMs: event.elapsedMs,
            label:
              event.matches.length > 1
                ? `ambiguous · ${event.matches.length} matches highlighted`
                : 'document restored',
            detail:
              event.matches.length > 1
                ? 'Every place old_str matched is marked in the document.'
                : 'The hole opened for this edit is closed again.',
            tone: 'bad',
          })
          ownEdits.add(event.id)
          changeEdit(
            event.id,
            {
              status: 'rejected',
              message: event.message,
              // Empty when the input never became valid JSON, where the buffer
              // the scanner already holds is the only account of what arrived.
              ...(event.oldStr ? { oldStr: event.oldStr } : {}),
            },
            blankEdit(event.id, documentBefore(event.id)),
          )
          // Closes the hole opened for the rejected edit. Every earlier turn has
          // already landed, and an earlier edit of this same turn lands here, so
          // what moved on screen decides whether there was a paint, not what
          // was rejected.
          if (reconcile(event.document)) {
            recordPaint(() => ({
              label: 'paint · document restored',
              detail: 'The document is back on screen without the rejected edit.',
              tone: 'bad',
            }))
          }
          streams.current.delete(event.id)
          if (event.matches.length > 1) showMatches(event.matches)
          else highlight(null)
        },

        onTurnEnd(event) {
          settleEdits(event.document)
        },

        onDone(event) {
          turnHistory = event.history
          // A turn that ended on `tool_use` has already settled. This one did
          // not, so anything still open is a call the turn abandoned mid-flight.
          settleEdits(event.document)

          // Read a paint later, so the frames the last streamed characters
          // landed in are counted before the run is summed up.
          afterPaint(() => {
            const painted = paintFrames.current?.read()
            const paintMs = paintedAt(painted?.firstAtMs)
            const settledMs = paintedAt(painted?.lastAtMs)
            // The counter stores raw performance.now() readings, so paintMs and
            // settledMs convert here. This one was converted where it was
            // stored, at the paint that set it, and converting again would
            // subtract the run's start twice.
            const textPaintMs = firstStream?.textPaintedAtMs ?? null

            // Edits land in their own turn, so the tail is normally the model
            // talking after the document stopped moving. It can still be
            // negative by a frame: the last paint of the final turn is known to
            // be on screen only once the frame after it has run, which is after
            // the stream that caused it closed.
            const frames = countOf(painted?.frames ?? 0, 'painted frame')
            const tailMs = event.elapsedMs - (settledMs ?? 0)
            record({
              atMs: event.elapsedMs,
              label: 'run complete',
              detail:
                settledMs === null
                  ? `${event.elapsedMs}ms in total, with nothing painted. The document never changed.`
                  : tailMs > 0
                    ? `${event.elapsedMs}ms in total, across ${frames}. The document stopped changing at ${settledMs}ms, and the model kept going for ${tailMs}ms after that.`
                    : `${event.elapsedMs}ms in total, across ${frames}. The document finished changing at ${settledMs}ms, after the run itself had ended.`,
            })

            // A refused run falls back to its last attempt. `firstEditMs` stays
            // null there, which is what tells a run that rendered an edit apart
            // from one that only ever reached a target.
            const attempted = firstTiming ?? lastRefused

            // Taken outside the updater, which React may call twice.
            const id = `run-${runSequence.current++}`
            setRuns((prior) => [
              {
                id,
                model: event.model,
                fastMode: event.fastMode,
                effort: event.effort,
                timeToFirstEditMs: firstEditMs,
                timing: attempted && {
                  ...attempted,
                  ...(paintMs === null ? {} : { paintMs }),
                  ...(textPaintMs === null ? {} : { textPaintMs }),
                  // Only a commit writes this, so a refused run carries none and
                  // the borrowed spans it does carry never gain a settle they
                  // did not earn.
                  ...(editSettle.current === null ? {} : { editSettledMs: editSettle.current }),
                  ...(settledMs === null ? {} : { settledMs }),
                  totalMs: event.elapsedMs,
                },
                // Keyed off `firstEditMs` rather than off `attempted`, because
                // a refused run has both a timing and a reason and only one of
                // those says an edit never landed.
                noEdit: firstEditMs === null ? (lastRefusal ?? 'never-called') : null,
                prompt,
                lastTurn: event.lastTurn,
              },
              ...prior,
            ])
          })
        },
      }

      const calls: RecordedCall[] = []
      const startedAt = performance.now()
      paintClock.current = (at) => Math.round(at - startedAt)
      paintFrames.current = countPaintFrames()
      editSettle.current = null

      try {
        await runEdit({
          apiKey,
          model,
          fastMode: fastEnabled,
          effort,
          guardrails,
          oldStrFirst,
          eagerStreaming,
          editorTool,
          document: snapshot,
          prompt: framed,
          history: history.current,
          signal: controller.signal,
          handlers: instrument(
            handlers,
            (call) => calls.push(call),
            () => performance.now() - startedAt,
          ),
        })
      } catch (cause) {
        if (current() && (cause as Error).name !== 'AbortError') {
          setError(describeFailure(cause))
        }
      } finally {
        // A stop, an error, or a turn that hit max_tokens mid-call leaves a tool
        // call with no result. Its card would otherwise pulse forever. This runs
        // even for a superseded run, because those cards are the ones nothing
        // else will ever settle.
        setConversation((prior) =>
          prior.map((item) =>
            item.kind === 'edit' && ownEdits.has(item.edit.id) && !isSettled(item.edit)
              ? { ...item, edit: { ...item.edit, status: 'incomplete' } }
              : item,
          ),
        )

        // Everything below is one-per-app. Stop lets this run's promise settle
        // on its own, so a newer run can already own the editor and the
        // controller by now, and this cleanup would undo it.
        if (current()) {
          if (turnHistory) history.current = turnHistory
          recording.current = { calls, handlers, snapshot, promptId }
          setRecorded(calls.length > 0)
          setRunning(false)
          abortRef.current = null
          editor.setEditable(true)
        }
      }
    },
    [
      running,
      apiKey,
      nextItemId,
      changeEdit,
      beginEdit,
      appendChunk,
      settleEdits,
      reconcile,
      highlight,
      showMatches,
      record,
      recordPaint,
      paintedAt,
      cancelReplay,
      model,
      fastEnabled,
      effort,
      guardrails,
      oldStrFirst,
      eagerStreaming,
      editorTool,
    ],
  )
  /**
   * Rewinds the document to the moment before this edit ran. Cards stay and are
   * marked, since the model did make the call.
   *
   * That snapshot predates every edit that landed after this one, so restoring
   * it drops those too and they are marked alongside it. Undoing the most
   * recent edit therefore undoes exactly that edit, and undoing an earlier one
   * says on every affected card that its change is gone rather than leaving a
   * card claiming a change the document no longer holds.
   *
   * Replaying the later edits back onto the rewound document is the shape this
   * deliberately avoids: their `old_str` was written against text this edit had
   * already changed, so the matcher has no reason to find it. `docs/mechanics.md`
   * describes why the two are not the same address space.
   */
  const revert = useCallback(
    (edit: EditRecord) => {
      const editor = editorRef.current
      if (!editor) return
      editor.commands.setContent(parse(edit.before), { emitUpdate: false })
      setConversation((prior) => {
        const from = prior.findIndex((item) => item.kind === 'edit' && item.edit.id === edit.id)
        if (from === -1) return prior
        return prior.map((item, index) =>
          index >= from && item.kind === 'edit' && item.edit.status === 'applied'
            ? { ...item, edit: { ...item.edit, reverted: true } }
            : item,
        )
      })
      highlight(null)
    },
    [highlight],
  )

  /**
   * Loads a document and clears everything that described the previous one. The
   * timeline, buffer, conversation, and recording are all readings of a run
   * against a document that is no longer open, so none of them survive.
   *
   * This is the only place a document swap resets state. Conversation history
   * belongs here too, since a model told about the previous document explains
   * edits to text nobody can see any more.
   */
  const open = useCallback(
    (next: LibraryDocument) => {
      if (running) return

      // A stopped run holds its controller until its promise settles, and its
      // cleanup would write the previous document's recording back over this
      // one. Dropping the controller here is what tells it to stand down.
      abortRef.current?.abort()
      abortRef.current = null

      cancelReplay()
      streams.current.clear()
      recording.current = null
      history.current = []

      setDocument(next)
      setConversation([])
      setRuns([])
      setTimeline([])
      setBuffer(null)
      setRecorded(false)
      setTimeToFirstEdit(null)
      setError(null)

      const editor = editorRef.current
      editor?.commands.setContent(parse(next.markdown), { emitUpdate: false })
      highlight(null)
    },
    [running, cancelReplay, highlight],
  )

  const selectDocument = useCallback(
    (id: string) => {
      const next = findDocument(id) ?? generated.find((entry) => entry.id === id)
      if (next) open(next)
    },
    [generated, open],
  )

  const generate = useCallback(() => {
    const next = generateDocument(Math.floor(Math.random() * 100_000))
    setGenerated((prior) => [...prior, next])
    open(next)
  }, [open])

  /**
   * Traps come from the document rather than from a list beside it, so a
   * generated document gets real ones. `deriveTraps` verifies each against the
   * matcher, and the library's documents are canonical by the roundtrip check.
   */
  const traps = useMemo(() => deriveTraps(document.markdown), [document])

  /** Matcher presets, built from the same document so each rejection is reachable. */
  const probes = useMemo(() => deriveProbes(document.markdown, traps), [document, traps])

  return {
    document,
    generated,
    selectDocument,
    generate,
    traps,
    probes,
    setEditor,
    currentMarkdown,
    conversation,
    running,
    error,
    timeToFirstEdit,
    runs,
    model,
    setModel,
    fastMode: fastEnabled,
    setFastMode,
    fastAvailable,
    timeline,
    buffer,
    showMatches,
    replay,
    replaying,
    recorded,
    effort,
    setEffort,
    effortAvailable,
    guardrails,
    setGuardrails,
    oldStrFirst,
    setOldStrFirst,
    eagerStreaming,
    setEagerStreaming,
    editorTool,
    setEditorTool,
    apiKey,
    setApiKey,
    send,
    stop,
    revert,
  }
}
