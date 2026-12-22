import { readFileSync } from 'node:fs'

/** Reads a source file next to the tests. */
export function readText(relativeToTestDir: string): string {
  return readFileSync(new URL(relativeToTestDir, import.meta.url), 'utf8')
}
