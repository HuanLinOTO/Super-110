/**
 * One line for an error, whatever shape it arrived in.
 *
 * The browser-side twin of `errorMessage` in `@super110/core`: the client
 * bundle cannot import the core, which pulls node builtins with it.
 *
 * @module @super110/panel/client/error
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
