import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { splitOfKey, type Split } from '../calibration/labels.js'
import type { RunResult } from '../core/interfaces.js'
import { conversationDate } from '../graders/transcript.js'
import { writeFileAtomic } from './fs.js'
import { toQueueTurn, type QueueTurn } from './labels.js'
import { CorruptRecordError, type SuiteRecord } from './suites.js'

// Error analysis, phase 1: notes and the read queue. See
// docs/design/0004-error-analysis.md.
//
// A note is a person's free text about one conversation (one run). A clean mark
// says they read it and found nothing wrong, so rates have a denominator. Both
// live in <workdir>/.evals/notes.jsonl, one JSON object per line, append-only
// like the labels: an edit or a delete is a new line that names the line it
// replaces (`replaces`), so nothing is lost. Every write replaces the file in
// one atomic step (the old text plus the new line), so a reader never sees half
// a line.
//
// The read queue is blind, like the review queue: an item carries the
// conversation and nothing the judge or the checks said. Items are built field
// by field, so a new run field cannot leak into one by accident.

// ----------------------------------------------------------------- the file

export const NOTE_KINDS = ['note', 'clean'] as const
export const NOTE_SAMPLING = ['random', 'flagged', 'chosen'] as const
export type NoteSampling = (typeof NOTE_SAMPLING)[number]

export const MAX_NOTE_TEXT = 20_000
export const MAX_AUTHOR = 100

export const NoteSchema = z
  .object({
    /** Unique in the file. A first version's id is new; a revision's is `<noteId>~r<n>`. */
    id: z.string().min(1).max(200),
    runId: z.string().min(1).max(300),
    suiteId: z.string().min(1).max(200),
    scenarioId: z.string().min(1).max(300),
    /** `note`: something went wrong. `clean`: read, and nothing went wrong. */
    kind: z.enum(NOTE_KINDS),
    /** The note. Blank on a clean mark. */
    text: z.string().max(MAX_NOTE_TEXT),
    /** The turn index the note is about, when the person picked one. */
    turn: z.number().int().min(0).optional(),
    /**
     * How the conversation reached the reader. `random`: the random read queue.
     * `flagged`: the flagged queue (the judge or a check failed, or the run
     * errored). `chosen`: picked by hand. Only random reads feed shares.
     */
    sampledBy: z.enum(NOTE_SAMPLING),
    /** The conversation's split (0002), derived from the run id when the note is written. */
    split: z.enum(['train', 'dev', 'test']),
    author: z.string().min(1).max(MAX_AUTHOR),
    at: z.iso.datetime(),
    /** Set on a revision: the id of the line this one supersedes. */
    replaces: z.string().min(1).max(200).optional(),
    /** Set on a revision that deletes the note. The text is kept. */
    deleted: z.literal(true).optional(),
  })
  .strict()
  .superRefine((n, ctx) => {
    if (n.kind === 'note' && n.text.trim() === '') ctx.addIssue({ code: 'custom', path: ['text'], message: 'a note needs text' })
    if (n.kind === 'clean' && n.text !== '') ctx.addIssue({ code: 'custom', path: ['text'], message: 'a clean mark has no text' })
    if (n.kind === 'clean' && n.turn !== undefined) ctx.addIssue({ code: 'custom', path: ['turn'], message: 'a clean mark is about the whole conversation' })
  })

export type Note = z.infer<typeof NoteSchema>

export class NoteValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoteValidationError'
  }
}

export class NoteChainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoteChainError'
  }
}

/** Every line of a notes file, revisions included, in file order. Checks each line and refuses a repeated id. */
export function parseNotes(text: string, source = 'notes'): Note[] {
  const out: Note[] = []
  const seen = new Map<string, number>()
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (line === '') return
    let json: unknown
    try {
      json = JSON.parse(line)
    } catch {
      throw new CorruptRecordError(source, `line ${i + 1} is not valid JSON`)
    }
    const parsed = NoteSchema.safeParse(json)
    if (!parsed.success) throw new CorruptRecordError(source, `line ${i + 1}: ${z.prettifyError(parsed.error)}`)
    const prior = seen.get(parsed.data.id)
    if (prior !== undefined) throw new CorruptRecordError(source, `line ${i + 1}: duplicate note id "${parsed.data.id}" (first seen on line ${prior})`)
    seen.set(parsed.data.id, i + 1)
    out.push(parsed.data)
  })
  return out
}

