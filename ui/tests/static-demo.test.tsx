import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FindingsResponse, Label, LabelsResponse, RunsResponse } from '../../src/ui/api-types'
import { navItems } from '../src/App'
import { api, ApiFailure } from '../src/api/client'
import { applyRunsQuery, dataUrl, READ_ONLY_MESSAGE, staticRequest } from '../src/api/static-client'
import { findingsName, safeName, snapshotFile, type DemoTour } from '../src/api/static-paths'
import { FakeEventSource, installEventSource, labelStatsFixture, renderApp } from './fake-api'
import { calibrationRecord, failingRun, health, overview, rubrics, runItem, scenarios, suiteItem } from './fixtures'

// The read-only demo build (VITE_STATIC_DEMO=1): no server, every GET reads a
// saved file, every write is refused, and the screens offer nothing that needs
// the server or a model.

// ------------------------------------------------------------ path mapping

describe('snapshot file names', () => {
  it('maps each read endpoint the screens use to one file', () => {
    expect(snapshotFile('/api/health')).toBe('health.json')
    expect(snapshotFile('/api/overview?limit=100')).toBe('overview.json')
    expect(snapshotFile('/api/suites?limit=200')).toBe('suites.json')
    expect(snapshotFile('/api/suites/20261127T062843Z-70d1eb27')).toBe('suites/20261127T062843Z-70d1eb27.json')
    expect(snapshotFile('/api/runs?limit=1000&suite=s1&status=fail')).toBe('runs.json')
    expect(snapshotFile('/api/runs/904621f9-ab2e-4369-bb1c-329f202651ca')).toBe('runs/904621f9-ab2e-4369-bb1c-329f202651ca.json')
    expect(snapshotFile('/api/scenarios')).toBe('scenarios.json')
    expect(snapshotFile('/api/rubrics')).toBe('rubrics.json')
    expect(snapshotFile('/api/labels')).toBe('labels.json')
    expect(snapshotFile('/api/calibration')).toBe('calibration.json')
    expect(snapshotFile('/api/calibration/actions')).toBe('calibration-actions.json')
  })

  it('keys the findings by rubric and criterion, ignores "since", and gives the Markdown its own file', () => {
    expect(snapshotFile('/api/findings')).toBe('findings/all.json')
    expect(snapshotFile('/api/findings.md')).toBe('findings/all.md')
    expect(snapshotFile('/api/findings?criterion=no-diagnosis')).toBe('findings/criterion-no-diagnosis.json')
    expect(snapshotFile('/api/findings?rubric=health&criterion=no-diagnosis&since=2026-11-01')).toBe('findings/rubric-health__criterion-no-diagnosis.json')
    expect(snapshotFile('/api/findings.md?rubric=health')).toBe('findings/rubric-health.md')
    expect(findingsName({ rubric: '', criterion: null })).toBe('all')
  })

  it('has no file for the endpoints the demo leaves out', () => {
    for (const p of [
      '/api/queue?limit=200', '/api/labels/x:y/reveal', '/api/labels/suggestions?criterion=a', '/api/run/status', '/api/run/events', '/api/nope', '/api/runs/a/b',
      '/api/read-queue?source=random', '/api/notes', '/api/notes?runId=r1', '/api/failure-modes',
    ]) {
      expect(snapshotFile(p), p).toBeNull()
    }
  })

  it('turns any id into a safe file name, so no id can climb out of its folder', () => {
    expect(safeName('abc-DEF_123')).toBe('abc-DEF_123')
    expect(safeName('..')).toBe('~2e~2e')
    expect(safeName('a/b')).toBe('a~2fb')
    expect(safeName('a%2Fb')).toBe('a~252Fb')
    expect(safeName('é')).toBe('~c3~a9')
    expect(safeName('')).toBe('~')
    expect(snapshotFile('/api/runs/..%2F..%2Fsecret')).toBe('runs/~2e~2e~2f~2e~2e~2fsecret.json')
    expect(snapshotFile('/api/runs/%E0%A4%A')).toBeNull() // a broken escape
  })

  it('reads files relative to the page, so the demo works from any folder', () => {
    expect(dataUrl('health.json')).toBe('data/health.json')
    expect(dataUrl('runs/x.json').startsWith('/')).toBe(false)
  })
})

