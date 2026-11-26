import { createRubricJudge } from '../graders/rubric-judge.js'
import type { ModelProvider } from '../core/interfaces.js'
import { ScenarioSchema, type Anchor, type Rubric } from '../core/scenario.js'
import { addUsage, judgedResponse, ZERO_USAGE, type Effort, type Trace, type Turn, type Usage } from '../core/trace.js'
import { FRAMEWORK_VERSION } from '../core/version.js'
import {
  checkLabels, contentKey, focusEnrichmentNote, isGraded, isVerdictIndependent, itemIdOfLabel, resolveLabels, splitOf, type GradedLabel, type Label, type Split,
} from './labels.js'
import { computeMetrics, type Metrics, type Verdict } from './metrics.js'

// Measures a judge against expert labels. The judge declares the few-shot
// examples in its prompt, and evaluation refuses to run if any of them is a dev
// or test label: contamination is made impossible instead of merely discouraged.
// See docs/design/0002-judge-methodology.md, Part B.

export interface LabelJudgement {
  verdict: Verdict
  critique?: string
  usage?: Usage
}

export interface LabelJudge {
  name: string
  /** The few-shot examples in this judge's prompt. Checked against everything it is evaluated on. */
  anchors: Anchor[]
  /** Judges one label's response. Throws on failure, which is reported and kept out of the metrics. */
  judge(label: GradedLabel): Promise<LabelJudgement>
  /** What this judge is shown for a label (see LabelEvidence). A judge that has it gets `evidence` counts in its report. */
  evidenceOf?(label: Label): LabelEvidenceKind
}

/**
 * What a calibration judge is shown for one label.
 *  - fullRun: the whole saved run the label was made from, as the production
 *    judge saw it (every turn, tool calls with their results, the date).
 *  - labelText: only the label's own `input` and `output`, for a hand-written
 *    label or one whose run is not saved here.
 */
export type LabelEvidenceKind = 'fullRun' | 'labelText'

/** How many measured items were judged on each kind of evidence. */
export interface EvidenceCounts {
  fullRun: number
  labelText: number
}

export class ContaminationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContaminationError'
  }
}

export interface EvaluateOptions {
  /** The split to measure on. Train is never allowed: those labels may be in the prompt. */
  split: Exclude<Split, 'train'>
  /**
   * `random` (the default) measures labels chosen without looking at the judge:
   * the random sample and focus runs (see isVerdictIndependent). The name is
   * kept for compatibility. Targeted labels were chosen because they looked
   * like trouble, so they cannot estimate how accurate the judge is. `all`
   * includes them and says so.
   */
  selection?: 'random' | 'all'
}

export interface EvaluatedItem {
  /** The item id. For a changed label this is the item, not the revision line's id. */
  id: string
  criterion: string
  /** The expert's current verdict. */
  expert: Verdict
  judge: Verdict
  agree: boolean
  expertCritique: string
  judgeCritique?: string
  /** Set only when the label was changed after it was first saved: the expert's original, blind verdict. */
  blindExpert?: Verdict
}

/**
 * Labels changed after the judge's answer was available, and the rates
 * recomputed against the original, blind verdicts with the same judge answers.
 * A revision may drift toward the judge, so both are reported.
 */
export interface RevisionSummary {
  /** Labels in the selection whose verdict or critique was changed after the first save. */
  revised: number
  /** Of those, how many changed the verdict. */
  verdictChanged: number
  /** The same judged items scored against the blind verdicts. Null when nothing in the selection was revised. */
  blindMetrics: Metrics | null
}

