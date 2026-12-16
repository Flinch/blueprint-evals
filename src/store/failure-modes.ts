import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { wilsonInterval } from '../calibration/metrics.js'
import { isSafeId, newId, writeFileAtomic } from './fs.js'
import { notesStats, resolveNotes, samplingByRun, type Note, type NoteEntry, type NotesStats } from './notes.js'
import { CorruptRecordError } from './suites.js'

// Error analysis, phase 2: failure modes. See docs/design/0004-error-analysis.md.
//
// A failure mode is a named group of notes, such as "offers slots outside
// clinic hours". The groups live in <workdir>/.evals/failure-modes.json, one
// small file edited as a whole and written atomically. A mode refers to notes
// by their note id (the first version's id), so editing a note never breaks
// the link, and a note can be in several modes.
//
// Counts are of conversations. A mode's share is the conversations it appears
// in out of those read at random, with a 95 percent Wilson interval (the same
// helper calibration uses). Flagged and chosen reads are counted apart and
// never enter a share.

export const FAILURE_MODE_STATUSES = ['open', 'tested', 'fixed'] as const
export type FailureModeStatus = (typeof FAILURE_MODE_STATUSES)[number]

export const MAX_MODE_NAME = 200
export const MAX_MODE_DESCRIPTION = 5_000

