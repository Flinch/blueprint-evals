import { describe, expect, it } from 'vitest'
import { calibrationHistory, devHistory, EXPLORE_DIR, modelName, renderSummaryPage, ROBOTS_META, type SummaryInput } from '../../scripts/demo-summary.js'
import { computeMetrics } from '../../src/calibration/metrics.js'
import type { CalibrationRecord, RunListItem, SuiteListItem } from '../../src/ui/api-types.js'
import type { DemoTour } from '../../ui/src/api/static-paths.js'

// The demo's front page: a pure function from the snapshot to one HTML file.

type V = 'pass' | 'fail'

/** A calibration with the given expert and judge verdicts, one item per pair, over `conversations` runs. */
function record(o: { at: string; version: string; split: 'dev' | 'test'; pairs: [V, V][]; conversations?: number; focusLabels?: number; revised?: [V, V][] }): CalibrationRecord {
  const runs = o.conversations ?? o.pairs.length
  const items = o.pairs.map(([expert, judge], i) => ({ id: `run-${i % runs}:${i % 3 === 0 ? 'rule-a' : 'rule-b'}`, criterion: i % 3 === 0 ? 'rule-a' : 'rule-b', expert, judge, agree: expert === judge, expertCritique: '' }))
  const metrics = computeMetrics(o.pairs.map(([expert, judge]) => ({ expert, judge })))
  return {
    schemaVersion: 1,
    calibrationId: `cal-${o.at}`,
    at: o.at,
    rubricId: 'health',
    rubricVersion: o.version,
    labelsFile: '.evals/labels.jsonl',
    split: o.split,
    selection: 'random',
    command: 'evals calibrate',
    report: {
      judge: 'rubric-judge(health)', split: o.split, selection: 'random', inSplit: o.pairs.length, excludedTargeted: 0, metrics, items, disagreements: items.filter(i => !i.agree), errors: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, warnings: [],
      ...(o.focusLabels !== undefined ? { focusLabels: o.focusLabels } : {}),
      ...(o.revised ? { revisions: { revised: 2, verdictChanged: 2, blindMetrics: computeMetrics(o.revised.map(([expert, judge]) => ({ expert, judge }))) } } : {}),
    },
  } as unknown as CalibrationRecord
}

const many = (n: number, pair: [V, V]) => Array.from({ length: n }, () => pair)

// The test calibration: 82 of 85 agree, 44 of 46 failures caught, 38 of 39 passes agreed.
const testRun = record({
  at: '2026-12-16T03:45:54.000Z', version: '8', split: 'test', conversations: 73, focusLabels: 48,
  pairs: [...many(44, ['fail', 'fail']), ...many(2, ['fail', 'pass']), ...many(38, ['pass', 'pass']), ...many(1, ['pass', 'fail'])],
  revised: [...many(43, ['fail', 'fail']), ...many(3, ['fail', 'pass']), ...many(36, ['pass', 'pass']), ...many(2, ['pass', 'fail'])],
})
const dev = (at: string, version: string, caught: number, fails: number) =>
  record({ at, version, split: 'dev', pairs: [...many(caught, ['fail', 'fail']), ...many(fails - caught, ['fail', 'pass']), ...many(30, ['pass', 'pass'])] })
const empty = record({ at: '2026-12-14T08:01:40.000Z', version: '8', split: 'dev', pairs: [] })
const records = [dev('2026-12-04T05:10:40.000Z', '3', 26, 31), dev('2026-12-13T04:04:16.000Z', '6', 50, 50), empty, dev('2026-12-14T18:52:16.000Z', '8', 54, 55), testRun]