export interface CalibrationReport {
  judge: string
  split: Exclude<Split, 'train'>
  selection: 'random' | 'all'
  /** Labels in the split, before selection. */
  inSplit: number
  /** Labels left out because they were targeted and selection is `random`. */
  excludedTargeted: number
  /**
   * How many of the selected labels come from focus runs (builds made to fail).
   * They are verdict-independent, so they count under `random`, but they enrich
   * the set with failures. Absent from reports saved before focus runs existed.
   */
  focusLabels?: number
  /**
   * Labels in the split where the person said the criterion does not apply. The
   * judge graded each of these (that is how they reached the queue), so each is
   * a disagreement about whether the criterion applies. Never in the rates.
   * Absent from reports saved before this existed.
   */
  notApplicable?: { count: number; byCriterion: Record<string, number>; items: { id: string; criterion: string; critique: string }[] }
  metrics: Metrics
  items: EvaluatedItem[]
  /** Items where the judge disagreed with the expert, for reading. */
  disagreements: EvaluatedItem[]
  /** Items the judge could not judge. Kept out of the metrics, never silently dropped. */
  errors: { id: string; reason: string }[]
  /** Labels changed after the first save, and the rates on the blind labels. Absent from reports saved before revisions existed. */
  revisions?: RevisionSummary
  /**
   * How many of the selected items the judge saw the whole saved run for, and
   * how many only the label's text. Absent from reports saved before this
   * existed, and for a judge that does not say (see LabelJudge.evidenceOf).
   */
  evidence?: EvidenceCounts
  /** Spend on the judge calls. null if any price was unknown. */
  usage: Usage
  warnings: string[]
}

/**
 * A few-shot example that matches any non-train label contaminates the
 * evaluation, whichever split is being measured: dev and test examples must
 * never be in the prompt. Returns the problem as a message, or null when clean.
 * Exported so a caller can check before asking anyone to approve a spend.
 */
export function contaminationProblem(labels: Label[], anchors: Anchor[]): string | null {
  const anchorKeys = new Set(anchors.map(contentKey))
  // A revision has its original's content and split, so an item is named once whichever lines are passed.
  const seen = new Set<string>()
  const contaminated = labels.filter(l => {
    const item = itemIdOfLabel(l)
    if (seen.has(item) || splitOf(l) === 'train' || !anchorKeys.has(contentKey(l))) return false
    seen.add(item)
    return true
  })
  if (contaminated.length === 0) return null
  return `The judge's few-shot examples include labels from the dev or test split, so it would be graded on examples it was shown: ${contaminated.map(l => `${l.id} (${splitOf(l)})`).join(', ')}. Build examples from train labels only.`
}

/**
 * Takes every line of a label file. Revisions are resolved first: the judge is
 * measured against each item's current label, and the same judge answers are
 * also scored against the blind labels (`revisions`), with no extra calls.
 * Throws LabelChainError for a broken replace chain.
 */
