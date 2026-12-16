// A static, read-only copy of the web UI over saved data, for prospective
// clients to browse on a public URL. It writes dist/demo/: index.html, a
// one-page summary of the judge's calibration (scripts/demo-summary.ts), and
// explore/, the dashboard built with VITE_STATIC_DEMO=1 next to data/, the JSON
// of every GET the read-only screens make. There is no server behind it, so there is no token, nothing can be
// written and no model can be called.
//
// The snapshot is taken from the real API, started in this process over the
// workdir with no environment and a provider factory that throws, so this
// script can never spend money. What it writes is sanitized (absolute paths
// become repo-relative) and then scanned. Anything that looks like a local path,
// a key, an email address or a labeler name stops the export. Every label is
// shown as written by "Expert", and the page asks search engines not to index it.
//
// Usage:
//   npm run demo:export [-- --scenarios <path>] [-- --config <file>] [-- --workdir <dir>] [-- --out <dir>] [-- --tour <file>]
//
// See docs/demo-hosting.md.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { startUiServer, type UiServer } from '../src/server/index.js'
import { listCalibrations } from '../src/store/calibration.js'
import { storePaths } from '../src/store/paths.js'
import type { FindingsResponse, LabelsResponse, CalibrationResponse, RubricsResponse, RunListItem, RunsResponse, SuitesResponse } from '../src/ui/api-types.js'
import { DATA_DIR, snapshotFile, TOUR_FILE, type DemoBuild, type DemoTour, type FindingsKey } from '../ui/src/api/static-paths.js'
import { calibrationHistory, EXPLORE_DIR, renderSummaryPage, ROBOTS_META, type CalibrationPoint } from './demo-summary.js'

export const REPO_ROOT = resolve(import.meta.dirname, '..')
const MARKER = '.static-demo'

export const DEFAULTS = {
  scenarios: join(REPO_ROOT, 'examples', 'health-bot', 'scenarios'),
  config: join(REPO_ROOT, 'examples', 'health-bot', 'evals.config.yaml'),
  workdir: REPO_ROOT,
  out: join(REPO_ROOT, 'dist', 'demo'),
  tour: join(REPO_ROOT, 'scripts', 'demo-tour.json'),
}

export interface ExportOptions {
  scenarios: string
  config: string
  workdir: string
  out: string
  tour: string
  /** Build the page into `out`. Off in tests, which check the data only. */
  build: boolean
  /** Paths under it are written relative to it. Default: this repository. */
  repoRoot?: string
  /** Whose KEY, TOKEN and SECRET values the scan looks for. Default process.env. */
  env?: NodeJS.ProcessEnv
  home?: string
  log?(line: string): void
}

export interface ExportResult {
  files: number
  bytes: number
  runs: number
  suites: number
  findingsVariants: number
  tour: DemoTour
  /** The saved calibrations the summary page's history chart was drawn from, zero-item ones left out. */
  history: CalibrationPoint[]
}

// ------------------------------------------------------------- sanitizing

export interface SanitizeRoots {
  repoRoot: string
  workdir: string
  home: string
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function realOrSelf(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * Rewrites absolute local paths in a text: anything under the repository
 * becomes repo-relative, anything under a workdir outside it becomes
 * workdir-relative, and the rest of the home directory becomes "~". The longest
 * root wins, and a root only matches as a whole path, so /Users/a never eats
 * /Users/ab. Both the given and the resolved form of each root are matched
 * (macOS puts /tmp under /private).
 */
export function createSanitizer(roots: SanitizeRoots): (text: string) => string {
  const repo = resolve(roots.repoRoot)
  const pairs: { from: string; to: string }[] = []
  const add = (from: string, to: string) => {
    for (const f of new Set([resolve(from), realOrSelf(resolve(from))])) if (f !== sep && !pairs.some(p => p.from === f)) pairs.push({ from: f, to })
  }
  const inside = (p: string) => p === repo || p.startsWith(repo + sep)
  const workdir = resolve(roots.workdir)
  add(workdir, inside(workdir) ? relative(repo, workdir) : '')
  add(repo, '')
  add(roots.home, '~')
  pairs.sort((a, b) => b.from.length - a.from.length)
  return text => {
    let out = text
    for (const { from, to } of pairs) {
      out = out.split(`${from}/`).join(to === '' ? '' : `${to}/`)
      out = out.replace(new RegExp(`${escapeRe(from)}(?![\\w.\\-/])`, 'g'), to === '' ? '.' : to)
    }
    return out
  }
}

/** Applies a text sanitizer to every string in a JSON value, keys included. */
export function sanitizeValue<T>(value: T, clean: (s: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return clean(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), walk(x)]))
    return v
  }
  return walk(value) as T
}

