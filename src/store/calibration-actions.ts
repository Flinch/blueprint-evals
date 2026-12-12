import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { CalibrationRecord } from './calibration.js'
import { isSafeId, newId } from './fs.js'
import { CorruptRecordError } from './suites.js'

// What the expert did about each disagreement in a calibration report:
// <workdir>/.evals/calibration/actions.jsonl, one JSON object per line,
// append-only like the labels. The latest line for an item wins, so an undo is
// a new line (`reopened`) and the history stays. Actions are keyed by item id,
// so they carry over to the next calibration of the same items.
//
// The reports loader reads only `<id>.json`, so this file is never taken for a report.

export const CALIBRATION_ACTION_KINDS = ['rubric-reworded', 'label-changed', 'judge-mistake', 'accepted', 'reopened'] as const
export type CalibrationActionKind = (typeof CALIBRATION_ACTION_KINDS)[number]

export const CalibrationActionSchema = z
  .object({
    id: z.string().min(1).max(200),
    /** `<runId>:<criterion>`, as in the report's disagreements. */
    itemId: z.string().min(1).max(300),
    /** The calibration report the action was taken on. */
    calibrationId: z.string().refine(isSafeId, 'calibrationId must be a calibration id'),
    kind: z.enum(CALIBRATION_ACTION_KINDS),
    /** What the expert did. For `label-changed`, the new label's critique. Blank only for `reopened`. */
    note: z.string().max(20_000),
    /** The rubric's version on disk when the action was taken. Null when the rubric was not found on disk. */
    rubricVersion: z.string().max(100).nullable(),
    /** For `label-changed`: the id of the label line the change wrote. */
    labelId: z.string().min(1).max(400).optional(),
    at: z.string().refine(s => !Number.isNaN(Date.parse(s)), 'at must be an ISO time'),
  })
  .superRefine((a, ctx) => {
    if (a.kind !== 'reopened' && a.note.trim() === '') ctx.addIssue({ code: 'custom', path: ['note'], message: 'a note is required on every action but reopened' })
    if (a.kind === 'label-changed' && a.labelId === undefined) ctx.addIssue({ code: 'custom', path: ['labelId'], message: 'a label-changed action names the label it wrote' })
  })

export type CalibrationAction = z.infer<typeof CalibrationActionSchema>

/** Every line of the actions file, oldest first. A missing file is an empty list. A line that does not parse makes the file corrupt. */
export function listCalibrationActions(file: string): CalibrationAction[] {
  if (!existsSync(file)) return []
  const out: CalibrationAction[] = []
  readFileSync(file, 'utf8').split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (line === '') return
    let json: unknown
    try {
      json = JSON.parse(line)
    } catch {
      throw new CorruptRecordError(file, `line ${i + 1} is not valid JSON`)
    }
    const parsed = CalibrationActionSchema.safeParse(json)
    if (!parsed.success) throw new CorruptRecordError(file, `line ${i + 1}: ${z.prettifyError(parsed.error)}`)
    out.push(parsed.data)
  })
  return out
}

/** Appends one action, checked with the same schema the reader uses. Nothing already in the file is rewritten. */
export function appendCalibrationAction(file: string, input: Omit<CalibrationAction, 'id' | 'at'>, now = new Date()): CalibrationAction {
  const action = CalibrationActionSchema.parse({ id: newId(now), at: now.toISOString(), ...input })
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${text !== '' && !text.endsWith('\n') ? '\n' : ''}${JSON.stringify(action)}\n`)
  return action
}

/** The latest action per item: the last line in the file wins. */
export function latestActionByItem(actions: CalibrationAction[]): Map<string, CalibrationAction> {
  const out = new Map<string, CalibrationAction>()
  for (const a of actions) out.set(a.itemId, a)
  return out
}

/**
 * Where an item stands against the latest calibration:
 *  - actioned: its latest action was taken on the latest calibration.
 *  - todo: its latest action is `reopened`.
 *  - still_disagrees: it was actioned on an older calibration and still disagrees in the latest.
 *  - agrees_now: it was actioned on an older calibration and the latest one measured it and agreed.
 *  - not_measured: the latest calibration did not measure it (another rubric or split), or there is none.
 */
export type CalibrationItemStatus = 'actioned' | 'todo' | 'still_disagrees' | 'agrees_now' | 'not_measured'

export interface CalibrationItemState {
  status: CalibrationItemStatus
  /** The item's latest action. */
  action: CalibrationAction
}

export function calibrationItemStates(actions: CalibrationAction[], latest: CalibrationRecord | null): Record<string, CalibrationItemState> {
  const out: Record<string, CalibrationItemState> = {}
  const disagrees = new Set(latest?.report.disagreements.map(d => d.id) ?? [])
  const measured = new Set(latest?.report.items.map(i => i.id) ?? [])
  for (const [itemId, action] of latestActionByItem(actions)) {
    let status: CalibrationItemStatus
    if (action.kind === 'reopened') status = 'todo'
    else if (latest && action.calibrationId === latest.calibrationId) status = 'actioned'
    else if (disagrees.has(itemId)) status = 'still_disagrees'
    else if (measured.has(itemId)) status = 'agrees_now'
    else status = 'not_measured'
    out[itemId] = { status, action }
  }
  return out
}
