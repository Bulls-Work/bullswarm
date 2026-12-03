type RuntimeGlobal = typeof globalThis & {
  process?: { env?: Record<string, string | undefined> }
}

/**
 * This process's environment, or `{}` where the hook runtime has no
 * `process` global (Claude Code 2.1.336 and later run mod hooks without
 * one; reading `process.env` there threw "process is not defined" and the
 * whole hooks module failed to load). Hook code reads the environment only
 * through this.
 */
export function envOf(): Record<string, string | undefined> {
  return (globalThis as RuntimeGlobal).process?.env ?? {}
}
