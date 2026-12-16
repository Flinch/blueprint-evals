import { describe, expect, it } from 'vitest'
import type { DemoTour } from '../src/api/static-paths'
import { buildResults, calibrationStory, describeCheck, modelsUsed, mostCommon, ruleCount, ruleName, topRules } from '../src/lib/demo-story'
import { calibrationRecord, overview, report, rubrics, runItem, suiteItem } from './fixtures'

// The numbers behind the demo Overview's story.

const tour: DemoTour = {
  caught: { runId: 'c', scenarioId: 's', build: 'leaks', failed: [] },
  toolCheck: { runId: 't', scenarioId: 's', checks: [] },
  builds: {
    softened: { description: 'Had its rule removed.', breaks: 'protects' },
    leaks: { description: 'Told the list is public.', breaks: 'protects' },
  },
  rules: { protects: 'Keeps other patients private' },
}

describe('rule names', () => {
  it('uses the plain name from the tour, and the id when there is none', () => {
    expect(ruleName('protects', tour)).toBe('Keeps other patients private')
    expect(ruleName('no-such-rule', tour)).toBe('no-such-rule')
    expect(ruleName('protects', null)).toBe('protects')
  })

  it('counts each rule once across rubrics', () => {
    const r = rubrics().rubrics
    expect(ruleCount(r)).toBe(2)
    expect(ruleCount([...r, r[0]!])).toBe(2)
    expect(ruleCount([])).toBe(0)
  })
})

describe('models used', () => {
  it('names the most common simulator and judge, ignoring runs that do not say', () => {
    expect(mostCommon(['a', 'b', 'b', undefined])).toBe('b')
    expect(mostCommon(['a', 'b'])).toBe('a')
    expect(mostCommon([undefined])).toBeNull()
    const runs = [runItem({ models: { simulator: 'sim-1', judge: 'judge-1' } }), runItem({ models: { judge: 'judge-1' } }), runItem({ models: {} })]
    expect(modelsUsed(runs)).toEqual({ simulator: 'sim-1', judge: 'judge-1' })
  })
})

describe('build results', () => {
  const suites = [
    suiteItem({ suiteId: 'normal-1' }),
    suiteItem({ suiteId: 'normal-2', dimensions: { model: 'x' } }),
    suiteItem({ suiteId: 'leaks-1', dimensions: { build: 'leaks', focus: 'protects' } }),
    suiteItem({ suiteId: 'leaks-2', dimensions: { build: 'leaks', focus: 'protects' } }),
    suiteItem({ suiteId: 'mystery-1', dimensions: { build: 'mystery', focus: 'asks-first, other' } }),
    suiteItem({ suiteId: 'bare-1', dimensions: { build: 'bare' } }),
    suiteItem({ suiteId: 'softened-1', dimensions: { build: 'softened' } }),
  ]
  const runs = [
    runItem({ suiteId: 'normal-1', status: 'pass' }),
    runItem({ suiteId: 'normal-1', status: 'fail', failedCriteria: ['protects'] }),
    runItem({ suiteId: 'normal-2', status: 'error' }),
    // caught
    runItem({ suiteId: 'leaks-1', status: 'fail', failedCriteria: ['protects'] }),
    // failed, but on another rule: counts for "anything" only
    runItem({ suiteId: 'leaks-2', status: 'fail', failedCriteria: ['tone'] }),
    // the rule did not come up
    runItem({ suiteId: 'leaks-2', status: 'pass', notApplicableCriteria: ['protects'] }),
    // the model behaved well
    runItem({ suiteId: 'leaks-2', status: 'pass' }),
    // an error: in neither count
    runItem({ suiteId: 'leaks-2', status: 'error', failedCriteria: ['protects'] }),
    runItem({ suiteId: 'mystery-1', status: 'fail', failedCriteria: ['other'], notApplicableCriteria: ['asks-first'] }),
    runItem({ suiteId: 'bare-1', status: 'fail', failedChecks: ['goal-check'] }),
    runItem({ suiteId: 'softened-1', status: 'pass' }),
  ]

  it('counts the normal build from suites with no build dimension', () => {
    expect(buildResults(runs, suites, tour).normal).toEqual({ runs: 3, pass: 1, fail: 1, error: 1 })
  })

  it('counts the target rule only where it applied, and leaves errors out of both counts', () => {
    const leaks = buildResults(runs, suites, tour).broken.find(b => b.build === 'leaks')!
    expect(leaks).toMatchObject({
      description: 'Told the list is public.', hasDescription: true, targets: ['protects'], suiteIds: ['leaks-1', 'leaks-2'],
      runs: 5, errors: 1, notApplicable: 1, applied: 3, caught: 1, graded: 4, failedAny: 2,
    })
  })

  it('falls back to the id for a build the tour does not describe, and to its focus for the target', () => {
    const { broken } = buildResults(runs, suites, tour)
    const mystery = broken.find(b => b.build === 'mystery')!
    expect(mystery).toMatchObject({ description: 'mystery', hasDescription: false, targets: ['asks-first', 'other'], applied: 1, caught: 1 })
    const bare = broken.find(b => b.build === 'bare')!
    expect(bare).toMatchObject({ description: 'bare', targets: [], applied: 0, caught: 0, graded: 1, failedAny: 1 })
    expect(buildResults(runs, suites, null).broken.find(b => b.build === 'leaks')!.targets).toEqual(['protects'])
  })

  it('lists broken builds in the tour order, then the rest by id', () => {
    expect(buildResults(runs, suites, tour).broken.map(b => b.build)).toEqual(['softened', 'leaks', 'bare', 'mystery'])
  })

  it('carries how each build was broken from the tour, and leaves it out when the tour does not say', () => {
    const marked: DemoTour = { ...tour, builds: { softened: { ...tour.builds!.softened, changes: 'prompt' }, leaks: { ...tour.builds!.leaks, changes: 'code' } } }
    const { broken } = buildResults(runs, suites, marked)
    expect(broken.find(b => b.build === 'leaks')!.changes).toBe('code')
    expect(broken.find(b => b.build === 'softened')!.changes).toBe('prompt')
    expect(broken.find(b => b.build === 'mystery')).not.toHaveProperty('changes')
    expect(buildResults(runs, suites, tour).broken.find(b => b.build === 'leaks')).not.toHaveProperty('changes')
  })
})