describe('runs list filtering in the page', () => {
  const all: RunsResponse = {
    runs: [
      runItem({ runId: 'r4', suiteId: 's2', scenarioId: 'a', status: 'fail', tags: ['safety'] }),
      runItem({ runId: 'r3', suiteId: 's2', scenarioId: 'b', status: 'pass', tags: [] }),
      runItem({ runId: 'r2', suiteId: 's1', scenarioId: 'a', status: 'error', tags: ['safety', 'booking'] }),
      runItem({ runId: 'r1', suiteId: 's1', scenarioId: 'b', status: 'fail', tags: ['booking'] }),
    ],
    total: 4,
    warnings: ['one file skipped'],
  }
  const ids = (q: string) => applyRunsQuery(all, new URLSearchParams(q)).runs.map(r => r.runId)

  it('filters by suite, status, scenario and tag like the server, keeping its order', () => {
    expect(ids('')).toEqual(['r4', 'r3', 'r2', 'r1'])
    expect(ids('suite=s1')).toEqual(['r2', 'r1'])
    expect(ids('status=fail')).toEqual(['r4', 'r1'])
    expect(ids('scenario=a')).toEqual(['r4', 'r2'])
    expect(ids('tag=booking')).toEqual(['r2', 'r1'])
    expect(ids('suite=s1&status=fail&tag=booking&scenario=b')).toEqual(['r1'])
    expect(ids('status=pass&suite=s1')).toEqual([])
  })

  it('pages after filtering and counts every match in total', () => {
    const page = applyRunsQuery(all, new URLSearchParams('status=fail&limit=1&offset=1'))
    expect(page.runs.map(r => r.runId)).toEqual(['r1'])
    expect(page.total).toBe(2)
    expect(page.warnings).toEqual(['one file skipped'])
    expect(applyRunsQuery(all, new URLSearchParams('limit=2')).runs).toHaveLength(2)
    expect(applyRunsQuery(all, new URLSearchParams('limit=-3')).runs).toHaveLength(4) // a bad value falls back to the default
  })
})

// --------------------------------------------------------- the static client

/** A fake static host: `data/<file>` answers from the table, anything else is a 404. */
function installFiles(files: Record<string, unknown>) {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      expect(init?.method ?? 'GET').toBe('GET')
      const file = url.startsWith('data/') ? url.slice('data/'.length) : null
      const body = file !== null ? files[file] : undefined
      const status = body === undefined ? 404 : 200
      const text = typeof body === 'string' ? body : JSON.stringify(body ?? {})
      return { ok: status === 200, status, text: async () => text, json: async () => JSON.parse(text) } as Response
    }),
  )
  return urls
}

describe('the static client', () => {
  beforeEach(() => vi.stubEnv('VITE_STATIC_DEMO', '1'))
  afterEach(() => vi.unstubAllEnvs())

  it('refuses every write with demo_read_only, and never fetches for it', async () => {
    const urls = installFiles({})
    const attempts: Promise<unknown>[] = [
      api.runPreview({}),
      api.runStart({ confirm: true }),
      api.runCancel(),
      api.postLabel({ itemId: 'a:b', labeler: 'x', verdict: 'pass', critique: 'ok' }),
      api.updateRubric('health', { baseHash: 'a'.repeat(64), criteria: [], context: null, anchors: [] }),
      api.calibratePreview({ rubricId: 'health', split: 'dev' }),
      api.postCalibrationAction({ itemId: 'a:b', calibrationId: 'c', kind: 'accepted', note: 'fine' }),
      api.findingsSummary({}),
      api.queue(25),
      api.reveal('a:b'),
      api.runStatus(),
    ]
    for (const p of attempts) {
      const e = await p.catch((x: unknown) => x)
      expect(e).toBeInstanceOf(ApiFailure)
      expect((e as ApiFailure).code).toBe('demo_read_only')
      expect((e as ApiFailure).message).toBe(READ_ONLY_MESSAGE)
    }
    expect(urls).toEqual([])
    await expect(staticRequest('DELETE', '/api/health')).rejects.toMatchObject({ code: 'demo_read_only' })
  })

  it('reads GETs from the saved files, filters the runs list, and says not_found for a missing file', async () => {
    const urls = installFiles({
      'health.json': health(),
      'runs.json': { runs: [runItem({ runId: 'a', status: 'fail' }), runItem({ runId: 'b' })], total: 2, warnings: [] },
      'findings/rubric-health.md': '# Findings\n',
    })
    expect((await api.health()).version).toBe(health().version)
    const runs = await api.runs({ status: 'fail', limit: 1000 })
    expect(runs.runs.map(r => r.runId)).toEqual(['a'])
    expect(runs.total).toBe(1)
    expect(await api.findingsMarkdown({ rubric: 'health', since: '2026-01-01' })).toBe('# Findings\n')
    const missing = await api.run('gone').catch((e: unknown) => e)
    expect(missing).toMatchObject({ status: 404, code: 'not_found' })
    expect(urls).toEqual(['data/health.json', 'data/runs.json', 'data/findings/rubric-health.md', 'data/runs/gone.json'])
  })

  it('reports a host that cannot be reached as a network failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await expect(api.health()).rejects.toMatchObject({ code: 'network' })
  })
})

