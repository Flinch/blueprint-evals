import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  anonymizeLabelers, anonymizeLabelersText, buildTour, createSanitizer, DEMO_LABELER, exportStaticDemo, labelerNames, findingsVariants, LeakError, readTourConfig, sanitizeValue, scanForLeaks, secretEnvValues, TourError,
  type ExportOptions,
} from '../../scripts/export-static-demo.js'
import { EXPLORE_DIR, ROBOTS_META } from '../../scripts/demo-summary.js'
import { seedDemo } from '../../scripts/seed-demo.js'
import { saveCalibration, storePaths } from '../../src/index.js'
import type { FindingsResponse, LabelsResponse, RubricsResponse, RunListItem } from '../../src/ui/api-types.js'
import type { DemoTour } from '../../ui/src/api/static-paths.js'
import { tempDir } from './harness.js'

// The static demo export: what it rewrites, what stops it, and a real export
// over the synthetic seed-demo workdir.

describe('the sanitizer', () => {
  const clean = createSanitizer({ repoRoot: '/Users/pat/code/evals', workdir: '/Users/pat/code/evals', home: '/Users/pat' })

  it('makes paths in the repository repo-relative, and the repository itself "."', () => {
    expect(clean('/Users/pat/code/evals/examples/health-bot/scenarios')).toBe('examples/health-bot/scenarios')
    expect(clean('/Users/pat/code/evals')).toBe('.')
    expect(clean('Cannot read /Users/pat/code/evals/.evals/labels.jsonl: gone')).toBe('Cannot read .evals/labels.jsonl: gone')
    expect(clean('--config /Users/pat/code/evals/x.yaml --out /Users/pat/code/evals/dist')).toBe('--config x.yaml --out dist')
  })

  it('turns the rest of the home directory into ~ and matches a root only as a whole path', () => {
    expect(clean('/Users/pat/Downloads/a.yaml')).toBe('~/Downloads/a.yaml')
    expect(clean('/Users/pat')).toBe('~')
    expect(clean('/Users/patrick/x')).toBe('/Users/patrick/x') // not this home: the scan catches it
    expect(clean('/Users/pat/code/evals-old/x')).toBe('~/code/evals-old/x')
  })

  it('makes a workdir outside the repository workdir-relative', () => {
    const c = createSanitizer({ repoRoot: '/Users/pat/code/evals', workdir: '/tmp/wd', home: '/Users/pat' })
    expect(c('/tmp/wd/.evals/runs/a.json')).toBe('.evals/runs/a.json')
    expect(c('/tmp/wd')).toBe('.')
  })

  it('cleans every string in a JSON value, keys included, and leaves other values alone', () => {
    const v = sanitizeValue({ file: '/Users/pat/code/evals/a', n: 3, ok: true, none: null, list: ['/Users/pat/b'], nested: { '/Users/pat/code/evals/k': 1 } }, clean)
    expect(v).toEqual({ file: 'a', n: 3, ok: true, none: null, list: ['~/b'], nested: { k: 1 } })
  })
})

describe('the leak scan', () => {
  const opts = { home: '/Users/pat', paths: ['/srv/repo'], secrets: [{ name: 'MY_API_KEY', value: 'super-secret-value-123' }] }

  it('passes clean files', () => {
    expect(scanForLeaks([{ name: 'a.json', text: '{"file":"examples/x.yaml","at":"2026-11-27"}' }], opts)).toEqual([])
  })

  it('names every problem, and never prints a secret value', () => {
    const problems = scanForLeaks(
      [
        { name: 'a.json', text: '/Users/someone/x' },
        { name: 'b.json', text: 'see /srv/repo/file' },
        { name: 'c.js', text: 'key sk-ant-api03-abc' },
        { name: 'd.md', text: 'write to pat@example.com' },
        { name: 'e.json', text: 'token=super-secret-value-123' },
      ],
      opts,
    )
    expect(problems).toEqual([
      'a.json: has a /Users/ path',
      'b.json: has the local path /srv/repo',
      'c.js: has text that looks like an Anthropic API key (sk-ant)',
      'd.md: has an email address (pat@example.com)',
      'e.json: has the value of $MY_API_KEY',
    ])
    expect(new LeakError(problems).message).not.toContain('super-secret-value-123')
  })

  it('looks for the values of variables named like secrets, long enough to mean something', () => {
    const found = secretEnvValues({ ANTHROPIC_API_KEY: 'sk-ant-xxxxxxxxxx', GITHUB_TOKEN: 'ghp_abcdefgh', MY_SECRET: 'short', DEBUG_KEYS: '1', PATH: '/usr/bin:/bin' })
    expect(found.map(s => s.name).sort()).toEqual(['ANTHROPIC_API_KEY', 'GITHUB_TOKEN'])
  })
})

