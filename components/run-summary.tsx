import { useState, type ReactNode } from 'react'
import { findModel, findEffort } from '@/lib/models'
import { Tooltip } from './ui/tooltip'
import type { EditTiming } from '@/lib/agent'
import type { NoEditReason, Run } from '@/hooks/use-live-document'

/**
 * What a run spent, and how little of it reached the screen.
 *
 * Two bars rather than one, because the app's own contribution is routinely a
 * few percent of wall clock. A bar scaled to the whole run makes that invisible
 * and a bar scaled to the wait cuts off before it happens. The second bar is
 * the first one's render segment expanded, tied to it by colour and by a
 * printed zoom factor rather than by an axis break the reader has to learn.
 *
 * Wherever nothing happened, nothing is drawn. The tail is most of a run and
 * bought no visible change, so it gets its honest width as bare track and no
 * ink, which is also why nothing in it can be mistaken for the app being slow.
 *
 * A run that landed no edit still draws a bar. It paid for the same named spans
 * reaching a target the matcher then refused, and those spans are the run's
 * whole account of itself. Leaving it as the word "no edit" beside a neighbour
 * drawing a full bar hides the retry loop in the panel built to compare runs.
 */

const secs = (ms: number) => `${(ms / 1000).toFixed(2)}s`
const brief = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : secs(ms))
const countOf = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** How far right the bar has to reach. A late commit can settle after the run ends. */
function extentOf(timing: EditTiming): number {
  return Math.max(timing.totalMs ?? timing.targetMs, timing.settledMs ?? 0, 1)
}

/** Only `onEditCommit` writes this, so a null reading means nothing ever landed. */
const landedIn = (run: Run) => run.timeToFirstEditMs !== null

/**
 * `landed` decides whether there is a render span at all.
 *
 * A refused run still paints. Opening the hole for the edit and restoring the
 * document after the refusal both touch the paint counter, so `settledMs` is a
 * real reading taken from a document that never showed an edit. Subtracting the
 * target from it would report the restore as the time an edit took to render.
 *
 * `editSettledMs` is the settle of the same edit `targetMs` describes, which is
 * what makes the subtraction a render time. The run-level `settledMs` belongs to
 * whichever edit landed last, so on a run of two edits it charges the second
 * edit's model time to rendering the first.
 */
function spansOf(timing: EditTiming, landed: boolean) {
  const retries = timing.retriesMs ?? 0
  return {
    retries,
    // `firstByteMs` is measured from the run, so on a retry it covers every
    // preceding turn as well. Subtracting the retry span is what keeps a second
    // attempt from being reported as a slow network.
    connect: Math.max(timing.firstByteMs - retries, 0),
    preamble: Math.max(timing.toolStartMs - timing.firstByteMs, 0),
    target: Math.max(timing.targetMs - timing.toolStartMs, 0),
    render: landed ? Math.max((timing.editSettledMs ?? timing.targetMs) - timing.targetMs, 0) : 0,
  }
}

type SpanKey = keyof ReturnType<typeof spansOf>

/** Left to right along the bar, which is also the order they happen in. */
const SPAN_ORDER: SpanKey[] = ['retries', 'connect', 'preamble', 'target', 'render']

/** What the bar draws. A span that took no time has no width to give it. */
function drawnSpans(spans: Record<SpanKey, number>): SpanKey[] {
  return SPAN_ORDER.filter((key) => spans[key] > 0)
}

/** The three the wait is always made of, so the legend always names them. */
const ALWAYS_NAMED: SpanKey[] = ['connect', 'preamble', 'target']

/**
 * What the legend names, which is every span the bar could have drawn.
 *
 * A span's explanation lives on its bar segment, and the bar is `aria-hidden`.
 * So a span the legend omits can be reached by pointing at it and no other way,
 * and `retries` and `render` carry the two longest explanations in the row.
 *
 * Wider than `drawnSpans` at both ends. A zero span still names the control
 * aimed at it, which is worth a line even on the run that spent nothing there,
 * and a run that never retried should not be told about a `retries 0ms` it did
 * not have.
 */
function legendSpans(spans: Record<SpanKey, number>): SpanKey[] {
  return SPAN_ORDER.filter((key) => ALWAYS_NAMED.includes(key) || spans[key] > 0)
}

