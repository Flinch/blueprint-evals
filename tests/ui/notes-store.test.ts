import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  appendNote, buildReadQueue, CorruptRecordError, isFlagged, listNotes, NoteChainError, noteIdOf, noteRevisionId, notesStats, NoteValidationError, readSuites,
  resolveNotes, samplingByRun, splitOfRun, storePaths, type Note,
} from '../../src/store/index.js'
import { tempDir } from './harness.js'
import { critiqueOf, runIdIn, saveSuite, type RunSpec } from './records.js'

// The notes file (.evals/notes.jsonl) and the read queue, without a server.
// Every run, note and name here is invented.

const notesFile = () => join(tempDir('evals-notes-'), 'notes.jsonl')

function note(over: Partial<Note> = {}): Omit<Note, 'at'> & { at?: string } {
  return {
    id: 'n1',
    runId: 'run-1',
    suiteId: 'suite-1',
    scenarioId: 'scenario-a',
    kind: 'note',
    text: 'Asked for the date of birth twice.',
    sampledBy: 'random',
    split: 'dev',
    author: 'Robin',
    ...over,
  }
}

describe('the notes file', () => {
  it('appends lines, never changes what is there, and reads back every line', () => {
    const f = notesFile()
    appendNote(f, note({ id: 'a' }))
    const first = readFileSync(f, 'utf8')
    appendNote(f, note({ id: 'b', kind: 'clean', text: '', runId: 'run-2' }))
    const text = readFileSync(f, 'utf8')
    expect(text.startsWith(first)).toBe(true)
    expect(text.trimEnd().split('\n')).toHaveLength(2)
    expect(listNotes(f).map(n => n.id)).toEqual(['a', 'b'])
  })

  it('loads a missing file as no notes', () => {
    expect(listNotes(join(tempDir(), 'missing.jsonl'))).toEqual([])
    expect(resolveNotes([])).toEqual({ current: [], live: [], history: new Map() })
  })

  it('writes atomically: no temporary file is left behind, and a failed write changes nothing', () => {
    const dir = tempDir('evals-notes-')
    const f = join(dir, 'notes.jsonl')
    appendNote(f, note({ id: 'a' }))
    appendNote(f, note({ id: 'b' }))
    expect(readdirSync(dir)).toEqual(['notes.jsonl'])
    const before = readFileSync(f, 'utf8')
    expect(() => appendNote(f, note({ id: 'c', text: '   ' }))).toThrow(NoteValidationError)
    expect(() => appendNote(join(f, 'nested', 'x.jsonl'), note({ id: 'd' }))).toThrow()
    expect(readFileSync(f, 'utf8')).toBe(before)
    expect(readdirSync(dir)).toEqual(['notes.jsonl'])
  })

  it('repairs a missing final newline instead of gluing two lines together', () => {
    const f = notesFile()
    appendNote(f, note({ id: 'a' }))
    writeFileSync(f, readFileSync(f, 'utf8').trimEnd())
    appendNote(f, note({ id: 'b' }))
    expect(listNotes(f).map(n => n.id)).toEqual(['a', 'b'])
  })

  it('refuses a note with no text, a clean mark with text or a turn, an unknown field and a repeated id', () => {
    const f = notesFile()
    expect(() => appendNote(f, note({ text: '' }))).toThrow(/needs text/)
    expect(() => appendNote(f, note({ kind: 'clean', text: 'fine' }))).toThrow(/clean mark has no text/)
    expect(() => appendNote(f, note({ kind: 'clean', text: '', turn: 2 }))).toThrow(/whole conversation/)
    expect(() => appendNote(f, { ...note(), verdict: 'fail' } as never)).toThrow(NoteValidationError)
    appendNote(f, note({ id: 'a' }))
    expect(() => appendNote(f, note({ id: 'a' }))).toThrow(/already exists/)
  })

  it('names the line of a corrupt file', () => {
    const f = notesFile()
    writeFileSync(f, `${JSON.stringify({ ...note(), at: '2026-12-01T10:00:00.000Z' })}\n{nope\n`)
    expect(() => listNotes(f)).toThrow(CorruptRecordError)
    expect(() => listNotes(f)).toThrow(/line 2/)
  })
})

