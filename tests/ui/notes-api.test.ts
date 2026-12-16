import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listNotes, splitOfRun } from '../../src/index.js'
import type { NoteResponse, NotesResponse, ReadQueueResponse } from '../../src/ui/api-types.js'
import { fixture, raw, type Fixture } from './harness.js'
import { critiqueOf, nonTestRunIds, runIdIn, saveSuite, type RunSpec } from './records.js'

// The read queue and the notes endpoints, in a temporary workdir with invented runs.

const fixtures: Fixture[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(f => f.stop()))
})

const notesFile = (f: Fixture) => join(f.workdir, '.evals', 'notes.jsonl')

/** A server with six saved runs outside the test split (half failing a criterion, one errored) and one test-split run. */
async function seeded() {
  const f = await fixture()
  fixtures.push(f)
  const ids = nonTestRunIds(6, 'conv')
  const test = runIdIn('test', 'held')
  const specs: RunSpec[] = [
    ...ids.map((runId, i) => ({
      runId,
      scenario: `scenario-${i % 3}`,
      criteria: { 'confirms-before-acting': i % 2 === 0 ? ('fail' as const) : ('pass' as const) },
      turns: [
        { role: 'user' as const, content: `Hello from ${runId}` },
        { role: 'assistant' as const, content: `Reply in ${runId}`, toolCalls: [{ name: 'find_slot', arguments: { day: 'Friday' }, result: { status: 'ok' } }] },
        { role: 'user' as const, content: 'Thanks' },
      ],
    })),
    { runId: test, scenario: 'scenario-0', criteria: { 'confirms-before-acting': 'fail' } },
  ]
  specs[1] = { ...specs[1]!, status: 'error', error: 'The target timed out.', criteria: {} }
  saveSuite(f.workdir, specs, { suiteId: 'suite-1' })
  return { f, ids, test, failing: [ids[0]!, ids[1]!, ids[2]!, ids[4]!] }
}

const readQueue = async (f: Fixture, query = '') => (await f.api.get(`/api/read-queue${query}`)).json<ReadQueueResponse>()
const postNote = (f: Fixture, body: Record<string, unknown>) => f.api.post('/api/notes', { author: 'Robin', ...body })

describe('GET /api/read-queue', () => {
  it('is blind: no verdict, critique, score, status or check result anywhere in the response, for either source', async () => {
    const { f, ids } = await seeded()
    for (const source of ['random', 'flagged']) {
      const res = await f.api.get(`/api/read-queue?source=${source}&includeTest=true&limit=200`)
      expect(res.status).toBe(200)
      expect(res.text).not.toContain('JUDGE-CRITIQUE')
      for (const id of ids) expect(res.text).not.toContain(critiqueOf(id, 'confirms-before-acting'))
      expect(res.text).not.toContain('The target timed out.')
      expect(res.text).not.toMatch(/verdict|critique|graders|"score"|goalAchieved|confirms-before-acting|"reason"/i)
      const body = res.json<ReadQueueResponse>()
      expect(body.items.length).toBeGreaterThan(0)
      for (const item of body.items) {
        expect(Object.keys(item).sort()).toEqual(['conversationDate', 'runId', 'scenarioId', 'split', 'startedAt', 'suiteId', 'turns'])
        expect(item.turns[0]!.role).toBe('user')
      }
    }
  })

  it('reads at random by default, across scenarios, and leaves the test split out', async () => {
    const { f, ids, test } = await seeded()
    const body = await readQueue(f)
    expect(body).toMatchObject({ source: 'random', includeTest: false })
    expect(body.items.map(i => i.runId).sort()).toEqual([...ids].sort())
    expect(body.items.map(i => i.runId)).not.toContain(test)
    expect(new Set(body.items.slice(0, 3).map(i => i.scenarioId)).size).toBe(3)
    expect(body.stats).toEqual({ total: 6, read: 0, unread: 6, testExcluded: 1 })
    expect(body.messages.join(' ')).toMatch(/1 unread test-split conversations are left out/)
    // The tool call and its result are there: they are part of the conversation.
    expect(body.items[0]!.turns[1]!.toolCalls).toEqual([{ name: 'find_slot', arguments: { day: 'Friday' }, result: { status: 'ok' } }])
  })

  it('includes the test split only when asked, and marks those conversations', async () => {
    const { f, test } = await seeded()
    const body = await readQueue(f, '?includeTest=true')
    expect(body.includeTest).toBe(true)
    expect(body.items.find(i => i.runId === test)!.split).toBe('test')
    expect(body.stats.testExcluded).toBe(0)
  })

  it('flagged holds the failed and errored runs only', async () => {
    const { f, failing } = await seeded()
    const body = await readQueue(f, '?source=flagged')
    expect(body.items.map(i => i.runId).sort()).toEqual([...failing].sort())
  })

  it('leaves out conversations that already have a note or clean mark', async () => {
    const { f, ids } = await seeded()
    expect((await postNote(f, { runId: ids[3], kind: 'clean', source: 'random' })).status).toBe(201)
    const body = await readQueue(f)
    expect(body.items.map(i => i.runId)).not.toContain(ids[3])
    expect(body.stats).toMatchObject({ read: 1, unread: 5 })
  })

  it('refuses a bad source, includeTest or limit', async () => {
    const { f } = await seeded()
    for (const q of ['?source=all', '?includeTest=maybe', '?limit=0', '?limit=500']) {
      const r = await f.api.get(`/api/read-queue${q}`)
      expect(r.status, q).toBe(400)
      expect(r.json().error.code).toBe('bad_request')
    }
  })

  it('says when there are no runs yet', async () => {
    const f = await fixture()
    fixtures.push(f)
    const body = await readQueue(f)
    expect(body.items).toEqual([])
    expect(body.messages).toEqual(['There are no saved runs yet. Run some scenarios first.'])
  })
})

