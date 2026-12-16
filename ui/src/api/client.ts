import type {
  AnchorFromLabelRequest, AnchorFromLabelResponse, ApiErrorBody, CalibratePreviewResponse, CalibrateRequest, CalibrateStartRequest, CalibrateStartResponse, CalibrationActionRequest,
  CalibrationActionResponse, CalibrationActionsResponse, CalibrationResponse,
  FindingsResponse, FindingsSummaryPreviewResponse, FindingsSummaryRequest, FindingsSummaryResponse, FindingsSummaryStartRequest, HealthResponse, LabelRequest, LabelResponse, LabelsResponse, LabelSuggestionsResponse, OverviewResponse, QueueResponse, RevealResponse, ReviseRequest, RubricsResponse,
  RubricUpdateRequest, RubricUpdateResponse, RunCancelResponse, RunPreviewResponse, RunRequest, RunResponse, RunsResponse, RunStartRequest, RunStartResponse, RunStatusResponse,
  ScenariosResponse, SuiteResponse, SuitesResponse, NoteRequest, NoteResponse, NoteReviseRequest, NotesResponse, ReadQueueResponse, ReadSource,
  FailureModeCreateRequest, FailureModePatchRequest, FailureModeResponse, FailureModesResponse,
} from '../../../src/ui/api-types'
import { isStaticDemo } from '../lib/demo'
import { ApiFailure } from './failure'
import { staticRequest, staticText } from './static-client'

// A thin typed wrapper over fetch. Relative URLs only, so Host and Origin are
// always the server's own. The access token lives in an HttpOnly cookie that
// the browser sends by itself: this code never sees it and never stores it.
//
// In the read-only demo build there is no server: GETs read the saved snapshot
// and anything else is refused (./static-client.ts).

export { ApiFailure, isApiFailure, type ClientErrorCode } from './failure'

function isErrorBody(x: unknown): x is ApiErrorBody {
  return typeof x === 'object' && x !== null && typeof (x as ApiErrorBody).error === 'object' && (x as ApiErrorBody).error !== null
}

async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  if (isStaticDemo()) return staticRequest<T>(method, path)
  let res: Response
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new ApiFailure(0, 'network', 'Could not reach the evals server. It may have stopped.')
  }

  let json: unknown
  const text = await res.text()
  try {
    json = text === '' ? {} : JSON.parse(text)
  } catch {
    json = undefined
  }

  if (!res.ok) {
    if (isErrorBody(json)) throw new ApiFailure(res.status, json.error.code, json.error.message, json.error.details)
    if (res.status === 401) throw new ApiFailure(401, 'unauthorized', 'This page needs the access token from the terminal.')
    throw new ApiFailure(res.status, 'bad_response', `The server answered ${res.status}.`)
  }
  if (json === undefined) throw new ApiFailure(res.status, 'bad_response', 'The server sent something that is not JSON.')
  return json as T
}

/** A GET whose success body is text (the findings Markdown). A failure is still ApiErrorBody. */
async function requestText(path: string): Promise<string> {
  if (isStaticDemo()) return staticText(path)
  let res: Response
  try {
    res = await fetch(path, { method: 'GET', credentials: 'same-origin', headers: { accept: 'text/markdown, application/json' } })
  } catch {
    throw new ApiFailure(0, 'network', 'Could not reach the evals server. It may have stopped.')
  }
  const text = await res.text()
  if (!res.ok) {
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    if (isErrorBody(json)) throw new ApiFailure(res.status, json.error.code, json.error.message, json.error.details)
    throw new ApiFailure(res.status, 'bad_response', `The server answered ${res.status}.`)
  }
  return text
}

const get = <T>(path: string, signal?: AbortSignal) => request<T>('GET', path, undefined, signal)
const post = <T>(path: string, body: unknown = {}) => request<T>('POST', path, body)
const put = <T>(path: string, body: unknown) => request<T>('PUT', path, body)
const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, body)

function qs(params: Record<string, string | number | undefined | null>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  const s = q.toString()
  return s ? `?${s}` : ''
}

export interface RunsQuery {
  suite?: string
  scenario?: string
  tag?: string
  status?: string
  limit?: number
  offset?: number
}