describe('labeler names', () => {
  it('shows every label author as Expert, in the fields, the labelers list and the findings Markdown', () => {
    const raw = { labels: [{ id: 'a', labeler: 'Ada' }, { id: 'b', labeler: 'Bo', nested: { labeler: 'Cy' } }], labelers: ['Ada', 'Bo'], critique: 'labeler stays a word' }
    expect([...labelerNames(raw)].sort()).toEqual(['Ada', 'Bo', 'Cy'])
    expect(anonymizeLabelers(raw)).toEqual({ labels: [{ id: 'a', labeler: DEMO_LABELER }, { id: 'b', labeler: DEMO_LABELER, nested: { labeler: DEMO_LABELER } }], labelers: [DEMO_LABELER], critique: 'labeler stays a word' })
    expect(anonymizeLabelers({ labelers: [] })).toEqual({ labelers: [] })
    expect(anonymizeLabelersText('Item `x`. Labelled by Ada on 2026-12-01 10:00 UTC.', ['Ada'])).toBe('Item `x`. Labelled by Expert on 2026-12-01 10:00 UTC.')
  })

  it('stops the export when a labeler name is still in the text, as a whole word', () => {
    const scan = (text: string) => scanForLeaks([{ name: 'f.json', text }], { home: '/nonexistent-home', paths: [], secrets: [], names: ['Ada', DEMO_LABELER] })
    expect(scan('Ada wrote this')).toEqual(['f.json: has the labeler name "Ada"'])
    expect(scan('Adams and Canada, by Expert')).toEqual([])
  })
})

