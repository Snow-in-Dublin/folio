import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'

/** Name an unusable file is kept under when a new one has to take its place. */
export function corruptNameOf(file: string): string {
  return `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`
}

export async function setCorruptFileAside(file: string): Promise<void> {
  await fs.rename(file, corruptNameOf(file))
}
