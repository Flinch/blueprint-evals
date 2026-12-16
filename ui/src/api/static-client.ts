import type { RunsResponse } from '../../../src/ui/api-types'
import { ApiFailure } from './failure'
import { DATA_DIR, snapshotFile, splitApiPath, TOUR_FILE, type DemoTour } from './static-paths'

// The read-only demo's stand-in for the server. A GET reads the snapshot file
// for its path; anything else is refused, because there is nothing to write to
// and no model to call. URLs are relative to the page, so the demo works from
// any folder it is served from.

export const READ_ONLY_MESSAGE = 'Not available in the read-only demo.'

export function readOnlyFailure(): ApiFailure {
  return new ApiFailure(405, 'demo_read_only', READ_ONLY_MESSAGE)
}

/** The URL of a snapshot file, relative to the page. */
export function dataUrl(file: string): string {
  return `${DATA_DIR}/${file}`
}

/**
 * The server's filters and paging for GET /api/runs, applied to the saved,
 * unfiltered list. The list is already in the server's order (newest first),
 * so filtering keeps it. `total` counts matches before paging, as the server does.
 */
export function applyRunsQuery(all: RunsResponse, query: URLSearchParams): RunsResponse {
  const status = query.get('status')
  const suite = query.get('suite')
  const scenario = query.get('scenario')
  const tag = query.get('tag')
  const rows = all.runs.filter(
    r => (!status || r.status === status) && (!suite || r.suiteId === suite) && (!scenario || r.scenarioId === scenario) && (!tag || r.tags.includes(tag)),
  )
  const int = (name: string, fallback: number) => {
    const n = Number(query.get(name) ?? fallback)
    return Number.isInteger(n) && n >= 0 ? n : fallback
  }
  const offset = int('offset', 0)
  const limit = int('limit', 200)
  return { runs: rows.slice(offset, offset + limit), total: rows.length, warnings: all.warnings }
}

async function readFile(file: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(dataUrl(file), { method: 'GET' })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new ApiFailure(0, 'network', 'Could not load the demo data. Check the connection and reload.')
  }
  if (res.status === 404) throw new ApiFailure(404, 'not_found', 'This is not in the demo snapshot.')
  if (!res.ok) throw new ApiFailure(res.status, 'bad_response', `The demo data answered ${res.status}.`)
  return res.text()
}

/** What the server would answer for `path`, from the snapshot. */
export async function staticRequest<T>(method: string, apiPath: string): Promise<T> {
  if (method !== 'GET') throw readOnlyFailure()
  const file = snapshotFile(apiPath)
  if (file === null) throw readOnlyFailure()
  const text = await readFile(file)
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new ApiFailure(200, 'bad_response', 'The demo data is not JSON.')
  }
  const { path, query } = splitApiPath(apiPath)
  if (path === '/api/runs') return applyRunsQuery(json as RunsResponse, query) as T
  return json as T
}

/** A text GET (the findings Markdown), from the snapshot. */
export async function staticText(apiPath: string): Promise<string> {
  const file = snapshotFile(apiPath)
  if (file === null) throw readOnlyFailure()
  return readFile(file)
}

/** The demo Overview's words and deep links. Null when the snapshot has none: the story then uses ids and leaves the links out. */
export async function loadTour(): Promise<DemoTour | null> {
  try {
    return JSON.parse(await readFile(TOUR_FILE)) as DemoTour
  } catch {
    return null
  }
}