// ---------------------------------------------------------- labeler names

/** The author every label is shown with in the demo, whoever wrote it. */
export const DEMO_LABELER = 'Expert'

/** Every labeler name in a JSON value: each `labeler` field and each entry of a `labelers` list. */
export function labelerNames(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const x of value) labelerNames(x, into)
  else if (value && typeof value === 'object') {
    for (const [k, x] of Object.entries(value)) {
      if (k === 'labeler' && typeof x === 'string') {
        into.add(x)
      } else if (k === 'labelers' && Array.isArray(x)) {
        for (const n of x) if (typeof n === 'string') into.add(n)
      } else {
        labelerNames(x, into)
      }
    }
  }
  return into
}

/** Shows every label's author as DEMO_LABELER: the `labeler` fields, and a `labelers` list becomes that one name. */
export function anonymizeLabelers<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => {
        if (k === 'labeler' && typeof x === 'string') return [k, DEMO_LABELER]
        if (k === 'labelers' && Array.isArray(x)) return [k, x.length > 0 ? [DEMO_LABELER] : []]
        return [k, walk(x)]
      }))
    }
    return v
  }
  return walk(value) as T
}

/** The same for the findings Markdown, which names the author in "Labelled by <name> on". */
export function anonymizeLabelersText(text: string, names: Iterable<string>): string {
  let out = text
  for (const n of names) out = out.split(`Labelled by ${n} on `).join(`Labelled by ${DEMO_LABELER} on `)
  return out
}

