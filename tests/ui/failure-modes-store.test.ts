import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createFailureMode, CorruptRecordError, discovery, FailureModeError, failureModesReport, mergeFailureModes, namesLookAlike, readFailureModes, resolveNotes,
  similarModeNames, updateFailureMode, wilsonInterval, writeFailureModes, type FailureModesFile, type Note,
} from '../../src/index.js'
import { tempDir } from './harness.js'

// The failure modes file and the report built from it, without a server. All names and notes are invented.

const modesFile = () => join(tempDir('evals-modes-'), 'failure-modes.json')
const known = (...ids: string[]) => (id: string) => ids.includes(id)
const now = new Date('2026-12-16T10:00:00.000Z')

let seq = 0
function note(over: Partial<Note> & { id: string; runId: string }): Note {
  seq++
  return {
    suiteId: 'suite-1', scenarioId: 'scenario-a', kind: 'note', text: `Note ${over.id}`, sampledBy: 'random', split: 'dev', author: 'Robin',
    at: `2026-12-01T10:${String(Math.floor(seq / 60) % 60).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`,
    ...over,
  }
}

describe('the failure modes file', () => {
  it('loads a missing file as no modes', () => {
    expect(readFailureModes(join(tempDir(), 'none.json'))).toEqual({ modes: [] })
  })

  it('writes the whole file atomically and reads it back', () => {
    const f = modesFile()
    const { data } = createFailureMode({ modes: [] }, { name: 'Asks for the birth date twice', noteIds: ['n1'] }, known('n1'), now)
    writeFailureModes(f, data)
    expect(readFailureModes(f)).toEqual(data)
    writeFailureModes(f, { modes: [] })
    expect(readFailureModes(f)).toEqual({ modes: [] })
    expect(readdirSync(join(f, '..'))).toEqual(['failure-modes.json'])
  })

  it('refuses to write or read a file with repeated ids or names, and names a corrupt file', () => {
    const f = modesFile()
    const { data } = createFailureMode({ modes: [] }, { name: 'Slots outside hours' }, known(), now)
    const twice: FailureModesFile = { modes: [data.modes[0]!, { ...data.modes[0]!, id: 'other' }] }
    expect(() => writeFailureModes(f, twice)).toThrow(/used by two modes/)
    writeFileSync(f, JSON.stringify(twice))
    expect(() => readFailureModes(f)).toThrow(CorruptRecordError)
    writeFileSync(f, '{nope')
    expect(() => readFailureModes(f)).toThrow(/not valid JSON/)
    writeFileSync(f, JSON.stringify({ modes: [{ ...data.modes[0]!, extra: 1 }] }))
    expect(() => readFailureModes(f)).toThrow(CorruptRecordError)
  })
})

describe('editing modes', () => {
  const base = () => createFailureMode({ modes: [] }, { name: 'Bad booking', noteIds: ['n1', 'n2'] }, known('n1', 'n2', 'n3'), now)

  it('creates a mode with unique notes, a trimmed name, status open and no test yet', () => {
    const { mode } = createFailureMode({ modes: [] }, { name: '  Asks  twice ', noteIds: ['n1', 'n1'] }, known('n1'), now)
    expect(mode).toMatchObject({ name: 'Asks twice', description: '', status: 'open', noteIds: ['n1'], createdAt: now.toISOString() })
    expect(mode.testedBy).toBeUndefined()
  })

  it('refuses a name already taken (case and spacing ignored) and a note that is not saved', () => {
    const { data } = base()
    expect(() => createFailureMode(data, { name: 'bad  BOOKING' }, known(), now)).toThrow(FailureModeError)
    expect(() => createFailureMode(data, { name: 'Other', noteIds: ['gone'] }, known('n1'), now)).toThrow(/No note "gone"/)
  })

  it('renames, describes, adds and removes notes, and a note can be in several modes', () => {
    let { data, mode } = base()
    const second = createFailureMode(data, { name: 'Too long', noteIds: ['n2'] }, known('n2'), now)
    data = second.data
    ;({ data, mode } = updateFailureMode(data, mode.id, { name: 'Books the wrong day', description: 'Picks a day the patient did not ask for.', addNoteIds: ['n3'], removeNoteIds: ['n1'] }, known('n1', 'n2', 'n3'), now))
    expect(mode).toMatchObject({ name: 'Books the wrong day', description: 'Picks a day the patient did not ask for.', noteIds: ['n2', 'n3'] })
    expect(data.modes.find(m => m.id === second.mode.id)!.noteIds).toEqual(['n2'])
    const code = (fn: () => unknown) => {
      try {
        fn()
      } catch (e) {
        return (e as FailureModeError).code
      }
      return 'none'
    }
    expect(code(() => updateFailureMode(data, mode.id, { name: 'Books the wrong day' }, known(), now))).toBe('no_change')
    expect(code(() => updateFailureMode(data, mode.id, { name: 'too long' }, known(), now))).toBe('duplicate_mode')
    expect(code(() => updateFailureMode(data, mode.id, { removeNoteIds: ['n9'] }, known(), now))).toBe('bad_request')
    expect(code(() => updateFailureMode(data, mode.id, { addNoteIds: ['n9'] }, known(), now))).toBe('unknown_note')
    expect(code(() => updateFailureMode(data, 'nope', { name: 'x' }, known(), now))).toBe('not_found')
  })

  it('merges every note into the target, removes the source and keeps the target name', () => {
    const { data } = base()
    const other = createFailureMode(data, { name: 'Booking issue', description: 'Wrong slot.', noteIds: ['n2', 'n3'] }, known('n2', 'n3'), now)
    const target = other.data.modes[0]!
    const { data: merged, mode } = mergeFailureModes(other.data, other.mode.id, target.id, now)
    expect(merged.modes).toHaveLength(1)
    expect(mode).toMatchObject({ id: target.id, name: 'Bad booking', description: 'Wrong slot.', noteIds: ['n1', 'n2', 'n3'] })
    expect(() => mergeFailureModes(merged, target.id, target.id, now)).toThrow(/into itself/)
    expect(() => mergeFailureModes(merged, 'nope', target.id, now)).toThrow(FailureModeError)
  })
})

