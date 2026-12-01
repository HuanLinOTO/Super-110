import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Same rule as Control: an environment variable name in UPPER_SNAKE_CASE. */
export const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u

/** Quote a value for a POSIX shell so that sourcing the file assigns it verbatim. */
function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

/**
 * Store one credential as `<dir>/<NAME>.env`, an owner-only file that exports
 * the variable when sourced. The file is replaced atomically and the value
 * never appears in the return value, so it stays out of model context.
 *
 * @returns the path of the env file.
 */
export async function storeCredential(dir: string, name: string, value: string): Promise<string> {
  if (!CREDENTIAL_NAME.test(name)) throw new Error('Credential names use UPPER_SNAKE_CASE')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, name + '.env')
  const temporary = file + '.tmp'
  await writeFile(temporary, `export ${name}=${shellQuote(value)}\n`, { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, file)
  return file
}