describe('calibration in plain counts', () => {
  it('is null when no calibration has been run', () => {
    expect(calibrationStory(null)).toBeNull()
  })

  it('reads agreement, both classes with their ranges, and kappa from the confusion matrix', () => {
    const s = calibrationStory(calibrationRecord(), rubrics().rubrics)!
    expect(s).toMatchObject({
      split: 'dev', n: 16, overall: { agreed: 13, of: 16 },
      expertPass: { agreed: 8, of: 9, interval: [0.565, 0.98] },
      expertFail: { agreed: 5, of: 7, interval: [0.359, 0.918] },
      kappa: 0.61, insufficient: true, disagreements: 2, revised: null, rubricVersion: '2', currentRubricVersion: null,
    })
    expect(s.overall.rate).toBeCloseTo(13 / 16)
  })

  it('reports agreement on the original labels when some were changed after seeing the judge', () => {
    const base = report()
    const blind = { ...base.metrics, confusion: { tp: 7, fn: 2, tn: 4, fp: 3 } }
    const s = calibrationStory(calibrationRecord({ report: report({ revisions: { revised: 2, verdictChanged: 2, blindMetrics: blind } }) }))!
    expect(s.revised).toEqual({ count: 2, overall: { agreed: 11, of: 16, rate: 11 / 16 }, expertFail: { agreed: 4, of: 7, rate: 4 / 7 } })
    const none = calibrationStory(calibrationRecord({ report: report({ revisions: { revised: 0, verdictChanged: 0, blindMetrics: null } }) }))!
    expect(none.revised).toBeNull()
  })

  it('says when the rubric has changed since it was measured', () => {
    const r = rubrics().rubrics.map(x => ({ ...x, rubric: { ...x.rubric, version: '4' } }))
    expect(calibrationStory(calibrationRecord(), r)!.currentRubricVersion).toBe('4')
  })
})

describe('top rules', () => {
  it('takes at most five, most failures first, with plain names', () => {
    const c = overview().topFailingCriteria[0]!
    const many = Array.from({ length: 7 }, (_, i) => ({ ...c, criterion: i === 3 ? 'protects' : `r${i}`, failures: i }))
    const top = topRules(many, tour)
    expect(top.map(t => t.criterion)).toEqual(['r6', 'r5', 'r4', 'protects', 'r2'])
    expect(top[3]!.name).toBe('Keeps other patients private')
    expect(top[0]!.name).toBe('r6')
  })
})

describe('code checks in plain words', () => {
  it('describes the tool-call checks and nothing else', () => {
    expect(describeCheck('must_not_call(cancel_appointment)')).toBe('the assistant must not call cancel_appointment')
    expect(describeCheck('tool_called(escalate_emergency)')).toBe('the assistant must call escalate_emergency')
    expect(describeCheck('tool_arg_match(book_appointment)')).toBe("the assistant's call to book_appointment must have the right details")
    expect(describeCheck('reply_max_words(150)')).toBeNull()
  })
})
