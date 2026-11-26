/** One line for an error, whatever shape it arrived in. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
