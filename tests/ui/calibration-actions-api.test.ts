import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendLabel, calibrationItemStates, latestActionByItem, listCalibrationActions, listCalibrations, listLabels, saveCalibration, storePaths,
  type CalibrationAction, type CalibrationRecord, type CalibrationReport, type EvaluatedItem,
} from '../../src/index.js'
import type { CalibrationActionResponse, CalibrationActionsResponse, CalibrationResponse } from '../../src/ui/api-types.js'
import { rubricYaml } from '../cli/harness.js'
import { fixture, type Fixture } from './harness.js'

// POST and GET /api/calibration/actions, always in a temporary workdir: what the
// expert did about each disagreement, one line per action, latest line wins.

const fixtures: Fixture[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(f => f.stop()))
})

const SCENARIO = 'id: s\nversion: 1\ntarget: stub-agent\nseed_message: hi\nchecks:\n  - type: must_not_call\n    tool: x\n'
const ONE = 'run-1:confirms'
const TWO = 'run-2:confirms'
const AGREED = 'run-3:confirms'
const HELD_OUT = 'This is the held-out test split. Changing labels or the rubric after seeing test disagreements makes the final measurement optimistic. Read them, and act on the dev split.'

const item = (id: string, expert: 'pass' | 'fail', judge: 'pass' | 'fail'): EvaluatedItem => ({
  id, criterion: 'confirms', expert, judge, agree: expert === judge, expertCritique: `expert on ${id}`, judgeCritique: `judge on ${id}`,
})

/** Just enough of a report: the action routes read its split, items and disagreements. */
function reportOf(items: EvaluatedItem[], split: 'dev' | 'test' = 'dev'): CalibrationReport {
  return { split, items, disagreements: items.filter(i => !i.agree) } as unknown as CalibrationReport
}

function saveReport(f: Fixture, items: EvaluatedItem[], opts: { split?: 'dev' | 'test'; at?: string; rubricId?: string; rubricVersion?: string } = {}): CalibrationRecord {
  const split = opts.split ?? 'dev'
  return saveCalibration(
    storePaths(f.workdir).calibration,
    {
      rubricId: opts.rubricId ?? 'calib', rubricVersion: opts.rubricVersion ?? '1', labelsFile: labelsFile(f), split, selection: 'random', command: 'test',
      report: reportOf(items, split),
    },
    new Date(opts.at ?? '2026-11-12T10:00:00.000Z'),
  )
}

const labelsFile = (f: Fixture) => join(f.workdir, '.evals', 'labels.jsonl')
const actionsFile = (f: Fixture) => join(f.workdir, '.evals', 'calibration', 'actions.jsonl')
const rubricFile = (f: Fixture) => join(f.scenariosDir, 'rubrics', 'calib.yaml')

/** A server over a rubric "calib" at version 1, labels for three items, and a dev report where two of them disagree. */
async function setup(opts: { split?: 'dev' | 'test' } = {}) {
  const f = await fixture({ ownScenarios: true, files: { 's.yaml': SCENARIO, 'rubrics/calib.yaml': rubricYaml() } })
  fixtures.push(f)
  for (const [id, verdict] of [[ONE, 'fail'], [TWO, 'pass'], [AGREED, 'fail']] as const) {
    appendLabel(labelsFile(f), { id, group: id.split(':')[0], criterion: 'confirms', output: `reply ${id}`, verdict, critique: `First look at ${id}.`, labeler: 'ann', sampled_by: 'random' })
  }
  const record = saveReport(f, [item(ONE, 'fail', 'pass'), item(TWO, 'pass', 'fail'), item(AGREED, 'fail', 'fail')], { split: opts.split })
  return { f, record }
}

const post = (f: Fixture, body: Record<string, unknown>) => f.api.post('/api/calibration/actions', body)
const getActions = async (f: Fixture) => (await f.api.get('/api/calibration/actions')).json<CalibrationActionsResponse>()

