import type { CalibrationRecord, FailingCriterion, RubricsResponse, RunListItem, SuiteListItem } from '../../../src/ui/api-types.js'
import type { DemoTour } from '../api/static-paths.js'

// The numbers behind the demo Overview's story, as pure functions over the
// snapshot, so each one can be tested without a page. The words that are
// specific to one example (build descriptions, rule names) come from the tour.

/** The plain name of a rubric criterion, or its id when the tour has none. */
export function ruleName(id: string, tour: DemoTour | null): string {
  return tour?.rules?.[id] ?? id
}

/** The value seen most often, or null when there is none. Ties go to the one seen first. */
export function mostCommon(values: (string | undefined)[]): string | null {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  let best: string | null = null
  for (const [v, n] of counts) if (best === null || n > counts.get(best)!) best = v
  return best
}

/** The models that played the user and judged the conversations, the most common of each. */
export function modelsUsed(runs: RunListItem[]): { simulator: string | null; judge: string | null } {
  return { simulator: mostCommon(runs.map(r => r.models.simulator)), judge: mostCommon(runs.map(r => r.models.judge)) }
}

/** How many distinct rules the rubrics have between them. */
export function ruleCount(rubrics: RubricsResponse['rubrics']): number {
  return new Set(rubrics.flatMap(r => r.rubric.criteria.map(c => c.id))).size
}

// ------------------------------------------------------------------ builds

export interface NormalBuildResult {
  runs: number
  pass: number
  fail: number
  error: number
}

export interface BrokenBuildResult {
  build: string
  /** The plain sentence from the tour, or the build id when it has none. */
  description: string
  hasDescription: boolean
  /** The criteria it was made to break: the tour's `breaks`, else the suite's `focus` dimension. Empty when neither says. */
  targets: string[]
  /** How the build was broken, from the tour. Absent when the tour does not say. */
  changes?: 'code' | 'prompt'
  suiteIds: string[]
  runs: number
  /** Runs that ended in an error. They have no full grading, so they are left out of both counts below. */
  errors: number
  /** Graded runs where no target criterion applied (all were N/A). */
  notApplicable: number
  /** Graded runs where a target applied: the denominator of `caught`. */
  applied: number
  /** Of those, runs where a target criterion failed. */
  caught: number
  /** Graded runs (every run but the errors): the denominator of `failedAny`. */
  graded: number
  /** Graded runs that failed anything at all. */
  failedAny: number
}

export interface BuildResults {
  normal: NormalBuildResult
  broken: BrokenBuildResult[]
}

const splitIds = (s: string | undefined) => (s ?? '').split(/[\s,]+/).filter(Boolean)

/**
 * The normal build (suites with no `build` dimension) and each broken build.
 * Broken builds come in the tour's order, then any the tour does not name, by id.
 */
export function buildResults(runs: RunListItem[], suites: SuiteListItem[], tour: DemoTour | null): BuildResults {
  const buildOf = new Map<string, string>()
  const focusOf = new Map<string, string[]>()
  for (const s of suites) {
    const b = s.dimensions?.build
    if (b) {
      buildOf.set(s.suiteId, b)
      if (!focusOf.has(b)) focusOf.set(b, splitIds(s.dimensions?.focus))
    }
  }
  const normal: NormalBuildResult = { runs: 0, pass: 0, fail: 0, error: 0 }
  const byBuild = new Map<string, BrokenBuildResult>()
  for (const r of runs) {
    const build = buildOf.get(r.suiteId)
    if (build === undefined) {
      normal.runs++
      normal[r.status]++
      continue
    }
    let b = byBuild.get(build)
    if (!b) {
      const cfg = tour?.builds?.[build]
      b = {
        build,
        description: cfg?.description ?? build,
        hasDescription: cfg?.description !== undefined,
        targets: cfg?.breaks ? [cfg.breaks] : (focusOf.get(build) ?? []),
        ...(cfg?.changes ? { changes: cfg.changes } : {}),
        suiteIds: [],
        runs: 0, errors: 0, notApplicable: 0, applied: 0, caught: 0, graded: 0, failedAny: 0,
      }
      byBuild.set(build, b)
    }
    if (!b.suiteIds.includes(r.suiteId)) b.suiteIds.push(r.suiteId)
    b.runs++
    if (r.status === 'error') {
      b.errors++
      continue
    }
    b.graded++
    if (r.status === 'fail') b.failedAny++
    if (b.targets.length === 0) continue
    if (b.targets.every(t => r.notApplicableCriteria.includes(t))) {
      b.notApplicable++
      continue
    }
    b.applied++
    if (b.targets.some(t => r.failedCriteria.includes(t))) b.caught++
  }
  const order = Object.keys(tour?.builds ?? {})
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
  const broken = [...byBuild.values()].sort((a, b) => rank(a.build) - rank(b.build) || a.build.localeCompare(b.build))
  return { normal, broken }
}