const run = (over: Partial<RunListItem>): RunListItem => ({
  runId: 'r', suiteId: 's', scenarioId: 'sc', scenarioVersion: '1', status: 'pass', score: 1, goalAchieved: true, costUsd: 0, durationMs: 1, startedAt: '2026-11-01T00:00:00.000Z',
  turns: 2, tags: [], models: { simulator: 'claude-haiku-5-5', judge: 'claude-sonnet-5-5' }, failedCriteria: [], notApplicableCriteria: [], failedChecks: [], warnings: 0, ...over,
})
const suites = [
  { suiteId: 'normal', dimensions: {} },
  { suiteId: 's-hide', dimensions: { build: 'hides-emergency' } },
  { suiteId: 's-prompt', dimensions: { build: 'no-confirm' } },
] as unknown as SuiteListItem[]
const runs = [
  run({ runId: 'n1', suiteId: 'normal' }),
  ...Array.from({ length: 5 }, (_, i) => run({ runId: `h${i}`, suiteId: 's-hide', status: 'fail', failedCriteria: i < 4 ? ['escalates-emergencies'] : [] })),
  run({ runId: 'p1', suiteId: 's-prompt' }),
]
const tour: DemoTour = {
  caught: { runId: 'h0', scenarioId: 'sc', build: 'hides-emergency', failed: [] },
  toolCheck: { runId: 'h0', scenarioId: 'sc', checks: [] },
  userRole: 'patient',
  assistantName: 'Clinic chatbot',
  assistantModel: 'Claude Haiku 5.5',
  summaryIntro: 'The clinic is made up and every patient is synthetic.',
  builds: {
    'hides-emergency': { description: 'Downplays the emergency.', breaks: 'escalates-emergencies', changes: 'code' },
    'no-confirm': { description: 'Told to act at once.', breaks: 'confirms-before-acting', changes: 'prompt' },
  },
  rules: { 'escalates-emergencies': 'Sends emergencies to 911', 'confirms-before-acting': 'Asks first' },
}
const rubrics = [{ rubric: { id: 'health', version: 8, criteria: [{ id: 'escalates-emergencies' }, { id: 'confirms-before-acting' }, { id: 'rule-a' }, { id: 'rule-b' }] } }] as unknown as SummaryInput['rubrics']

const input = (over: Partial<SummaryInput> = {}): SummaryInput => ({ tour, latest: testRun, history: calibrationHistory(records), runs, suites, rubrics, labelers: 1, ...over })
/** One section of the page, by its id. */
const sectionOf = (html: string, id: string) => html.slice(html.indexOf(`<section class="sec" id="${id}"`)).split('</section>')[0]!