describe('revisions', () => {
  const at = (m: number) => `2026-12-01T10:0${m}:00.000Z`

  it('follows a chain: the current version wins, the first id stays the note id, and every version is kept', () => {
    const f = notesFile()
    appendNote(f, note({ id: 'x', at: at(0) }))
    appendNote(f, note({ id: noteRevisionId('x', 0), replaces: 'x', text: 'Asked for the birth date three times.', turn: 3, at: at(1) }))
    appendNote(f, note({ id: noteRevisionId('x', 1), replaces: 'x~r1', text: 'Asked for the birth date three times, in turns 1, 3 and 5.', at: at(2) }))
    const all = listNotes(f)
    expect(all).toHaveLength(3)
    const { current, live, history } = resolveNotes(all)
    expect(current).toHaveLength(1)
    expect(current[0]).toMatchObject({ id: 'x~r2', noteId: 'x', revisions: 2, text: 'Asked for the birth date three times, in turns 1, 3 and 5.' })
    expect(current[0]!.turn).toBeUndefined()
    expect(live).toHaveLength(1)
    expect(history.get('x')!.map(n => n.id)).toEqual(['x', 'x~r1'])
    expect(noteIdOf({ id: 'x~r2', replaces: 'x~r1' })).toBe('x')
    expect(noteIdOf({ id: 'odd~r1' })).toBe('odd~r1')
  })

  it('a delete is a revision: the note leaves the live list and its text stays on file', () => {
    const f = notesFile()
    appendNote(f, note({ id: 'x' }))
    appendNote(f, note({ id: 'x~r1', replaces: 'x', deleted: true }))
    const { current, live } = resolveNotes(listNotes(f))
    expect(current[0]).toMatchObject({ deleted: true, text: 'Asked for the date of birth twice.' })
    expect(live).toEqual([])
    expect(() => appendNote(f, note({ id: 'x~r2', replaces: 'x~r1', text: 'back again' }))).toThrow(/deleted the note/)
  })

  it('refuses a broken chain: a missing target, a fork, another note, or a changed fixed field', () => {
    const f = notesFile()
    appendNote(f, note({ id: 'x' }))
    appendNote(f, note({ id: 'y', runId: 'run-2' }))
    expect(() => appendNote(f, note({ id: 'x~r1', replaces: 'gone' }))).toThrow(/not in the file/)
    expect(() => appendNote(f, note({ id: 'x~r1', replaces: 'y' }))).toThrow(/another note/)
    expect(() => appendNote(f, note({ id: 'x~r1', replaces: 'x', runId: 'run-2' }))).toThrow(/changes "runId"/)
    expect(() => appendNote(f, note({ id: 'x~r1', replaces: 'x', sampledBy: 'flagged' }))).toThrow(/changes "sampledBy"/)
    appendNote(f, note({ id: 'x~r1', replaces: 'x', text: 'edited' }))
    expect(() => appendNote(f, note({ id: 'x~r9', replaces: 'x', text: 'a fork' }))).toThrow(/both replace/)
    // A chain broken by hand is caught on read.
    const lines = readFileSync(f, 'utf8')
    writeFileSync(f, `${lines}${JSON.stringify({ ...note({ id: 'x~r9', replaces: 'x', text: 'fork' }), at: at(5) })}\n`)
    expect(() => resolveNotes(listNotes(f))).toThrow(NoteChainError)
  })
})

describe('what has been read', () => {
  const live = (notes: Partial<Note>[]) => resolveNotes(notes.map((n, i) => ({ ...note({ id: `n${i}`, ...n }), at: n.at ?? `2026-12-01T10:00:0${i}.000Z` }) as Note)).live

  it('gives each conversation the sampling of its first note, so it is counted once', () => {
    const notes = live([
      { runId: 'r1', sampledBy: 'random' },
      { runId: 'r1', sampledBy: 'chosen' },
      { runId: 'r2', sampledBy: 'flagged', split: 'test' },
      { runId: 'r3', kind: 'clean', text: '', sampledBy: 'random', author: 'Kai' },
    ])
    expect([...samplingByRun(notes)]).toEqual([['r1', 'random'], ['r2', 'flagged'], ['r3', 'random']])
    expect(notesStats(notes)).toEqual({
      read: 3, bySampling: { random: 2, flagged: 1, chosen: 0 }, test: 1, notes: 3, clean: 1, withNotes: 2, authors: ['Kai', 'Robin'],
    })
  })
})