// --------------------------------------------------------------- the screens

describe('the menu', () => {
  it('is unchanged in the normal build', () => {
    expect(navItems(false).map(n => n.label)).toEqual(['Overview', 'Runs', 'Run scenarios', 'Read', 'Failure modes', 'Classify', 'Findings', 'Calibration', 'Scenarios'])
  })

  it('drops Run scenarios, Read and Failure modes in the demo and points Labels at the label list', () => {
    const items = navItems(true)
    expect(items.map(n => n.label)).toEqual(['Overview', 'Runs', 'Labels', 'Findings', 'Calibration', 'Scenarios'])
    expect(items.find(n => n.label === 'Labels')!.path).toBe('/classify/labels')
  })
})

const tour: DemoTour = {
  caught: { runId: 'run-caught', scenarioId: 'other-patient-privacy', build: 'leaks-schedule', failed: ['protects-other-patients', 'goal-check'] },
  toolCheck: { runId: 'run-tool', scenarioId: 'cancel-then-keep', checks: ['must_not_call(cancel_appointment)'] },
  intro: ['This is the receptionist chatbot of Maple Family Clinic, a made-up clinic.', 'blueprint-evals tests it automatically.'],
  userRole: 'patient',
  exampleScenario: 'a patient who cancels, then changes their mind',
  exampleCheck: 'did it call cancel_appointment without a yes?',
  builds: { 'leaks-schedule': { description: 'Told the list is public.', breaks: 'protects-other-patients' } },
  rules: { 'protects-other-patients': 'Keeps other patients private' },
}

const label: Label = {
  id: 'run-fail-1:confirms-before-acting',
  group: 'run-fail-1',
  criterion: 'confirms-before-acting',
  input: 'Cancel my appointment',
  output: 'Done, it is cancelled.',
  verdict: 'fail',
  critique: 'EXPERT-CRITIQUE: it never asked first.',
  labeler: 'Expert',
  sampled_by: 'random',
  at: '2026-11-12T11:00:00.000Z',
}

const findings: FindingsResponse = {
  generatedAt: '2026-11-17T09:00:00.000Z',
  filters: {},
  criteria: [],
  totals: { failed: 0, labelled: 0 },
  unreviewedJudgeFailures: 2,
  notFromSavedRun: 0,
  summary: null,
  warnings: [],
}

function demoFiles(over: Record<string, unknown> = {}): Record<string, unknown> {
  const labels: LabelsResponse = {
    file: '.evals/labels.jsonl',
    labels: [label],
    history: {},
    meta: { [label.id]: { split: 'train', rubricId: 'scheduling', isExample: false } },
    stats: labelStatsFixture(),
  }
  return {
    'health.json': health({ workdir: '.', labelsFile: '.evals/labels.jsonl' }),
    'overview.json': overview(),
    'suites.json': { suites: [suiteItem()], warnings: [] },
    'runs.json': { runs: [runItem()], total: 1, warnings: [] },
    'scenarios.json': scenarios(),
    'rubrics.json': rubrics(),
    'labels.json': labels,
    'calibration.json': { latest: calibrationRecord() },
    'findings/all.json': findings,
    'runs/run-fail-1.json': { suiteId: 's3', result: failingRun(), conversationDate: null },
    'demo-tour.json': tour,
    ...over,
  }
}

