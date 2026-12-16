import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { contaminationProblem, ContaminationError } from '../calibration/evaluate.js'
import {
  contentKey, isExampleOf, isGraded, itemIdOfLabel, LabelChainError, resolveLabels, revisionId, splitOf, SplitViolationError, type Label,
} from '../calibration/labels.js'
import type { Anchor, Rubric } from '../core/scenario.js'
import { FRAMEWORK_VERSION } from '../core/version.js'
import { conversationDate } from '../graders/transcript.js'
import type { Config } from '../core/config.js'
import type { ModelProvider, Reporter } from '../core/interfaces.js'
import { loadConfig, loadScenarios } from '../core/load.js'
import { loadLabels } from '../calibration/labels.js'
import { executeCalibration, planCalibration, savedRunLookup } from '../engine/calibrate.js'
import { buildSummaryPrompt, estimateSummary, summariseFindings, SummaryFailedError } from '../engine/findings-summary.js'
import { loadCatalog, type Catalog, type LoadedRubric } from '../engine/catalog.js'
import { UsageError } from '../engine/errors.js'
import { providerErrors, crossCheck, modelNeeds, needsModel } from '../engine/plan.js'
import { executeRun, planRun, PlanProblemsError, type RunPlan } from '../engine/run.js'
import { defaultProvider } from '../cli/common.js'
import {
  appendLabel, buildFindings, buildQueue, CorruptRecordError, createSuiteWriter, critiqueSuggestions, DuplicateLabelError, findingsFileName, findingsMarkdown,
  findQueueItem, findRun, InvalidIdError, labelStats, LabelValidationError, latestCalibration, listFindingsSummaries, listLabels, listSuites, readSuite,
  readSuites, revealItem, sameFilters, saveCalibration, saveFindingsSummary, storePaths,
  appendCalibrationAction, CALIBRATION_ACTION_KINDS, calibrationItemStates, listCalibrationActions, readCalibration,
  appendNote, buildReadQueue, conversations, isFlagged, listNotes, newId, NoteChainError, noteRevisionId, NoteValidationError, notesStats, resolveNotes, samplingByRun, splitOfRun,
  MAX_AUTHOR, MAX_NOTE_TEXT, createFailureMode, FailureModeError, failureModesReport, MAX_MODE_DESCRIPTION, MAX_MODE_NAME, mergeFailureModes, readFailureModes,
  updateFailureMode, writeFailureModes, type FailureModesFile,
  type FindingsFilters, type FindingsReport, type Note, type QueueOptions, type ReadSource, type RubricLookup, type SuiteWriter,
} from '../store/index.js'
import type {
  ActiveJob, AnchorFromLabelResponse, ApiErrorBody, CalibratePreviewResponse, CalibrateStartResponse, CalibrationActionResponse, CalibrationActionsResponse, CalibrationResponse, ErrorCode, FindingsResponse,
  FindingsSummaryPreviewResponse, FindingsSummaryResponse, HealthResponse, LabelMeta, LabelResponse, LabelImpact, LabelsResponse, LabelSuggestionsResponse, OverviewResponse, QueueResponse, RevealResponse, RubricItem, RubricsResponse, RubricUpdateResponse, RunCancelResponse,
  RunPreviewResponse, RunResponse, RunsResponse, RunStartResponse, RunStatusResponse, ScenariosResponse, SuiteResponse, SuitesResponse,
  NoteResponse, NotesResponse, ReadQueueResponse, FailureModeResponse, FailureModesResponse,
} from '../ui/api-types.js'
import {
  ApiError, BASE_HEADERS, errorBody, readJson, sendJson, type Scrub,
} from './http.js'
import { createPreviewTokens, digest } from './preview-token.js'
import { createScrubber, secretValues } from './redact.js'
import { appendAnchorEdit, applyRubricEdit, parseRubricSource, sha256 } from './rubric-edit.js'
import { createSecurity, LOOPBACK_HOST, type Security } from './security.js'
import { createEventHub } from './sse.js'
import { writeFileAtomic } from '../store/fs.js'
import { DEFAULT_STATIC_DIR, isBuilt, sendUnauthorizedPage, serveStatic } from './static.js'
import { buildOverview, runEndSummary, runListItem, suiteListItem } from './views.js'

// The local web UI's server. See docs/design/0003-ui-and-api.md.

export interface UiServerOptions {
  /** Where `.evals/` lives. */
  workdir: string
  /** Absolute path of the config file, or null when there is none. Runs need one. */
  configFile?: string | null
  /** Absolute path of the scenarios file or directory, or null when there is none. */
  scenarioPath?: string | null
  /** The label file. Default `<workdir>/.evals/labels.jsonl`. */
  labelsFile?: string
  /** 0 picks a free port. */
  port?: number
  /** What ${env:NAME} references and secret scrubbing read. Defaults to process.env. */
  env?: NodeJS.ProcessEnv
  /** Passed to http targets. */
  fetch?: typeof fetch
  /** Builds the model provider. Defaults to the Anthropic provider, which reads its key from the environment. */
  createProvider?(config: Config): ModelProvider
  staticDir?: string
  /** The access token. Default: 32 random bytes. */
  token?: string
  maxBodyBytes?: number
  queueSeed?: string
  /** Marks the data as synthetic demo data. Reported in `GET /api/health` so the page can say so. Default false. */
  demo?: boolean
  /** The seed of the read queue's order. Default DEFAULT_READ_SEED. */
  readSeed?: string
}

export interface UiServer {
  readonly port: number
  readonly token: string
  /** The URL to open, with the token. Printing it is the only place the token appears. */
  readonly url: string
  /** The URL without the token. */
  readonly origin: string
  readonly server: Server
  close(): Promise<void>
}

/** Every endpoint, as "METHOD /path". The design doc is checked against this list. */
export const API_ROUTES = [
  'GET /api/health',
  'GET /api/overview',
  'GET /api/suites',
  'GET /api/suites/:id',
  'GET /api/runs',
  'GET /api/runs/:runId',
  'GET /api/scenarios',
  'GET /api/rubrics',
  'PUT /api/rubrics/:id',
  'POST /api/rubrics/:id/anchors/from-label',
  'POST /api/run/preview',
  'POST /api/run/start',
  'GET /api/run/status',
  'GET /api/run/events',
  'POST /api/run/cancel',
  'GET /api/queue',
  'POST /api/labels',
  'GET /api/labels',
  'GET /api/labels/suggestions',
  'GET /api/labels/:id/reveal',
  'POST /api/labels/:id/revise',
  'POST /api/calibrate/preview',
  'POST /api/calibrate/start',
  'GET /api/calibration',
  'GET /api/calibration/actions',
  'POST /api/calibration/actions',
  'GET /api/findings',
  'GET /api/findings.md',
  'POST /api/findings/summary/preview',
  'POST /api/findings/summary',
  'GET /api/read-queue',
  'GET /api/notes',
  'POST /api/notes',
  'POST /api/notes/:id/revise',
  'GET /api/failure-modes',
  'POST /api/failure-modes',
  'PATCH /api/failure-modes/:id',
  'POST /api/failure-modes/:id/merge',
] as const

const MAX_BODY = 1024 * 1024
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// ------------------------------------------------------------ request bodies
// Strict: an unknown field is an error, so a client cannot slip in a field the
// server would silently ignore (an API key, for one).

const runShape = {
  path: z.string().min(1).max(4096).optional(),
  only: z.array(z.string().min(1).max(200)).max(1000).optional(),
  tags: z.array(z.string().min(1).max(200)).max(1000).optional(),
  maxCostUsd: z.number().positive().finite().optional(),
}
const startShape = { previewToken: z.string().max(500).optional(), confirm: z.boolean().optional() }
const RunRequestSchema = z.strictObject(runShape)
const RunStartSchema = z.strictObject({ ...runShape, ...startShape })

const calibrateShape = {
  rubricId: z.string().min(1).max(200),
  split: z.enum(['dev', 'test']),
  selection: z.enum(['random', 'all']).optional(),
}
const CalibrateRequestSchema = z.strictObject(calibrateShape)
const CalibrateStartSchema = z.strictObject({ ...calibrateShape, ...startShape })

const labelAnswerShape = {
  labeler: z.string().trim().min(1, 'labeler is required').max(100),
  verdict: z.enum(['pass', 'fail', 'not_applicable']),
  critique: z.string().trim().min(1, 'a critique is required on every label').max(20_000),
}
const LabelRequestSchema = z.strictObject({ itemId: z.string().min(1).max(300), ...labelAnswerShape })
const ReviseRequestSchema = z.strictObject(labelAnswerShape)

// The shape only. Which fields a kind needs is checked in the handler, so the message can say why.
const CalibrationActionRequestSchema = z.strictObject({
  itemId: z.string().min(1).max(300),
  calibrationId: z.string().min(1).max(200),
  kind: z.enum(CALIBRATION_ACTION_KINDS),
  note: z.string().max(20_000).optional(),
  verdict: labelAnswerShape.verdict.optional(),
  critique: z.string().max(20_000).optional(),
  labeler: labelAnswerShape.labeler.optional(),
})

/** Said when anything is asked of a test-split calibration. */
export const HELD_OUT_MESSAGE =
  'This is the held-out test split. Changing labels or the rubric after seeing test disagreements makes the final measurement optimistic. Read them, and act on the dev split.'