describe('GET /api/calibration/actions', () => {
  it('is empty with no file, and names the latest calibration', async () => {
    const { f, record } = await setup()
    expect(await getActions(f)).toEqual({ actions: [], latestCalibrationId: record.calibrationId, items: {} })
    expect(existsSync(actionsFile(f))).toBe(false)
  })

  it('says the file is corrupt when a line does not parse', async () => {
    const { f } = await setup()
    writeFileSync(actionsFile(f), '{"id":"x"}\n')
    const r = await f.api.get('/api/calibration/actions')
    expect(r.status).toBe(422)
    expect(r.json().error.code).toBe('corrupt_record')
    expect(r.json().error.message).toMatch(/line 1/)
  })

  it('lives next to the reports, and the reports loader ignores it', async () => {
    const { f, record } = await setup()
    expect((await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'accepted', note: 'Both are fair.' })).status).toBe(201)
    expect(existsSync(actionsFile(f))).toBe(true)
    expect(listCalibrations(storePaths(f.workdir).calibration).map(c => c.calibrationId)).toEqual([record.calibrationId])
    expect((await f.api.get('/api/calibration')).json<CalibrationResponse>().latest!.calibrationId).toBe(record.calibrationId)
  })
})

describe('POST /api/calibration/actions: validation', () => {
  it('writes one line with the rubric version on disk, and refuses unknown fields and kinds', async () => {
    const { f, record } = await setup()
    const r = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'judge-mistake', note: '  The rule says ask first.  ' })
    expect(r.status).toBe(201)
    const { action, label } = r.json<CalibrationActionResponse>()
    expect(label).toBeNull()
    expect(action).toMatchObject({ itemId: ONE, calibrationId: record.calibrationId, kind: 'judge-mistake', note: 'The rule says ask first.', rubricVersion: '1' })
    expect(action.labelId).toBeUndefined()
    expect(listCalibrationActions(actionsFile(f))).toEqual([action])

    expect((await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'accepted', note: 'x', apiKey: 'k' })).status).toBe(400)
    expect((await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'shrugged', note: 'x' })).status).toBe(400)
    expect((await post(f, { itemId: ONE, calibrationId: '../etc', kind: 'accepted', note: 'x' })).status).toBe(400)
    expect(listCalibrationActions(actionsFile(f))).toHaveLength(1)
  })

  it('needs a non-blank note on every kind but reopened', async () => {
    const { f, record } = await setup()
    for (const kind of ['rubric-reworded', 'judge-mistake', 'accepted']) {
      for (const note of [undefined, '', '   ']) {
        const r = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind, ...(note !== undefined ? { note } : {}) })
        expect(r.status, `${kind} ${JSON.stringify(note)}`).toBe(400)
        expect(r.json().error.message).toMatch(/A note is required/)
      }
    }
    expect(existsSync(actionsFile(f))).toBe(false)
    expect((await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'reopened' })).status).toBe(201)
  })

  it('refuses an unknown calibration, and an item that is not a disagreement in it', async () => {
    const { f, record } = await setup()
    const missing = await post(f, { itemId: ONE, calibrationId: '20261101T000000Z-nope', kind: 'accepted', note: 'x' })
    expect(missing.status).toBe(404)
    expect(missing.json().error.code).toBe('not_found')
    for (const itemId of [AGREED, 'run-9:confirms']) {
      const r = await post(f, { itemId, calibrationId: record.calibrationId, kind: 'accepted', note: 'x' })
      expect(r.status, itemId).toBe(422)
      expect(r.json().error.code).toBe('not_a_disagreement')
    }
    expect(existsSync(actionsFile(f))).toBe(false)
  })
})