export const FailureModeSchema = z
  .object({
    id: z.string().refine(isSafeId, 'id must be a safe id'),
    name: z.string().trim().min(1).max(MAX_MODE_NAME),
    description: z.string().max(MAX_MODE_DESCRIPTION),
    /** open until a test covers it (phase 3), tested, then fixed once a later suite shows it gone. */
    status: z.enum(FAILURE_MODE_STATUSES),
    /** Note ids (first-version ids). A note can be in several modes. */
    noteIds: z.array(z.string().min(1).max(200)),
    /** What test covers the mode. Recorded in phase 3. */
    testedBy: z.strictObject({ kind: z.enum(['check', 'criterion', 'scenario']), ref: z.string().min(1).max(1000) }).optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
export type FailureMode = z.infer<typeof FailureModeSchema>

export const FailureModesFileSchema = z.object({ modes: z.array(FailureModeSchema) }).strict()
export type FailureModesFile = z.infer<typeof FailureModesFileSchema>

/** Names that differ only in case and spacing are the same name. */
export function sameModeName(a: string, b: string): boolean {
  const n = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
  return n(a) === n(b)
}

/** Checks a file's shape and that ids, names and each mode's note ids are unique. Throws a plain Error naming the problem. */
function checkFile(data: unknown): FailureModesFile {
  const parsed = FailureModesFileSchema.safeParse(data)
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
  const modes = parsed.data.modes
  modes.forEach((m, i) => {
    if (modes.findIndex(x => x.id === m.id) !== i) throw new Error(`the id "${m.id}" is used by two modes`)
    if (modes.findIndex(x => sameModeName(x.name, m.name)) !== i) throw new Error(`the name "${m.name}" is used by two modes`)
    if (new Set(m.noteIds).size !== m.noteIds.length) throw new Error(`mode "${m.id}" lists a note twice`)
  })
  return parsed.data
}

/** The modes file. A missing file is no modes. A file that does not parse is a CorruptRecordError. */
export function readFailureModes(file: string): FailureModesFile {
  if (!existsSync(file)) return { modes: [] }
  let json: unknown
  try {
    json = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new CorruptRecordError(file, 'not valid JSON')
  }
  try {
    return checkFile(json)
  } catch (e) {
    throw new CorruptRecordError(file, e instanceof Error ? e.message : String(e))
  }
}

/** Writes the whole file in one atomic step, after the same checks the reader makes. */
export function writeFailureModes(file: string, data: FailureModesFile): void {
  writeFileAtomic(file, `${JSON.stringify(checkFile(data), null, 2)}\n`)
}

// ------------------------------------------------------------------- edits

export type FailureModeErrorCode = 'not_found' | 'duplicate_mode' | 'unknown_note' | 'no_change' | 'bad_request'

/** A refused edit. The code is the API error code. Nothing is written. */
export class FailureModeError extends Error {
  constructor(
    readonly code: FailureModeErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'FailureModeError'
  }
}

/** The note ids a mode may take: live notes (not clean marks, not deleted). */
export type NoteIdCheck = (noteId: string) => boolean

function assertNotes(ids: string[], known: NoteIdCheck): void {
  const unknown = ids.filter(id => !known(id))
  if (unknown.length > 0) throw new FailureModeError('unknown_note', `No note ${unknown.map(id => `"${id}"`).join(', ')}. Only saved notes (not clean marks or deleted notes) can go in a mode.`)
}

function assertFreeName(data: FailureModesFile, name: string, except?: string): void {
  const taken = data.modes.find(m => m.id !== except && sameModeName(m.name, name))
  if (taken) throw new FailureModeError('duplicate_mode', `There is already a mode called "${taken.name}". Add the notes to it, or merge the two.`)
}

const dedupe = (ids: string[]) => [...new Set(ids)]

export function createFailureMode(
  data: FailureModesFile,
  input: { name: string; description?: string; noteIds?: string[] },
  known: NoteIdCheck,
  now: Date = new Date(),
): { data: FailureModesFile; mode: FailureMode } {
  const name = input.name.trim().replace(/\s+/g, ' ')
  assertFreeName(data, name)
  const noteIds = dedupe(input.noteIds ?? [])
  assertNotes(noteIds, known)
  const at = now.toISOString()
  const mode: FailureMode = { id: newId(now), name, description: (input.description ?? '').trim(), status: 'open', noteIds, createdAt: at, updatedAt: at }
  return { data: { modes: [...data.modes, mode] }, mode }
}

export interface FailureModePatch {
  name?: string
  description?: string
  addNoteIds?: string[]
  removeNoteIds?: string[]
}

export function updateFailureMode(data: FailureModesFile, id: string, patch: FailureModePatch, known: NoteIdCheck, now: Date = new Date()): { data: FailureModesFile; mode: FailureMode } {
  const mode = data.modes.find(m => m.id === id)
  if (!mode) throw new FailureModeError('not_found', `No failure mode "${id}".`)
  const name = patch.name === undefined ? mode.name : patch.name.trim().replace(/\s+/g, ' ')
  if (name !== mode.name) assertFreeName(data, name, id)
  const description = patch.description === undefined ? mode.description : patch.description.trim()
  const add = dedupe(patch.addNoteIds ?? [])
  assertNotes(add.filter(n => !mode.noteIds.includes(n)), known)
  const remove = dedupe(patch.removeNoteIds ?? [])
  const notIn = remove.filter(n => !mode.noteIds.includes(n))
  if (notIn.length > 0) throw new FailureModeError('bad_request', `Not in this mode: ${notIn.map(n => `"${n}"`).join(', ')}.`)
  if (add.some(n => remove.includes(n))) throw new FailureModeError('bad_request', 'A note cannot be added and removed at once.')
  const noteIds = [...mode.noteIds.filter(n => !remove.includes(n)), ...add.filter(n => !mode.noteIds.includes(n))]
  if (name === mode.name && description === mode.description && noteIds.length === mode.noteIds.length && noteIds.every((n, i) => n === mode.noteIds[i])) {
    throw new FailureModeError('no_change', 'Nothing would change, so nothing was saved.')
  }
  const next: FailureMode = { ...mode, name, description, noteIds, updatedAt: now.toISOString() }
  return { data: { modes: data.modes.map(m => (m.id === id ? next : m)) }, mode: next }
}

/**
 * Moves every note of one mode into another and removes the first. The target
 * keeps its name and status. Its description is kept, or taken from the merged
 * mode when it has none.
 */
export function mergeFailureModes(data: FailureModesFile, fromId: string, intoId: string, now: Date = new Date()): { data: FailureModesFile; mode: FailureMode } {
  if (fromId === intoId) throw new FailureModeError('bad_request', 'A mode cannot be merged into itself.')
  const from = data.modes.find(m => m.id === fromId)
  if (!from) throw new FailureModeError('not_found', `No failure mode "${fromId}".`)
  const into = data.modes.find(m => m.id === intoId)
  if (!into) throw new FailureModeError('not_found', `No failure mode "${intoId}" to merge into.`)
  const merged: FailureMode = {
    ...into,
    description: into.description !== '' ? into.description : from.description,
    noteIds: dedupe([...into.noteIds, ...from.noteIds]),
    updatedAt: now.toISOString(),
  }
  return { data: { modes: data.modes.filter(m => m.id !== fromId).map(m => (m.id === intoId ? merged : m)) }, mode: merged }
}

// ------------------------------------------------------------------ report

export interface Share {
  /** Conversations with the mode among those read at random, or null with no random reads. */
  rate: number | null
  /** 95 percent Wilson interval, or null with no random reads. */
  interval: [number, number] | null
  /** Conversations read at random: the denominator. */
  of: number
}

export interface FailureModeView extends FailureMode {
  /** The mode's notes that still exist (not deleted), in the mode's order. */
  liveNoteIds: string[]
  /** Conversations the mode appears in, by how each was sampled. */
  conversations: { random: number; flagged: number; chosen: number }
  /** `conversations.random` out of every conversation read at random. Flagged and chosen never enter it. */
  share: Share
  /** Of its live notes, how many are on test-split conversations. Such notes cannot supply worked examples. */
  testNotes: number
}

export interface DiscoveryBatch {
  /** 1-based positions in reading order, inclusive. */
  from: number
  to: number
  /** Modes whose first conversation, in reading order, is in this batch. */
  newModes: number
  /** False for a last batch that has fewer than the batch size so far. */
  complete: boolean
}

export interface Discovery {
  batchSize: number
  batches: DiscoveryBatch[]
  /** Complete batches in a row, at the end, that found no new mode. 0 when the last batch found one. */
  quietStreak: number
}

export interface FailureModesReport {
  /** Biggest first: by conversations read at random, then by all conversations, then by name. */
  modes: FailureModeView[]
  /** Every live note (clean marks left out), each once. Modes and `ungrouped` refer to these by `noteId`. */
  notes: NoteEntry[]
  /** Note ids of live notes in no mode. */
  ungrouped: string[]
  reads: NotesStats
  discovery: Discovery
  /** Pairs of mode ids whose names look alike, to show side by side. */
  similarNames: [string, string][]
}

export const DISCOVERY_BATCH = 10

const GENERIC_WORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'with', 'is', 'are', 'was', 'it', 'its', 'not', 'no', 'too', 'bad', 'wrong', 'issue', 'issues',
  'problem', 'problems', 'error', 'errors', 'fails', 'failed', 'failure', 'mistake', 'incorrect', 'poor',
])