/**
 * Dark enough to read against the track, which is a requirement these tones only
 * acquired once the bars stopped filling it.
 *
 * While every bar ran to its own total the track was never visible, so the fills
 * were decoration and their contrast against it decided nothing. Sharing one
 * denominator makes the unfilled remainder the tail, and where a fill stops is
 * now the reading. That boundary carries meaning, so it owes 3:1.
 */
const TONES: Record<SpanKey, string> = {
  retries: 'bg-slate-500',
  connect: 'bg-slate-500',
  preamble: 'bg-amber-700',
  target: 'bg-blue-600',
  render: 'bg-emerald-700',
}

/**
 * Every segment leads with its share and then says whether its lever can be
 * reached in this run's configuration. Naming a control the run cannot use is
 * worse than naming none, and the segment that dominates having no reachable
 * lever is the lesson rather than an omission.
 */
function explain(key: SpanKey, run: Run, timing: EditTiming): ReactNode {
  const spans = spansOf(timing, landedIn(run))
  const model = findModel(run.model)
  const name = model?.label ?? run.model
  const share = (ms: number, of: number) => `${Math.round((ms / Math.max(of, 1)) * 100)}%`
  const wait = Math.max(timing.targetMs, 1)

  if (key === 'retries') {
    return (
      <>
        {brief(spans.retries)} spent before the turn that landed this edit, across{' '}
        {countOf((timing.turn ?? 1) - 1, 'earlier turn')}. This is network and model time paid twice.
        A run reaches it when the matcher refuses an earlier old_str and sends that back as the tool
        result. Zero matches is the one refusal the model cannot resolve by looking harder, so an
        old_str the document does not contain is the reliable way here.
      </>
    )
  }
  if (key === 'connect') {
    return (
      <>
        {brief(spans.connect)}, {share(spans.connect, wait)} of the wait. The request leaving the
        browser to the first byte coming back: network round trip plus model start-up, before
        anything the model writes.{' '}
        {model?.supportsFast ? (
          <>Fast mode is the control aimed here.</>
        ) : (
          <>
            Fast mode is the only control aimed here, and {name} cannot run it. Nothing in this
            configuration shortens this segment.
          </>
        )}
      </>
    )
  }
  if (key === 'preamble') {
    return (
      <>
        {brief(spans.preamble)}, {share(spans.preamble, wait)} of the wait. Everything the model
        produced before it committed to an edit.{' '}
        {model?.supportsEffort ? (
          <>Effort is the control aimed here: raise it and the model deliberates longer.</>
        ) : (
          <>
            {name} rejects an effort setting, so there is no control aimed here in this
            configuration.
          </>
        )}
      </>
    )
  }
  if (key === 'target') {
    return (
      <>
        {brief(spans.target)}, {share(spans.target, wait)} of the wait. The tool block opening to{' '}
        <code>old_str</code> closing, {countOf(timing.oldStrChars ?? 0, 'character')} long. No switch
        shortens this. Asking for an edit whose target is shorter does, and a short target is also
        why a replacement can finish before anyone sees it stream.
      </>
    )
  }
  return (
    <>
      {brief(spans.render)}, {share(spans.render, extentOf(timing))} of the run. The app resolved the
      target at the left edge and the document finished changing at the right one. Everything to the
      left is the model and the network. Everything to the right is the model still talking.
    </>
  )
}

/**
 * The bar draws only where something happened, so the bare track to its right is
 * the tail. The tick marks where the run actually ended, which is what stops
 * that emptiness from reading as a bar that failed to fill.
 */