describe('the tour', () => {
  const run = (over: Partial<RunListItem>): RunListItem => ({
    runId: 'r', suiteId: 's', scenarioId: 'sc', scenarioVersion: '1', status: 'pass', score: 1, goalAchieved: true, costUsd: 0, durationMs: 1, startedAt: '2026-11-01T00:00:00.000Z',
    turns: 2, tags: [], models: {}, failedCriteria: [], notApplicableCriteria: [], failedChecks: [], warnings: 0, ...over,
  })
  const runs = [
    run({ runId: 'caught', suiteId: 'broken', status: 'fail', failedCriteria: ['protects-other-patients'], failedChecks: ['goal-check'] }),
    run({ runId: 'tool', status: 'fail', failedChecks: ['must_not_call(cancel_appointment)', 'reply_max_words(150)'] }),
    run({ runId: 'words', status: 'fail', failedChecks: ['reply_max_words(150)'] }),
    run({ runId: 'ok' }),
  ]
  const suites = [{ suiteId: 'broken', dimensions: { build: 'leaks-schedule', focus: 'protects-other-patients' } }] as never
  const rubrics = [{ rubric: { id: 'health', criteria: [{ id: 'protects-other-patients' }, { id: 'confirms-before-acting' }] } }] as never

  it('fills in what the panel says from the saved runs', () => {
    expect(buildTour({ caughtRunId: 'caught', toolCheckRunId: 'tool' }, runs, suites, rubrics)).toEqual({
      caught: { runId: 'caught', scenarioId: 'sc', build: 'leaks-schedule', failed: ['protects-other-patients', 'goal-check'] },
      toolCheck: { runId: 'tool', scenarioId: 'sc', checks: ['must_not_call(cancel_appointment)'] },
    } satisfies DemoTour)
  })

  it('refuses a run that is not in the snapshot, did not fail, or failed no tool check', () => {
    expect(() => buildTour({ caughtRunId: 'gone', toolCheckRunId: 'tool' }, runs, suites, rubrics)).toThrow(/caughtRunId "gone" is not a run in this snapshot/)
    expect(() => buildTour({ caughtRunId: 'ok', toolCheckRunId: 'tool' }, runs, suites, rubrics)).toThrow(/did not fail/)
    expect(() => buildTour({ caughtRunId: 'caught', toolCheckRunId: 'words' }, runs, suites, rubrics)).toThrow(/no failed tool-call check/)
    expect(() => buildTour({ caughtRunId: 'caught', toolCheckRunId: 'gone' }, runs, suites, rubrics)).toThrow(TourError)
  })

  it('passes the story words through, and keeps a build the snapshot does not have', () => {
    const cfg = {
      caughtRunId: 'caught', toolCheckRunId: 'tool', intro: ['One.', 'Two.'], userRole: 'patient', exampleScenario: 'a patient who cancels', exampleCheck: 'did it cancel?',
      assistantName: 'Clinic chatbot', assistantModel: 'Claude Haiku 5.5', summaryIntro: 'The clinic is made up.',
      builds: { 'leaks-schedule': { description: 'Told the list is public.', breaks: 'protects-other-patients' }, 'not-run-yet': { description: 'Later.' } },
      rules: { 'protects-other-patients': 'Keeps other patients private', 'no-such-rule': 'Falls back on the page' },
    }
    const tour = buildTour(cfg, runs, suites, rubrics)
    expect(tour).toMatchObject({ intro: cfg.intro, userRole: 'patient', exampleScenario: cfg.exampleScenario, exampleCheck: cfg.exampleCheck, builds: cfg.builds, rules: cfg.rules, assistantName: cfg.assistantName, assistantModel: cfg.assistantModel, summaryIntro: cfg.summaryIntro })
  })

  it('refuses a build that should break a criterion no rubric has, and names the ones it has', () => {
    const cfg = { caughtRunId: 'caught', toolCheckRunId: 'tool', builds: { 'leaks-schedule': { breaks: 'protects-patients' } } }
    expect(() => buildTour(cfg, runs, suites, rubrics)).toThrow(/builds\.leaks-schedule\.breaks is "protects-patients", which is not a criterion in any rubric\. Use one of: confirms-before-acting, protects-other-patients/)
  })

  it('reads the committed tour file and refuses one without both ids', () => {
    const committed = readTourConfig(join(import.meta.dirname, '..', '..', 'scripts', 'demo-tour.json'))
    expect(committed.caughtRunId).not.toBe('')
    expect(committed.toolCheckRunId).not.toBe('')
    expect(Object.keys(committed.builds ?? {}).length).toBeGreaterThan(0)
    for (const b of Object.values(committed.builds ?? {})) expect(b.description && b.breaks).toBeTruthy()
    for (const b of Object.values(committed.builds ?? {})) expect(['code', 'prompt']).toContain(b.changes)
    expect(committed.intro?.length).toBeGreaterThan(0)
    const bad = join(tempDir('evals-tour-'), 'tour.json')
    writeFileSync(bad, '{"caughtRunId":"x"}')
    expect(() => readTourConfig(bad)).toThrow(/"caughtRunId" and "toolCheckRunId"/)
    writeFileSync(bad, 'not json')
    expect(() => readTourConfig(bad)).toThrow(/Cannot read the demo tour file/)
  })

  it('says which field of the story words is wrong', () => {
    const bad = join(tempDir('evals-tour-'), 'tour.json')
    const write = (extra: object) => writeFileSync(bad, JSON.stringify({ caughtRunId: 'a', toolCheckRunId: 'b', ...extra }))
    write({ intro: 'one paragraph' })
    expect(() => readTourConfig(bad)).toThrow(/"intro" must be a list of paragraphs/)
    write({ userRole: '' })
    expect(() => readTourConfig(bad)).toThrow(/"userRole" must be a non-empty string/)
    write({ builds: [] })
    expect(() => readTourConfig(bad)).toThrow(/"builds" must be an object keyed by build id/)
    write({ builds: { 'no-confirm': 'Told to act at once.' } })
    expect(() => readTourConfig(bad)).toThrow(/"builds\.no-confirm" must be an object with "description" and "breaks"/)
    write({ builds: { 'no-confirm': { description: 'x', break: 'confirms-before-acting' } } })
    expect(() => readTourConfig(bad)).toThrow(/it also has "break"/)
    write({ builds: { 'no-confirm': { description: 'x', breaks: 3 } } })
    expect(() => readTourConfig(bad)).toThrow(/"builds\.no-confirm\.breaks" must be a criterion id/)
    write({ builds: { 'no-confirm': { description: 'x', changes: 'config' } } })
    expect(() => readTourConfig(bad)).toThrow(/"builds\.no-confirm\.changes" must be "code" or "prompt"/)
    write({ builds: { 'no-confirm': { description: 'x', changes: 'code' } } })
    expect(readTourConfig(bad).builds).toEqual({ 'no-confirm': { description: 'x', changes: 'code' } })
    write({ assistantName: '' })
    expect(() => readTourConfig(bad)).toThrow(/"assistantName" must be a non-empty string/)
    write({ summaryIntro: ['two', 'lines'] })
    expect(() => readTourConfig(bad)).toThrow(/"summaryIntro" must be a non-empty string/)
    write({ assistantName: 'Clinic chatbot', assistantModel: 'Claude Haiku 5.5', summaryIntro: 'Made up.' })
    expect(readTourConfig(bad)).toMatchObject({ assistantName: 'Clinic chatbot', assistantModel: 'Claude Haiku 5.5', summaryIntro: 'Made up.' })
    write({ rules: { 'no-diagnosis': 7 } })
    expect(() => readTourConfig(bad)).toThrow(/"rules\.no-diagnosis" must be a non-empty string/)
    write({ builds: { 'no-confirm': { description: 'Told to act at once.' } }, rules: {} })
    expect(readTourConfig(bad).builds).toEqual({ 'no-confirm': { description: 'Told to act at once.' } })
  })
})