function nameWords(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w !== '' && !GENERIC_WORDS.has(w))
      .map(w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)),
  )
}

/**
 * Whether two mode names look like the same thing: after dropping small and
 * generic words ("issue", "wrong", "bad") and a plural "s", the remaining
 * words overlap by at least half. "bad booking" and "booking issue" do.
 */
export function namesLookAlike(a: string, b: string): boolean {
  const x = nameWords(a)
  const y = nameWords(b)
  if (x.size === 0 || y.size === 0) return sameModeName(a, b)
  const shared = [...x].filter(w => y.has(w)).length
  return shared / new Set([...x, ...y]).size >= 0.5
}

/** Every pair of modes whose names look alike, in the modes' order. */
export function similarModeNames(modes: Pick<FailureMode, 'id' | 'name'>[]): [string, string][] {
  const out: [string, string][] = []
  for (let i = 0; i < modes.length; i++) for (let j = i + 1; j < modes.length; j++) if (namesLookAlike(modes[i]!.name, modes[j]!.name)) out.push([modes[i]!.id, modes[j]!.id])
  return out
}

/** Conversations in the order they were first read: by the time of each one's earliest live note or clean mark. */
function readingOrder(live: NoteEntry[]): string[] {
  const first = new Map<string, string>()
  for (const n of live) {
    const prior = first.get(n.runId)
    if (prior === undefined || n.at < prior) first.set(n.runId, n.at)
  }
  return [...first].sort(([ra, a], [rb, b]) => (a < b ? -1 : a > b ? 1 : ra < rb ? -1 : ra > rb ? 1 : 0)).map(([runId]) => runId)
}