function RunBar({ run, timing, scaleMs }: { run: Run; timing: EditTiming; scaleMs: number }) {
  const spans = spansOf(timing, landedIn(run))
  const drawn = drawnSpans(spans)
  const endMs = timing.totalMs ?? timing.targetMs
  // The fills run back to back from zero, so the last one stops at the target
  // plus whatever rendered after it.
  const fillsEndMs = timing.targetMs + spans.render
  // The document outlived the run, so the run ended somewhere inside the render
  // fill rather than out on the track.
  const endsInRender = spans.render > 0 && endMs < fillsEndMs
  const share = (ms: number) => `${(ms / scaleMs) * 100}%`

  return (
    // `rounded-xs`, not `rounded-sm`: a 4px radius masks most of a segment
    // held at the 3px floor below when it sits at either end.
    <div aria-hidden className="h-2.5 overflow-hidden rounded-xs bg-slate-100">
      <div className="flex h-full">
        {drawn.map((key, index) => (
          <Tooltip key={key} content={explain(key, run, timing)} side="top">
            {/* The one place the bar is not to scale. A segment under a pixel
                reads as absent, and absent is the wrong word for the only
                work this app does.

                The right edge is a white rule wherever another fill follows.
                Every fill sits between L 0.51 and 0.55, which clears the track
                at 4.35:1 or better and is exactly what leaves nothing between
                two of them: target against render measures 1.02:1. White
                measures 4.76 against the palest fill and better against the
                rest, so one rule separates every pair without moving a tone
                the track contrast depends on.

                Drawn as the segment's own border rather than as a rule placed
                by ratio, so it lands on the boundary the flex row actually
                produced. A segment held at the 3px floor above is wider than
                its share, and every boundary after it has moved. */}
            <div
              className={`${TONES[key]} relative shrink-0 ${index < drawn.length - 1 ? 'border-r border-white' : ''}`}
              style={{ width: share(spans[key]), minWidth: '3px' }}
            >
              {key === 'render' && endsInRender && (
                // Placed within the render fill as drawn, so a fill held at the
                // floor carries the mark with it.
                <div
                  className="absolute inset-y-0 w-px bg-white"
                  style={{ left: `calc(${((endMs - timing.targetMs) / spans.render) * 100}% - 1px)` }}
                />
              )}
            </div>
          </Tooltip>
        ))}
        {/* The tail and its end mark are in the same flex row as the fills, for
            the reason the rules between fills are borders: every floored fill
            moves the boundaries after it, and a mark placed by ratio would be
            left behind inside them. The tail is bare track and the only child
            here that shrinks, so the floors' excess comes out of it. That
            shortens a tail by a few pixels at most, where the alternative drew
            fills past the run's own end. */}
        {!endsInRender && (
          <>
            <div style={{ width: `calc(${share(Math.max(endMs - fillsEndMs, 0))} - 1px)` }} />
            <div className="w-px shrink-0 bg-slate-500" />
          </>
        )}
      </div>
    </div>
  )
}

/**
 * The render segment above, expanded.
 *
 * Three spans, because the middle one is neither. A tool that cannot stream its
 * input goes silent between the target closing and the replacement arriving, and
 * painting that stretch as landing would claim the app spent it rendering. It is
 * drawn as bare track for the same reason the tail is.
 */
function RenderBar({ timing }: { timing: EditTiming }) {
  // Every reading here belongs to one edit, so the settle has to be that edit's
  // too. The run-level one would stretch the window past the edit it describes
  // and leave the spans drawn inside it summing to a fraction of their own bar.
  const { targetMs, paintMs, editSettledMs, textPaintMs } = timing
  if (paintMs === undefined || editSettledMs === undefined) return null

  const window = Math.max(editSettledMs - targetMs, 1)
  const gap = Math.max(paintMs - targetMs, 0)
  const text = textPaintMs ?? null
  const waiting = text === null ? null : Math.max(text - paintMs, 0)
  const landing = text === null ? null : Math.max(editSettledMs - text, 0)
  // Against the run, which is the bar above. Zooming against the edit's own
  // settle would make every run report the same magnification.
  const zoom = Math.max(Math.round(extentOf(timing) / window), 1)

  return (
    <div className="space-y-0.5">
      {/* Without a text paint there are no spans to draw, only a sliver and an
          empty track, which reads as a broken bar rather than a short one. */}
      {waiting !== null && landing !== null && (
        <div aria-hidden className="flex h-2.5 overflow-hidden rounded-xs bg-slate-100">
          {/* Same rule as the run bar, on the one adjacency this bar can
              produce. `waiting` is bare track, so it separates these two on its
              own, and the rule is only needed for the run that went straight
              from deciding to landing. */}
          <div
            className={`shrink-0 bg-slate-500 ${waiting === 0 && landing > 0 ? 'border-r border-white' : ''}`}
            style={{ width: `${(gap / window) * 100}%`, minWidth: '3px' }}
          />
          {/* The only child that shrinks, deliberately: it is bare track, so
              the excess of the two floors comes out of it, as it comes out of
              the tail on the run bar. The fills keep the boundaries the floors
              gave them. */}
          <div className="min-w-0" style={{ width: `${(waiting / window) * 100}%` }} />
          {landing > 0 && (
            <div
              className="shrink-0 bg-emerald-700"
              style={{ width: `${(landing / window) * 100}%`, minWidth: '3px' }}
            />
          )}
        </div>
      )}
      <p className="flex flex-wrap gap-x-2 text-[10px] tabular-nums text-slate-600">
        <Legend explanation="The app resolved the target here and a pixel moved there. This is the only span in the run that is the app's own overhead.">
          decide {brief(gap)}
        </Legend>
        {waiting !== null && waiting > 0 && (
          <Legend explanation="No replacement characters reached the screen here. A tool that cannot stream its input sends the whole replacement at once, so this span is the model still writing rather than the app rendering.">
            waiting {brief(waiting)}
          </Legend>
        )}
        {landing !== null && (
          <Legend explanation="The first replacement characters appearing to the last of them landing. This is what the streaming controls move, and it is bounded by how long the replacement takes to generate.">
            {landing > 0 ? `landing ${brief(landing)}` : 'landed in one frame'}
          </Legend>
        )}
        {waiting !== null && (
          <Legend explanation="The run bar above, magnified by this much. Printing it is what keeps two bars at different scales from reading as one.">
            ×{zoom}
          </Legend>
        )}
      </p>
    </div>
  )
}