// The shape only. What the values mean (the criteria match the file, each example
// is valid) is checked against the file, and a failure there is a 422.
const RubricUpdateSchema = z.strictObject({
  baseHash: z.string().regex(/^[0-9a-f]{64}$/, 'baseHash must be the hash from GET /api/rubrics'),
  criteria: z
    .array(z.strictObject({ id: z.string().min(1).max(200), text: z.string().max(50_000), weight: z.number().optional(), critical: z.boolean().optional() }))
    .max(1000),
  context: z.string().max(200_000).nullable(),
  anchors: z.array(z.unknown()).max(1000),
  version: z.string().trim().min(1).max(100).optional(),
})

const AnchorFromLabelSchema = z.strictObject({
  itemId: z.string().min(1).max(300),
  baseHash: z.string().regex(/^[0-9a-f]{64}$/, 'baseHash must be the hash from GET /api/rubrics'),
  input: z.string().max(200_000).optional(),
  output: z.string().max(200_000).refine(s => s.trim() !== '', 'output must not be blank').optional(),
  critique: z.string().trim().min(1, 'critique must not be blank').max(20_000).optional(),
})

const authorShape = z.string().trim().min(1, 'author is required').max(MAX_AUTHOR)
const NoteRequestSchema = z.strictObject({
  runId: z.string().min(1).max(300),
  kind: z.enum(['note', 'clean']),
  text: z.string().max(MAX_NOTE_TEXT).optional(),
  turn: z.number().int().min(0).optional(),
  author: authorShape,
  source: z.enum(['random', 'flagged']).optional(),
})
const NoteReviseSchema = z.strictObject({
  author: authorShape,
  text: z.string().max(MAX_NOTE_TEXT).optional(),
  turn: z.number().int().min(0).nullable().optional(),
  delete: z.literal(true).optional(),
})

const modeNoteIds = z.array(z.string().min(1).max(200)).max(5000)
const FailureModeCreateSchema = z.strictObject({
  name: z.string().trim().min(1, 'a name is required').max(MAX_MODE_NAME),
  description: z.string().max(MAX_MODE_DESCRIPTION).optional(),
  noteIds: modeNoteIds.optional(),
})
const FailureModePatchSchema = z
  .strictObject({
    name: z.string().trim().min(1, 'a name cannot be blank').max(MAX_MODE_NAME).optional(),
    description: z.string().max(MAX_MODE_DESCRIPTION).optional(),
    addNoteIds: modeNoteIds.optional(),
    removeNoteIds: modeNoteIds.optional(),
  })
  .refine(p => Object.keys(p).length > 0, 'send at least one of name, description, addNoteIds and removeNoteIds')
const FailureModeMergeSchema = z.strictObject({ into: z.string().min(1).max(200) })

const findingsShape = { since: z.string().max(100).optional(), rubric: z.string().max(200).optional(), criterion: z.string().max(200).optional() }
const FindingsSummaryRequestSchema = z.strictObject(findingsShape)
const FindingsSummaryStartSchema = z.strictObject({ ...findingsShape, ...startShape })

/** The report's filters, from a query or a body. Blank is absent; `since` is a date (taken as midnight UTC) or an ISO time. */
function findingsFilters(raw: { since?: string; rubric?: string; criterion?: string }): FindingsFilters {
  const filters: FindingsFilters = {}
  const since = raw.since?.trim()
  if (since) {
    const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(since) ? `${since}T00:00:00.000Z` : since)
    if (Number.isNaN(ms)) throw new ApiError(400, 'bad_request', '"since" must be a date such as 2026-11-01, or an ISO time.')
    filters.since = new Date(ms).toISOString()
  }
  if (raw.rubric?.trim()) filters.rubric = raw.rubric.trim()
  if (raw.criterion?.trim()) filters.criterion = raw.criterion.trim()
  return filters
}

function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new ApiError(400, 'bad_request', z.prettifyError(parsed.error))
  return parsed.data
}

function intParam(url: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const raw = url.get(name)
  if (raw === null) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, 'bad_request', `"${name}" must be an integer from ${min} to ${max}.`)
  return n
}

/** An optional true or false parameter. Absent or empty is the fallback. */
function boolParam(url: URLSearchParams, name: string, fallback: boolean): boolean {
  const raw = url.get(name)
  if (raw === null || raw === '') return fallback
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new ApiError(400, 'bad_request', `"${name}" must be true or false.`)
}

/** An optional text parameter. Absent or empty is undefined. */
function textParam(url: URLSearchParams, name: string, max: number): string | undefined {
  const raw = url.get(name)
  if (raw === null || raw === '') return undefined
  if (raw.length > max) throw new ApiError(400, 'bad_request', `"${name}" is longer than ${max} characters.`)
  return raw
}

// ------------------------------------------------------------------ routing

interface Ctx {
  req: IncomingMessage
  res: ServerResponse
  query: URLSearchParams
  params: Record<string, string>
}
type Handled = { status?: number; body: unknown } | 'handled'
type Handler = (ctx: Ctx) => Handled | Promise<Handled>

interface Route {
  method: string
  regex: RegExp
  names: string[]
  handler: Handler
}

function compile(method: string, pattern: string, handler: Handler): Route {
  const names: string[] = []
  const source = pattern
    .split('/')
    .map(seg => {
      if (!seg.startsWith(':')) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      names.push(seg.slice(1))
      return '([^/]+)'
    })
    .join('/')
  return { method, regex: new RegExp(`^${source}$`), names, handler }
}

type ActiveState =
  | {
      kind: 'run'
      suiteId: string
      startedAt: string
      scenarioIds: string[]
      finished: number
      controller: AbortController
      cancelling: boolean
    }
  | { kind: 'calibrate'; startedAt: string }

// ------------------------------------------------------------------- server