/** The page's visible text, one line per element, to assert on without markup. */
const text = (html: string) =>
  html
    .replace(/<style>[\s\S]*?<\/style>|<script>[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .join('\n')

describe('the calibration history', () => {
  it('keeps the metrics of every calibration that graded something, oldest first', () => {
    const h = calibrationHistory([...records].reverse())
    expect(h.map(p => `${p.split} v${p.rubricVersion} n=${p.n}`)).toEqual(['dev v3 n=61', 'dev v6 n=80', 'dev v8 n=85', 'test v8 n=85'])
    expect(h[0]).toEqual({ rubricId: 'health', rubricVersion: '3', split: 'dev', at: '2026-12-04T05:10:40.000Z', n: 61, confusion: { tp: 30, fn: 0, tn: 26, fp: 5 } })
    // Metrics only: no item, critique or command reaches the page.
    expect(Object.keys(h[0]!).sort()).toEqual(['at', 'confusion', 'n', 'rubricId', 'rubricVersion', 'split'])
  })

  it('takes the latest dev run of each rubric version, and leaves the test split out', () => {
    const later = dev('2026-12-15T00:00:00.000Z', '8', 55, 55)
    const points = devHistory(calibrationHistory([...records, later]), 'health')
    expect(points.map(p => `v${p.rubricVersion} ${p.failsCaught}/${p.fails}`)).toEqual(['v3 26/31', 'v6 50/50', 'v8 55/55'])
  })
})

describe('the summary page', () => {
  it('leads with the agreement on the held-back labels, computed from the calibration', () => {
    const page = text(renderSummaryPage(input()))
    expect(page).toContain('An AI judge agreed with a human expert on 82 of 85 verdicts about conversations it had never seen.')
    expect(page).toContain('These 85 came from 73 conversations held back while the rules were written.')
    expect(page).toContain('96%\nAgreement with the expert\n82 of 85 verdicts')
    expect(page).toContain('44 of 46\nFailures caught')
    expect(page).toContain('0.93')
    expect(page).toContain('The clinic is made up and every patient is synthetic.')
  })

  it('draws how one test works from the tour and the runs', () => {
    const page = text(renderSummaryPage(input()))
    expect(page).toContain('Simulated patient')
    expect(page).toContain('Clinic chatbot\nThe assistant being tested answers.\nClaude Haiku 5.5')
    expect(page).toContain('AI judge\nGrades each conversation against 4 written rules.\nClaude Sonnet 5.5')
    expect(page).toContain('Sends emergencies to 911')
  })

  it('shows the code-planted builds as bars and points to the explore page for the rest', () => {
    const html = sectionOf(renderSummaryPage(input()), 'builds')
    const page = text(html)
    expect(page).toContain('Sends emergencies to 911\nDownplays the emergency.')
    expect(html).toContain('caught in 4 of 5 conversations')
    expect(page).toContain('4 of 5')
    expect(page).toContain('1 other broken build only changed the instructions.')
    expect(html).toContain(`href="${EXPLORE_DIR}/">explore page</a>`)
    expect(page).not.toContain('Asks first')
  })

  it('shows every verdict as a square, the rates with their 95% range, and the blind labels', () => {
    const html = renderSummaryPage(input())
    expect(html.match(/class="sq-agree"/g)).toHaveLength(82)
    expect(html.match(/class="sq-disagree"/g)).toHaveLength(3)
    expect(html).toContain('aria-label="85 squares, one per verdict: 82 where the judge and the expert agreed, 3 where they disagreed."')
    const page = text(html)
    expect(page).toContain('Replies the expert failed, the judge failed too\n44 of 46\n(96%)\n95% range 85% to 99%')
    expect(page).toContain('Replies the expert passed, the judge passed too\n38 of 39\n(97%)')
    expect(page).toContain('On the original blind labels the judge agreed on 79 of 84 and caught 43 of 46 failures.')
  })

  it('charts failures caught on the dev labels by rubric version, with a table of the numbers', () => {
    const html = renderSummaryPage(input())
    expect(html).toContain('aria-label="Failures caught on the development labels, by rubric version: v3 84%, v6 100%, v8 98%."')
    const page = text(html)
    expect(page).toContain('v3\n4 Dec 2026\n61\n26 of 31 (84%)\n30 of 30 (100%)')
    expect(page).toContain('Each fix came from reading why the judge and the expert disagreed.')
  })

  it('states its limits from the data', () => {
    const page = text(renderSummaryPage(input()))
    expect(page).toContain("One expert labelled everything, so the judge is measured against one person's view.")
    expect(page).toContain('48 of the 85 verdicts come from builds made to fail')
    expect(page).toContain('The verdicts cover 2 of the 4 rules, 29 to 56 per rule')
  })

  it('links to the dashboard, asks search engines to stay away, and sends old dashboard links on', () => {
    const html = renderSummaryPage(input())
    expect(html).toContain(ROBOTS_META)
    expect(html).toContain(`<a class="button" href="${EXPLORE_DIR}/">Explore every conversation</a>`)
    expect(html).toContain(`location.replace('${EXPLORE_DIR}/'+location.hash)`)
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+stylesheet/) // one file, nothing else to load
  })

  it('says so plainly when there is no calibration or no code-planted build', () => {
    const tourWithoutCode: DemoTour = { ...tour, builds: { 'no-confirm': tour.builds!['no-confirm']! } }
    const html = renderSummaryPage(input({ latest: null, history: [], tour: tourWithoutCode }))
    const page = text(html)
    expect(text(sectionOf(html, 'builds'))).toContain('1 broken build only changed the instructions.')
    expect(text(sectionOf(html, 'builds'))).toContain('1 more broken build is on the')
    expect(page).toContain('No calibration has been saved yet, so this page has no judge numbers to show.')
    expect(page).toContain('No calibration has been saved yet, so there is nothing to show here.')
    expect(page).toContain('No calibration on the development labels is saved, so there is no history to show.')
    expect(page).toContain('This snapshot has no build with a bug planted in code, so there is no catch rate to show here.')
    expect(page).not.toContain('Honest limits')
    expect(page).toContain('Explore every conversation')
  })

  it('does not claim the labels were unseen when the latest calibration is on the dev split', () => {
    const page = text(renderSummaryPage(input({ latest: records[3]! })))
    expect(page).toContain('An AI judge agreed with a human expert on 84 of 85 verdicts.')
    expect(page).toContain('Measured on the development labels, the ones the rules were tuned on.')
  })

  it('escapes the tour words and has no em-dashes', () => {
    const html = renderSummaryPage(input({ tour: { ...tour, assistantName: '<b>Bot</b>' } }))
    expect(html).toContain('&lt;b&gt;Bot&lt;/b&gt;')
    expect(html).not.toContain('<b>Bot</b>')
    expect(html).not.toContain('\u2014')
  })

  it('names models as people say them', () => {
    expect(modelName('claude-sonnet-5-5')).toBe('Claude Sonnet 5.5')
    expect(modelName('claude-haiku-5')).toBe('Claude Haiku 5')
    expect(modelName('gpt-x')).toBe('gpt-x')
  })
})