/** Where a keyboard reaches an explanation the bar carries only on hover. */
function Legend({ explanation, children }: { explanation: ReactNode; children: ReactNode }) {
  return (
    <Tooltip content={explanation} side="top">
      <span tabIndex={0} className="focus-ring rounded-xs">
        {children}
      </span>
    </Tooltip>
  )
}

/** What the run rendered, in words, since that is the question the app exists to answer. */
function headline(timing: EditTiming, landed: boolean): string {
  const spans = spansOf(timing, landed)
  const rendered = !landed
    ? 'No edit landed'
    : timing.textPaintMs !== undefined && timing.editSettledMs === timing.textPaintMs
      ? 'Rendered in one frame'
      : `Rendered in ${brief(spans.render)}`
  return `${rendered} after ${secs(timing.targetMs)} of model and network`
}

/**
 * Which failure a run that landed nothing hit.
 *
 * The headline above says an edit did not land and the bar says what reaching
 * that point cost, and neither can say why, because a refused run borrows the
 * timing of the attempt that failed. Those spans are real. They just describe a
 * target the matcher went on to refuse, so nothing in them separates a model
 * that never called the tool from one whose `old_str` matched three places.
 *
 * Each sentence names the mechanism rather than the outcome, because the three
 * refusals are recovered from in different ways and only the app knows which
 * one it sent back.
 */
const REASONS: Record<NoEditReason, string> = {
  'never-called':
    'The model answered without calling the tool, so no target was ever resolved against the document.',
  'no-target':
    'old_str matched nothing. The matcher compares exact text, whitespace and punctuation included, and this is the one refusal a model cannot resolve by looking harder.',
  ambiguous:
    'old_str matched more than one place, so there was no single target to replace. Extending it until it is unique resolves this, and so does replace_all.',
  refused:
    'The call was refused before the matcher saw a target: a command this document has no answer for, or input that never became valid JSON.',
}

/**
 * Silent on a refused run. Its `settledMs` is the restore, so every sentence
 * here would date the document's last change to an edit being taken back off
 * the screen, and the tail would be time measured from that.
 */
function tailLine(timing: EditTiming, landed: boolean): string | null {
  const { settledMs, totalMs } = timing
  if (!landed || settledMs === undefined || totalMs === undefined) return null
  const tail = totalMs - settledMs
  if (tail <= 0) {
    return `The document finished changing ${brief(-tail)} after the run ended.`
  }
  // Not a bare percentage. The tail runs eight times longer on a path that
  // commits while streaming than on one that commits at the end of the turn, so
  // a share invites a comparison the numbers do not currently support.
  return `Stopped changing at ${secs(settledMs)}. The model kept going for ${brief(tail)} after the document was done.`
}

