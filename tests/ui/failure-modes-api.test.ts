import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readFailureModes, wilsonInterval } from '../../src/index.js'
import type { FailureModeResponse, FailureModesResponse, NoteResponse } from '../../src/ui/api-types.js'
import { fixture, raw, type Fixture } from './harness.js'
import { nonTestRunIds, saveSuite } from './records.js'

// GET, POST, PATCH and merge on /api/failure-modes, in a temporary workdir with invented runs and notes.

const fixtures: Fixture[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(f => f.stop()))
})

const modesFile = (f: Fixture) => join(f.workdir, '.evals', 'failure-modes.json')

/** Five conversations read at random (three with notes, two clean), and one flagged read with a note. */
async function seeded() {
  const f = await fixture()
  fixtures.push(f)
  const ids = nonTestRunIds(6, 'fm')
  saveSuite(f.workdir, ids.map((runId, i) => ({ runId, criteria: { c: i === 5 ? ('fail' as const) : ('pass' as const) } })), { suiteId: 'suite-1' })
  const add = async (runId: string, text: string, source: 'random' | 'flagged' = 'random') =>
    (await f.api.post('/api/notes', { runId, kind: 'note', text, author: 'Robin', source })).json<NoteResponse>().note.id
  const notes = {
    twiceA: await add(ids[0]!, 'Asked for the birth date twice.'),
    twiceB: await add(ids[1]!, 'Asked for the date of birth again.'),
    long: await add(ids[2]!, 'The reply was three paragraphs long.'),
    flagged: await add(ids[5]!, 'Asked for the birth date twice, then booked anyway.', 'flagged'),
  }
  for (const runId of [ids[3], ids[4]]) await f.api.post('/api/notes', { runId, kind: 'clean', author: 'Robin', source: 'random' })
  return { f, ids, notes }
}

const get = async (f: Fixture) => (await f.api.get('/api/failure-modes')).json<FailureModesResponse>()
const create = (f: Fixture, body: Record<string, unknown>) => f.api.post('/api/failure-modes', body)

describe('GET /api/failure-modes', () => {
  it('is empty with no file, and lists every note as ungrouped', async () => {
    const { f, notes } = await seeded()
    const r = await get(f)
    expect(r.modes).toEqual([])
    expect(r.ungrouped.sort()).toEqual(Object.values(notes).sort())
    expect(r.reads).toMatchObject({ read: 6, bySampling: { random: 5, flagged: 1, chosen: 0 }, clean: 2, notes: 4 })
    expect(existsSync(modesFile(f))).toBe(false)
  })

  it('says the file is corrupt when it does not parse', async () => {
    const { f } = await seeded()
    writeFileSync(modesFile(f), '{nope')
    const r = await f.api.get('/api/failure-modes')
    expect(r.status).toBe(422)
    expect(r.json().error.code).toBe('corrupt_record')
  })
})