/** Every line of the notes file. A missing file is an empty list. */
export function listNotes(file: string): Note[] {
  if (!existsSync(file)) return []
  return parseNotes(readFileSync(file, 'utf8'), file)
}

const REVISION_SUFFIX = /~r\d+$/

/** The note a line is a version of: its id, or for a revision the id without `~r<n>`. */
export function noteIdOf(note: Pick<Note, 'id' | 'replaces'>): string {
  return note.replaces === undefined ? note.id : note.id.replace(REVISION_SUFFIX, '')
}

/** The id the next revision of a note gets, given how many it has. */
export function noteRevisionId(noteId: string, revisionsSoFar: number): string {
  return `${noteId}~r${revisionsSoFar + 1}`
}

/** A note as readers use it: its current version, with the stable id modes refer to. */
export type NoteEntry = Note & {
  /** The id of the first version. Stays the same across edits, so failure modes refer to this. */
  noteId: string
  /** How many times it was edited or deleted. */
  revisions: number
}

export interface ResolvedNotes {
  /** The end of each chain, deleted ones included, in the order the first versions appear. */
  current: NoteEntry[]
  /** `current` without the deleted ones. */
  live: NoteEntry[]
  /** For each revised note, the versions it superseded, oldest first. */
  history: Map<string, Note[]>
}

/** What a revision may not change: what the note is about and how it was sampled. */
const FIXED_FIELDS = ['runId', 'suiteId', 'scenarioId', 'kind', 'sampledBy', 'split'] as const

/**
 * Follows every replace chain. Throws NoteChainError for a revision of an id
 * that is not in the file, two lines replacing the same one, a cycle, a
 * revision of another note, a revision that changes a fixed field, or a line
 * after a delete.
 */
export function resolveNotes(all: Note[]): ResolvedNotes {
  const byId = new Map(all.map(n => [n.id, n]))
  const replacedBy = new Map<string, Note>()
  for (const n of all) {
    if (n.replaces === undefined) continue
    const target = byId.get(n.replaces)
    if (!target) throw new NoteChainError(`Note "${n.id}" replaces "${n.replaces}", which is not in the file.`)
    const other = replacedBy.get(n.replaces)
    if (other) throw new NoteChainError(`Notes "${other.id}" and "${n.id}" both replace "${n.replaces}". Revise the latest version instead.`)
    if (noteIdOf(n) !== noteIdOf(target)) throw new NoteChainError(`Note "${n.id}" replaces "${n.replaces}", which is another note. A revision's id is "<noteId>~r<n>".`)
    if (target.deleted) throw new NoteChainError(`Note "${n.id}" replaces "${n.replaces}", which deleted the note.`)
    replacedBy.set(n.replaces, n)
  }

  const current: NoteEntry[] = []
  const history = new Map<string, Note[]>()
  const reached = new Set<string>()
  for (const first of all) {
    if (first.replaces !== undefined) continue
    reached.add(first.id)
    const chain: Note[] = [first]
    let next = replacedBy.get(first.id)
    while (next) {
      for (const field of FIXED_FIELDS) {
        if (next[field] !== first[field]) throw new NoteChainError(`Note "${next.id}" changes "${field}" from "${first.id}". A revision may change only the text, the turn, the author and the time.`)
      }
      reached.add(next.id)
      chain.push(next)
      next = replacedBy.get(next.id)
    }
    current.push({ ...chain[chain.length - 1]!, noteId: first.id, revisions: chain.length - 1 })
    if (chain.length > 1) history.set(first.id, chain.slice(0, -1))
  }
  const stranded = all.filter(n => !reached.has(n.id))
  if (stranded.length > 0) throw new NoteChainError(`These notes replace one another in a cycle: ${stranded.map(n => `"${n.id}"`).join(', ')}.`)
  return { current, live: current.filter(n => !n.deleted), history }
}

