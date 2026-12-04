import { tasukiHome } from '@tasuki/server'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// Installs a plugin where the engine looks for plugins first: the folder of the config (D98).
// That is the instance's home, or the folder of --config, which need not exist yet: one machine
// can hold several instances, each with plugins of its own (D112, D146). Returns the folder.
export function pluginAdd(spec: string, config?: string): string {
  const dir = config === undefined ? tasukiHome() : dirname(resolve(config))
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest))
    writeFileSync(manifest, `${JSON.stringify({ private: true }, null, 2)}\n`)
  execFileSync('npm', ['install', '--save-exact', '--no-audit', '--no-fund', spec], {
    cwd: dir,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  return dir
}
