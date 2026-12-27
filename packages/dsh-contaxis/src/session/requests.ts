/** Logical request within one active session. */
export interface RequestKey {
  readonly turn: number
  readonly step: number
}

/** One execution of a logical request, numbered from 1. */
export interface AttemptKey extends RequestKey {
  readonly attempt: number
}