export const api = {
  health: (signal?: AbortSignal) => get<HealthResponse>('/api/health', signal),
  overview: (limit = 100) => get<OverviewResponse>(`/api/overview${qs({ limit })}`),
  suites: (limit = 200) => get<SuitesResponse>(`/api/suites${qs({ limit })}`),
  suite: (id: string) => get<SuiteResponse>(`/api/suites/${encodeURIComponent(id)}`),
  runs: (q: RunsQuery = {}) => get<RunsResponse>(`/api/runs${qs({ ...q })}`),
  run: (runId: string) => get<RunResponse>(`/api/runs/${encodeURIComponent(runId)}`),
  scenarios: () => get<ScenariosResponse>('/api/scenarios'),
  rubrics: () => get<RubricsResponse>('/api/rubrics'),
  updateRubric: (id: string, body: RubricUpdateRequest) => put<RubricUpdateResponse>(`/api/rubrics/${encodeURIComponent(id)}`, body),
  runPreview: (body: RunRequest) => post<RunPreviewResponse>('/api/run/preview', body),
  runStart: (body: RunStartRequest) => post<RunStartResponse>('/api/run/start', body),
  runStatus: () => get<RunStatusResponse>('/api/run/status'),
  runCancel: () => post<RunCancelResponse>('/api/run/cancel'),
  queue: (limit = 25, criterion?: string | null) => get<QueueResponse>(`/api/queue${qs({ limit, criterion })}`),
  postLabel: (body: LabelRequest) => post<LabelResponse>('/api/labels', body),
  labels: () => get<LabelsResponse>('/api/labels'),
  suggestions: (q: { criterion: string; verdict: 'pass' | 'fail' | 'not_applicable'; labeler?: string; exclude?: string }) =>
    get<LabelSuggestionsResponse>(`/api/labels/suggestions${qs({ ...q })}`),
  reveal: (itemId: string) => get<RevealResponse>(`/api/labels/${encodeURIComponent(itemId)}/reveal`),
  revise: (itemId: string, body: ReviseRequest) => post<LabelResponse>(`/api/labels/${encodeURIComponent(itemId)}/revise`, body),
  calibratePreview: (body: CalibrateRequest) => post<CalibratePreviewResponse>('/api/calibrate/preview', body),
  calibrateStart: (body: CalibrateStartRequest) => post<CalibrateStartResponse>('/api/calibrate/start', body),
  calibration: () => get<CalibrationResponse>('/api/calibration'),
  calibrationActions: () => get<CalibrationActionsResponse>('/api/calibration/actions'),
  postCalibrationAction: (body: CalibrationActionRequest) => post<CalibrationActionResponse>('/api/calibration/actions', body),
  anchorFromLabel: (rubricId: string, body: AnchorFromLabelRequest) => post<AnchorFromLabelResponse>(`/api/rubrics/${encodeURIComponent(rubricId)}/anchors/from-label`, body),
  findings: (q: FindingsSummaryRequest = {}) => get<FindingsResponse>(`/api/findings${qs({ ...q })}`),
  findingsMarkdown: (q: FindingsSummaryRequest = {}) => requestText(`/api/findings.md${qs({ ...q })}`),
  findingsSummaryPreview: (body: FindingsSummaryRequest) => post<FindingsSummaryPreviewResponse>('/api/findings/summary/preview', body),
  findingsSummary: (body: FindingsSummaryStartRequest) => post<FindingsSummaryResponse>('/api/findings/summary', body),
  readQueue: (q: { source: ReadSource; includeTest: boolean; limit?: number }) =>
    get<ReadQueueResponse>(`/api/read-queue${qs({ source: q.source, includeTest: q.includeTest ? 'true' : undefined, limit: q.limit })}`),
  notes: (runId?: string) => get<NotesResponse>(`/api/notes${qs({ runId })}`),
  postNote: (body: NoteRequest) => post<NoteResponse>('/api/notes', body),
  reviseNote: (noteId: string, body: NoteReviseRequest) => post<NoteResponse>(`/api/notes/${encodeURIComponent(noteId)}/revise`, body),
  failureModes: () => get<FailureModesResponse>('/api/failure-modes'),
  createMode: (body: FailureModeCreateRequest) => post<FailureModeResponse>('/api/failure-modes', body),
  patchMode: (id: string, body: FailureModePatchRequest) => patch<FailureModeResponse>(`/api/failure-modes/${encodeURIComponent(id)}`, body),
  mergeMode: (id: string, into: string) => post<FailureModeResponse>(`/api/failure-modes/${encodeURIComponent(id)}/merge`, { into }),
}

/** A sentence for an error, for the places that only show one. */
export function describeError(e: unknown): string {
  if (e instanceof ApiFailure) return e.message
  return e instanceof Error ? e.message : String(e)
}