function RunRow({
  run,
  scaleMs,
  expanded,
  onOpen,
}: {
  run: Run
  scaleMs: number
  expanded: boolean
  onOpen: () => void
}) {
  const timing = run.timing
  const landed = landedIn(run)
  const label = findModel(run.model)?.label ?? run.model
  const effort = findEffort(run.effort)?.label.toLowerCase()
  const spans = timing && spansOf(timing, landed)
  // A path that commits on settle paints after the stream has closed, so the
  // document can finish changing after the run ends. There is no tail to take a
  // share of then, and the subtraction prints one as a negative percentage.
  // `tailLine` already says what happened instead.
  const tail = landed
    && timing?.settledMs !== undefined
    && timing.totalMs !== undefined
    && timing.totalMs > timing.settledMs
    ? Math.round(((timing.totalMs - timing.settledMs) / timing.totalMs) * 100)
    : null

  // A landed run names the turn of the edit it committed. A refused run's timing
  // is its last refused call, on a turn before the one it gave up on, so the run
  // reads its own last turn instead. Every turn before that one called the tool
  // and was refused, which is what makes them its earlier attempts.
  const turnLine = !timing
    ? null
    : landed
      ? { turn: timing.turn ?? 1, retriesMs: spansOf(timing, landed).retries }
      : { turn: run.lastTurn.turn, retriesMs: run.lastTurn.startedMs }

  // A run refused before its `old_str` closed never reached a target, so it has
  // no timing to borrow and draws no bar. The reason is then the only thing the
  // row has to say, which is why it is rendered outside the timing block too.
  const reason =
    expanded && !landed && run.noEdit ? (
      <p className="text-[10px] text-slate-500">{REASONS[run.noEdit]}</p>
    ) : null

  // What the button expands. A run with timing always draws its bar there, and
  // one without draws only the reason, so the region exists only when one of
  // those does.
  const regionId = `${run.id}-details`
  const hasRegion = Boolean(timing) || reason !== null

  return (
    <li className="text-xs">
      <button
        onClick={onOpen}
        aria-expanded={expanded}
        aria-controls={hasRegion ? regionId : undefined}
        // Offset rather than inset: the list scrolls, but its padding leaves the
        // ring room on both sides, so it survives the clip a full-bleed row
        // cannot.
        className="focus-ring flex w-full items-baseline justify-between gap-2 rounded-xs text-left"
      >
        <span className="truncate text-slate-600">
          {label}
          <span className="ml-1 text-slate-500">{effort}</span>
          {run.fastMode && <span className="ml-1 text-amber-700">fast</span>}
        </span>
        <span className="shrink-0 tabular-nums text-slate-700">
          {spans && landed ? (
            <span className="font-medium">{brief(spans.render)}</span>
          ) : (
            'no edit'
          )}
          {tail !== null && <span className="ml-1 text-slate-500">{tail}% tail</span>}
        </span>
      </button>

      {timing && (
        <div id={regionId} className="mt-1 space-y-1">
          {expanded && (
            <>
              <p className="text-[11px] text-slate-600">{headline(timing, landed)}</p>
              {reason}
              {/* Held at the reason's own tone, because the two are peers.
                  Both are subordinate to the headline and neither outranks the
                  other, so any tone step here would assert a rank that does not
                  exist and space has to do the separating instead.

                  `space-y-1` alone leaves 9px of white between them, while the
                  reason's own wrapped lines sit 4px apart and the headline sits
                  11px above. A reason that wraps to three lines then gains what
                  reads as a fourth. `mt-2` measures 13px, past the headline's
                  11px, and 15px on a landed run where this line follows the
                  headline directly. */}
              {turnLine && turnLine.turn > 1 && (
                <p className="mt-2 text-[10px] text-slate-500">
                  {landed ? 'Reached the edit on turn' : 'Gave up on turn'} {turnLine.turn}, after{' '}
                  {secs(turnLine.retriesMs)} of {countOf(turnLine.turn - 1, 'earlier attempt')}.
                </p>
              )}
            </>
          )}

          <RunBar run={run} timing={timing} scaleMs={scaleMs} />

          {expanded && (
            <>
              <p className="flex flex-wrap gap-x-2 text-[10px] tabular-nums text-slate-600">
                {spans
                  && legendSpans(spans).map((key) => (
                    <Legend key={key} explanation={explain(key, run, timing)}>
                      {key} {brief(spans[key])}
                    </Legend>
                  ))}
              </p>
              {landed && <RenderBar timing={timing} />}
              {tailLine(timing, landed) && (
                <p className="text-[10px] text-slate-500">{tailLine(timing, landed)}</p>
              )}
            </>
          )}
        </div>
      )}

      {!timing && reason && (
        <div id={regionId} className="mt-1">
          {reason}
        </div>
      )}
    </li>
  )
}