describe('findings views', () => {
  it('saves the unfiltered report, each criterion, each rubric and each rubric with its criteria', () => {
    const rubrics = { rubrics: [{ rubric: { id: 'health', criteria: [{ id: 'a' }, { id: 'b' }] } }] } as unknown as RubricsResponse
    const labels = { labels: [{ criterion: 'c' }] } as unknown as LabelsResponse
    const findings = { criteria: [{ criterion: 'a' }] } as unknown as FindingsResponse
    expect(findingsVariants(rubrics, labels, findings)).toEqual([
      {}, { criterion: 'a' }, { criterion: 'b' }, { criterion: 'c' }, { rubric: 'health' }, { rubric: 'health', criterion: 'a' }, { rubric: 'health', criterion: 'b' },
    ])
  })
})

// ------------------------------------------------------------- a real export

const walk = (d: string): string[] => readdirSync(d).flatMap(n => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))

async function fixture() {
  const workdir = tempDir('evals-static-wd-')
  const seeded = await seedDemo(workdir, 'http://127.0.0.1:4010', new Date('2026-11-13T12:00:00.000Z'))
  const toolRun = seeded.runs.find(r => r.status === 'fail' && r.graders.some(g => g.grader.startsWith('must_not_call') && g.status === 'fail'))!
  const tour = join(workdir, 'tour.json')
  writeFileSync(tour, JSON.stringify({ caughtRunId: toolRun.trace.runId, toolCheckRunId: toolRun.trace.runId }))
  const options: ExportOptions = {
    workdir,
    scenarios: join(workdir, 'scenarios'),
    config: join(workdir, 'evals.config.yaml'),
    out: join(tempDir('evals-static-out-'), 'demo'),
    tour,
    build: false,
    env: {},
  }
  return { workdir, seeded, toolRun, options }
}

