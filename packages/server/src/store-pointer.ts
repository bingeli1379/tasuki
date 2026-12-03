import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PluginRef } from './config'
import type { Secrets } from './secrets'

// The store picked on the Store page, in the data dir: it wins over the config's, and every
// command reads it through loadConfig (D131). Options are sealed whole, so reading it needs
// no plugin form.
const POINTER = 'store.json'

export function readStorePointer(dataDir: string, secrets: Secrets): PluginRef | undefined {
  const file = join(dataDir, POINTER)
  if (!existsSync(file)) return undefined
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { plugin: string; options: string }
  return { plugin: saved.plugin, options: JSON.parse(secrets.open(saved.options)) as unknown }
}

export function writeStorePointer(dataDir: string, secrets: Secrets, ref: PluginRef): void {
  writeFileSync(
    join(dataDir, POINTER),
    `${JSON.stringify({ plugin: ref.plugin, options: secrets.seal(JSON.stringify(ref.options)) })}\n`,
    { mode: 0o600 },
  )
}