export async function evaluateJudge(all: Label[], judge: LabelJudge, options: EvaluateOptions): Promise<CalibrationReport> {
  const selection = options.selection ?? 'random'
  if ((options.split as string) === 'train') {
    throw new ContaminationError('Cannot evaluate on the train split: those labels may appear in the judge prompt.')
  }
  const { current: labels, history } = resolveLabels(all)
  const blindOf = (l: Label) => history.get(itemIdOfLabel(l))?.[0]
  // A blind label of "does not apply" has no verdict to score, so the item is left out of the blind rates.
  const blindVerdict = (l: Label) => {
    const b = blindOf(l)
    return b && isGraded(b) ? b.verdict : undefined
  }

  const contamination = contaminationProblem(labels, judge.anchors)
  if (contamination) throw new ContaminationError(contamination)

  const splitLabels = labels.filter(l => splitOf(l) === options.split)
  const naLabels = splitLabels.filter(l => !isGraded(l))
  const notApplicable = {
    count: naLabels.length,
    byCriterion: naLabels.reduce<Record<string, number>>((acc, l) => ({ ...acc, [l.criterion]: (acc[l.criterion] ?? 0) + 1 }), {}),
    items: naLabels.map(l => ({ id: itemIdOfLabel(l), criterion: l.criterion, critique: l.critique })),
  }
  const inSplit = splitLabels.filter(isGraded)
  const eligible = selection === 'random' ? inSplit.filter(isVerdictIndependent) : inSplit
  const excludedTargeted = inSplit.length - eligible.length
  const focusLabels = eligible.filter(l => l.sampled_by === 'focus').length

  // Decided before any judging, from the same lookups the judge uses, so the counts describe every selected item.
  const evidence: EvidenceCounts | undefined = judge.evidenceOf ? countEvidence(eligible, l => judge.evidenceOf!(l)) : undefined

  const items: EvaluatedItem[] = []
  const errors: { id: string; reason: string }[] = []
  let usage: Usage = ZERO_USAGE
  for (const label of eligible) {
    try {
      const j = await judge.judge(label)
      if (j.usage) usage = addUsage(usage, j.usage)
      const blind = blindVerdict(label)
      items.push({
        id: itemIdOfLabel(label),
        criterion: label.criterion,
        expert: label.verdict,
        judge: j.verdict,
        agree: j.verdict === label.verdict,
        expertCritique: label.critique,
        ...(j.critique !== undefined ? { judgeCritique: j.critique } : {}),
        ...(blind ? { blindExpert: blind } : {}),
      })
    } catch (e) {
      errors.push({ id: itemIdOfLabel(label), reason: e instanceof Error ? e.message : String(e) })
    }
  }

  const metrics = computeMetrics(items.map(i => ({ expert: i.expert, judge: i.judge })))
  const blindWasNa = new Set(eligible.filter(l => blindOf(l) !== undefined && blindVerdict(l) === undefined).map(itemIdOfLabel))
  const revisedInSelection = eligible.filter(l => blindOf(l) !== undefined)
  const revisions: RevisionSummary = {
    revised: revisedInSelection.length,
    verdictChanged: revisedInSelection.filter(l => blindOf(l)!.verdict !== l.verdict).length,
    blindMetrics:
      revisedInSelection.length === 0
        ? null
        : computeMetrics(items.filter(i => !blindWasNa.has(i.id)).map(i => ({ expert: i.blindExpert ?? i.expert, judge: i.judge }))),
  }

  const warnings = [...checkLabels(all)]
  if (notApplicable.count > 0) {
    const parts = Object.entries(notApplicable.byCriterion).map(([c, n]) => `${c} (${n})`).join(', ')
    warnings.push(
      `You marked ${notApplicable.count} ${options.split} item(s) as "does not apply" where the judge graded the criterion: ${parts}. They are not in the rates. ` +
        'Several on one criterion usually means its "does not apply" wording is read differently by you and the judge.',
    )
  }
  if (inSplit.length === 0) warnings.push(`There are no labels in the ${options.split} split.`)
  else if (eligible.length === 0) warnings.push(`None of the ${inSplit.length} ${options.split} labels were randomly sampled or came from focus runs, so nothing could be measured.`)
  if (excludedTargeted > 0) {
    warnings.push(`${excludedTargeted} targeted ${options.split} label(s) were left out: they were chosen because they looked like trouble, so they would bias the rates.`)
  }
  if (selection === 'all' && eligible.some(l => !isVerdictIndependent(l))) {
    warnings.push('Targeted labels are included, so these rates describe the sample reviewed, not the judge in general.')
  }
  if (focusLabels > 0) warnings.push(focusEnrichmentNote(focusLabels))
  if (errors.length > 0) {
    warnings.push(`${errors.length} of ${eligible.length} items could not be judged and are not in the rates. Fix the cause before trusting them.`)
  }
  if (revisions.revised > 0) {
    warnings.push(`${revisions.revised} of the measured labels were changed after the judge's answer was available. The rates use the changed labels; the rates on the original, blind labels are reported next to them.`)
  }
  if (evidence && evidence.labelText > 0) warnings.push(labelTextWarning(evidence.labelText, eligible.length))
  warnings.push(...metrics.warnings)

  return {
    judge: judge.name,
    split: options.split,
    selection,
    inSplit: inSplit.length,
    excludedTargeted,
    focusLabels,
    notApplicable,
    metrics,
    items,
    disagreements: items.filter(i => !i.agree),
    errors,
    revisions,
    ...(evidence ? { evidence } : {}),
    usage,
    warnings,
  }
}

/** Counts labels by the evidence their judge is shown. */
export function countEvidence(labels: Label[], kindOf: (label: Label) => LabelEvidenceKind): EvidenceCounts {
  const counts: EvidenceCounts = { fullRun: 0, labelText: 0 }
  for (const l of labels) counts[kindOf(l)]++
  return counts
}