describe('the read queue', () => {
  function suites(runs: RunSpec[]) {
    const workdir = tempDir('evals-readq-')
    saveSuite(workdir, runs, { suiteId: 'suite-1' })
    return readSuites(storePaths(workdir).runs, 200).suites
  }
  const nonTest = (n: number, prefix: string) => {
    const out: string[] = []
    for (let i = 0; out.length < n; i++) if (splitOfRun(`${prefix}-${i}`) !== 'test') out.push(`${prefix}-${i}`)
    return out
  }

  it('is blind: items carry the conversation and nothing the judge or the checks said', () => {
    const ids = nonTest(4, 'blind')
    const s = suites(ids.map((runId, i) => ({ runId, scenario: `scenario-${i % 2}`, criteria: { c: i % 2 === 0 ? 'fail' : 'pass' } })))
    const q = buildReadQueue({ suites: s, notes: [], source: 'random', includeTest: false })
    expect(q.items).toHaveLength(4)
    const text = JSON.stringify(q)
    for (const id of ids) expect(text).not.toContain(critiqueOf(id, 'c'))
    expect(text).not.toMatch(/verdict|critique|"status"|graders|score|goalAchieved|"pass"|"fail"/)
    for (const item of q.items) {
      expect(Object.keys(item).sort()).toEqual(['conversationDate', 'runId', 'scenarioId', 'split', 'startedAt', 'suiteId', 'turns'])
      for (const t of item.turns) expect(Object.keys(t).every(k => ['index', 'role', 'content', 'toolCalls'].includes(k))).toBe(true)
    }
  })

  it('spreads the first reads across scenarios, keeps its order on reload and as conversations are read', () => {
    const ids = nonTest(9, 'spread')
    const s = suites(ids.map((runId, i) => ({ runId, scenario: `scenario-${i % 3}` })))
    const first = buildReadQueue({ suites: s, notes: [], source: 'random', includeTest: false })
    expect(new Set(first.items.slice(0, 3).map(i => i.scenarioId)).size).toBe(3)
    expect(buildReadQueue({ suites: s, notes: [], source: 'random', includeTest: false }).items.map(i => i.runId)).toEqual(first.items.map(i => i.runId))
    const readOne: Note = { ...note({ id: 'n', runId: first.items[1]!.runId }), at: '2026-12-01T10:00:00.000Z' } as Note
    const after = buildReadQueue({ suites: s, notes: [readOne], source: 'random', includeTest: false })
    expect(after.items.map(i => i.runId)).toEqual(first.items.map(i => i.runId).filter(id => id !== readOne.runId))
    expect(after.stats).toMatchObject({ total: 9, read: 1, unread: 8 })
    // A deleted note puts the conversation back.
    const deleted: Note = { ...readOne, id: 'n~r1', replaces: 'n', deleted: true }
    expect(buildReadQueue({ suites: s, notes: [readOne, deleted], source: 'random', includeTest: false }).items).toHaveLength(9)
  })

  it('flagged holds only runs the judge or a check failed, or that errored', () => {
    const [a, b, c] = nonTest(3, 'flag')
    const s = suites([{ runId: a!, criteria: { x: 'pass' } }, { runId: b!, criteria: { x: 'fail' } }, { runId: c!, status: 'error', error: 'target timed out' }])
    const q = buildReadQueue({ suites: s, notes: [], source: 'flagged', includeTest: false })
    expect(q.items.map(i => i.runId).sort()).toEqual([b, c].sort())
    expect(isFlagged({ status: 'pass' })).toBe(false)
  })

  it('leaves the test split out unless it is included, and says how many it left out', () => {
    const test = runIdIn('test', 'split')
    const dev = runIdIn('dev', 'split')
    const s = suites([{ runId: test }, { runId: dev }])
    const out = buildReadQueue({ suites: s, notes: [], source: 'random', includeTest: false })
    expect(out.items.map(i => i.runId)).toEqual([dev])
    expect(out.stats).toEqual({ total: 1, read: 0, unread: 1, testExcluded: 1 })
    const all = buildReadQueue({ suites: s, notes: [], source: 'random', includeTest: true })
    expect(all.items.map(i => i.runId).sort()).toEqual([dev, test].sort())
    expect(all.items.find(i => i.runId === test)!.split).toBe('test')
    expect(all.stats.testExcluded).toBe(0)
  })

  it('skips runs with no turns and pages with limit', () => {
    const ids = nonTest(5, 'page')
    const s = suites([...ids.map(runId => ({ runId })), { runId: 'empty-run', turns: [] }])
    const q = buildReadQueue({ suites: s, notes: [], source: 'random', includeTest: true, limit: 2 })
    expect(q.items).toHaveLength(2)
    expect(q.stats.total).toBe(5)
  })
})
