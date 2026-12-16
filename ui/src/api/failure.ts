import type { ErrorCode } from '../../../src/ui/api-types'

// The error every API call throws. It lives on its own so the server client and
// the read-only demo's client can both use it without importing each other.

/** `demo_read_only` comes only from the static demo, which has no server to answer a write. */
export type ClientErrorCode = ErrorCode | 'network' | 'bad_response' | 'demo_read_only'

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: ClientErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiFailure'
  }
}

export function isApiFailure(e: unknown): e is ApiFailure {
  return e instanceof ApiFailure
}