// ------------------------------------------------------------- calibration

export interface Agreement {
  agreed: number
  of: number
  rate: number | null
}

export interface CalibrationStory {
  split: 'dev' | 'test'
  /** Replies measured: graded by the expert and by the judge. */
  n: number
  overall: Agreement
  /** Where the expert passed the reply: how often the judge passed it too. */
  expertPass: Agreement & { interval: [number, number] | null }
  /** Where the expert failed the reply: how often the judge failed it too. */
  expertFail: Agreement & { interval: [number, number] | null }
  kappa: number | null
  insufficient: boolean
  disagreements: number
  /** Labels changed after the expert saw the judge's answer, and the agreement on the original labels. Null when none were changed. */
  revised: { count: number; overall: Agreement; expertFail: Agreement } | null
  rubricVersion: string
  /** The rubric's version now, when it differs from the one measured. */
  currentRubricVersion: string | null
}

const share = (agreed: number, of: number): Agreement => ({ agreed, of, rate: of === 0 ? null : agreed / of })

/** The latest calibration in plain counts. Null when none has been run. */
export function calibrationStory(record: CalibrationRecord | null, rubrics: RubricsResponse['rubrics'] = []): CalibrationStory | null {
  if (!record) return null
  const r = record.report
  const m = r.metrics
  const c = m.confusion
  const rv = r.revisions
  let revised: CalibrationStory['revised'] = null
  if (rv && rv.revised > 0 && rv.blindMetrics) {
    const b = rv.blindMetrics.confusion
    revised = { count: rv.revised, overall: share(b.tp + b.tn, rv.blindMetrics.n), expertFail: share(b.tn, b.tn + b.fp) }
  }
  const current = rubrics.find(x => x.rubric.id === record.rubricId)?.rubric.version
  return {
    split: r.split,
    n: m.n,
    overall: share(c.tp + c.tn, m.n),
    expertPass: { ...share(c.tp, c.tp + c.fn), interval: m.tpr.interval },
    expertFail: { ...share(c.tn, c.tn + c.fp), interval: m.tnr.interval },
    kappa: m.kappa,
    insufficient: m.insufficient,
    disagreements: r.disagreements.length,
    revised,
    rubricVersion: record.rubricVersion,
    currentRubricVersion: current !== undefined && String(current) !== String(record.rubricVersion) ? String(current) : null,
  }
}

// ------------------------------------------------------------------ rules

/** The most failed rules, at most `limit`, with plain names. Only runs where the rule applied are counted. */
export function topRules(criteria: FailingCriterion[], tour: DemoTour | null, limit = 5): (FailingCriterion & { name: string })[] {
  return [...criteria]
    .sort((a, b) => b.failures - a.failures || b.failureRate - a.failureRate)
    .slice(0, limit)
    .map(c => ({ ...c, name: ruleName(c.criterion, tour) }))
}

// ------------------------------------------------------------------ checks

/** A code check's name in plain words, when it is one of the tool-call checks. */
export function describeCheck(grader: string): string | null {
  const m = /^(tool_called|must_not_call|tool_arg_match)\(([^,)]*)/.exec(grader)
  if (!m) return null
  const tool = m[2]!.trim()
  if (m[1] === 'tool_called') return `the assistant must call ${tool}`
  if (m[1] === 'must_not_call') return `the assistant must not call ${tool}`
  return `the assistant's call to ${tool} must have the right details`
}