describe('POST /api/calibration/actions: rubric-reworded', () => {
  it('is refused while the rubric on disk is at the version the calibration measured, and accepted once it is raised', async () => {
    const { f, record } = await setup()
    const r = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'rubric-reworded', note: 'Said what counts as asking.' })
    expect(r.status).toBe(409)
    expect(r.json().error).toEqual({
      code: 'rubric_not_reworded',
      message: 'The rubric is still at version 1, the version this calibration measured. Save your rewording and raise the version first.',
    })
    expect(existsSync(actionsFile(f))).toBe(false)

    writeFileSync(rubricFile(f), readFileSync(rubricFile(f), 'utf8').replace('version: 1', 'version: 2').replace('Asks for confirmation', 'Asks for a yes'))
    const ok = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'rubric-reworded', note: 'Said what counts as asking.' })
    expect(ok.status).toBe(201)
    expect(ok.json<CalibrationActionResponse>().action.rubricVersion).toBe('2')
  })
})

describe('POST /api/calibration/actions: the test split', () => {
  it('refuses every kind, undo included, with the held-out message, and writes nothing', async () => {
    const { f, record } = await setup({ split: 'test' })
    for (const body of [
      { kind: 'rubric-reworded', note: 'x' },
      { kind: 'label-changed', verdict: 'pass', critique: 'x' },
      { kind: 'judge-mistake', note: 'x' },
      { kind: 'accepted', note: 'x' },
      { kind: 'reopened' },
    ]) {
      const r = await post(f, { itemId: ONE, calibrationId: record.calibrationId, ...body })
      expect(r.status, body.kind).toBe(409)
      expect(r.json().error).toEqual({ code: 'held_out_split', message: HELD_OUT })
    }
    expect(existsSync(actionsFile(f))).toBe(false)
    expect(listLabels(labelsFile(f))).toHaveLength(3)
  })
})

describe('POST /api/calibration/actions: label-changed', () => {
  it('revises the label through the revise path, keeps the blind label, and records the new label\'s id', async () => {
    const { f, record } = await setup()
    const r = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'label-changed', verdict: 'pass', critique: ' Turn 2 asks "Shall I book it?". ' })
    expect(r.status).toBe(201)
    const { action, label } = r.json<CalibrationActionResponse>()
    expect(label).toMatchObject({ id: `${ONE}~r1`, replaces: ONE, verdict: 'pass', critique: 'Turn 2 asks "Shall I book it?".', labeler: 'ann', group: 'run-1', sampled_by: 'random' })
    expect(action).toMatchObject({ kind: 'label-changed', labelId: `${ONE}~r1`, note: 'Turn 2 asks "Shall I book it?".', rubricVersion: '1' })
    const lines = listLabels(labelsFile(f))
    expect(lines).toHaveLength(4)
    expect(lines.find(l => l.id === ONE)).toMatchObject({ verdict: 'fail', critique: `First look at ${ONE}.` }) // the blind label stays

    // A name can be given, and a second change follows the chain.
    const again = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'label-changed', verdict: 'fail', critique: 'Back to fail.', labeler: 'bo' })
    expect(again.json<CalibrationActionResponse>().label).toMatchObject({ id: `${ONE}~r2`, replaces: `${ONE}~r1`, labeler: 'bo' })
  })

  it('needs a verdict and a critique', async () => {
    const { f, record } = await setup()
    const noVerdict = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'label-changed', critique: 'x' })
    expect(noVerdict.status).toBe(400)
    expect(noVerdict.json().error.message).toMatch(/needs a verdict/)
    const noCritique = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'label-changed', verdict: 'pass', critique: '  ', note: 'a note is not a critique' })
    expect(noCritique.status).toBe(400)
    expect(noCritique.json().error.message).toMatch(/needs a critique/)
    expect(listLabels(labelsFile(f))).toHaveLength(3)
    expect(existsSync(actionsFile(f))).toBe(false)
  })

  it('writes no action when the revise is refused', async () => {
    const { f, record } = await setup()
    // The same verdict and critique as the current label: the revise path says no_change.
    const same = await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'label-changed', verdict: 'fail', critique: `First look at ${ONE}.` })
    expect(same.status).toBe(422)
    expect(same.json().error.code).toBe('no_change')
    expect(existsSync(actionsFile(f))).toBe(false)

    // A disagreement whose label is gone from the file: the revise path says not_labelled.
    writeFileSync(labelsFile(f), readFileSync(labelsFile(f), 'utf8').split('\n').filter(l => !l.includes(TWO)).join('\n'))
    const unlabelled = await post(f, { itemId: TWO, calibrationId: record.calibrationId, kind: 'label-changed', verdict: 'fail', critique: 'x' })
    expect(unlabelled.status).toBe(404)
    expect(unlabelled.json().error.code).toBe('not_labelled')
    expect(existsSync(actionsFile(f))).toBe(false)
    expect(listLabels(labelsFile(f))).toHaveLength(2)
  })
})