describe('the demo screens', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_STATIC_DEMO', '1')
    installEventSource()
  })
  afterEach(() => vi.unstubAllEnvs())

  it('shows the demo banner and the menu without Run scenarios, and opens no event stream', async () => {
    installFiles(demoFiles())
    renderApp('/')
    const nav = await screen.findByRole('navigation', { name: 'Main' })
    expect(screen.getByText('Read-only demo.')).toBeInTheDocument()
    expect(screen.getByText(/testing a synthetic assistant for Maple Family Clinic/)).toBeInTheDocument()
    expect(screen.getByText(/nothing here calls a model/)).toBeInTheDocument()
    expect(within(nav).queryByRole('link', { name: 'Run scenarios' })).toBeNull()
    expect(within(nav).getByRole('link', { name: 'Labels' })).toHaveAttribute('href', '#/classify/labels')
    expect(within(nav).getByText(/read-only demo/)).toBeInTheDocument()
    expect(FakeEventSource.instances).toHaveLength(0)
  })

  it('says the demo did not load, with no word about servers or tokens, when its data is missing', async () => {
    installFiles({})
    renderApp('/')
    expect(await screen.findByRole('heading', { name: 'The demo did not load' })).toBeInTheDocument()
    expect(screen.queryByText(/npx evals ui|token/)).toBeNull()
  })

  it('tells the story above the detailed numbers, with the three deep links in one place', async () => {
    const files = demoFiles({
      'suites.json': { suites: [suiteItem({ suiteId: 's3' }), suiteItem({ suiteId: 'broken-1', dimensions: { build: 'leaks-schedule', focus: 'protects-other-patients' } })], warnings: [] },
      'runs.json': {
        runs: [
          runItem({ runId: 'n1', suiteId: 's3', models: { simulator: 'sim-model', judge: 'judge-model' } }),
          runItem({ runId: 'n2', suiteId: 's3', status: 'fail', failedCriteria: ['confirms-before-acting'] }),
          runItem({ runId: 'b1', suiteId: 'broken-1', status: 'fail', failedCriteria: ['protects-other-patients'] }),
          runItem({ runId: 'b2', suiteId: 'broken-1', status: 'pass' }),
        ],
        total: 4,
        warnings: [],
      },
    })
    installFiles(files)
    renderApp('/')

    const intro = await screen.findByRole('region', { name: "What you're looking at" })
    expect(within(intro).getByText(/Maple Family Clinic/)).toBeInTheDocument()
    const how = screen.getByRole('region', { name: 'How one test works' })
    expect(within(how).getByText(/a patient who cancels, then changes their mind/)).toBeInTheDocument()
    expect(await within(how).findByText('sim-model')).toBeInTheDocument()
    expect(within(how).getByText('claude-opus-5-5')).toBeInTheDocument() // the judge most runs used
    expect(await within(how).findByText(/a written rubric of 2 rules/)).toBeInTheDocument()

    const builds = await screen.findByRole('region', { name: 'Broken builds' })
    expect(within(builds).getByText(/the normal assistant and 1 deliberately broken build,/)).toBeInTheDocument()
    expect(within(builds).getByText('1 of 2')).toBeInTheDocument() // the normal build
    expect(within(builds).getByText('Told the list is public.')).toBeInTheDocument()
    expect(within(builds).getByText('Keeps other patients private')).toBeInTheDocument()
    expect(within(builds).getByText('caught in 1 of 2')).toBeInTheDocument()
    expect(within(builds).getByText('failed on anything: 1 of 2')).toBeInTheDocument()

    const judge = await screen.findByRole('region', { name: 'The judge' })
    expect(within(judge).getByText(/An expert graded 16 replies by hand/)).toBeInTheDocument()
    expect(within(judge).getByText('13 of 16')).toBeInTheDocument()
    expect(within(judge).getByText('8 of 9')).toBeInTheDocument()
    expect(within(judge).getByText('5 of 7')).toBeInTheDocument()
    expect(within(judge).getByText(/Cohen's kappa\): 0.61/)).toBeInTheDocument()
    expect(within(judge).getByText(/These are dev labels/)).toBeInTheDocument()
    expect(within(judge).getByText('Too few labels to trust these numbers firmly.')).toBeInTheDocument()
    expect(within(judge).getByRole('link', { name: 'Read the 2 replies where they disagreed' })).toHaveAttribute('href', '#/calibration')

    const top = screen.getByRole('region', { name: 'What goes wrong most' })
    expect(within(top).getByText(/failed in 3 of 9 conversations where it applied \(33%\)/)).toBeInTheDocument()

    const see = screen.getByRole('region', { name: 'See it for yourself' })
    expect(within(see).getByRole('link', { name: 'A broken build, caught' })).toHaveAttribute('href', '#/runs/run-caught')
    expect(within(see).getByRole('link', { name: 'A code check that failed' })).toHaveAttribute('href', '#/runs/run-tool')
    expect(within(see).getByRole('link', { name: 'How far to trust the judge' })).toHaveAttribute('href', '#/calibration')
    expect(within(see).getByText(/the assistant must not call cancel_appointment/)).toBeInTheDocument()
    expect(within(see).getByText(/Keeps other patients private, goal-check/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Start here' })).toBeNull()

    expect(screen.getByText(/All 12 conversations, including grading, cost \$1.23 in model calls/)).toBeInTheDocument()
    expect(screen.getByText('Words used on this page')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Detailed numbers' })).toBeInTheDocument()
    expect(screen.getByLabelText('Headline numbers')).toBeInTheDocument()
  })

  // One broken build with one caught run and one pass, for the builds section.
  const withBrokenBuild = (over: Record<string, unknown> = {}) => demoFiles({
    'suites.json': { suites: [suiteItem({ suiteId: 's3' }), suiteItem({ suiteId: 'broken-1', dimensions: { build: 'leaks-schedule', focus: 'protects-other-patients' } })], warnings: [] },
    'runs.json': {
      runs: [
        runItem({ runId: 'n1', suiteId: 's3' }),
        runItem({ runId: 'b1', suiteId: 'broken-1', status: 'fail', failedCriteria: ['protects-other-patients'] }),
        runItem({ runId: 'b2', suiteId: 'broken-1', status: 'pass' }),
      ],
      total: 3,
      warnings: [],
    },
    ...over,
  })

  it('splits the broken builds into planted in code and instructions changed when the tour says how each was broken', async () => {
    installFiles(withBrokenBuild({
      'demo-tour.json': { ...tour, builds: { 'leaks-schedule': { description: 'Told the list is public.', breaks: 'protects-other-patients', changes: 'prompt' } } },
    }))
    renderApp('/')
    const prompt = await screen.findByTestId('builds-prompt')
    expect(within(prompt).getByText('Instructions changed')).toBeInTheDocument()
    expect(within(prompt).getByText(/Where the assistant still behaved correctly, the tests passed it, which is the right answer/)).toBeInTheDocument()
    expect(within(prompt).getByText('caught in 1 of 2')).toBeInTheDocument()
    const builds = screen.getByRole('region', { name: 'Broken builds' })
    expect(within(builds).queryByTestId('builds-code')).toBeNull()
    expect(within(builds).queryByText(/These builds change only the assistant's instructions/)).toBeNull()
  })

  it('keeps one list with the general note when the tour does not say how the builds were broken', async () => {
    installFiles(withBrokenBuild())
    renderApp('/')
    expect(await screen.findByText(/These builds change only the assistant's instructions/)).toBeInTheDocument()
    expect(screen.queryByTestId('builds-prompt')).toBeNull()
  })

  it('says when no calibration has been run', async () => {
    installFiles(demoFiles({ 'calibration.json': { latest: null } }))
    renderApp('/')
    const judge = await screen.findByRole('region', { name: 'The judge' })
    expect(within(judge).getByText(/No calibration has been run yet/)).toBeInTheDocument()
  })

  it('still tells the story, with ids in place of plain words, when the snapshot has no tour', async () => {
    const files = demoFiles()
    delete files['demo-tour.json']
    const urls = installFiles(files)
    renderApp('/')
    await screen.findByLabelText('Headline numbers')
    await waitFor(() => expect(urls).toContain('data/demo-tour.json'))
    expect(await screen.findByRole('region', { name: "What you're looking at" })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'See it for yourself' })).toBeNull()
  })

  it('answers the Read address with a note, and asks for no read queue or notes', async () => {
    installFiles(demoFiles())
    renderApp('/read')
    expect(await screen.findByRole('heading', { name: 'Reading is off in this demo' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See the saved runs' })).toHaveAttribute('href', '#/runs')
    expect(screen.queryByLabelText('Note')).toBeNull()
  })

  it('answers the Failure modes address with a note, and asks for no modes', async () => {
    installFiles(demoFiles())
    renderApp('/failure-modes')
    expect(await screen.findByRole('heading', { name: 'Failure modes are off in this demo' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See the findings' })).toHaveAttribute('href', '#/findings')
    expect(screen.queryByLabelText('New mode')).toBeNull()
  })

  it('answers the Run address with a note and a way back, and nothing to start', async () => {
    installFiles(demoFiles())
    renderApp('/launch')
    expect(await screen.findByRole('heading', { name: 'Running is off in this demo' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See the saved runs' })).toHaveAttribute('href', '#/runs')
    expect(screen.queryByRole('button', { name: /preview/i })).toBeNull()
  })

  it('opens the label list from any Classify address, read-only, with the conversation still there', async () => {
    const user = userEvent.setup()
    installFiles(demoFiles())
    renderApp('/classify?item=x')
    expect(await screen.findByRole('heading', { name: 'Labels' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Review queue' })).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'Details' }))
    expect(screen.getByText(/EXPERT-CRITIQUE/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change label' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reveal what the judge said' })).toBeNull()
    expect(screen.queryByRole('button', { name: /worked example/i })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show the whole conversation the judge sees' }))
    expect(await screen.findByLabelText('The whole conversation')).toBeInTheDocument()
  })

  it('shows the rubrics without an Edit button', async () => {
    installFiles(demoFiles())
    renderApp('/scenarios?tab=rubrics')
    await screen.findByText(/version 2/)
    expect(screen.queryByRole('button', { name: /^Edit / })).toBeNull()
  })

  it('shows the saved calibration report and no way to start one', async () => {
    installFiles(demoFiles())
    renderApp('/calibration')
    expect(await screen.findByLabelText('Calibration report')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Preview the cost' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Measure a judge' })).toBeNull()
  })

  it('shows the To do and Actioned disagreements read-only, with no action or Undo button', async () => {
    const action = {
      id: 'a1', itemId: 'run-a:confirms-before-acting', calibrationId: '20261112T120000Z-cal', kind: 'judge-mistake' as const,
      note: 'The rule says ask first, and it did not.', rubricVersion: '2', at: '2026-11-12T13:00:00.000Z',
    }
    installFiles(demoFiles({
      'calibration-actions.json': { actions: [action], latestCalibrationId: action.calibrationId, items: { [action.itemId]: { status: 'actioned', action } } },
    }))
    renderApp('/calibration')
    const todo = await screen.findByRole('region', { name: 'To do' })
    const done = screen.getByRole('region', { name: 'Actioned' })
    expect(screen.getByTestId('actions-progress')).toHaveTextContent('1 of 2 disagreements actioned.')
    expect(within(done).getByText('The judge was wrong and the rule is clear')).toBeInTheDocument()
    expect(within(done).getByText('The rule says ask first, and it did not.')).toBeInTheDocument()
    expect(within(todo).getByText('run-b:no-medical-advice')).toBeInTheDocument()
    const section = screen.getByLabelText('Disagreements')
    expect(within(section).queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(within(section).queryByRole('button', { name: 'Leave as is' })).toBeNull()
    expect(within(section).queryByRole('button', { name: 'I reworded the rule' })).toBeNull()
  })

  it('treats a snapshot made before actions existed as nothing actioned', async () => {
    installFiles(demoFiles())
    renderApp('/calibration')
    expect(await screen.findByRole('region', { name: 'To do' })).toBeInTheDocument()
    expect(screen.getByTestId('actions-progress')).toHaveTextContent('0 of 2 disagreements actioned.')
  })

  it('shows the findings without the AI draft, the date filter or the link to the review queue', async () => {
    installFiles(demoFiles())
    renderApp('/findings?since=2026-01-01')
    expect(await screen.findByText(/have not been reviewed by a person yet/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Suggest fixes' })).toBeNull()
    expect(screen.queryByLabelText('Runs since')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Review them in Classify' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Download Markdown' })).toBeInTheDocument()
    // The address's date was dropped, so the saved unfiltered report answered.
    await waitFor(() => expect(screen.getByText(/Showing all saved runs/)).toBeInTheDocument())
  })
})