describe('POST /api/notes', () => {
  it('saves a note with what the server decides: suite, scenario, split and sampling', async () => {
    const { f, ids } = await seeded()
    const r = await postNote(f, { runId: ids[0], kind: 'note', text: '  Asked for the birth date twice.  ', turn: 1, source: 'random' })
    expect(r.status).toBe(201)
    const { note } = r.json<NoteResponse>()
    expect(note).toMatchObject({
      runId: ids[0], suiteId: 'suite-1', scenarioId: 'scenario-0', kind: 'note', text: 'Asked for the birth date twice.', turn: 1,
      sampledBy: 'random', split: splitOfRun(ids[0]!), author: 'Robin',
    })
    expect(listNotes(notesFile(f))).toEqual([note])
  })

  it('records a note with no source as chosen, and a later note keeps the first one\'s sampling', async () => {
    const { f, ids } = await seeded()
    expect((await postNote(f, { runId: ids[2], kind: 'note', text: 'One.' })).json<NoteResponse>().note.sampledBy).toBe('chosen')
    expect((await postNote(f, { runId: ids[2], kind: 'note', text: 'Two.', source: 'random' })).json<NoteResponse>().note.sampledBy).toBe('chosen')
  })

  it('accepts flagged only for a flagged conversation', async () => {
    const { f, ids } = await seeded()
    expect((await postNote(f, { runId: ids[0], kind: 'note', text: 'x', source: 'flagged' })).json<NoteResponse>().note.sampledBy).toBe('flagged')
    const r = await postNote(f, { runId: ids[3], kind: 'note', text: 'x', source: 'flagged' })
    expect(r.status).toBe(422)
    expect(r.json().error.code).toBe('item_not_in_queue')
  })

  it('validates the body and writes nothing when it refuses', async () => {
    const { f, ids } = await seeded()
    const bad: [Record<string, unknown>, number, RegExp | string][] = [
      [{ runId: ids[0], kind: 'note', text: '   ' }, 400, /needs text/],
      [{ runId: ids[0], kind: 'note' }, 400, /needs text/],
      [{ runId: ids[0], kind: 'clean', text: 'all good' }, 400, /no text and no turn/],
      [{ runId: ids[0], kind: 'clean', turn: 1 }, 400, /no text and no turn/],
      [{ runId: ids[0], kind: 'note', text: 'x', turn: 7 }, 400, /no turn 7/],
      [{ runId: ids[0], kind: 'note', text: 'x', author: ' ' }, 400, /author/],
      [{ runId: ids[0], kind: 'note', text: 'x', sampledBy: 'random' }, 400, /sampledBy/],
      [{ runId: ids[0], kind: 'note', text: 'x', split: 'train' }, 400, /split/],
      [{ runId: ids[0], kind: 'maybe', text: 'x' }, 400, /kind/],
      [{ runId: 'no-such-run', kind: 'note', text: 'x' }, 404, /No saved conversation/],
    ]
    for (const [body, status, msg] of bad) {
      const r = await postNote(f, body)
      expect(r.status, JSON.stringify(body)).toBe(status)
      expect(r.json().error.message).toMatch(msg)
    }
    expect(existsSync(notesFile(f))).toBe(false)
  })

  it('keeps clean marks and notes apart on one conversation', async () => {
    const { f, ids } = await seeded()
    expect((await postNote(f, { runId: ids[3], kind: 'clean' })).status).toBe(201)
    for (const body of [{ runId: ids[3], kind: 'clean' }, { runId: ids[3], kind: 'note', text: 'x' }]) {
      const r = await postNote(f, body)
      expect(r.status).toBe(409)
      expect(r.json().error.code).toBe('note_conflict')
    }
    await postNote(f, { runId: ids[4], kind: 'note', text: 'x' })
    expect((await postNote(f, { runId: ids[4], kind: 'clean' })).json().error.message).toMatch(/has notes/)
  })

  it('says the file is corrupt, and appends nothing, when a line does not parse', async () => {
    const { f, ids } = await seeded()
    writeFileSync(notesFile(f), '{"id":"x"}\n')
    const r = await postNote(f, { runId: ids[0], kind: 'note', text: 'x' })
    expect(r.status).toBe(422)
    expect(r.json().error.code).toBe('corrupt_record')
    expect(readFileSync(notesFile(f), 'utf8')).toBe('{"id":"x"}\n')
    expect((await f.api.get('/api/read-queue')).status).toBe(422)
  })
})