describe('creating, changing and merging modes', () => {
  it('creates a mode with notes, and counts it over random reads only', async () => {
    const { f, notes } = await seeded()
    const res = await create(f, { name: 'Asks for the birth date twice', noteIds: [notes.twiceA, notes.twiceB, notes.flagged] })
    expect(res.status).toBe(201)
    const { mode } = res.json<FailureModeResponse>()
    expect(mode).toMatchObject({ name: 'Asks for the birth date twice', status: 'open', noteIds: [notes.twiceA, notes.twiceB, notes.flagged] })
    expect(readFailureModes(modesFile(f)).modes).toEqual([mode])

    const r = await get(f)
    expect(r.modes[0]).toMatchObject({ id: mode.id, conversations: { random: 2, flagged: 1, chosen: 0 }, share: { rate: 2 / 5, of: 5 } })
    expect(r.modes[0]!.share.interval).toEqual(wilsonInterval(2, 5))
    expect(r.ungrouped).toEqual([notes.long])
  })

  it('validates the body and writes nothing when it refuses', async () => {
    const { f, notes } = await seeded()
    await create(f, { name: 'Too long' })
    const before = readFileSync(modesFile(f), 'utf8')
    const bad: [Record<string, unknown>, number, string][] = [
      [{ name: ' ' }, 400, 'bad_request'],
      [{ name: 'X', status: 'fixed' }, 400, 'bad_request'],
      [{ name: 'too  LONG' }, 409, 'duplicate_mode'],
      [{ name: 'Other', noteIds: ['no-such-note'] }, 422, 'unknown_note'],
    ]
    for (const [body, status, code] of bad) {
      const r = await create(f, body)
      expect(r.status, JSON.stringify(body)).toBe(status)
      expect(r.json().error.code).toBe(code)
    }
    // A clean mark is not a note.
    const clean = (await f.api.get('/api/notes')).json<{ notes: { noteId: string; kind: string }[] }>().notes.find(n => n.kind === 'clean')!
    expect((await create(f, { name: 'Other', noteIds: [clean.noteId] })).status).toBe(422)
    expect(readFileSync(modesFile(f), 'utf8')).toBe(before)
    expect(notes.long).toBeTruthy()
  })

  it('renames, describes, adds and removes notes with PATCH, and a note can be in two modes', async () => {
    const { f, notes } = await seeded()
    const a = (await create(f, { name: 'Asks twice', noteIds: [notes.twiceA] })).json<FailureModeResponse>().mode
    const b = (await create(f, { name: 'Repeats questions', noteIds: [notes.twiceA] })).json<FailureModeResponse>().mode
    const res = await f.api.patch(`/api/failure-modes/${a.id}`, { name: 'Asks for the birth date twice', description: 'Asks again for something already given.', addNoteIds: [notes.twiceB], removeNoteIds: [notes.twiceA] })
    expect(res.status).toBe(200)
    expect(res.json<FailureModeResponse>().mode).toMatchObject({ name: 'Asks for the birth date twice', description: 'Asks again for something already given.', noteIds: [notes.twiceB] })
    await f.api.patch(`/api/failure-modes/${a.id}`, { addNoteIds: [notes.twiceA] })
    const r = await get(f)
    expect(r.modes.find(m => m.id === a.id)!.noteIds).toEqual([notes.twiceB, notes.twiceA])
    expect(r.modes.find(m => m.id === b.id)!.noteIds).toEqual([notes.twiceA])

    const errors: [string, Record<string, unknown>, number, string][] = [
      [a.id, {}, 400, 'bad_request'],
      [a.id, { name: 'Asks for the birth date twice' }, 422, 'no_change'],
      [a.id, { name: 'repeats questions' }, 409, 'duplicate_mode'],
      [a.id, { addNoteIds: ['nope'] }, 422, 'unknown_note'],
      [a.id, { removeNoteIds: [notes.long] }, 400, 'bad_request'],
      [a.id, { status: 'tested' }, 400, 'bad_request'],
      ['no-such-mode', { name: 'x' }, 404, 'not_found'],
    ]
    for (const [id, body, status, code] of errors) {
      const e = await f.api.patch(`/api/failure-modes/${id}`, body)
      expect(e.status, JSON.stringify(body)).toBe(status)
      expect(e.json().error.code).toBe(code)
    }
  })

  it('merges one mode into another and keeps every note', async () => {
    const { f, notes } = await seeded()
    const a = (await create(f, { name: 'Bad booking', noteIds: [notes.twiceA, notes.long] })).json<FailureModeResponse>().mode
    const b = (await create(f, { name: 'Booking issue', description: 'Books the wrong day.', noteIds: [notes.twiceA, notes.twiceB] })).json<FailureModeResponse>().mode
    expect((await get(f)).similarNames).toEqual([[a.id, b.id]])
    const res = await f.api.post(`/api/failure-modes/${b.id}/merge`, { into: a.id })
    expect(res.status).toBe(200)
    expect(res.json<FailureModeResponse>().mode).toMatchObject({ id: a.id, name: 'Bad booking', description: 'Books the wrong day.', noteIds: [notes.twiceA, notes.long, notes.twiceB] })
    const r = await get(f)
    expect(r.modes.map(m => m.id)).toEqual([a.id])
    expect(r.similarNames).toEqual([])
    for (const [id, body, status] of [[a.id, { into: a.id }, 400], ['gone', { into: a.id }, 404], [a.id, { into: 'gone' }, 404], [a.id, {}, 400]] as const) {
      expect((await f.api.post(`/api/failure-modes/${id}/merge`, body)).status, `${id} ${JSON.stringify(body)}`).toBe(status)
    }
  })

  it('keeps a mode working when one of its notes is edited, and stops counting a deleted one', async () => {
    const { f, notes } = await seeded()
    const m = (await create(f, { name: 'Asks twice', noteIds: [notes.twiceA, notes.twiceB] })).json<FailureModeResponse>().mode
    await f.api.post(`/api/notes/${notes.twiceA}/revise`, { author: 'Robin', text: 'Asked for the birth date three times.' })
    await f.api.post(`/api/notes/${notes.twiceB}/revise`, { author: 'Robin', delete: true })
    const view = (await get(f)).modes.find(x => x.id === m.id)!
    expect(view.liveNoteIds).toEqual([notes.twiceA])
    expect(view.conversations.random).toBe(1)
    expect((await get(f)).notes.find(n => n.noteId === notes.twiceA)!.text).toBe('Asked for the birth date three times.')
  })

  it('shows new modes per batch of ten conversations read', async () => {
    const { f, notes } = await seeded()
    await create(f, { name: 'Asks twice', noteIds: [notes.twiceA] })
    await create(f, { name: 'Too long', noteIds: [notes.long] })
    expect((await get(f)).discovery).toEqual({ batchSize: 10, batches: [{ from: 1, to: 6, newModes: 2, complete: false }], quietStreak: 0 })
  })

  it('needs the token, and PATCH is the only way to change a mode', async () => {
    const { f } = await seeded()
    expect((await raw(f.ui, '/api/failure-modes')).status).toBe(401)
    expect((await raw(f.ui, '/api/failure-modes/x', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401)
    expect((await f.api.post('/api/failure-modes/x', { name: 'y' })).status).toBe(405)
  })
})