export async function startUiServer(options: UiServerOptions): Promise<UiServer> {
  const workdir = resolve(options.workdir)
  const env = options.env ?? process.env
  const paths = storePaths(workdir)
  const labelsFile = options.labelsFile ? resolve(options.labelsFile) : paths.labels
  const configFile = options.configFile ? resolve(options.configFile) : null
  const scenarioPath = options.scenarioPath ? resolve(options.scenarioPath) : null
  const staticDir = options.staticDir ?? DEFAULT_STATIC_DIR
  const maxBody = options.maxBodyBytes ?? MAX_BODY
  const token = options.token ?? randomBytes(32).toString('base64url')
  const tokens = createPreviewTokens(randomBytes(32))
  const hub = createEventHub()
  const pending = new Set<Promise<unknown>>()

  let security!: Security
  let active: ActiveState | null = null
  /** A findings summary is one model call. One at a time, so a double click cannot pay twice. */
  let summarising = false

  /** Rebuilt per call: the config can change under a running server, and so can the environment. */
  const scrubber = (): Scrub => createScrubber(secretValues(env, configFile))
  const shownPath = (file: string) => {
    const rel = relative(workdir, file)
    return rel === '' ? '.' : rel.startsWith('..') || isAbsolute(rel) ? file : rel
  }

  // ---- config, scenarios, paths

  function loadCfg(): Config {
    if (!configFile) {
      throw new ApiError(409, 'config_missing', 'No config file was found. Start the server with --config, or from a directory that has evals.config.yaml.')
    }
    if (!existsSync(configFile)) throw new ApiError(409, 'config_missing', `The config file is gone: ${shownPath(configFile)}`)
    try {
      return loadConfig(configFile)
    } catch (e) {
      throw new ApiError(422, 'config_invalid', message(e))
    }
  }

  /** The working directory, the config's directory and the configured scenarios path: the only places a request may point at. */
  function insideAllowedRoots(real: string): boolean {
    const roots = [workdir, ...(configFile ? [dirname(configFile)] : []), ...(scenarioPath ? [statSafe(scenarioPath)?.isDirectory() ? scenarioPath : dirname(scenarioPath)] : [])]
    return roots.some(r => {
      let base: string
      try {
        base = realpathSync(r)
      } catch {
        return false
      }
      return real === base || real.startsWith(base + sep)
    })
  }

  /** A request's `path` may point only inside the working directory, the config's directory or the configured scenarios path. */
  function resolveScenarioPath(requested: string | undefined): string {
    if (requested === undefined) {
      if (!scenarioPath) {
        throw new ApiError(422, 'plan_invalid', 'There is no scenarios path. Start the server with a path, or from a directory that has a "scenarios" directory.', { errors: ['no scenarios path'] })
      }
      return scenarioPath
    }
    const full = resolve(workdir, requested)
    let real: string
    try {
      real = realpathSync(full)
    } catch {
      throw new ApiError(422, 'plan_invalid', `Scenarios path not found: ${shownPath(full)}`, { errors: ['scenarios path not found'] })
    }
    if (!insideAllowedRoots(real)) throw new ApiError(400, 'bad_request', 'path must be inside the working directory, the config directory or the scenarios path.')
    return full
  }

  const statSafe = (p: string) => {
    try {
      return statSync(p)
    } catch {
      return undefined
    }
  }

  // Read from disk on every call, never cached, so an edit to a rubric (from this page or an editor) shows everywhere at once.
  function catalog(): Catalog | null {
    return scenarioPath && existsSync(scenarioPath) ? loadCatalog(scenarioPath) : null
  }

  function rubricItem(r: LoadedRubric, cat: Catalog): RubricItem {
    let hash = ''
    try {
      hash = sha256(readFileSync(r.file))
    } catch {
      // Gone since the catalog read it. An edit then fails with stale, which is right.
    }
    return {
      rubric: r.rubric,
      file: r.file,
      relativeFile: shownPath(r.file),
      hash,
      usedBy: cat.scenarios.filter(l => l.rubric?.id === r.rubric.id).map(l => l.scenario.id),
    }
  }

  /**
   * The rubric a criterion of a scenario's runs belongs to: the scenario's own
   * rubric when it has the criterion, else the only loaded rubric that does.
   * Built once per request from one catalog read.
   */
  function criterionLookup(cat: Catalog | null): (scenarioId: string | undefined, criterion: string) => Rubric | undefined {
    const byScenario = new Map((cat?.scenarios ?? []).flatMap(l => (l.rubric ? [[l.scenario.id, l.rubric] as const] : [])))
    const rubrics = (cat?.rubrics ?? []).map(r => r.rubric)
    return (scenarioId, criterion) => {
      const own = scenarioId !== undefined ? byScenario.get(scenarioId) : undefined
      if (own?.criteria.some(c => c.id === criterion)) return own
      const having = rubrics.filter(r => r.criteria.some(c => c.id === criterion))
      return having.length === 1 ? having[0] : undefined
    }
  }

  /** Run id to scenario id, over the saved runs the queue reads. */
  function scenarioOfRuns(suites: { results: { trace: { runId: string; scenario: { id: string } } }[] }[]): Map<string, string> {
    const out = new Map<string, string>()
    for (const s of suites) for (const r of s.results) if (!out.has(r.trace.runId)) out.set(r.trace.runId, r.trace.scenario.id)
    return out
  }

  /**
   * The one file a rubric was loaded from, read for an edit. Checks that it is
   * inside the allowed roots and that its hash is `baseHash`. The client never
   * names a path.
   */
  function rubricForWrite(id: string, baseHash: string): { file: string; real: string; source: string } {
    const found = catalog()?.rubrics.filter(r => r.rubric.id === id) ?? []
    if (found.length === 0) throw new ApiError(404, 'not_found', `No rubric "${id}".`)
    if (found.length > 1) {
      throw new ApiError(422, 'rubric_invalid', `More than one file defines rubric "${id}" (${found.map(r => shownPath(r.file)).join(', ')}). Give each its own id before editing it here.`)
    }
    const file = found[0]!.file
    let real: string
    let bytes: Buffer
    try {
      real = realpathSync(file)
      bytes = readFileSync(real)
    } catch {
      throw new ApiError(409, 'stale', `${shownPath(file)} is gone since the page read it. Reload to see what is there now.`)
    }
    if (!insideAllowedRoots(real)) {
      throw new ApiError(422, 'rubric_invalid', `${shownPath(file)} is outside the working directory, the config directory and the scenarios path, so the page does not write it. Edit it in your editor.`)
    }
    if (sha256(bytes) !== baseHash) {
      throw new ApiError(409, 'stale', `${shownPath(file)} changed on disk since the page read it, so nothing was saved. Reload to see the current file, then make the edit again.`)
    }
    return { file, real, source: bytes.toString('utf8') }
  }

  /** Writes an applied edit atomically and returns the rubric as GET /api/rubrics now shows it. */
  function writeRubric(target: { file: string; real: string }, applied: { text: string; rubric: Rubric }): RubricItem {
    try {
      writeFileAtomic(target.real, applied.text)
    } catch (e) {
      throw new ApiError(500, 'store_unwritable', `Cannot write ${shownPath(target.file)}: ${message(e)}. The file was not changed.`)
    }
    const cat = catalog()
    const fresh = cat?.rubrics.find(r => r.file === target.file)
    return fresh && cat ? rubricItem(fresh, cat) : { rubric: applied.rubric, file: target.file, relativeFile: shownPath(target.file), hash: sha256(applied.text), usedBy: [] }
  }

  // ---- findings

  function findingsReport(filters: FindingsFilters): { report: FindingsReport; warnings: string[] } {
    const { suites, warnings } = readSuites(paths.runs, 200)
    const lookup = criterionLookup(catalog())
    const { all } = readResolved()
    const report = buildFindings({
      suites,
      labels: all,
      filters,
      rubricFor: (scenarioId, criterion) => {
        const r = lookup(scenarioId, criterion)
        const c = r?.criteria.find(x => x.id === criterion)
        return r && c ? { id: r.id, version: r.version, text: c.text, critical: c.critical } : undefined
      },
    })
    return { report, warnings }
  }

  /** What a draft is written from. A draft whose fingerprint differs from the report's was written from other findings. */
  const findingsDigest = (report: FindingsReport) =>
    digest({
      filters: report.filters,
      criteria: report.criteria.map(c => ({
        criterion: c.criterion, text: c.text, critical: c.critical, rubricId: c.rubricId, rubricVersion: c.rubricVersion,
        findings: c.findings.map(f => ({ itemId: f.itemId, userMessage: f.userMessage, output: f.output, critique: f.critique })),
      })),
    })

  function latestDraft(report: FindingsReport): FindingsResponse['summary'] {
    const record = listFindingsSummaries(paths.findings).find(r => sameFilters(r.filters, report.filters))
    return record ? { record, current: record.fingerprint === findingsDigest(report) } : null
  }

  const queryFilters = (query: URLSearchParams) =>
    findingsFilters({ since: textParam(query, 'since', 100), rubric: textParam(query, 'rubric', 200), criterion: textParam(query, 'criterion', 200) })

  function summaryPlan(request: z.infer<typeof FindingsSummaryRequestSchema>) {
    const config = loadCfg()
    const problems = providerErrors(config, false, true)
    if (problems.length > 0) throw new ApiError(422, 'plan_invalid', problems.join('\n'), { errors: problems })
    const { report } = findingsReport(findingsFilters(request))
    const prompt = buildSummaryPrompt(report)
    const estimate = estimateSummary(config, prompt)
    const findings = findingsDigest(report)
    // The findings decide what is sent. A new or changed label changes them, so it needs a new preview.
    const fingerprint = {
      kind: 'findings-summary',
      findings,
      judge: config.models.judge,
      pricing: config.pricing[config.models.judge.model] ?? null,
      timeoutMs: config.timeouts.judgeMs,
      maxOutputTokens: estimate.maxOutputTokens,
    }
    return { config, report, prompt, estimate, findings, fingerprint }
  }

  // ---- run planning (shared by preview and start)

  function planFromRequest(request: z.infer<typeof RunRequestSchema>) {
    const config = loadCfg()
    const path = resolveScenarioPath(request.path)
    let all
    try {
      all = loadScenarios(path)
    } catch (e) {
      throw new ApiError(422, 'plan_invalid', message(e), { errors: [message(e)] })
    }
    let plan: RunPlan
    try {
      plan = planRun({
        config,
        all,
        only: request.only,
        tags: request.tags,
        maxCost: request.maxCostUsd === undefined ? undefined : { usd: request.maxCostUsd, source: 'maxCostUsd in the request' },
        env,
        display: shownPath,
        names: { only: '"only"', tags: '"tags"' },
      })
    } catch (e) {
      if (e instanceof PlanProblemsError) throw new ApiError(422, 'plan_invalid', e.message, { errors: e.errors })
      if (e instanceof UsageError) throw new ApiError(422, 'plan_invalid', e.message, { errors: [e.message] })
      throw e
    }
    const usedTargets = [...new Set(plan.selected.map(l => l.scenario.target))].sort()
    const fingerprint = {
      kind: 'run',
      path,
      scenarios: plan.selected.map(l => ({
        id: l.scenario.id,
        version: l.scenario.version,
        scenario: digest(l.scenario),
        rubric: l.rubric ? digest(l.rubric) : null,
      })),
      capUsd: plan.capUsd ?? null,
      models: config.models,
      pricing: Object.fromEntries([config.models.simulator.model, config.models.judge.model].map(m => [m, config.pricing[m] ?? null])),
      timeouts: config.timeouts,
      shortCircuit: config.shortCircuit,
      targets: Object.fromEntries(usedTargets.map(t => [t, digest(config.targets[t])])),
    }
    return { config, path, plan, fingerprint }
  }

  /** The gate: a plan that can call a model starts only with a token for this exact plan and confirm: true. */
  function requireConfirmation(anyModelCalls: boolean, body: { previewToken?: string; confirm?: boolean }, fingerprint: unknown): void {
    if (!anyModelCalls) return
    if (body.confirm !== true || !body.previewToken) {
      throw new ApiError(428, 'confirmation_required', 'This can call a model, which costs money. Preview it, then start with the previewToken and confirm: true.')
    }
    if (!tokens.verify(body.previewToken, fingerprint)) {
      throw new ApiError(412, 'preview_token_invalid', 'The preview token does not match this plan (the plan changed, or the token expired or is from another server). Preview again.')
    }
  }

  function createProviderOrThrow(config: Config): ModelProvider {
    try {
      return (options.createProvider ?? defaultProvider)(config)
    } catch (e) {
      throw new ApiError(503, 'provider_unavailable', `Cannot create the model provider: ${message(e)}`)
    }
  }

  const activeJob = (): ActiveJob | null =>
    active === null
      ? null
      : active.kind === 'run'
        ? { kind: 'run', startedAt: active.startedAt, suiteId: active.suiteId, scenarioIds: active.scenarioIds, finished: active.finished, cancelling: active.cancelling }
        : { kind: 'calibrate', startedAt: active.startedAt, cancelling: false }

  function assertIdle(): void {
    if (active) {
      throw new ApiError(409, 'run_in_progress', active.kind === 'run' ? 'A run is already in progress.' : 'A calibration is already in progress.', { activeJob: activeJob() })
    }
  }

  // ---- queue inputs

  function queueOptions(limit?: number, criterion?: string): QueueOptions {
    const { suites } = readSuites(paths.runs, 200)
    const cat = catalog()
    const rubrics = new Map<string, { criteria: { id: string; text: string; critical: boolean }[] }>()
    for (const l of cat?.scenarios ?? []) if (l.rubric) rubrics.set(l.scenario.id, { criteria: l.rubric.criteria.map(c => ({ id: c.id, text: c.text, critical: c.critical })) })
    const rubricFor: RubricLookup = id => rubrics.get(id)
    return { suites, labels: readLabels(), rubricFor, timeZone: graderTimeZone(), limit, seed: options.queueSeed, ...(criterion !== undefined ? { criterion } : {}) }
  }

  /** The timezone LLM graders are told the conversation date in: the config's `timezone`, else (also without a usable config) the machine's. */
  function graderTimeZone(): string | undefined {
    try {
      return loadCfg().timezone
    } catch {
      return undefined
    }
  }

  /** Every line of the label file, revisions included. */
  function readLabels() {
    try {
      return listLabels(labelsFile)
    } catch (e) {
      throw new ApiError(422, 'corrupt_record', message(e))
    }
  }

  /** The label file with its replace chains followed. A broken chain is a corrupt file. */
  function readResolved() {
    const all = readLabels()
    try {
      return { all, ...resolveLabels(all) }
    } catch (e) {
      throw new ApiError(422, 'corrupt_record', message(e))
    }
  }

  /** The current label for an item id, and the versions it superseded (oldest first). */
  function labelForItem(itemId: string): { current: Label; history: Label[] } | null {
    const { current, history } = readResolved()
    const found = current.find(l => itemIdOfLabel(l) === itemId)
    return found ? { current: found, history: history.get(itemId) ?? [] } : null
  }

  // ---- notes (error analysis)

  /** Every line of the notes file, and its chains followed. A broken file or chain is a corrupt record. */
  function readNotes() {
    try {
      const all = listNotes(paths.notes)
      return { all, ...resolveNotes(all) }
    } catch (e) {
      throw new ApiError(422, 'corrupt_record', message(e))
    }
  }

  /** Appends a note line. A line the schema or the chain refuses is a bad request, and nothing is written. */
  function writeNote(input: Omit<Note, 'at'>): Note {
    try {
      return appendNote(paths.notes, input)
    } catch (e) {
      if (e instanceof NoteValidationError) throw new ApiError(400, 'bad_request', e.message)
      if (e instanceof NoteChainError) throw new ApiError(422, 'corrupt_record', e.message)
      throw e
    }
  }

  /** A saved conversation by run id, from the same suites the read queue reads. */
  function conversationOf(runId: string) {
    return conversations(readSuites(paths.runs, 200).suites).get(runId) ?? null
  }

  function assertTurn(run: { trace: { turns: { index: number }[] } }, turn: number): void {
    if (!run.trace.turns.some(t => t.index === turn)) throw new ApiError(400, 'bad_request', `The conversation has no turn ${turn}.`)
  }

  // ---- failure modes (error analysis)

  function readModes(): FailureModesFile {
    try {
      return readFailureModes(paths.failureModes)
    } catch (e) {
      throw new ApiError(422, 'corrupt_record', message(e))
    }
  }

  /**
   * Reads the modes and the notes, applies one edit and writes the file. All
   * synchronous, so two requests cannot interleave. A refused edit writes nothing.
   */
  function editModes(apply: (data: FailureModesFile, known: (noteId: string) => boolean) => { data: FailureModesFile; mode: FailureModeResponse['mode'] }) {
    const data = readModes()
    const noteIds = new Set(readNotes().live.filter(n => n.kind === 'note').map(n => n.noteId))
    let out
    try {
      out = apply(data, id => noteIds.has(id))
    } catch (e) {
      if (e instanceof FailureModeError) {
        const status = { not_found: 404, duplicate_mode: 409, unknown_note: 422, no_change: 422, bad_request: 400 }[e.code]
        throw new ApiError(status, e.code, e.message)
      }
      throw e
    }
    try {
      writeFailureModes(paths.failureModes, out.data)
    } catch (e) {
      throw new ApiError(500, 'store_unwritable', `Cannot write ${shownPath(paths.failureModes)}: ${message(e)}`)
    }
    return out.mode
  }

  // --------------------------------------------------------------- handlers

  const handlers: Record<(typeof API_ROUTES)[number], Handler> = {
    'GET /api/health': () => {
      const body: HealthResponse = {
        ok: true,
        version: FRAMEWORK_VERSION,
        workdir,
        dataDir: paths.root,
        configFile,
        scenarioPath,
        labelsFile,
        uiBuilt: isBuilt(staticDir),
        demo: options.demo === true,
        activeJob: activeJob(),
      }
      return { body }
    },

    'GET /api/overview': ({ query }) => {
      const limit = intParam(query, 'limit', 100, 1, 1000)
      const { suites, total, warnings } = readSuites(paths.runs, limit)
      const body: OverviewResponse = buildOverview(suites, total, warnings)
      return { body }
    },

    'GET /api/suites': ({ query }) => {
      const limit = intParam(query, 'limit', 200, 1, 1000)
      const listing = listSuites(paths.runs)
      const activeId = active?.kind === 'run' ? active.suiteId : undefined
      const body: SuitesResponse = { suites: listing.suites.slice(0, limit).map(({ runIds: _ids, ...h }) => suiteListItem(h, activeId)), warnings: listing.warnings }
      return { body }
    },

    'GET /api/suites/:id': ({ params }) => {
      const record = readSuite(paths.runs, params.id!)
      if (!record) throw new ApiError(404, 'not_found', `No suite "${params.id}".`)
      const { results, ...header } = record
      const body: SuiteResponse = { ...suiteListItem(header, active?.kind === 'run' ? active.suiteId : undefined), results }
      return { body }
    },

    'GET /api/runs': ({ query }) => {
      const limit = intParam(query, 'limit', 200, 1, 1000)
      const offset = intParam(query, 'offset', 0, 0, 1_000_000)
      const { suites, warnings } = readSuites(paths.runs, 200)
      const status = query.get('status')
      if (status !== null && !['pass', 'fail', 'error'].includes(status)) throw new ApiError(400, 'bad_request', '"status" must be pass, fail or error.')
      const suiteId = query.get('suite')
      const scenario = query.get('scenario')
      const tag = query.get('tag')
      let rows = suites.flatMap(s => s.results.map(r => runListItem(s.suiteId, r)))
      rows = rows.filter(r => (!status || r.status === status) && (!suiteId || r.suiteId === suiteId) && (!scenario || r.scenarioId === scenario) && (!tag || r.tags.includes(tag)))
      rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId))
      const body: RunsResponse = { runs: rows.slice(offset, offset + limit), total: rows.length, warnings }
      return { body }
    },

    'GET /api/runs/:runId': ({ params }) => {
      const found = findRun(paths.runs, params.runId!)
      if (!found) throw new ApiError(404, 'not_found', `No run "${params.runId}".`)
      const body: RunResponse = { ...found, conversationDate: conversationDate(found.result.trace.startedAt, graderTimeZone()) ?? null }
      return { body }
    },

    'GET /api/scenarios': () => {
      const cat = catalog()
      const errors = [...(cat?.problems ?? [])]
      const warnings: string[] = []
      let envRefs: ScenariosResponse['validation']['envRefs'] = []
      if (!scenarioPath) errors.push('There is no scenarios path. Start the server with a path, or from a directory that has a "scenarios" directory.')
      else if (!cat) errors.push(`Scenarios path not found: ${shownPath(scenarioPath)}`)
      if (!configFile) errors.push('No config file was found, so targets cannot be checked and nothing can run.')
      else {
        try {
          const config = loadConfig(configFile)
          if (cat) {
            const check = crossCheck(config, cat.scenarios, env, shownPath)
            errors.push(...check.errors)
            warnings.push(...check.warnings)
            envRefs = check.envRefs
          }
        } catch (e) {
          errors.push(message(e))
        }
      }
      const body: ScenariosResponse = {
        path: scenarioPath,
        configFile,
        scenarios: (cat?.scenarios ?? []).map(l => ({
          scenario: l.scenario,
          file: l.file,
          rubricId: l.rubric?.id ?? null,
          needs: modelNeeds(l.scenario),
          needsModel: needsModel(modelNeeds(l.scenario)),
        })),
        validation: { errors, warnings, envRefs },
      }
      return { body }
    },

    'GET /api/rubrics': () => {
      const cat = catalog()
      const body: RubricsResponse = {
        path: scenarioPath,
        rubrics: cat ? cat.rubrics.map(r => rubricItem(r, cat)) : [],
        problems: cat?.problems ?? [],
      }
      return { body }
    },

    // Writes the one file the rubric was loaded from. The client never names a path.
    'PUT /api/rubrics/:id': async ({ req, params }) => {
      const request = parseBody(RubricUpdateSchema, await readJson(req, maxBody))
      const target = rubricForWrite(params.id!, request.baseHash)
      // Everything from here to the write is synchronous, so two edits cannot both pass the hash check.
      const applied = applyRubricEdit(target.source, request)

      // Counted before the write, from the same current labels calibration uses. It is information only, so a bad label file does not stop the save.
      const warnings: string[] = []
      let labelImpact: LabelImpact[] = applied.textChanged.map(criterion => ({ criterion, labels: 0 }))
      try {
        const current = existsSync(labelsFile) ? resolveLabels(listLabels(labelsFile)).current : []
        labelImpact = applied.textChanged.map(criterion => ({ criterion, labels: current.filter(l => l.criterion === criterion).length }))
      } catch (e) {
        warnings.push(`The labels could not be counted, so the number made against the old wording is unknown: ${message(e)}`)
      }

      const item = writeRubric(target, applied)
      const body: RubricUpdateResponse = { item, version: item.rubric.version, hash: item.hash, labelImpact, warnings }
      return { body }
    },

    // One label becomes one worked example, written through the same span-preserving editor as PUT.
    'POST /api/rubrics/:id/anchors/from-label': async ({ req, params }) => {
      const request = parseBody(AnchorFromLabelSchema, await readJson(req, maxBody))
      const id = params.id!
      const { current: all } = readResolved()
      const label = all.find(l => itemIdOfLabel(l) === request.itemId)
      if (!label) throw new ApiError(404, 'not_labelled', `Item "${request.itemId}" has no label. Label it first.`)
      if (!isGraded(label)) {
        throw new ApiError(422, 'not_applicable_label', 'This label says the criterion does not apply, so it has no pass or fail verdict to show the judge as a worked example.')
      }
      const split = splitOf(label)
      if (split !== 'train') {
        throw new ApiError(
          422,
          'not_train',
          `This label is in the ${split} split. Only training labels can become worked examples, so dev and test stay unseen by the judge and calibration stays an honest check.`,
        )
      }
      const target = rubricForWrite(id, request.baseHash)
      // Everything from here to the write is synchronous, so two additions cannot both pass the hash check.
      const rubric = parseRubricSource(target.source)
      if (!rubric.criteria.some(c => c.id === label.criterion)) {
        throw new ApiError(422, 'not_in_rubric', `The label is about "${label.criterion}", which is not a criterion of rubric "${id}". Known: ${rubric.criteria.map(c => c.id).join(', ')}.`)
      }
      const input = request.input !== undefined ? request.input : label.input
      const anchor: Anchor = {
        criterion: label.criterion,
        ...(input !== undefined && input.trim() !== '' ? { input } : {}),
        output: request.output ?? label.output,
        verdict: label.verdict,
        critique: request.critique ?? label.critique.trim(),
      }
      if (rubric.anchors.some(a => contentKey(a) === contentKey(anchor) || isExampleOf(a, label))) {
        throw new ApiError(409, 'duplicate_example', `Rubric "${id}" already has a worked example with this input and output, so nothing was added.`)
      }
      const contaminated = contaminationProblem(all, [anchor])
      if (contaminated) throw new ApiError(409, 'contamination', `${contaminated} Nothing was added.`)
      const applied = applyRubricEdit(target.source, appendAnchorEdit(rubric, anchor))
      const item = writeRubric(target, applied)
      const body: AnchorFromLabelResponse = { item, version: item.rubric.version, hash: item.hash, anchor }
      return { body }
    },

    'POST /api/run/preview': async ({ req }) => {
      const request = parseBody(RunRequestSchema, await readJson(req, maxBody))
      const { plan, path, fingerprint } = planFromRequest(request)
      const { token, expiresAt } = tokens.issue(fingerprint)
      const body: RunPreviewResponse = {
        preview: plan.preview.data,
        lines: plan.preview.lines,
        warnings: [...plan.preview.data.warnings, ...plan.check.warnings],
        previewToken: token,
        expiresAt: new Date(expiresAt).toISOString(),
        plan: { path, scenarioIds: plan.selected.map(l => l.scenario.id), capUsd: plan.capUsd ?? null },
      }
      return { body }
    },

    'POST /api/run/start': async ({ req }) => {
      const request = parseBody(RunStartSchema, await readJson(req, maxBody))
      // Everything from here to setting `active` is synchronous, so two starts cannot both pass the check.
      assertIdle()
      const { config, path, plan, fingerprint } = planFromRequest(request)
      requireConfirmation(plan.preview.anyModelCalls, request, fingerprint)
      const provider = plan.preview.anyModelCalls ? createProviderOrThrow(config) : undefined

      const writer = createSuiteWriter({ dir: paths.runs, command: 'evals ui', configFile: configFile!, scenarioPath: path })
      try {
        writer.start()
      } catch (e) {
        throw new ApiError(500, 'store_unwritable', `Cannot write ${shownPath(paths.runs)}: ${message(e)}. Nothing was run.`)
      }

      const controller = new AbortController()
      const run = {
        kind: 'run' as const,
        suiteId: writer.suiteId,
        startedAt: writer.record().startedAt,
        scenarioIds: plan.selected.map(l => l.scenario.id),
        finished: 0,
        controller,
        cancelling: false,
      }
      active = run

      const job = runInBackground(run, writer, { config, plan, provider })
      pending.add(job)
      void job.finally(() => pending.delete(job))

      const body: RunStartResponse = { suiteId: writer.suiteId, startedAt: run.startedAt, preview: plan.preview.data }
      return { status: 202, body }
    },

    'GET /api/run/status': () => {
      const body: RunStatusResponse = { activeJob: activeJob() }
      return { body }
    },

    'GET /api/run/events': ({ req, res }) => {
      hub.attach(req, res, { type: 'hello', activeJob: activeJob() }, scrubber())
      return 'handled'
    },

    'POST /api/run/cancel': ({ req }) => {
      req.resume() // the body, if any, means nothing
      if (active?.kind !== 'run') {
        throw new ApiError(409, 'no_active_run', active ? 'A calibration is running, and it cannot be cancelled.' : 'No run is in progress.')
      }
      active.cancelling = true
      active.controller.abort()
      const body: RunCancelResponse = { suiteId: active.suiteId, cancelling: true }
      return { status: 202, body }
    },

    'GET /api/queue': ({ query }) => {
      const limit = intParam(query, 'limit', 25, 1, 200)
      const criterion = textParam(query, 'criterion', 200)
      const queue = buildQueue(queueOptions(limit, criterion))
      const notes: string[] = []
      if (queue.stats.candidates === 0) {
        notes.push(listSuites(paths.runs).suites.length === 0 ? 'There are no saved runs yet. Run some scenarios first.' : 'Nothing is left to label: every item from the saved runs has a label.')
      } else if (queue.stats.pending === 0) notes.push('Nothing is up for review right now.')
      else if (queue.items.length === 0) notes.push(`No items for "${criterion}" are up for review.`)
      if (!queue.stats.quotaMet) notes.push('Fewer than the required share of the labels so far were chosen without looking at the judge (random samples and focus runs), so the queue favours random items until it catches up.')
      const body: QueueResponse = { ...queue, notes }
      return { body }
    },

    'POST /api/labels': async ({ req }) => {
      const request = parseBody(LabelRequestSchema, await readJson(req, maxBody))
      const options_ = queueOptions()
      if (readResolved().current.some(l => itemIdOfLabel(l) === request.itemId)) throw new ApiError(409, 'duplicate_label', `Item "${request.itemId}" already has a label.`)
      const found = findQueueItem(options_, request.itemId)
      if (found.status === 'unknown') throw new ApiError(404, 'item_not_found', `No unlabelled item "${request.itemId}".`)
      if (found.status === 'not_in_queue') {
        throw new ApiError(422, 'item_not_in_queue', 'That item is not up for review. Only items in the queue can be labelled, so the random quota holds.')
      }
      const { item, sampledBy } = found
      try {
        const label = appendLabel(labelsFile, {
          id: item.itemId,
          group: item.group,
          criterion: item.criterion.id,
          ...(item.input !== '' ? { input: item.input } : {}),
          output: item.output,
          verdict: request.verdict,
          critique: request.critique,
          labeler: request.labeler,
          sampled_by: sampledBy,
        })
        const body: LabelResponse = { label }
        return { status: 201, body }
      } catch (e) {
        if (e instanceof DuplicateLabelError) throw new ApiError(409, 'duplicate_label', e.message)
        if (e instanceof LabelValidationError) throw new ApiError(400, 'bad_request', e.message)
        throw e
      }
    },

    'GET /api/labels': () => {
      const { all, current, history } = readResolved()
      const scenarioOf = scenarioOfRuns(readSuites(paths.runs, 200).suites)
      const lookup = criterionLookup(catalog())
      const meta: Record<string, LabelMeta> = {}
      for (const l of current) {
        const itemId = itemIdOfLabel(l)
        const colon = itemId.indexOf(':')
        const rubric = lookup(colon > 0 ? scenarioOf.get(itemId.slice(0, colon)) : undefined, l.criterion)
        meta[itemId] = { split: splitOf(l), rubricId: rubric?.id ?? null, isExample: rubric ? rubric.anchors.some(a => isExampleOf(a, l)) : false }
      }
      const body: LabelsResponse = { file: labelsFile, labels: current, history: Object.fromEntries(history), meta, stats: labelStats(all) }
      return { body }
    },

    // People's own earlier critiques, as one-click phrases. Built from the label file only, so nothing from the judge.
    'GET /api/labels/suggestions': ({ query }) => {
      const criterion = textParam(query, 'criterion', 200)
      if (criterion === undefined) throw new ApiError(400, 'bad_request', '"criterion" is required.')
      const verdict = query.get('verdict')
      if (verdict !== 'pass' && verdict !== 'fail' && verdict !== 'not_applicable') throw new ApiError(400, 'bad_request', '"verdict" must be pass, fail or not_applicable.')
      const labeler = textParam(query, 'labeler', 100)
      const exclude = textParam(query, 'exclude', 300)
      const { all } = readResolved()
      const body: LabelSuggestionsResponse = critiqueSuggestions(all, {
        criterion, verdict, ...(labeler !== undefined ? { labeler } : {}), ...(exclude !== undefined ? { exclude } : {}),
      })
      return { body }
    },

    'GET /api/labels/:id/reveal': ({ params }) => {
      const found = labelForItem(params.id!)
      if (!found) throw new ApiError(403, 'not_labelled', 'The judge\'s verdict is shown only after the item has a human label.')
      const revealed = revealItem(found.current, runId => {
        try {
          return findRun(paths.runs, runId)
        } catch {
          return null
        }
      }, found.history)
      if (!revealed) throw new ApiError(404, 'not_revealable', 'This label is not for an item from a saved run, or the run is no longer saved.')
      const body: RevealResponse = revealed
      return { body }
    },

    // A change after the first label is a new line that replaces the current one. The blind label stays in the file.
    'POST /api/labels/:id/revise': async ({ req, params }) => {
      const request = parseBody(ReviseRequestSchema, await readJson(req, maxBody))
      const body: LabelResponse = { label: reviseLabel(params.id!, request) }
      return { status: 201, body }
    },

    'POST /api/calibrate/preview': async ({ req }) => {
      const request = parseBody(CalibrateRequestSchema, await readJson(req, maxBody))
      const c = calibrationPlan(request)
      const { token, expiresAt } = tokens.issue(c.fingerprint)
      const body: CalibratePreviewResponse = {
        preview: c.plan.preview.data,
        lines: c.plan.preview.lines,
        warnings: c.plan.preview.data.warnings,
        contamination: c.plan.contamination,
        labelsFile,
        previewToken: token,
        expiresAt: new Date(expiresAt).toISOString(),
      }
      return { body }
    },

    'POST /api/calibrate/start': async ({ req }) => {
      const request = parseBody(CalibrateStartSchema, await readJson(req, maxBody))
      assertIdle()
      const c = calibrationPlan(request)
      if (c.plan.contamination) throw new ApiError(409, 'contamination', `${c.plan.contamination} Nothing was run and nothing was spent.`)
      requireConfirmation(c.plan.preview.anyModelCalls, request, c.fingerprint)
      // With no labels to judge there is no model call, so no key is needed either.
      const provider: ModelProvider = c.plan.preview.anyModelCalls
        ? createProviderOrThrow(c.config)
        : { complete: async () => { throw new Error('no model call was expected') } }

      active = { kind: 'calibrate', startedAt: new Date().toISOString() }
      const work = (async () => {
        try {
          // The plan's own run lookup: it has already read every run the fingerprint covers, so what was confirmed is what is measured.
          const report = await executeCalibration({ config: c.config, labels: c.labels, rubric: c.rubric, provider, split: request.split, selection: c.selection, runLookup: c.runLookup })
          try {
            return saveCalibration(paths.calibration, {
              rubricId: c.rubric.id,
              rubricVersion: c.rubric.version,
              labelsFile,
              split: request.split,
              selection: c.selection,
              command: 'evals ui',
              report,
            })
          } catch (e) {
            throw new ApiError(500, 'store_unwritable', `The calibration ran but could not be saved: ${message(e)}`)
          }
        } catch (e) {
          if (e instanceof ContaminationError || e instanceof SplitViolationError) throw new ApiError(409, 'contamination', e.message)
          throw e
        } finally {
          active = null
        }
      })()
      pending.add(work)
      void work.then(() => pending.delete(work), () => pending.delete(work))
      const body: CalibrateStartResponse = { record: await work }
      return { body }
    },

    'GET /api/calibration': () => {
      const body: CalibrationResponse = { latest: latestCalibration(paths.calibration) }
      return { body }
    },

    'GET /api/calibration/actions': () => {
      const actions = readActions()
      const latest = latestCalibration(paths.calibration)
      const body: CalibrationActionsResponse = { actions, latestCalibrationId: latest?.calibrationId ?? null, items: calibrationItemStates(actions, latest) }
      return { body }
    },

    // One line in actions.jsonl. "label-changed" first revises the label through the revise path, and writes nothing if that refuses.
    'POST /api/calibration/actions': async ({ req }) => {
      const request = parseBody(CalibrationActionRequestSchema, await readJson(req, maxBody))
      const record = readCalibration(paths.calibration, request.calibrationId)
      if (!record) throw new ApiError(404, 'not_found', `No calibration "${request.calibrationId}".`)
      // Everything is refused on test, undo included: nothing there can have been actioned.
      if (record.split === 'test' || record.report.split === 'test') throw new ApiError(409, 'held_out_split', HELD_OUT_MESSAGE)
      const disagreement = record.report.disagreements.find(d => d.id === request.itemId)
      if (!disagreement) {
        throw new ApiError(422, 'not_a_disagreement', `Item "${request.itemId}" is not a disagreement in calibration "${record.calibrationId}", so there is nothing to act on.`)
      }
      const note = request.note?.trim() ?? ''
      const critique = request.critique?.trim() ?? ''
      if (request.kind === 'label-changed') {
        if (request.verdict === undefined) throw new ApiError(400, 'bad_request', 'Changing the label needs a verdict: pass, fail or not_applicable.')
        if (critique === '') throw new ApiError(400, 'bad_request', 'Changing the label needs a critique. Name the turn or the rule sentence that makes the judge right.')
      } else if (request.kind !== 'reopened' && note === '') {
        throw new ApiError(400, 'bad_request', 'A note is required. Say what you did about this disagreement.')
      }

      const rubricVersion = rubricVersionOnDisk(record.rubricId)
      if (request.kind === 'rubric-reworded') {
        if (rubricVersion === null) {
          throw new ApiError(404, 'not_found', `Rubric "${record.rubricId}" is not on disk (or more than one file defines it), so the new version cannot be checked.`)
        }
        if (rubricVersion === record.rubricVersion) {
          throw new ApiError(
            409,
            'rubric_not_reworded',
            `The rubric is still at version ${rubricVersion}, the version this calibration measured. Save your rewording and raise the version first.`,
          )
        }
      }

      // Synchronous from here to the append, so two requests cannot interleave a revision and its action.
      let label: Label | null = null
      if (request.kind === 'label-changed') {
        const current = labelForItem(request.itemId)
        label = reviseLabel(request.itemId, { labeler: request.labeler ?? current?.current.labeler ?? 'expert', verdict: request.verdict!, critique })
      }
      let action
      try {
        action = appendCalibrationAction(paths.calibrationActions, {
          itemId: request.itemId,
          calibrationId: record.calibrationId,
          kind: request.kind,
          note: request.kind === 'label-changed' ? critique : note,
          rubricVersion,
          ...(label ? { labelId: label.id } : {}),
        })
      } catch (e) {
        const saved = label ? ` The label change was saved as "${label.id}".` : ''
        throw new ApiError(500, 'store_unwritable', `Cannot write ${shownPath(paths.calibrationActions)}: ${message(e)}.${saved}`)
      }
      const body: CalibrationActionResponse = { action, label }
      return { status: 201, body }
    },

    'GET /api/findings': ({ query }) => {
      const { report, warnings } = findingsReport(queryFilters(query))
      const body: FindingsResponse = { ...report, summary: latestDraft(report), warnings }
      return { body }
    },

    // The same report as a Markdown file. The latest draft for these filters is included only while the findings are the ones it was written from.
    'GET /api/findings.md': ({ res, query }) => {
      const { report } = findingsReport(queryFilters(query))
      const draft = latestDraft(report)
      const text = scrubber()(findingsMarkdown(report, draft?.current ? draft.record : null))
      res.writeHead(200, {
        ...BASE_HEADERS,
        'content-type': 'text/markdown; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'content-disposition': `attachment; filename="${findingsFileName(report)}"`,
      })
      res.end(text)
      return 'handled'
    },

    'POST /api/findings/summary/preview': async ({ req }) => {
      const request = parseBody(FindingsSummaryRequestSchema, await readJson(req, maxBody))
      const p = summaryPlan(request)
      const { token, expiresAt } = tokens.issue(p.fingerprint)
      const findings = p.report.criteria.reduce((n, c) => n + c.findings.length, 0)
      const warnings: string[] = []
      if (findings === 0) warnings.push('There are no findings in this filter, so there is nothing to summarise.')
      if (p.prompt.omitted > 0) warnings.push(`${p.prompt.omitted} older findings are left out of the prompt: it holds at most 25 per criterion, newest first.`)
      if (p.estimate.estimatedCostUsd === null) warnings.push(`There is no price for model "${p.estimate.model.model}" in the config, so the cost is unknown.`)
      const body: FindingsSummaryPreviewResponse = {
        filters: p.report.filters,
        findings,
        findingsInPrompt: p.prompt.itemIds.length,
        criteria: p.report.criteria.length,
        model: p.estimate.model,
        estimatedInputTokens: p.estimate.estimatedInputTokens,
        maxOutputTokens: p.estimate.maxOutputTokens,
        estimatedCostUsd: p.estimate.estimatedCostUsd,
        anyModelCalls: findings > 0,
        warnings,
        previewToken: token,
        expiresAt: new Date(expiresAt).toISOString(),
      }
      return { body }
    },

    'POST /api/findings/summary': async ({ req }) => {
      const request = parseBody(FindingsSummaryStartSchema, await readJson(req, maxBody))
      if (summarising) throw new ApiError(409, 'run_in_progress', 'A findings summary is already being written. Wait for it to finish.')
      const { previewToken: _t, confirm: _c, ...filters } = request
      const p = summaryPlan(filters)
      if (p.report.criteria.length === 0) throw new ApiError(422, 'no_findings', 'There are no findings in this filter, so there is nothing to summarise. Nothing was spent.')
      requireConfirmation(true, request, p.fingerprint)
      const provider = createProviderOrThrow(p.config)

      summarising = true
      const work = (async () => {
        try {
          let result
          try {
            result = await summariseFindings({ config: p.config, report: p.report, prompt: p.prompt, provider })
          } catch (e) {
            if (e instanceof SummaryFailedError) throw new ApiError(502, 'provider_error', `${e.message} Nothing was saved.`)
            throw e
          }
          try {
            return saveFindingsSummary(paths.findings, {
              filters: p.report.filters,
              fingerprint: p.findings,
              findings: p.prompt.itemIds.length,
              itemIds: p.prompt.itemIds,
              model: { provider: result.model.provider, model: result.model.model, effort: p.estimate.model.effort, ...(result.model.servedBy ? { servedBy: result.model.servedBy } : {}) },
              usage: result.usage,
              fixes: result.fixes,
              warnings: result.warnings,
            })
          } catch (e) {
            throw new ApiError(500, 'store_unwritable', `The summary was written but could not be saved: ${message(e)}`)
          }
        } finally {
          summarising = false
        }
      })()
      pending.add(work)
      void work.then(() => pending.delete(work), () => pending.delete(work))
      const body: FindingsSummaryResponse = { record: await work }
      return { status: 201, body }
    },

    // Blind: an item is the conversation only. Nothing the judge or the checks said, and no hint of it.
    'GET /api/read-queue': ({ query }) => {
      const raw = query.get('source') ?? 'random'
      if (raw !== 'random' && raw !== 'flagged') throw new ApiError(400, 'bad_request', '"source" must be random or flagged.')
      const source: ReadSource = raw
      const includeTest = boolParam(query, 'includeTest', false)
      const limit = intParam(query, 'limit', 25, 1, 200)
      const { suites } = readSuites(paths.runs, 200)
      const queue = buildReadQueue({ suites, notes: readNotes().all, source, includeTest, limit, timeZone: graderTimeZone(), ...(options.readSeed ? { seed: options.readSeed } : {}) })
      const messages: string[] = []
      if (queue.stats.total === 0 && queue.stats.testExcluded === 0) {
        messages.push(
          suites.length === 0
            ? 'There are no saved runs yet. Run some scenarios first.'
            : source === 'flagged'
              ? 'No saved conversation is flagged. The judge and the checks passed every one, and none errored.'
              : 'No saved run has a conversation to read.',
        )
      } else if (queue.stats.unread === 0) messages.push('Every conversation here has been read.')
      if (queue.stats.testExcluded > 0) messages.push(`${queue.stats.testExcluded} unread test-split conversations are left out, so they stay unseen.`)
      const body: ReadQueueResponse = { source, includeTest, ...queue, messages }
      return { body }
    },

    'GET /api/notes': ({ query }) => {
      const runId = textParam(query, 'runId', 300)
      const { live, history } = readNotes()
      const notes = runId === undefined ? live : live.filter(n => n.runId === runId)
      const keep = new Set(notes.map(n => n.noteId))
      const body: NotesResponse = {
        file: paths.notes,
        notes,
        history: Object.fromEntries([...history].filter(([id]) => keep.has(id))),
        stats: notesStats(live),
      }
      return { body }
    },

    // The server finds the run and decides how it was sampled and its split. The client says only which queue it read from.
    'POST /api/notes': async ({ req }) => {
      const request = parseBody(NoteRequestSchema, await readJson(req, maxBody))
      const text = request.text?.trim() ?? ''
      if (request.kind === 'note' && text === '') throw new ApiError(400, 'bad_request', 'A note needs text.')
      if (request.kind === 'clean' && (text !== '' || request.turn !== undefined)) throw new ApiError(400, 'bad_request', 'A clean mark is about the whole conversation, so it has no text and no turn.')
      const found = conversationOf(request.runId)
      if (!found) throw new ApiError(404, 'not_found', `No saved conversation "${request.runId}".`)
      if (request.turn !== undefined) assertTurn(found.run, request.turn)

      const { live } = readNotes()
      const onRun = live.filter(n => n.runId === request.runId)
      if (request.kind === 'clean' && onRun.some(n => n.kind === 'clean')) throw new ApiError(409, 'note_conflict', 'This conversation is already marked clean.')
      if (request.kind === 'clean' && onRun.length > 0) throw new ApiError(409, 'note_conflict', 'This conversation has notes, so it cannot be marked clean. Delete them first.')
      if (request.kind === 'note' && onRun.some(n => n.kind === 'clean')) throw new ApiError(409, 'note_conflict', 'This conversation is marked clean. Delete the clean mark before adding a note.')

      let sampledBy = samplingByRun(onRun).get(request.runId)
      if (sampledBy === undefined) {
        if (request.source === 'flagged' && !isFlagged(found.run)) {
          throw new ApiError(422, 'item_not_in_queue', 'That conversation is not flagged, so it cannot have come from the flagged queue.')
        }
        sampledBy = request.source ?? 'chosen'
      }
      const note = writeNote({
        id: newId(),
        runId: request.runId,
        suiteId: found.suiteId,
        scenarioId: found.run.trace.scenario.id,
        kind: request.kind,
        text,
        ...(request.turn !== undefined ? { turn: request.turn } : {}),
        sampledBy,
        split: splitOfRun(request.runId),
        author: request.author,
      })
      const body: NoteResponse = { note }
      return { status: 201, body }
    },

    // An edit or a delete is a new line that replaces the current one. Every earlier version stays in the file.
    'POST /api/notes/:id/revise': async ({ req, params }) => {
      const request = parseBody(NoteReviseSchema, await readJson(req, maxBody))
      const { current, history } = readNotes()
      const note = current.find(n => n.noteId === params.id)
      if (!note) throw new ApiError(404, 'not_found', `No note "${params.id}".`)
      if (note.deleted) throw new ApiError(409, 'note_conflict', 'That note was deleted.')
      const { noteId, revisions: _r, at: _at, author: _a, replaces: _p, id: _id, text: oldText, turn: oldTurn, deleted: _d, ...fixed } = note
      const id = noteRevisionId(noteId, history.get(noteId)?.length ?? 0)
      let written: Note
      if (request.delete) {
        if (request.text !== undefined || request.turn !== undefined) throw new ApiError(400, 'bad_request', 'A delete takes no text or turn.')
        written = writeNote({ ...fixed, id, text: oldText, ...(oldTurn !== undefined ? { turn: oldTurn } : {}), author: request.author, replaces: note.id, deleted: true })
      } else {
        if (note.kind === 'clean') throw new ApiError(400, 'bad_request', 'A clean mark has nothing to edit. Delete it instead.')
        const text = request.text === undefined ? oldText : request.text.trim()
        if (text === '') throw new ApiError(400, 'bad_request', 'A note needs text. To remove it, delete it.')
        const turn = request.turn === undefined ? oldTurn : request.turn === null ? undefined : request.turn
        if (turn !== undefined && turn !== oldTurn) {
          const found = conversationOf(note.runId)
          if (found) assertTurn(found.run, turn)
        }
        if (text === oldText && turn === oldTurn) throw new ApiError(422, 'no_change', 'The text and the turn are the same as now, so nothing was saved.')
        written = writeNote({ ...fixed, id, text, ...(turn !== undefined ? { turn } : {}), author: request.author, replaces: note.id })
      }
      const body: NoteResponse = { note: written }
      return { status: 201, body }
    },

    'GET /api/failure-modes': () => {
      const body: FailureModesResponse = { file: paths.failureModes, ...failureModesReport(readModes(), readNotes().all) }
      return { body }
    },

    'POST /api/failure-modes': async ({ req }) => {
      const request = parseBody(FailureModeCreateSchema, await readJson(req, maxBody))
      const mode = editModes((data, known) => createFailureMode(data, request, known))
      const body: FailureModeResponse = { mode }
      return { status: 201, body }
    },

    'PATCH /api/failure-modes/:id': async ({ req, params }) => {
      const request = parseBody(FailureModePatchSchema, await readJson(req, maxBody))
      const mode = editModes((data, known) => updateFailureMode(data, params.id!, request, known))
      const body: FailureModeResponse = { mode }
      return { body }
    },

    // Every note of :id moves to `into`, and :id is removed. No note is lost.
    'POST /api/failure-modes/:id/merge': async ({ req, params }) => {
      const request = parseBody(FailureModeMergeSchema, await readJson(req, maxBody))
      const mode = editModes(data => mergeFailureModes(data, params.id!, request.into))
      const body: FailureModeResponse = { mode }
      return { body }
    },
  }

  function calibrationPlan(request: z.infer<typeof CalibrateRequestSchema>) {
    const config = loadCfg()
    const cat = catalog()
    const found = cat?.rubrics.find(r => r.rubric.id === request.rubricId)
    if (!found) {
      throw new ApiError(422, 'plan_invalid', `No rubric "${request.rubricId}". Known: ${(cat?.rubrics ?? []).map(r => r.rubric.id).join(', ') || '(none)'}.`, { errors: ['unknown rubric'] })
    }
    const problems = providerErrors(config, false, true)
    if (problems.length > 0) throw new ApiError(422, 'plan_invalid', problems.join('\n'), { errors: problems })
    const labels = (() => {
      try {
        return loadLabelsIfPresent()
      } catch (e) {
        throw new ApiError(422, 'corrupt_record', message(e))
      }
    })()
    const selection = request.selection ?? 'random'
    const current = (() => {
      try {
        return resolveLabels(labels).current
      } catch (e) {
        throw new ApiError(422, 'corrupt_record', message(e))
      }
    })()
    // Read once per request and kept: the fingerprint and the calibration see the same runs.
    const runLookup = savedRunLookup(paths.runs)
    const plan = planCalibration({ config, labels, rubric: found.rubric, split: request.split, selection, runLookup })
    // What each item is judged on is part of what is measured. A run that disappears (or changes) after the preview
    // moves its items to the label text, so the token no longer matches and start answers 412.
    const runDigests = new Map<string, string>()
    const evidence = plan.evidenceByItem.map(({ itemId, evidence: e }) => {
      if (e.kind === 'labelText') return [itemId, 'labelText']
      if (!runDigests.has(e.runId)) runDigests.set(e.runId, digest(e.run))
      return [itemId, runDigests.get(e.runId)!]
    })
    // The current labels decide what is measured. A revision changes them, so it needs a new preview.
    const fingerprint = {
      kind: 'calibrate',
      rubric: digest(found.rubric),
      split: request.split,
      selection,
      labels: digest(current),
      evidence,
      timeZone: config.timezone ?? null,
      judge: config.models.judge,
      pricing: config.pricing[config.models.judge.model] ?? null,
      timeoutMs: config.timeouts.judgeMs,
    }
    return { config, rubric: found.rubric, labels, plan, selection, fingerprint, runLookup }
  }

  /**
   * Appends a revision of an item's current label. The one path for a changed
   * label: POST /api/labels/:id/revise and a "label-changed" calibration action
   * both come here. Throws ApiError, having written nothing, when it refuses.
   */
  function reviseLabel(itemId: string, request: z.infer<typeof ReviseRequestSchema>): Label {
    const found = labelForItem(itemId)
    if (!found) throw new ApiError(404, 'not_labelled', `Item "${itemId}" has no label to change. Label it first.`)
    const { current, history } = found
    if (request.verdict === current.verdict && request.critique === current.critique.trim()) {
      throw new ApiError(422, 'no_change', 'The verdict and critique are the same as the current label, so nothing was saved.')
    }
    // Everything but the answer, the author and the time is copied, so the split and the random quota stay as they were.
    const { verdict: _v, critique: _c, labeler: _l, at: _at, replaces: _r, id: _id, ...fixed } = current
    try {
      return appendLabel(labelsFile, {
        ...fixed,
        id: revisionId(itemId, history.length),
        verdict: request.verdict,
        critique: request.critique,
        labeler: request.labeler,
        replaces: current.id,
      })
    } catch (e) {
      if (e instanceof DuplicateLabelError) throw new ApiError(409, 'duplicate_label', e.message)
      if (e instanceof LabelValidationError) throw new ApiError(400, 'bad_request', e.message)
      throw e
    }
  }

  /** The version of a rubric as the catalog reads it from disk now. Null when no file, or more than one, defines that id. */
  function rubricVersionOnDisk(rubricId: string): string | null {
    const found = catalog()?.rubrics.filter(r => r.rubric.id === rubricId) ?? []
    return found.length === 1 ? found[0]!.rubric.version : null
  }

  function readActions() {
    return listCalibrationActions(paths.calibrationActions)
  }

  function loadLabelsIfPresent() {
    return existsSync(labelsFile) ? loadLabels(labelsFile) : []
  }

  // ---- the background run

  async function runInBackground(
    run: Extract<ActiveState, { kind: 'run' }>,
    writer: SuiteWriter,
    ctx: { config: Config; plan: RunPlan; provider: ModelProvider | undefined },
  ): Promise<void> {
    const scrub = scrubber()
    const suiteId = run.suiteId
    hub.resetBuffer()
    hub.publish('suite:start', suiteId, { startedAt: run.startedAt, scenarioIds: run.scenarioIds, preview: ctx.plan.preview.data }, scrub)

    const bridge: Reporter = {
      onEvent(e) {
        if (e.type === 'run:start') hub.publish('run:start', suiteId, { runId: e.runId, scenarioId: e.scenarioId }, scrub)
        else if (e.type === 'turn') {
          const { raw: _raw, ...turn } = e.turn
          hub.publish('turn', suiteId, { runId: e.runId, turn }, scrub)
        } else if (e.type === 'grader:done') hub.publish('grader:done', suiteId, { runId: e.runId, result: e.result }, scrub)
        else {
          run.finished++
          hub.publish('run:end', suiteId, { runId: e.runId, summary: runEndSummary(e.result) }, scrub)
        }
      },
    }

    let failed = false
    try {
      await executeRun({
        config: ctx.config,
        selected: ctx.plan.selected,
        capUsd: ctx.plan.capUsd,
        env,
        fetch: options.fetch,
        provider: ctx.provider,
        // The writer comes first: when a client sees run:end, the run is already on disk.
        reporters: [writer, bridge],
        signal: run.controller.signal,
      })
    } catch (e) {
      failed = true
      hub.publish('error', suiteId, { code: 'run_failed', message: `The run stopped unexpectedly: ${message(e)}` }, scrub)
    }
    const cancelled = run.controller.signal.aborted
    const record = writer.finish({ cancelled, failed })
    hub.publish('suite:end', suiteId, { state: failed ? 'failed' : cancelled ? 'cancelled' : 'complete', summary: record.summary, warnings: writer.warnings }, scrub)
    active = null
  }

  // ----------------------------------------------------------------- server

  const routes = (Object.keys(handlers) as (keyof typeof handlers)[]).map(key => {
    const [method, pattern] = key.split(' ') as [string, string]
    return compile(method, pattern, handlers[key])
  })

  const apiError = (res: ServerResponse, e: ApiError, scrub: Scrub) => sendJson(res, e.status, errorBody(e) satisfies ApiErrorBody, scrub)

  async function handleApi(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
    const scrub = scrubber()
    try {
      const matched = routes.filter(r => r.regex.test(path))
      if (matched.length === 0) throw new ApiError(404, 'not_found', 'No such endpoint.')
      const route = matched.find(r => r.method === req.method)
      if (!route) throw new ApiError(405, 'method_not_allowed', `Use ${matched.map(r => r.method).join(' or ')} for this endpoint.`)

      const m = route.regex.exec(path)!
      const params: Record<string, string> = {}
      for (const [i, name] of route.names.entries()) {
        try {
          params[name] = decodeURIComponent(m[i + 1]!)
        } catch {
          throw new ApiError(400, 'bad_request', 'The URL has an invalid percent escape.')
        }
      }
      const out = await route.handler({ req, res, query, params })
      if (out !== 'handled') sendJson(res, out.status ?? 200, out.body, scrub)
    } catch (e) {
      if (res.headersSent) return void res.end()
      if (e instanceof ApiError) return apiError(res, e, scrub)
      if (e instanceof InvalidIdError) return apiError(res, new ApiError(400, 'bad_request', e.message), scrub)
      if (e instanceof CorruptRecordError || e instanceof LabelChainError) return apiError(res, new ApiError(422, 'corrupt_record', e.message), scrub)
      apiError(res, new ApiError(500, 'internal', `Unexpected error: ${message(e)}`), scrub)
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const plain = (status: number, code: ErrorCode, text: string) => {
      const body: ApiErrorBody = { error: { code, message: text } }
      sendJson(res, status, body, s => s)
    }

    // 1. Host: only this server's own names, which defeats DNS rebinding.
    if (!security.hostAllowed(req.headers.host)) return plain(403, 'forbidden_host', 'The Host header is not this server.')

    // The URL is split by hand: new URL("//evil.example/x", base) would treat the
    // first segment as a host.
    const raw = req.url ?? '/'
    if (!raw.startsWith('/')) return plain(400, 'bad_request', 'Bad request target.')
    const q = raw.indexOf('?')
    const path = q < 0 ? raw : raw.slice(0, q)
    const query = new URLSearchParams(q < 0 ? '' : raw.slice(q + 1))
    const method = req.method ?? 'GET'
    const isApi = path === '/api' || path.startsWith('/api/')

    if (isApi) {
      // 2. Origin, on every API call (and a cross-site marker from the browser).
      const problem = security.originProblem(req)
      if (problem) return plain(403, 'forbidden_origin', `Cross-origin requests are refused. ${problem}`)
      // 3. Token.
      if (!security.authenticated(req)) return plain(401, 'unauthorized', 'A valid access token is required (the link printed when the server started).')
      return handleApi(req, res, path, query)
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { ...BASE_HEADERS, allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' })
      return void res.end('Method not allowed')
    }
    // The first page load carries ?token=. Set the cookie and redirect to the same
    // page without it, so the token does not stay in the address bar or the history.
    const queryToken = query.get('token')
    if (queryToken !== null && security.tokenValid(queryToken)) {
      res.writeHead(302, { ...BASE_HEADERS, location: path.startsWith('//') ? '/' : path, 'set-cookie': security.cookieHeader() })
      return void res.end()
    }
    if (!security.authenticated(req)) return sendUnauthorizedPage(res, method === 'HEAD')
    serveStatic(staticDir, path, res, method === 'HEAD')
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(e => {
      if (!res.headersSent) {
        const body: ApiErrorBody = { error: { code: 'internal', message: `Unexpected error: ${message(e)}` } }
        sendJson(res, 500, body, scrubber())
      } else res.end()
    })
  })
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    // 127.0.0.1 only: the server is never reachable from another machine.
    server.listen(options.port ?? 0, LOOPBACK_HOST, () => {
      server.off('error', fail)
      ok()
    })
  })
  const port = (server.address() as AddressInfo).port
  security = createSecurity(token, port)
  const origin = `http://${LOOPBACK_HOST}:${port}`

  return {
    port,
    token,
    origin,
    url: `${origin}/?token=${token}`,
    server,
    async close() {
      if (active?.kind === 'run') active.controller.abort()
      await Promise.race([Promise.allSettled([...pending]), new Promise(r => setTimeout(r, 10_000).unref())])
      hub.closeAll()
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    },
  }
}