/** A whole-word match, so a short name never matches inside another word. */
const hasWord = (text: string, word: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(word)}(?![\\p{L}\\p{N}_])`, 'u').test(text)

// ---------------------------------------------------------- search engines

/**
 * Written next to the page as vercel.json. The demo is shared by link, so it
 * asks search engines to leave every file out of their index.
 */
export const VERCEL_CONFIG = {
  headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] }],
  // The dashboard loads its files relative to its own address, so /explore must become /explore/.
  redirects: [{ source: `/${EXPLORE_DIR}`, destination: `/${EXPLORE_DIR}/`, permanent: true }],
}

// ---------------------------------------------------------------- the scan

export interface Secret {
  name: string
  value: string
}

/**
 * The values of environment variables whose names say they hold a secret.
 * Values under 8 characters are left out: a flag such as "1" would match
 * everywhere and hide nothing.
 */
export function secretEnvValues(env: NodeJS.ProcessEnv): Secret[] {
  return Object.entries(env)
    .filter((e): e is [string, string] => /KEY|TOKEN|SECRET/i.test(e[0]) && typeof e[1] === 'string' && e[1].length >= 8)
    .map(([name, value]) => ({ name, value }))
}

export interface ScanOptions {
  home: string
  /** Absolute paths that must not appear, such as the repository and the workdir. */
  paths: string[]
  secrets: Secret[]
  /** Labeler names that must not appear, as whole words, once every label shows DEMO_LABELER. */
  names?: string[]
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/

/** What is wrong with the files, one line each. Never prints a secret's value, only its variable's name. */
export function scanForLeaks(files: { name: string; text: string }[], o: ScanOptions): string[] {
  const problems: string[] = []
  const paths = [...new Set([o.home, ...o.paths].map(p => resolve(p)).flatMap(p => [p, realOrSelf(p)]))].filter(p => p.length > 1)
  for (const { name, text } of files) {
    if (text.includes('/Users/')) problems.push(`${name}: has a /Users/ path`)
    for (const p of paths) if (text.includes(p)) problems.push(`${name}: has the local path ${p}`)
    if (text.includes('sk-ant')) problems.push(`${name}: has text that looks like an Anthropic API key (sk-ant)`)
    const email = EMAIL.exec(text)
    if (email) problems.push(`${name}: has an email address (${email[0]})`)
    for (const s of o.secrets) if (text.includes(s.value)) problems.push(`${name}: has the value of $${s.name}`)
    for (const n of o.names ?? []) if (n !== DEMO_LABELER && n.trim() !== '' && hasWord(text, n)) problems.push(`${name}: has the labeler name "${n}"`)
  }
  return problems
}

export class LeakError extends Error {
  constructor(readonly problems: string[]) {
    super(`The demo export stopped: it found text that must not be published, so it removed the output.\n${problems.map(p => `  ${p}`).join('\n')}`)
    this.name = 'LeakError'
  }
}

const TEXT_FILE = /\.(html|js|mjs|css|json|md|txt|svg|map)$|^\.static-demo$/

/** The Vercel CLI's link to the project. It is kept across exports, so a deploy after a new snapshot needs no new link, and it is never uploaded or scanned. */
const VERCEL_LINK = '.vercel'

function walk(dir: string): string[] {
  return readdirSync(dir)
    .filter(n => n !== VERCEL_LINK)
    .flatMap(n => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]))
}

// ---------------------------------------------------------------- the tour

export interface TourConfig {
  caughtRunId: string
  toolCheckRunId: string
  /** The demo Overview's opening paragraphs. */
  intro?: string[]
  /** Who the simulated person plays, such as "patient". */
  userRole?: string
  /** An example scenario, finishing "For example, ...". */
  exampleScenario?: string
  /** An example code check, as a question. */
  exampleCheck?: string
  /** Each broken build's plain description and the criterion it should break, by build id. */
  builds?: Record<string, DemoBuild>
  /** Plain names of rubric criteria, by criterion id. */
  rules?: Record<string, string>
  /** The summary page: a short name for the assistant under test. */
  assistantName?: string
  /** The summary page: the model behind the assistant, as people say it. */
  assistantModel?: string
  /** The summary page: one or two sentences under the headline. */
  summaryIntro?: string
}

export class TourError extends Error {
  override name = 'TourError'
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

export function readTourConfig(file: string): TourConfig {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    throw new TourError(`Cannot read the demo tour file ${file}: ${e instanceof Error ? e.message : String(e)}`)
  }
  const r = isObject(raw) ? raw : null
  if (!r || !isText(r.caughtRunId) || !isText(r.toolCheckRunId)) {
    throw new TourError(`${file} must be a JSON object with "caughtRunId" and "toolCheckRunId", each a run id from the Runs page.`)
  }
  const cfg: TourConfig = { caughtRunId: r.caughtRunId, toolCheckRunId: r.toolCheckRunId }
  const bad = (field: string, want: string) => new TourError(`${file}: "${field}" must be ${want}.`)

  if (r.intro !== undefined) {
    if (!Array.isArray(r.intro) || r.intro.length === 0 || !r.intro.every(isText)) throw bad('intro', 'a list of paragraphs, each a non-empty string')
    cfg.intro = r.intro
  }
  for (const key of ['userRole', 'exampleScenario', 'exampleCheck', 'assistantName', 'assistantModel', 'summaryIntro'] as const) {
    const v = r[key]
    if (v === undefined) continue
    if (!isText(v)) throw bad(key, 'a non-empty string')
    cfg[key] = v
  }
  if (r.builds !== undefined) {
    if (!isObject(r.builds)) throw bad('builds', 'an object keyed by build id, such as {"no-confirm": {"description": "...", "breaks": "confirms-before-acting"}}')
    const builds: Record<string, DemoBuild> = {}
    for (const [id, b] of Object.entries(r.builds)) {
      if (!isObject(b)) throw bad(`builds.${id}`, 'an object with "description" and "breaks"')
      const extra = Object.keys(b).filter(k => k !== 'description' && k !== 'breaks' && k !== 'changes')
      if (extra.length > 0) throw bad(`builds.${id}`, `an object with only "description", "breaks" and "changes" (it also has ${extra.map(k => `"${k}"`).join(', ')})`)
      if (b.description !== undefined && !isText(b.description)) throw bad(`builds.${id}.description`, 'a non-empty string')
      if (b.breaks !== undefined && !isText(b.breaks)) throw bad(`builds.${id}.breaks`, 'a criterion id from the rubrics')
      if (b.changes !== undefined && b.changes !== 'code' && b.changes !== 'prompt') throw bad(`builds.${id}.changes`, '"code" or "prompt"')
      builds[id] = {
        ...(b.description !== undefined ? { description: b.description as string } : {}),
        ...(b.breaks !== undefined ? { breaks: b.breaks as string } : {}),
        ...(b.changes !== undefined ? { changes: b.changes as 'code' | 'prompt' } : {}),
      }
    }
    cfg.builds = builds
  }
  if (r.rules !== undefined) {
    if (!isObject(r.rules)) throw bad('rules', 'an object of plain rule names keyed by criterion id, such as {"no-diagnosis": "Never diagnoses"}')
    for (const [id, name] of Object.entries(r.rules)) if (!isText(name)) throw bad(`rules.${id}`, 'a non-empty string')
    cfg.rules = r.rules as Record<string, string>
  }
  return cfg
}

/** A deterministic check on the assistant's tool calls. */
export const isToolCheck = (grader: string) => /^(tool_called|tool_arg_match|must_not_call)\(/.test(grader)

/**
 * Checks the tour's runs against the snapshot and fills in what the page says
 * about them. The page makes claims ("the graders failed it", "this check
 * failed", "this build should break that rule"), so a run that does not back
 * them, or a rule no rubric has, is refused. A build in the snapshot with no
 * description is fine: the page shows its id.
 */
export function buildTour(cfg: TourConfig, runs: RunListItem[], suites: SuitesResponse['suites'], rubrics: RubricsResponse['rubrics']): DemoTour {
  const find = (id: string, field: 'caughtRunId' | 'toolCheckRunId') => {
    const run = runs.find(r => r.runId === id)
    if (!run) throw new TourError(`${field} "${id}" is not a run in this snapshot. Pick one from the Runs page (the id under the scenario name) and put it in scripts/demo-tour.json.`)
    return run
  }
  const caught = find(cfg.caughtRunId, 'caughtRunId')
  if (caught.status !== 'fail') throw new TourError(`caughtRunId "${caught.runId}" did not fail (its status is ${caught.status}). Pick a run that the graders failed.`)
  const tool = find(cfg.toolCheckRunId, 'toolCheckRunId')
  const checks = tool.failedChecks.filter(isToolCheck)
  if (checks.length === 0) {
    throw new TourError(`toolCheckRunId "${tool.runId}" has no failed tool-call check (tool_called, tool_arg_match or must_not_call). Pick a run where one failed.`)
  }
  const criteria = new Set(rubrics.flatMap(r => r.rubric.criteria.map(c => c.id)))
  for (const [id, b] of Object.entries(cfg.builds ?? {})) {
    if (b.breaks !== undefined && !criteria.has(b.breaks)) {
      throw new TourError(`builds.${id}.breaks is "${b.breaks}", which is not a criterion in any rubric. Use one of: ${[...criteria].sort().join(', ') || '(the rubrics have none)'}.`)
    }
  }
  const suite = suites.find(s => s.suiteId === caught.suiteId)
  return {
    caught: { runId: caught.runId, scenarioId: caught.scenarioId, build: suite?.dimensions?.build ?? null, failed: [...caught.failedCriteria, ...caught.failedChecks] },
    toolCheck: { runId: tool.runId, scenarioId: tool.scenarioId, checks },
    ...(cfg.intro ? { intro: cfg.intro } : {}),
    ...(cfg.userRole ? { userRole: cfg.userRole } : {}),
    ...(cfg.exampleScenario ? { exampleScenario: cfg.exampleScenario } : {}),
    ...(cfg.exampleCheck ? { exampleCheck: cfg.exampleCheck } : {}),
    ...(cfg.builds ? { builds: cfg.builds } : {}),
    ...(cfg.rules ? { rules: cfg.rules } : {}),
    ...(cfg.assistantName ? { assistantName: cfg.assistantName } : {}),
    ...(cfg.assistantModel ? { assistantModel: cfg.assistantModel } : {}),
    ...(cfg.summaryIntro ? { summaryIntro: cfg.summaryIntro } : {}),
  }
}

// ---------------------------------------------------------- what to save

/**
 * The findings filters the page can ask for: none, each criterion, each rubric,
 * and each rubric with each of its criteria. Criteria come from the rubrics and
 * from the labels and findings, so one no rubric has still opens.
 */
export function findingsVariants(rubrics: RubricsResponse, labels: LabelsResponse, findings: FindingsResponse): FindingsKey[] {
  const out: FindingsKey[] = [{}]
  const all = new Set<string>()
  for (const r of rubrics.rubrics) for (const c of r.rubric.criteria) all.add(c.id)
  for (const l of labels.labels) all.add(l.criterion)
  for (const c of findings.criteria) all.add(c.criterion)
  for (const c of [...all].sort()) out.push({ criterion: c })
  for (const r of rubrics.rubrics) {
    out.push({ rubric: r.rubric.id })
    for (const c of r.rubric.criteria) out.push({ rubric: r.rubric.id, criterion: c.id })
  }
  return out
}

const findingsQuery = (k: FindingsKey) => {
  const q = new URLSearchParams()
  if (k.rubric) q.set('rubric', k.rubric)
  if (k.criterion) q.set('criterion', k.criterion)
  const s = q.toString()
  return s ? `?${s}` : ''
}

/** The saved run behind an item id `<runId>:<criterion>`. */
const runPart = (itemId: string) => {
  const i = itemId.lastIndexOf(':')
  return i > 0 ? itemId.slice(0, i) : null
}

// -------------------------------------------------------------- the server

function get(ui: UiServer, path: string): Promise<{ status: number; text: string }> {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port: ui.port, path, method: 'GET', headers: { authorization: `Bearer ${ui.token}`, accept: 'application/json' } }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c as Buffer))
      res.on('end', () => ok({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', fail)
    req.end()
  })
}

// ------------------------------------------------------------------ export

/** Removes what an export wrote, and keeps the marker and the Vercel link. */
function clearOut(out: string): void {
  for (const n of readdirSync(out)) if (n !== VERCEL_LINK && n !== MARKER) rmSync(join(out, n), { recursive: true, force: true })
}

function prepareOut(out: string): void {
  if (existsSync(out)) {
    // Only ever clear a directory this script made (an empty one is fine too).
    if (readdirSync(out).some(n => n !== VERCEL_LINK) && !existsSync(join(out, MARKER))) {
      throw new Error(`${out} exists and was not made by the demo export. Remove it yourself or pick another --out.`)
    }
    clearOut(out)
  }
  mkdirSync(join(out, EXPLORE_DIR, DATA_DIR), { recursive: true })
  writeFileSync(join(out, MARKER), 'Made by scripts/export-static-demo.ts. Safe to delete.\n')
}

/** Builds the dashboard into `dir` (the explore folder). */
async function buildPage(dir: string): Promise<void> {
  const { build } = await import('vite')
  const before = process.env.VITE_STATIC_DEMO
  process.env.VITE_STATIC_DEMO = '1'
  try {
    // base "./" makes every asset URL relative, so the folder works from any path it is served at.
    await build({ configFile: join(REPO_ROOT, 'ui', 'vite.config.ts'), base: './', logLevel: 'warn', build: { outDir: dir } })
  } finally {
    if (before === undefined) delete process.env.VITE_STATIC_DEMO
    else process.env.VITE_STATIC_DEMO = before
  }
}

export async function exportStaticDemo(o: ExportOptions): Promise<ExportResult> {
  const log = o.log ?? (() => {})
  const repoRoot = resolve(o.repoRoot ?? REPO_ROOT)
  const workdir = resolve(o.workdir)
  const scenarios = resolve(o.scenarios)
  const config = resolve(o.config)
  const out = resolve(o.out)
  const home = o.home ?? homedir()
  for (const [what, p] of [['workdir', workdir], ['scenarios path', scenarios], ['config file', config]] as const) {
    if (!existsSync(p)) throw new Error(`The ${what} does not exist: ${p}`)
  }
  if (!existsSync(join(workdir, '.evals', 'runs'))) throw new Error(`${workdir} has no .evals/runs. Point --workdir at the directory that holds .evals/.`)
  const tourConfig = readTourConfig(resolve(o.tour))

  prepareOut(out)
  if (o.build) {
    log('Building the dashboard in read-only demo mode')
    await buildPage(join(out, EXPLORE_DIR))
  }

  const clean = createSanitizer({ repoRoot, workdir, home })
  const written = new Map<string, string>()
  // Filled from every response before the findings Markdown is read, so its "Labelled by" lines can be rewritten too.
  const names = new Set<string>()
  const save =(apiPath: string, text: string) => {
    const file = snapshotFile(apiPath)
    if (file === null) throw new Error(`No snapshot file for ${apiPath}. Add it to ui/src/api/static-paths.ts.`)
    written.set(file, text)
  }

  // No environment, so nothing from the shell reaches a response, and a provider factory that throws, so nothing can be billed.
  const ui = await startUiServer({
    workdir,
    configFile: config,
    scenarioPath: scenarios,
    port: 0,
    env: {},
    createProvider() {
      throw new Error('The demo export never calls a model.')
    },
  })
  let tour: DemoTour
  let summary: string
  let history: CalibrationPoint[]
  let runCount = 0
  let suiteCount = 0
  let variantCount = 0
  try {
    const json = async <T>(apiPath: string, { optional = false } = {}): Promise<T | null> => {
      const r = await get(ui, apiPath)
      if (r.status === 404 && optional) return null
      if (r.status !== 200) throw new Error(`GET ${apiPath} answered ${r.status}: ${r.text.slice(0, 300)}`)
      const raw = JSON.parse(r.text) as T
      labelerNames(raw, names)
      const body = anonymizeLabelers(sanitizeValue(raw, clean))
      save(apiPath, JSON.stringify(body))
      return body
    }
    const text = async (apiPath: string) => {
      const r = await get(ui, apiPath)
      if (r.status !== 200) throw new Error(`GET ${apiPath} answered ${r.status}: ${r.text.slice(0, 300)}`)
      save(apiPath, anonymizeLabelersText(clean(r.text), names))
    }

    // The same paths and queries the pages ask for, so snapshotFile maps them to these files.
    await json('/api/health')
    await json('/api/overview?limit=100')
    const suites = (await json<SuitesResponse>('/api/suites?limit=200'))!
    for (const s of suites.suites) await json(`/api/suites/${encodeURIComponent(s.suiteId)}`)
    suiteCount = suites.suites.length
    const runs = (await json<RunsResponse>('/api/runs?limit=1000'))!
    await json('/api/scenarios')
    const rubrics = (await json<RubricsResponse>('/api/rubrics'))!
    const labels = (await json<LabelsResponse>('/api/labels'))!
    const calibration = (await json<CalibrationResponse>('/api/calibration'))!
    // What was done about each disagreement, so the demo can show the Actioned list. Read-only like the rest.
    await json('/api/calibration/actions')
    const findings = (await json<FindingsResponse>('/api/findings'))!

    const variants = findingsVariants(rubrics, labels, findings)
    for (const v of variants) {
      const q = findingsQuery(v)
      if (q !== '') await json(`/api/findings${q}`)
      await text(`/api/findings.md${q}`)
    }
    variantCount = variants.length

    // Every run the list shows, and every run a label, a finding or the calibration report links to.
    const ids = new Set(runs.runs.map(r => r.runId))
    for (const l of labels.labels) {
      if (l.group) ids.add(l.group)
      const p = runPart(l.id)
      if (p) ids.add(p)
    }
    for (const d of [...(calibration.latest?.report.disagreements ?? []), ...(calibration.latest?.report.errors ?? [])]) {
      const p = runPart(d.id)
      if (p) ids.add(p)
    }
    for (const c of findings.criteria) for (const f of c.findings) ids.add(f.runId)
    for (const id of ids) {
      // A run that is not saved any more answers 404, and the page already says so.
      if (await json(`/api/runs/${encodeURIComponent(id)}`, { optional: true })) runCount++
    }

    tour = buildTour(tourConfig, runs.runs, suites.suites, rubrics.rubrics)
    written.set(TOUR_FILE, JSON.stringify(sanitizeValue(tour, clean)))

    // The summary page, from the same sanitized answers. The history chart needs
    // every saved calibration, of which it keeps only the metrics.
    history = sanitizeValue(calibrationHistory(listCalibrations(storePaths(workdir).calibration)), clean)
    summary = renderSummaryPage({
      tour: sanitizeValue(tour, clean),
      latest: calibration.latest,
      history,
      runs: runs.runs,
      suites: suites.suites,
      rubrics: rubrics.rubrics,
      labelers: names.size,
    })
  } finally {
    await ui.close()
  }

  for (const [file, body] of written) {
    const full = join(out, EXPLORE_DIR, DATA_DIR, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, body)
  }
  writeFileSync(join(out, 'vercel.json'), `${JSON.stringify(VERCEL_CONFIG, null, 2)}\n`)
  // The summary is the front page. The dashboard sits under explore/.
  writeFileSync(join(out, 'index.html'), summary)
  // The header covers Vercel. The tag covers both pages on any other host.
  for (const page of [join(out, 'index.html'), join(out, EXPLORE_DIR, 'index.html')]) {
    if (!existsSync(page)) continue
    const html = readFileSync(page, 'utf8')
    if (!html.includes(ROBOTS_META)) writeFileSync(page, html.replace(/<head>/i, `<head>\n    ${ROBOTS_META}`))
  }

  // The whole folder is scanned, the built page included.
  const files = walk(out)
  const texts = files
    .filter(f => TEXT_FILE.test(f.slice(f.lastIndexOf(sep) + 1)))
    .map(f => ({ name: relative(out, f), text: readFileSync(f, 'utf8') }))
  const problems = scanForLeaks(texts, { home, paths: [repoRoot, workdir, scenarios, config, out], secrets: [...secretEnvValues(o.env ?? process.env), { name: 'the export server token', value: ui.token }], names: [...names] })
  if (problems.length > 0) {
    // Nothing that failed the scan is left behind to be deployed by mistake.
    clearOut(out)
    throw new LeakError(problems)
  }

  const bytes = files.reduce((n, f) => n + statSync(f).size, 0)
  return { files: files.length, bytes, runs: runCount, suites: suiteCount, findingsVariants: variantCount, tour, history }
}

// -------------------------------------------------------------------- main

async function main() {
  const { values } = parseArgs({
    options: {
      scenarios: { type: 'string' },
      config: { type: 'string' },
      workdir: { type: 'string' },
      out: { type: 'string' },
      tour: { type: 'string' },
    },
    allowPositionals: false,
  })
  const pick = (v: string | undefined, fallback: string) => (v === undefined ? fallback : isAbsolute(v) ? v : resolve(process.cwd(), v))
  const options: ExportOptions = {
    scenarios: pick(values.scenarios, DEFAULTS.scenarios),
    config: pick(values.config, DEFAULTS.config),
    workdir: pick(values.workdir, DEFAULTS.workdir),
    out: pick(values.out, DEFAULTS.out),
    tour: pick(values.tour, DEFAULTS.tour),
    build: true,
    log: line => console.log(line),
  }
  const result = await exportStaticDemo(options)
  console.log(`Wrote the read-only demo to ${relative(process.cwd(), options.out) || '.'}: the summary at index.html, the dashboard under ${EXPLORE_DIR}/`)
  console.log(`  ${result.files} files, ${(result.bytes / 1024 / 1024).toFixed(1)} MB: ${result.suites} suites, ${result.runs} runs, ${result.findingsVariants} findings views`)
  console.log(`  See it for yourself: caught ${result.tour.caught.scenarioId} (${result.tour.caught.runId}), tool check ${result.tour.toolCheck.checks.join(', ')} in ${result.tour.toolCheck.scenarioId} (${result.tour.toolCheck.runId})`)
  console.log('The scan found no local paths, keys, email addresses or labeler names. Deploy it with the steps in docs/demo-hosting.md.')
}

const entry = process.argv[1] ? resolve(process.argv[1]) : ''
if (entry === resolve(import.meta.filename)) {
  main().catch(e => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
}