/**
 * Appends one line, checked with the schema the reader uses and, for a
 * revision, against the chain. The file is replaced in one atomic step with
 * its old text plus the new line, so what was there is never changed and a
 * reader never sees half a line. `at` defaults to now.
 */
export function appendNote(file: string, input: Omit<Note, 'at'> & { at?: string }, now: Date = new Date()): Note {
  const parsed = NoteSchema.safeParse({ ...input, at: input.at ?? now.toISOString() })
  if (!parsed.success) throw new NoteValidationError(z.prettifyError(parsed.error))
  const note = parsed.data
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const existing = parseNotes(text, file)
  if (existing.some(n => n.id === note.id)) throw new NoteValidationError(`a note with the id "${note.id}" already exists`)
  if (note.replaces !== undefined) {
    try {
      resolveNotes([...existing, note])
    } catch (e) {
      if (e instanceof NoteChainError) throw new NoteValidationError(e.message)
      throw e
    }
  }
  writeFileAtomic(file, `${text}${text !== '' && !text.endsWith('\n') ? '\n' : ''}${JSON.stringify(note)}\n`)
  return note
}

// --------------------------------------------------------------- what's read

/**
 * How each conversation that has been read was sampled: the sampling of its
 * earliest live note or clean mark. One value per conversation, so a
 * conversation is never counted in two groups.
 */
export function samplingByRun(live: NoteEntry[]): Map<string, NoteSampling> {
  const out = new Map<string, { at: string; by: NoteSampling }>()
  for (const n of live) {
    const prior = out.get(n.runId)
    if (!prior || n.at < prior.at) out.set(n.runId, { at: n.at, by: n.sampledBy })
  }
  return new Map([...out].map(([runId, v]) => [runId, v.by]))
}

export interface NotesStats {
  /** Conversations with at least one live note or clean mark. */
  read: number
  bySampling: Record<NoteSampling, number>
  /** Read conversations in the test split. */
  test: number
  /** Live notes (not clean marks). */
  notes: number
  /** Conversations marked clean. */
  clean: number
  /** Conversations with at least one note. */
  withNotes: number
  authors: string[]
}

export function notesStats(live: NoteEntry[]): NotesStats {
  const sampling = samplingByRun(live)
  const bySampling: Record<NoteSampling, number> = { random: 0, flagged: 0, chosen: 0 }
  for (const by of sampling.values()) bySampling[by]++
  const split = new Map(live.map(n => [n.runId, n.split]))
  return {
    read: sampling.size,
    bySampling,
    test: [...split.values()].filter(s => s === 'test').length,
    notes: live.filter(n => n.kind === 'note').length,
    clean: new Set(live.filter(n => n.kind === 'clean').map(n => n.runId)).size,
    withNotes: new Set(live.filter(n => n.kind === 'note').map(n => n.runId)).size,
    authors: [...new Set(live.map(n => n.author))].sort(),
  }
}

// ---------------------------------------------------------------- the queue

export type ReadSource = 'random' | 'flagged'

export const DEFAULT_READ_SEED = 'blueprint-evals-read-queue-v1'

/** One conversation to read. The turns and when it happened, nothing about how it was graded. */
export interface ReadItem {
  runId: string
  suiteId: string
  scenarioId: string
  startedAt: string
  /** The day the conversation took place, as the judge is told it. Null when the start time is not a valid time. */
  conversationDate: string | null
  /** The conversation's split. Shown so a test conversation can be marked when the test split is included. */
  split: Split
  turns: QueueTurn[]
}

export interface ReadQueueStats {
  /** Conversations in this source (test split left out unless included), read or not. */
  total: number
  /** Of those, how many have a note or clean mark. */
  read: number
  unread: number
  /** Unread test-split conversations left out because the test split is excluded. 0 when it is included. */
  testExcluded: number
}