describe('GET /api/notes and POST /api/notes/:id/revise', () => {
  it('edits and deletes by appending, keeps every version, and lists the current ones', async () => {
    const { f, ids } = await seeded()
    const first = (await postNote(f, { runId: ids[0], kind: 'note', text: 'Asked twice.', turn: 0, source: 'random' })).json<NoteResponse>().note
    await postNote(f, { runId: ids[5], kind: 'note', text: 'Too long a reply.', source: 'random' })

    const edit = await f.api.post(`/api/notes/${first.id}/revise`, { author: 'Kai', text: 'Asked three times.', turn: null })
    expect(edit.status).toBe(201)
    const edited = edit.json<NoteResponse>().note
    expect(edited).toMatchObject({ id: `${first.id}~r1`, replaces: first.id, text: 'Asked three times.', author: 'Kai', sampledBy: 'random', runId: ids[0] })
    expect(edited.turn).toBeUndefined()

    let list = (await f.api.get(`/api/notes?runId=${ids[0]}`)).json<NotesResponse>()
    expect(list.notes).toHaveLength(1)
    expect(list.notes[0]).toMatchObject({ noteId: first.id, id: edited.id, revisions: 1 })
    expect(list.history[first.id]!.map(n => n.text)).toEqual(['Asked twice.'])
    expect(list.stats).toMatchObject({ read: 2, notes: 2, bySampling: { random: 2, flagged: 0, chosen: 0 } })

    const del = await f.api.post(`/api/notes/${first.id}/revise`, { author: 'Kai', delete: true })
    expect(del.status).toBe(201)
    expect(del.json<NoteResponse>().note).toMatchObject({ deleted: true, text: 'Asked three times.', replaces: edited.id })
    list = (await f.api.get('/api/notes')).json<NotesResponse>()
    expect(list.notes.map(n => n.runId)).toEqual([ids[5]])
    expect(listNotes(notesFile(f))).toHaveLength(4) // nothing was removed from the file
    // The conversation is unread again.
    expect((await readQueue(f)).items.map(i => i.runId)).toContain(ids[0])

    const again = await f.api.post(`/api/notes/${first.id}/revise`, { author: 'Kai', text: 'x' })
    expect(again.status).toBe(409)
    expect(again.json().error.code).toBe('note_conflict')
  })

  it('refuses a change that changes nothing, a blank text, an unknown note and edits to a clean mark', async () => {
    const { f, ids } = await seeded()
    const n = (await postNote(f, { runId: ids[0], kind: 'note', text: 'Same.' })).json<NoteResponse>().note
    const clean = (await postNote(f, { runId: ids[3], kind: 'clean' })).json<NoteResponse>().note
    const same = await f.api.post(`/api/notes/${n.id}/revise`, { author: 'Robin', text: ' Same. ' })
    expect(same.status).toBe(422)
    expect(same.json().error.code).toBe('no_change')
    expect((await f.api.post(`/api/notes/${n.id}/revise`, { author: 'Robin', text: ' ' })).status).toBe(400)
    expect((await f.api.post(`/api/notes/${n.id}/revise`, { author: 'Robin', turn: 9 })).status).toBe(400)
    expect((await f.api.post(`/api/notes/${n.id}/revise`, { author: 'Robin', delete: true, text: 'x' })).status).toBe(400)
    expect((await f.api.post(`/api/notes/${n.id}/revise`, { author: 'Robin', kind: 'clean' })).status).toBe(400)
    expect((await f.api.post('/api/notes/nope/revise', { author: 'Robin', text: 'x' })).status).toBe(404)
    expect((await f.api.post(`/api/notes/${clean.id}/revise`, { author: 'Robin', text: 'x' })).json().error.message).toMatch(/Delete it instead/)
    expect((await f.api.post(`/api/notes/${clean.id}/revise`, { author: 'Robin', delete: true })).status).toBe(201)
    expect(listNotes(notesFile(f))).toHaveLength(3)
  })

  it('needs the token, like every endpoint', async () => {
    const { f } = await seeded()
    expect((await raw(f.ui, '/api/notes')).status).toBe(401)
    expect((await raw(f.ui, '/api/read-queue')).status).toBe(401)
  })
})