describe('the report', () => {
  it('counts conversations, takes the share over random reads only with a Wilson interval, and keeps flagged and chosen apart', () => {
    const notes = [
      note({ id: 'a1', runId: 'r1' }),
      note({ id: 'a2', runId: 'r1' }), // same conversation, counted once
      note({ id: 'a3', runId: 'r2' }),
      note({ id: 'f1', runId: 'r3', sampledBy: 'flagged' }),
      note({ id: 'c1', runId: 'r4', sampledBy: 'chosen', split: 'test' }),
      note({ id: 'clean1', runId: 'r5', kind: 'clean', text: '' }),
      note({ id: 'clean2', runId: 'r6', kind: 'clean', text: '' }),
      note({ id: 'loose', runId: 'r6b' }),
    ]
    const file: FailureModesFile = {
      modes: [
        { id: 'm1', name: 'Asks twice', description: '', status: 'open', noteIds: ['a1', 'a2', 'a3', 'f1', 'c1'], createdAt: now.toISOString(), updatedAt: now.toISOString() },
        { id: 'm2', name: 'Too long', description: '', status: 'open', noteIds: ['a1', 'gone'], createdAt: now.toISOString(), updatedAt: now.toISOString() },
      ],
    }
    const r = failureModesReport(file, notes)
    expect(r.reads).toMatchObject({ read: 7, bySampling: { random: 5, flagged: 1, chosen: 1 } })
    const m1 = r.modes.find(m => m.id === 'm1')!
    expect(m1.conversations).toEqual({ random: 2, flagged: 1, chosen: 1 })
    expect(m1.share).toEqual({ rate: 2 / 5, interval: wilsonInterval(2, 5), of: 5 })
    expect(m1.testNotes).toBe(1)
    const m2 = r.modes.find(m => m.id === 'm2')!
    expect(m2.liveNoteIds).toEqual(['a1'])
    expect(m2.conversations).toEqual({ random: 1, flagged: 0, chosen: 0 })
    expect(r.modes.map(m => m.id)).toEqual(['m1', 'm2']) // biggest first
    expect(r.ungrouped).toEqual(['loose'])
    expect(r.notes.every(n => n.kind === 'note')).toBe(true)
  })

  it('leaves deleted notes out of every count, and has no share without random reads', () => {
    const notes = [note({ id: 'x', runId: 'r1', sampledBy: 'flagged' }), note({ id: 'y', runId: 'r2', sampledBy: 'flagged' }), note({ id: 'y~r1', replaces: 'y', runId: 'r2', sampledBy: 'flagged', deleted: true })]
    const file: FailureModesFile = { modes: [{ id: 'm', name: 'M', description: '', status: 'open', noteIds: ['x', 'y'], createdAt: now.toISOString(), updatedAt: now.toISOString() }] }
    const r = failureModesReport(file, notes)
    expect(r.modes[0]).toMatchObject({ liveNoteIds: ['x'], conversations: { random: 0, flagged: 1, chosen: 0 }, share: { rate: null, interval: null, of: 0 } })
  })

  it('counts new modes per batch of ten conversations read, and the quiet batches at the end', () => {
    const notes: Note[] = []
    for (let i = 0; i < 45; i++) notes.push(note({ id: `n${i}`, runId: `r${String(i).padStart(2, '0')}` }))
    const live = resolveNotes(notes).live
    const modes = [{ noteIds: ['n0', 'n30'] }, { noteIds: ['n3'] }, { noteIds: ['n12', 'n2'] }, { noteIds: ['n14'] }, { noteIds: [] }]
    const d = discovery(live, modes)
    expect(d.batches.map(b => [b.from, b.to, b.newModes, b.complete])).toEqual([[1, 10, 3, true], [11, 20, 1, true], [21, 30, 0, true], [31, 40, 0, true], [41, 45, 0, false]])
    expect(d.quietStreak).toBe(2)
    expect(discovery(live, [...modes, { noteIds: ['n44'] }]).quietStreak).toBe(0)
    expect(discovery([], modes)).toEqual({ batchSize: 10, batches: [], quietStreak: 0 })
  })

  it('pairs names that look alike, and only those', () => {
    expect(namesLookAlike('bad booking', 'booking issue')).toBe(true)
    expect(namesLookAlike('Booking wrong', 'Bookings')).toBe(true)
    expect(namesLookAlike('Asks for the birth date twice', 'Asks for birth date again')).toBe(true)
    expect(namesLookAlike('Offers slots outside clinic hours', 'Gives medical advice')).toBe(false)
    expect(similarModeNames([{ id: 'a', name: 'bad booking' }, { id: 'b', name: 'Too long' }, { id: 'c', name: 'booking issue' }])).toEqual([['a', 'c']])
  })

  it('reads its own output back', () => {
    const f = modesFile()
    const { data } = createFailureMode({ modes: [] }, { name: 'Asks twice', noteIds: ['n1'] }, known('n1'), now)
    writeFailureModes(f, data)
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual(data)
  })
})