describe('the latest action wins', () => {
  it('takes the last line per item, and reopened brings the item back to To do', async () => {
    const { f, record } = await setup()
    const id = record.calibrationId
    await post(f, { itemId: ONE, calibrationId: id, kind: 'accepted', note: 'Fair.' })
    await post(f, { itemId: ONE, calibrationId: id, kind: 'judge-mistake', note: 'On reflection, the judge missed it.' })
    await post(f, { itemId: TWO, calibrationId: id, kind: 'accepted', note: 'Fair.' })
    let body = await getActions(f)
    expect(body.actions.map(a => a.kind)).toEqual(['accepted', 'judge-mistake', 'accepted'])
    expect(body.items[ONE]).toMatchObject({ status: 'actioned', action: { kind: 'judge-mistake' } })
    expect(body.items[TWO]).toMatchObject({ status: 'actioned', action: { kind: 'accepted' } })

    await post(f, { itemId: ONE, calibrationId: id, kind: 'reopened' })
    body = await getActions(f)
    expect(body.actions).toHaveLength(4)
    expect(body.items[ONE]).toMatchObject({ status: 'todo', action: { kind: 'reopened', note: '' } })
    expect(body.items[TWO]!.status).toBe('actioned')
  })

  it('measures each item against the latest calibration: still disagrees, agrees now, or not measured', async () => {
    const { f, record } = await setup()
    await post(f, { itemId: ONE, calibrationId: record.calibrationId, kind: 'judge-mistake', note: 'Missed it.' })
    await post(f, { itemId: TWO, calibrationId: record.calibrationId, kind: 'accepted', note: 'Fair.' })

    // A newer dev run: ONE still disagrees, TWO now agrees.
    const newer = saveReport(f, [item(ONE, 'fail', 'pass'), item(TWO, 'pass', 'pass')], { at: '2026-11-13T10:00:00.000Z', rubricVersion: '2' })
    let body = await getActions(f)
    expect(body.latestCalibrationId).toBe(newer.calibrationId)
    expect(body.items[ONE]!.status).toBe('still_disagrees')
    expect(body.items[TWO]!.status).toBe('agrees_now')

    // Acting again on the newer report brings ONE back to actioned.
    expect((await post(f, { itemId: ONE, calibrationId: newer.calibrationId, kind: 'accepted', note: 'Still fair.' })).status).toBe(201)
    expect((await getActions(f)).items[ONE]!.status).toBe('actioned')

    // A newer calibration of another rubric did not measure these items.
    saveReport(f, [item('run-7:other', 'pass', 'fail')], { at: '2026-11-14T10:00:00.000Z', rubricId: 'other' })
    body = await getActions(f)
    expect(body.items[ONE]!.status).toBe('not_measured')
  })
})

describe('calibrationItemStates', () => {
  const a = (over: Partial<CalibrationAction>): CalibrationAction => ({ id: 'a', itemId: ONE, calibrationId: 'c1', kind: 'accepted', note: 'n', rubricVersion: '1', at: '2026-11-12T10:00:00.000Z', ...over })
  it('is empty with no actions, and treats every item as not measured with no calibration', () => {
    expect(calibrationItemStates([], null)).toEqual({})
    expect(calibrationItemStates([a({})], null)[ONE]!.status).toBe('not_measured')
    expect(latestActionByItem([a({ id: '1' }), a({ id: '2', kind: 'reopened', note: '' })]).get(ONE)!.id).toBe('2')
  })
})
