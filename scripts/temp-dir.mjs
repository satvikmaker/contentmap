// A working folder inside the repo that is removed however the script ends:
// normally, through process.exit(), or on Ctrl-C and SIGTERM. A `finally`
// block alone misses the last three, and interrupted benchmark runs left
// folders of up to 10,000 generated documents behind.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export function tempDir(prefix) {
  const dir = mkdtempSync(join(process.cwd(), prefix))
  const clean = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  process.once('exit', clean)
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => process.exit(code))
  }
  return dir
}