/** The warning a report and a preview give when some items are judged on the label text alone. */
export function labelTextWarning(labelText: number, of: number): string {
  return (
    `${labelText} of ${of} items were judged on the label's text alone, because no saved run matches them (a hand-written label, or a run that is not saved here). ` +
    'The production judge sees the whole conversation, with tool results and the date, so for these items calibration measures a judge that saw less.'
  )
}

// ----------------------------------------------------- a rubric as a judge

export interface RubricLabelJudgeOptions {
  rubric: Rubric
  provider: ModelProvider
  effort?: Effort
  timeoutMs?: number
  /** IANA timezone for the conversation date line. Default: the machine's. */
  timeZone?: string
  /**
   * Finds a saved run by its id. A label made from a saved run is then judged
   * on that whole run, as production grading saw it (see labelEvidence).
   * Without it, or when it finds nothing, the judge sees only the label's
   * input and output, and no date: it is never shown a date that is not the
   * conversation's.
   */
  runLookup?: SavedRunLookup
}

/** A saved run's conversation, as the production judge was shown it. */
export interface SavedConversation {
  /** When the run started (ISO time). The date line comes from it. */
  startedAt: string
  turns: Turn[]
}

/** A saved run by its id, or undefined when there is none. */
export type SavedRunLookup = (runId: string) => SavedConversation | undefined

export type LabelEvidence = { kind: 'fullRun'; runId: string; run: SavedConversation } | { kind: 'labelText' }

/**
 * Which evidence the calibration judge is given for a label. The whole saved
 * run when all of these hold, else the label's own text:
 *  - the label was made from a run: it has a `group` (the run id) and its item
 *    id is `<group>:<criterion>`, the id the review queue gives;
 *  - that run is found;
 *  - the run's judged reply (its last assistant reply with text) is the
 *    label's `output`, so the run is the one the label is about.
 */
export function labelEvidence(label: Label, runLookup: SavedRunLookup | undefined): LabelEvidence {
  const runId = label.group
  if (!runLookup || runId === undefined || itemIdOfLabel(label) !== `${runId}:${label.criterion}`) return { kind: 'labelText' }
  const run = runLookup(runId)
  if (!run || judgedResponse(run.turns)?.output.content !== label.output) return { kind: 'labelText' }
  return { kind: 'fullRun', runId, run }
}

const STUB_SCENARIO = ScenarioSchema.parse({ id: 'calibration', version: 1, target: 'calibration', seed_message: 'calibration' })

/**
 * Evaluates a rubric judge against labels, one criterion at a time: a label
 * about one criterion is judged against that criterion alone, with only the
 * examples that illustrate it. That is how the post builds judges, and it keeps
 * a label from costing a judgement of every criterion. Calibration stays
 * binary: the judge here is not offered `not_applicable`.
 *
 * A label made from a saved run is judged on that whole run: the same turns,
 * rendered the same way (tool calls with their results) and with the same date
 * line as in production grading. Other labels are judged on their input and
 * output alone, with no date.
 */
export function createRubricLabelJudge(options: RubricLabelJudgeOptions): LabelJudge {
  const { rubric, provider, effort, timeoutMs, timeZone, runLookup } = options
  return {
    name: `rubric-judge(${rubric.id}@${rubric.version})`,
    anchors: rubric.anchors,
    evidenceOf: label => labelEvidence(label, runLookup).kind,

    async judge(label: Label): Promise<LabelJudgement> {
      const criterion = rubric.criteria.find(c => c.id === label.criterion)
      if (!criterion) {
        throw new Error(`Label "${label.id}" is about the criterion "${label.criterion}", which rubric "${rubric.id}" does not have.`)
      }
      const single: Rubric = {
        ...rubric,
        criteria: [criterion],
        anchors: rubric.anchors.filter(a => a.criterion === undefined || a.criterion === criterion.id),
      }

      const now = new Date().toISOString()
      const evidence = labelEvidence(label, runLookup)
      const startedAt = evidence.kind === 'fullRun' ? evidence.run.startedAt : undefined
      const turns: Turn[] = []
      if (evidence.kind === 'fullRun') turns.push(...evidence.run.turns)
      else {
        if (label.input !== undefined) turns.push({ index: turns.length, role: 'user', content: label.input, at: now })
        turns.push({ index: turns.length, role: 'assistant', content: label.output, at: now })
      }
      const trace: Trace = {
        schemaVersion: 1,
        runId: label.id,
        scenario: { id: 'calibration', version: '1' },
        target: { name: 'calibration', kind: 'label', toolCalls: 'none' },
        turns,
        startedAt: startedAt ?? now,
        endedAt: now,
        usage: ZERO_USAGE,
        metadata: { frameworkVersion: FRAMEWORK_VERSION, models: {} },
      }

      // A labelled item is applicable by definition, so this judge cannot answer not_applicable.
      const result = await createRubricJudge({
        rubric: single,
        provider,
        effort,
        timeoutMs,
        allowNotApplicable: false,
        timeZone,
        showConversationDate: startedAt !== undefined,
      }).grade(trace, STUB_SCENARIO, { runId: label.id })
      if (result.status === 'error' || !result.criteria?.[0]) throw new Error(result.reason)
      const { verdict, critique } = result.criteria[0]
      // Unreachable while the schema forbids it. Kept so a future change cannot slip an n/a into the metrics.
      if (verdict === 'not_applicable') throw new Error(`The judge answered not_applicable for label "${label.id}", but a labelled item is always applicable.`)
      return { verdict, critique, usage: result.usage }
    },
  }
}