export interface ReadQueue {
  items: ReadItem[]
  stats: ReadQueueStats
}

export interface ReadQueueOptions {
  suites: SuiteRecord[]
  /** Every line of the notes file. */
  notes: Note[]
  source: ReadSource
  includeTest: boolean
  /** Page size. Default 25. */
  limit?: number
  seed?: string
  timeZone?: string
}

const hex = (...parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex')

/** Whether a run counts as flagged: the judge or a check failed it, or it errored. */
export function isFlagged(run: Pick<RunResult, 'status' | 'error'>): boolean {
  return run.status === 'fail' || run.status === 'error' || run.error !== undefined
}

/** The split of a conversation. Splits are per conversation, keyed by run id, as labels use them (0002). */
export function splitOfRun(runId: string): Split {
  return splitOfKey(runId)
}

interface Conversation {
  suiteId: string
  run: RunResult
}

/** Every saved run with at least one turn, once per run id (the first suite that has it wins). */
export function conversations(suites: SuiteRecord[]): Map<string, Conversation> {
  const out = new Map<string, Conversation>()
  for (const s of suites) for (const r of s.results) if (r.trace.turns.length > 0 && !out.has(r.trace.runId)) out.set(r.trace.runId, { suiteId: s.suiteId, run: r })
  return out
}

/**
 * The order conversations are read in: each scenario's runs ranked by a hash
 * of (seed, run id), then taken in turn from each scenario (scenarios also in
 * hash order), so the first conversations read cover as many scenarios as
 * possible. The order is worked out over every conversation, read or not, so a
 * conversation's place never moves as others are read.
 */
function spreadOrder(all: Conversation[], seed: string): Conversation[] {
  const byScenario = new Map<string, Conversation[]>()
  for (const c of all) {
    const id = c.run.trace.scenario.id
    byScenario.set(id, [...(byScenario.get(id) ?? []), c])
  }
  const lists = [...byScenario.entries()]
    .sort(([a], [b]) => hex(seed, 'scenario', a).localeCompare(hex(seed, 'scenario', b)))
    .map(([, runs]) => runs.map(c => ({ c, key: hex(seed, 'read', c.run.trace.runId) })).sort((a, b) => a.key.localeCompare(b.key)).map(x => x.c))
  const out: Conversation[] = []
  for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]!)
  return out
}

function readItem(c: Conversation, timeZone: string | undefined): ReadItem {
  const t = c.run.trace
  return {
    runId: t.runId,
    suiteId: c.suiteId,
    scenarioId: t.scenario.id,
    startedAt: t.startedAt,
    conversationDate: conversationDate(t.startedAt, timeZone) ?? null,
    split: splitOfRun(t.runId),
    turns: t.turns.map(toQueueTurn),
  }
}

/**
 * The next conversations to read, blind. `random` draws from every saved
 * conversation, `flagged` from those the judge or a check failed or that
 * errored. Conversations that already have a note or clean mark are left out,
 * and so is the test split unless `includeTest`.
 */
export function buildReadQueue(options: ReadQueueOptions): ReadQueue {
  const seed = options.seed ?? DEFAULT_READ_SEED
  const limit = Math.max(1, Math.floor(options.limit ?? 25))
  const read = samplingByRun(resolveNotes(options.notes).live)
  let pool = [...conversations(options.suites).values()]
  if (options.source === 'flagged') pool = pool.filter(c => isFlagged(c.run))
  const ordered = spreadOrder(pool, seed)
  const isTest = (c: Conversation) => splitOfRun(c.run.trace.runId) === 'test'
  const inScope = options.includeTest ? ordered : ordered.filter(c => !isTest(c))
  const unread = inScope.filter(c => !read.has(c.run.trace.runId))
  const testExcluded = options.includeTest ? 0 : ordered.filter(c => isTest(c) && !read.has(c.run.trace.runId)).length
  return {
    items: unread.slice(0, limit).map(c => readItem(c, options.timeZone)),
    stats: { total: inScope.length, read: inScope.length - unread.length, unread: unread.length, testExcluded },
  }
}
