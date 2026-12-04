// Installs the CLI from its tarballs (pack-cli.ts) into a folder outside the workspace, then
// drives the installed `tasuki` against an instance folder that has
// nothing but a config: doctor, start, the board at /, `plugin add` of an official plugin the
// CLI leaves out, pause and resume, then start -d, status and stop.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const PORT = 8797

const root = resolve(import.meta.dirname, '..')
const work = mkdtempSync(join(tmpdir(), 'tasuki-cli-install-'))
const app = join(work, 'app')
const instance = join(work, 'my-instance')
mkdirSync(instance)

const run = (cmd: string, args: string[], cwd: string): string =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

run('node', [join(root, 'scripts', 'pack-cli.ts'), app], root)
const tasuki = join(app, 'node_modules', '.bin', 'tasuki')

// Its own home: left out, every command would read ~/.tasuki, the person's own instance (D112).
process.env['TASUKI_DATA_DIR'] = instance
writeFileSync(join(instance, 'tasuki.config.jsonc'), JSON.stringify({ server: { port: PORT } }))
console.log(run(tasuki, ['doctor'], instance))

const engine = spawn(tasuki, ['start'], { cwd: instance, stdio: ['ignore', 'pipe', 'inherit'] })
let log = ''
engine.stdout.on('data', (chunk: Buffer) => (log += chunk.toString()))
try {
  const base = `http://127.0.0.1:${PORT}`
  for (let i = 0; !log.includes('tasuki listening'); i++) {
    if (i > 100 || engine.exitCode !== null) throw new Error(`the engine did not start:\n${log}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  const page = await fetch(`${base}/`)
  const html = await page.text()
  if (!page.ok || !html.includes('<title>Tasuki</title>'))
    throw new Error(`/ is not the board: ${page.status}`)
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1]
  if (script === undefined || !(await fetch(`${base}${script}`)).ok)
    throw new Error(`the board's script ${script} is not served`)

  // Not in the CLI (D146): missing until `tasuki plugin add` puts it in this instance's home,
  // then there for the running engine without a restart.
  const postgres = async () =>
    (
      (await (await fetch(`${base}/api/store/plugins`)).json()) as {
        package: string
        installed: boolean
      }[]
    ).find((p) => p.package === '@tasuki/postgres')
  if ((await postgres())?.installed !== false)
    throw new Error('postgres counts as installed before plugin add')
  const plugins = join(work, 'plugins')
  run('pnpm', ['pack', '--pack-destination', plugins], join(root, 'packages', 'postgres'))
  const tarball = (dir: string, name: string): string =>
    join(dir, readdirSync(dir).find((f) => f.startsWith(`tasuki-${name}-0`)) ?? '')
  // Until S14 npm cannot fetch the core postgres asks for as a peer; this hands it the tarball.
  writeFileSync(
    join(instance, 'package.json'),
    JSON.stringify({
      private: true,
      overrides: { '@tasuki/core': `file:${tarball(join(app, 'tarballs'), 'core')}` },
    }),
  )
  console.log(run(tasuki, ['plugin', 'add', `file:${tarball(plugins, 'postgres')}`], instance))
  if ((await postgres())?.installed !== true)
    throw new Error('the engine does not see postgres after plugin add')

  console.log(run(tasuki, ['pause', '--kill'], instance))
  const board = async (): Promise<{ paused: boolean }> =>
    (await fetch(`${base}/api/board`)).json() as Promise<{ paused: boolean }>
  if (!(await board()).paused) throw new Error('the engine does not see the pause')
  console.log(run(tasuki, ['resume'], instance))
  if ((await board()).paused) throw new Error('the engine does not see the resume')
} finally {
  engine.kill('SIGTERM')
  await once(engine, 'exit')
}
console.log(log)

const status = (): number => spawnSync(tasuki, ['status'], { cwd: instance }).status ?? -1
console.log(run(tasuki, ['start', '-d'], instance))
try {
  if (status() !== 0) throw new Error('status does not see the background engine')
  if (!(await fetch(`http://127.0.0.1:${PORT}/api/board`)).ok)
    throw new Error('the background engine does not answer')
  const second = spawnSync(tasuki, ['start', '-d'], { cwd: instance, encoding: 'utf8' })
  if (second.status === 0 || !second.stderr.includes('already running'))
    throw new Error(`a second start -d was not refused: ${second.stderr}`)
} finally {
  console.log(run(tasuki, ['stop'], instance))
}
if (status() !== 3) throw new Error('status still sees an engine after stop')
if (
  await fetch(`http://127.0.0.1:${PORT}/api/board`).then(
    () => true,
    () => false,
  )
)
  throw new Error('the port still answers after stop')
console.log(`cli install verified in ${work}`)
