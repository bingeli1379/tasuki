import { spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config'

const START_TIMEOUT_MS = 60_000
const STOP_GRACE_MS = 10_000

const pidFileIn = (dataDir: string): string => join(dataDir, 'tasuki.pid')
const logFileIn = (dataDir: string): string => join(dataDir, 'tasuki.log')

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function pidIn(dataDir: string): number | undefined {
  const file = pidFileIn(dataDir)
  if (!existsSync(file)) return undefined
  const pid = Number(readFileSync(file, 'utf8').trim())
  return Number.isInteger(pid) && pid > 0 ? pid : undefined
}

// The engine serving this data dir; a file left behind by one that crashed is not it.
export function runningPid(dataDir: string): number | undefined {
  const pid = pidIn(dataDir)
  return pid !== undefined && alive(pid) ? pid : undefined
}

// Written once the engine is up, so `tasuki stop` and `status` find a foreground one too.
export function writePidFile(dataDir: string): void {
  writeFileSync(pidFileIn(dataDir), `${process.pid}\n`)
}

// Only its own: under `pnpm dev` the next engine may already have written its pid.
export function releasePidFile(dataDir: string): void {
  if (pidIn(dataDir) === process.pid) rmSync(pidFileIn(dataDir), { force: true })
}

// `tasuki start -d`: the same start in a detached child writing to <dataDir>/tasuki.log,
// returning once it is up or printing what it said before it died.
export async function startDetached(
  configPath: string | undefined,
  entry: string[],
): Promise<void> {
  const { dataDir } = loadConfig(configPath)
  const running = runningPid(dataDir)
  if (running !== undefined)
    throw new Error(`tasuki is already running on ${dataDir} (pid ${running}), tasuki stop first`)
  mkdirSync(dataDir, { recursive: true })
  const logFile = logFileIn(dataDir)
  const from = existsSync(logFile) ? statSync(logFile).size : 0
  const out = openSync(logFile, 'a')
  const child = spawn(process.execPath, [...process.execArgv, ...entry], {
    detached: true,
    stdio: ['ignore', out, out],
  })
  closeSync(out)
  let exitCode: number | null | undefined
  child.on('exit', (code) => (exitCode = code))
  child.unref()
  const said = (): string => readFileSync(logFile, 'utf8').slice(from).trimEnd()
  for (const deadline = Date.now() + START_TIMEOUT_MS; pidIn(dataDir) !== child.pid;) {
    if (exitCode !== undefined)
      throw new Error(`tasuki exited (${exitCode}) while starting:\n${said()}`)
    if (Date.now() > deadline)
      throw new Error(
        `tasuki is not up after 60s, still starting as pid ${child.pid}: see ${logFile}`,
      )
    await sleep(100)
  }
  console.log(said())
  console.log(`running in the background as pid ${child.pid}, log: ${logFile}`)
}

// `tasuki stop`: SIGTERM, the engine's clean stop; SIGKILL when it is still there after 10s.
export async function stopCommand(configPath: string | undefined): Promise<void> {
  const { dataDir } = loadConfig(configPath)
  const pid = runningPid(dataDir)
  if (pid === undefined) {
    rmSync(pidFileIn(dataDir), { force: true })
    console.log(`tasuki is not running on ${dataDir}`)
    return
  }
  process.kill(pid, 'SIGTERM')
  for (const deadline = Date.now() + STOP_GRACE_MS; alive(pid) && Date.now() < deadline;)
    await sleep(100)
  if (alive(pid)) {
    process.kill(pid, 'SIGKILL')
    while (alive(pid)) await sleep(100)
    console.log(`pid ${pid} did not stop within 10s, killed`)
  }
  rmSync(pidFileIn(dataDir), { force: true })
  console.log(`stopped pid ${pid}`)
}

// `tasuki status`: 0 while running, 3 when not, the way pg_ctl status answers.
export function statusCommand(configPath: string | undefined): number {
  const { dataDir } = loadConfig(configPath)
  const pid = runningPid(dataDir)
  if (pid === undefined) {
    console.log(`tasuki is not running on ${dataDir}`)
    return 3
  }
  console.log(`tasuki is running on ${dataDir} as pid ${pid}, log: ${logFileIn(dataDir)}`)
  return 0
}