// ----------------------------------------------------------------- reporting

const pct = (x: number | null) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`)
const rate = (name: string, r: Metrics['tpr']) =>
  r.rate === null || r.interval === null
    ? `${name}: n/a (no ${name === 'True negative rate' ? 'expert-fail' : 'expert-pass'} labels)`
    : `${name}: ${pct(r.rate)} [${pct(r.interval[0])} to ${pct(r.interval[1])}] (${r.successes} of ${r.n})`

/** One line saying what the judge was shown, for a report or a preview. */
export function evidenceText(e: EvidenceCounts): string {
  return `Evidence: ${e.fullRun} judged on the whole saved run, ${e.labelText} on the label's text alone`
}

/** A plain-text report for a terminal. The disagreements are listed because reading them is the point. */
export function formatReport(report: CalibrationReport): string {
  const { metrics: m } = report
  const lines = [
    `Judge: ${report.judge}`,
    `Split: ${report.split} (${report.selection} labels), ${m.n} measured of ${report.inSplit} in the split`,
    '',
    rate('True negative rate', m.tnr) + '   <- failures the judge caught',
    rate('True positive rate', m.tpr) + '   <- passes the judge confirmed',
    `Accuracy: ${pct(m.accuracy)} (${pct(m.prevalencePass)} of labels are expert-pass)`,
    `Cohen's kappa: ${m.kappa === null ? 'n/a' : m.kappa.toFixed(2)}`,
    m.insufficient ? 'Status: INSUFFICIENT SAMPLE, do not rely on these numbers.' : 'Status: sample size adequate',
  ]
  if (report.evidence) lines.push(evidenceText(report.evidence))
  const rv = report.revisions
  if (rv && rv.revised > 0 && rv.blindMetrics) {
    const b = rv.blindMetrics
    lines.push(
      '',
      `Changed after seeing the judge: ${rv.revised} of these labels (${rv.verdictChanged} changed the verdict).`,
      `On the original, blind labels: accuracy ${pct(b.accuracy)}, true negative rate ${pct(b.tnr.rate)}, true positive rate ${pct(b.tpr.rate)}.`,
    )
  }
  if (report.warnings.length > 0) lines.push('', 'Warnings:', ...report.warnings.map(w => `  - ${w}`))
  if (report.errors.length > 0) lines.push('', 'Could not be judged:', ...report.errors.map(e => `  - ${e.id}: ${e.reason}`))
  if (report.disagreements.length > 0) {
    lines.push('', `Disagreements (${report.disagreements.length}):`)
    for (const d of report.disagreements) {
      lines.push(
        `  ${d.id} [${d.criterion}]: expert ${d.expert}, judge ${d.judge}`,
        `    expert: ${d.expertCritique}`,
        ...(d.judgeCritique ? [`    judge:  ${d.judgeCritique}`] : []),
      )
    }
  }
  return lines.join('\n')
}
