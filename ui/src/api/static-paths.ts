// Where the read-only demo keeps each API answer. The export script
// (scripts/export-static-demo.ts) writes the files and the page reads them, and
// both go through snapshotFile, so the two cannot disagree on a name.
//
// This module imports nothing, so the Node script and the browser bundle can
// both load it.

/** The snapshot's folder, next to index.html. */
export const DATA_DIR = 'data'

/** The demo Overview's words and its three deep links, written by the export script. */
export const TOUR_FILE = 'demo-tour.json'

/**
 * A file name for any id. Letters, digits, "_" and "-" stay. Everything else,
 * dots included, becomes "~" and its UTF-8 bytes in hex, so no id can make a
 * path segment such as ".." and the name never needs escaping in a URL.
 */
export function safeName(id: string): string {
  let out = ''
  for (const ch of id) {
    if (/[A-Za-z0-9_-]/.test(ch)) out += ch
    else for (const b of new TextEncoder().encode(ch)) out += `~${b.toString(16).padStart(2, '0')}`
  }
  return out === '' ? '~' : out
}

export interface FindingsKey {
  rubric?: string | null
  criterion?: string | null
}

/**
 * One findings report per rubric and criterion filter. "since" is not part of
 * the key: the demo hides that filter, because any date could be typed.
 */
export function findingsName(key: FindingsKey): string {
  const parts = [key.rubric ? `rubric-${safeName(key.rubric)}` : '', key.criterion ? `criterion-${safeName(key.criterion)}` : ''].filter(Boolean)
  return parts.length === 0 ? 'all' : parts.join('__')
}

/** Splits "/api/x?y" into its path and query. */
export function splitApiPath(apiPath: string): { path: string; query: URLSearchParams } {
  const q = apiPath.indexOf('?')
  return { path: q < 0 ? apiPath : apiPath.slice(0, q), query: new URLSearchParams(q < 0 ? '' : apiPath.slice(q + 1)) }
}

const decode = (s: string): string | null => {
  try {
    return decodeURIComponent(s)
  } catch {
    return null
  }
}

/**
 * The snapshot file, relative to DATA_DIR, that answers a GET the page makes.
 * Null for an endpoint the demo does not have (the review queue, reveal,
 * suggestions, run status and events).
 *
 * Lists are saved once, unfiltered: the runs list is filtered and paged in the
 * page (see applyRunsQuery). Limits on the overview and suites are ignored,
 * since the page always asks for the same ones and the export saves those.
 */
export function snapshotFile(apiPath: string): string | null {
  const { path, query } = splitApiPath(apiPath)
  switch (path) {
    case '/api/health':
      return 'health.json'
    case '/api/overview':
      return 'overview.json'
    case '/api/suites':
      return 'suites.json'
    case '/api/runs':
      return 'runs.json'
    case '/api/scenarios':
      return 'scenarios.json'
    case '/api/rubrics':
      return 'rubrics.json'
    case '/api/labels':
      return 'labels.json'
    case '/api/calibration':
      return 'calibration.json'
    case '/api/calibration/actions':
      return 'calibration-actions.json'
    case '/api/findings':
      return `findings/${findingsName({ rubric: query.get('rubric'), criterion: query.get('criterion') })}.json`
    case '/api/findings.md':
      return `findings/${findingsName({ rubric: query.get('rubric'), criterion: query.get('criterion') })}.md`
  }
  const one = /^\/api\/(suites|runs)\/([^/]+)$/.exec(path)
  if (one) {
    const id = decode(one[2]!)
    return id === null ? null : `${one[1]}/${safeName(id)}.json`
  }
  return null
}

/** One deliberately broken build, in plain words, for the demo Overview. */
export interface DemoBuild {
  /** What was changed, as one plain sentence. */
  description?: string
  /** The id of the rubric criterion the build was made to break. */
  breaks?: string
  /**
   * How the build was broken. "code": the code replaces the reply, so every
   * reply is broken. "prompt": only the instructions changed, and the model may
   * still behave well. Left out, the page shows the build without either group.
   */
  changes?: 'code' | 'prompt'
}

/**
 * What the demo Overview says beyond the numbers. The export script fills it in
 * from scripts/demo-tour.json and the saved runs. Every field after the two runs
 * is optional, so the page still works with a tour file written before they existed.
 */
export interface DemoTour {
  /** A conversation from a deliberately broken build that the graders failed. */
  caught: { runId: string; scenarioId: string; build: string | null; failed: string[] }
  /** A run where a code check on the assistant's tool calls failed. */
  toolCheck: { runId: string; scenarioId: string; checks: string[] }
  /** The opening paragraphs: what the assistant under test is and what it must do. */
  intro?: string[]
  /** Who the simulated person plays, such as "patient". */
  userRole?: string
  /** An example scenario, to finish "For example, ...". */
  exampleScenario?: string
  /** An example code check, as a question. */
  exampleCheck?: string
  /** Broken builds by id, as in a suite's `build` dimension. */
  builds?: Record<string, DemoBuild>
  /** Plain names of rubric criteria, by criterion id. */
  rules?: Record<string, string>
  /** A short name for the assistant under test, such as "Clinic chatbot", for the summary page's diagram. */
  assistantName?: string
  /** The model behind the assistant under test, as people say it, such as "Claude Haiku 5.5". */
  assistantModel?: string
  /** One or two sentences under the summary page's headline: what was tested, and that the people in it are made up. */
  summaryIntro?: string
}