/**
 * New failure modes per batch of conversations read, the stopping signal: when
 * several batches in a row add nothing, reading has found what it will find. A
 * mode is new in the batch that holds its first conversation in reading order.
 * Worked out from the modes as they are now, so a merge lowers earlier counts.
 */
export function discovery(live: NoteEntry[], modes: Pick<FailureMode, 'noteIds'>[], batchSize = DISCOVERY_BATCH): Discovery {
  const order = readingOrder(live)
  const position = new Map(order.map((runId, i) => [runId, i]))
  const runOf = new Map(live.filter(n => n.kind === 'note').map(n => [n.noteId, n.runId]))
  const batches: DiscoveryBatch[] = []
  for (let from = 0; from < order.length; from += batchSize) {
    const to = Math.min(order.length, from + batchSize)
    batches.push({ from: from + 1, to, newModes: 0, complete: to - from === batchSize })
  }
  for (const m of modes) {
    const firsts = m.noteIds.map(id => runOf.get(id)).filter((r): r is string => r !== undefined).map(r => position.get(r)!)
    if (firsts.length === 0) continue
    batches[Math.floor(Math.min(...firsts) / batchSize)]!.newModes++
  }
  let quietStreak = 0
  for (let i = batches.length - 1; i >= 0; i--) {
    const b = batches[i]!
    if (b.newModes > 0) break
    if (b.complete) quietStreak++
  }
  return { batchSize, batches, quietStreak }
}

/** The modes with their counts, shares and intervals, the ungrouped notes, and the discovery curve. No model is called. */
export function failureModesReport(file: FailureModesFile, notes: Note[]): FailureModesReport {
  const { live } = resolveNotes(notes)
  const noteEntries = live.filter(n => n.kind === 'note')
  const byId = new Map(noteEntries.map(n => [n.noteId, n]))
  const sampling = samplingByRun(live)
  const randomReads = [...sampling.values()].filter(s => s === 'random').length

  const views: FailureModeView[] = file.modes.map(m => {
    const liveNoteIds = m.noteIds.filter(id => byId.has(id))
    const runs = new Set(liveNoteIds.map(id => byId.get(id)!.runId))
    const conversations = { random: 0, flagged: 0, chosen: 0 }
    for (const r of runs) conversations[sampling.get(r) ?? 'chosen']++
    return {
      ...m,
      liveNoteIds,
      conversations,
      share: { rate: randomReads === 0 ? null : conversations.random / randomReads, interval: wilsonInterval(conversations.random, randomReads), of: randomReads },
      testNotes: liveNoteIds.filter(id => byId.get(id)!.split === 'test').length,
    }
  })
  const total = (v: FailureModeView) => v.conversations.random + v.conversations.flagged + v.conversations.chosen
  views.sort((a, b) => b.conversations.random - a.conversations.random || total(b) - total(a) || a.name.localeCompare(b.name))

  const grouped = new Set(file.modes.flatMap(m => m.noteIds))
  return {
    modes: views,
    notes: noteEntries,
    ungrouped: noteEntries.filter(n => !grouped.has(n.noteId)).map(n => n.noteId),
    reads: notesStats(live),
    discovery: discovery(live, file.modes),
    similarNames: similarModeNames(views),
  }
}