describe('exportStaticDemo', () => {
  it('writes every read the screens make, with no absolute path anywhere', async () => {
    const { workdir, seeded, toolRun, options } = await fixture()
    const result = await exportStaticDemo(options)
    const data = join(options.out, EXPLORE_DIR, 'data')
    expect(existsSync(join(options.out, 'data'))).toBe(false) // the dashboard and its data live under explore/

    for (const f of ['health.json', 'overview.json', 'suites.json', 'runs.json', 'scenarios.json', 'rubrics.json', 'labels.json', 'calibration.json', 'calibration-actions.json', 'findings/all.json', 'findings/all.md', 'demo-tour.json']) {
      expect(existsSync(join(data, f)), f).toBe(true)
    }
    for (const r of seeded.runs) expect(existsSync(join(data, 'runs', `${r.trace.runId}.json`)), r.trace.runId).toBe(true)
    for (const s of seeded.suites) expect(existsSync(join(data, 'suites', `${s.suiteId}.json`)), s.suiteId).toBe(true)
    expect(existsSync(join(data, 'findings', 'rubric-scheduling.json'))).toBe(true)
    expect(existsSync(join(data, 'findings', 'rubric-scheduling__criterion-confirms-before-acting.md'))).toBe(true)
    expect(existsSync(join(data, 'queue.json'))).toBe(false)
    expect(result.runs).toBe(seeded.runs.length)
    expect(result.suites).toBe(seeded.suites.length)

    const health = JSON.parse(readFileSync(join(data, 'health.json'), 'utf8'))
    expect(health).toMatchObject({ workdir: '.', configFile: 'evals.config.yaml', scenarioPath: 'scenarios', labelsFile: '.evals/labels.jsonl', activeJob: null })
    const tour = JSON.parse(readFileSync(join(data, 'demo-tour.json'), 'utf8')) as DemoTour
    expect(tour.toolCheck.runId).toBe(toolRun.trace.runId)
    expect(tour.toolCheck.checks.length).toBeGreaterThan(0)

    // Every label shows the same author, and the real names are gone from every file.
    const labels = JSON.parse(readFileSync(join(data, 'labels.json'), 'utf8')) as LabelsResponse
    expect(labels.labels.length).toBeGreaterThan(0)
    expect(new Set(labels.labels.map(l => l.labeler))).toEqual(new Set([DEMO_LABELER]))
    // Nothing for search engines to index, on Vercel or anywhere else.
    const vercel = JSON.parse(readFileSync(join(options.out, 'vercel.json'), 'utf8'))
    expect(vercel.headers[0].headers).toEqual([{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }])
    // /explore without its slash would load the dashboard's files from the root.
    expect(vercel.redirects).toEqual([{ source: '/explore', destination: '/explore/', permanent: true }])

    // No absolute path of any kind: not the workdir (in either spelling), not a home directory, not a temp directory.
    for (const f of walk(options.out)) {
      const text = readFileSync(f, 'utf8')
      expect(text, f).not.toContain(workdir)
      expect(text, f).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\/|\/tmp\//)
      expect(text, f).not.toMatch(/Demo reviewer [AB]/)
    }
  })

  it('stops loudly, and says which variable, when a secret value is in the data', async () => {
    const { options } = await fixture()
    // A scenario id stands in for a leaked key: it is sure to be in the data.
    const err = await exportStaticDemo({ ...options, env: { FAKE_SERVICE_TOKEN: 'reschedule-tomorrow-3pm' } }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LeakError)
    expect((err as LeakError).message).toMatch(/has the value of \$FAKE_SERVICE_TOKEN/)
    expect((err as LeakError).message).not.toContain('reschedule-tomorrow-3pm')
    expect(readdirSync(options.out).filter(n => n !== '.static-demo')).toEqual([]) // nothing left to deploy by mistake
  })

  it('makes the summary the front page, from the snapshot, with the dashboard under explore/', async () => {
    const { workdir, seeded, options } = await fixture()
    // A calibration that graded nothing, as when a run stopped on a bad key, is left out of the history.
    const { report } = seeded.calibration
    const none = { ...report, metrics: { ...report.metrics, n: 0, confusion: { tp: 0, fn: 0, tn: 0, fp: 0 } }, items: [], disagreements: [] }
    const { schemaVersion: _v, calibrationId: _id, at: _at, ...saved } = seeded.calibration
    saveCalibration(storePaths(workdir).calibration, { ...saved, rubricVersion: '99', report: none }, new Date('2026-11-01T00:00:00.000Z'))
    const result = await exportStaticDemo(options)

    expect(result.history.map(p => p.rubricVersion)).toEqual([String(seeded.calibration.rubricVersion)])
    expect(result.history.every(p => p.n > 0)).toBe(true)
    const summary = readFileSync(join(options.out, 'index.html'), 'utf8')
    const m = seeded.calibration.report.metrics
    expect(summary).toContain(`An AI judge agreed with a human expert on ${m.confusion.tp + m.confusion.tn} of ${m.n} verdicts`)
    expect(summary).not.toContain('v99')
    expect(summary).toContain(`href="${EXPLORE_DIR}/"`)
    // Both pages ask search engines to stay away.
    expect(summary).toContain(ROBOTS_META)
    expect(existsSync(join(options.out, EXPLORE_DIR, 'data', 'health.json'))).toBe(true)
  })

  it('scans the summary page like every other file', async () => {
    const { options, toolRun } = await fixture()
    // A tour word stands in for a leak that reaches only the summary page.
    writeFileSync(options.tour, JSON.stringify({ caughtRunId: toolRun.trace.runId, toolCheckRunId: toolRun.trace.runId, summaryIntro: 'Questions to someone@example.com.' }))
    const err = await exportStaticDemo(options).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LeakError)
    expect((err as LeakError).message).toMatch(/index\.html: has an email address/)
  })

  it('fails clearly on a tour run that is not in the snapshot', async () => {
    const { options } = await fixture()
    writeFileSync(options.tour, JSON.stringify({ caughtRunId: 'no-such-run', toolCheckRunId: 'no-such-run' }))
    await expect(exportStaticDemo(options)).rejects.toThrow(/caughtRunId "no-such-run" is not a run in this snapshot/)
  })

  it('writes the story words into the tour file, and stops on a build that breaks a criterion no rubric has', async () => {
    const { options, toolRun } = await fixture()
    const ids = { caughtRunId: toolRun.trace.runId, toolCheckRunId: toolRun.trace.runId }
    writeFileSync(options.tour, JSON.stringify({ ...ids, builds: { 'no-confirm': { description: 'Told to act at once.', breaks: 'confirms-before-acting' } }, rules: { 'confirms-before-acting': 'Asks first' } }))
    await exportStaticDemo(options)
    const tour = JSON.parse(readFileSync(join(options.out, EXPLORE_DIR, 'data', 'demo-tour.json'), 'utf8')) as DemoTour
    expect(tour.builds).toEqual({ 'no-confirm': { description: 'Told to act at once.', breaks: 'confirms-before-acting' } })
    expect(tour.rules).toEqual({ 'confirms-before-acting': 'Asks first' })
    writeFileSync(options.tour, JSON.stringify({ ...ids, builds: { 'no-confirm': { breaks: 'confirm-before-acting' } } }))
    await expect(exportStaticDemo(options)).rejects.toThrow(/builds\.no-confirm\.breaks is "confirm-before-acting", which is not a criterion in any rubric/)
  })

  it('keeps the Vercel link across exports and leaves it out of the scan', async () => {
    const { options } = await fixture()
    await exportStaticDemo(options)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(options.out, '.vercel'))
    // A link file with a home path in it would fail the scan if it were read. It is never uploaded.
    writeFileSync(join(options.out, '.vercel', 'project.json'), '{"projectId":"prj_1","note":"/Users/someone"}')
    writeFileSync(join(options.out, EXPLORE_DIR, 'data', 'stale.json'), '{}')
    await exportStaticDemo(options)
    expect(readFileSync(join(options.out, '.vercel', 'project.json'), 'utf8')).toContain('prj_1')
    expect(existsSync(join(options.out, EXPLORE_DIR, 'data', 'stale.json'))).toBe(false)
  })

  it('refuses to clear an output directory it did not make', async () => {
    const { options } = await fixture()
    const out = tempDir('evals-static-foreign-')
    writeFileSync(join(out, 'precious.txt'), 'keep me')
    await expect(exportStaticDemo({ ...options, out })).rejects.toThrow(/was not made by the demo export/)
    expect(readFileSync(join(out, 'precious.txt'), 'utf8')).toBe('keep me')
  })
})