/**
 * The panel is 340px wide in a viewport-clamped column, so it draws the newest
 * few runs and no more. The Runs tab counts every run kept, which is the larger
 * number once a demo passes this many, so the heading below names how many of
 * them reached the list rather than leaving the tab's count over a shorter one.
 *
 * The listed runs are also what `barScaleMs` scales to, so raising this rescales
 * every bar whenever the run it adds is the slowest.
 */
const VISIBLE_RUNS = 5

/**
 * One denominator for every row: the slowest run listed, rounded up to the next
 * whole second.
 *
 * A bar normalised to its own total draws a two second run and a nine second run
 * the same width, which is the opposite of what a list of runs is for. Taking
 * the slowest run bare fixes that but leaves the scale sliding. Every new
 * slowest run reshrinks the other four, and nothing on screen says the ruler
 * moved. Rounding makes it step instead of slide, and a round number is one the
 * heading can print, which is what turns bar length from a ranking back into a
 * duration a reader can name.
 */
function barScaleMs(runs: Run[]): number {
  const slowest = Math.max(...runs.map((run) => (run.timing ? extentOf(run.timing) : 1)), 1)
  return Math.max(Math.ceil(slowest / 1000) * 1000, 1000)
}

/**
 * Which row the reader opened.
 *
 * `null` is a reader who has not chosen, and follows the newest run. `closed` is
 * a reader who shut that row, which has to be a state of its own: without it,
 * closing the newest row would fall back to the default and reopen it in the
 * same click.
 *
 * A run itself is the third case.
 *
 * Every choice lasts until the next run. A reader who starts one is there to see
 * it, so a new run returns the list to its default, which opens the newest row.
 * That also lets go of a run the new one pushes out of the window.
 */
type Opened = Run | 'closed' | null

/** Recent runs, so a demo can compare configurations rather than assert a number. */
export function RunHistory({ runs }: { runs: Run[] }) {
  const [opened, setOpened] = useState<Opened>(null)
  const newest = runs[0]?.id ?? null
  const [seen, setSeen] = useState(newest)
  if (newest !== seen) {
    setSeen(newest)
    setOpened(null)
  }

  if (runs.length === 0) {
    return (
      <div className="px-4 py-3">
        <p className="text-[11px] text-slate-500">
          Each finished run lands here, so two configurations can be compared rather than described.
        </p>
      </div>
    )
  }

  const shown = runs.slice(0, VISIBLE_RUNS)
  const scaleMs = barScaleMs(shown)

  return (
    <div className="min-h-0 overflow-y-auto px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-[11px] font-medium tracking-wide text-slate-500 uppercase">
          Runs
          {shown.length < runs.length && (
            <span className="normal-case">
              {' '}
              · newest {shown.length} of {runs.length}
            </span>
          )}
        </p>
        <p className="shrink-0 text-[10px] tabular-nums text-slate-600">
          <Legend
            explanation={
              <>
                Every bar below is drawn against the same {scaleMs / 1000}s, so their lengths
                compare directly rather than each filling its own row. The scale is the slowest run
                listed rounded up to a whole second, so a slightly slower run leaves the other bars
                where they are. A run past {scaleMs / 1000}s steps it out and shortens all of them
                together.
              </>
            }
          >
            bars to {scaleMs / 1000}s
          </Legend>
        </p>
      </div>
      <p className="mb-2 text-[10px] text-slate-500">
        First-byte latency varies by seconds between runs. Compare the render span, not the wait.
      </p>
      <ul className="space-y-2">
        {shown.map((run, index) => {
          const expanded = opened === null ? index === 0 : opened === run
          return (
            <RunRow
              key={run.id}
              run={run}
              scaleMs={scaleMs}
              expanded={expanded}
              onOpen={() => setOpened(expanded ? 'closed' : run)}
            />
          )
        })}
      </ul>
    </div>
  )
}
