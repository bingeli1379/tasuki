import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import {
  releasePidFile,
  runningPid,
  startDetached,
  statusCommand,
  writePidFile,
} from './engine-process'

const home = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-process-'))
  process.env['TASUKI_DATA_DIR'] = dir
  return dir
}
// A pid that existed and is gone: a process that already exited.
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid

describe('the engine pid file', () => {
  afterEach(() => {
    delete process.env['TASUKI_DATA_DIR']
  })

  it('finds the engine that wrote it and releases only its own', () => {
    const dir = home()
    writePidFile(dir)
    expect(runningPid(dir)).toBe(process.pid)
    expect(statusCommand(undefined)).toBe(0)

    writeFileSync(join(dir, 'tasuki.pid'), `${deadPid()}\n`)
    releasePidFile(dir)
    expect(existsSync(join(dir, 'tasuki.pid'))).toBe(true)
  })

  it('takes a file left by a crashed engine as not running', () => {
    const dir = home()
    writeFileSync(join(dir, 'tasuki.pid'), `${deadPid()}\n`)
    expect(runningPid(dir)).toBeUndefined()
    expect(statusCommand(undefined)).toBe(3)
  })

  it('refuses a second background start on the same data dir', async () => {
    const dir = home()
    writePidFile(dir)
    await expect(startDetached(undefined, ['-e', ''])).rejects.toThrow(
      `already running on ${dir} (pid ${process.pid})`,
    )
  })

  it('prints what the engine said when it dies while starting', async () => {
    const dir = home()
    writeFileSync(join(dir, 'tasuki.log'), 'an earlier run\n')
    await expect(
      startDetached(undefined, ['-e', 'console.error("no tracker"); process.exit(1)']),
    ).rejects.toThrow(/^tasuki exited \(1\) while starting:\nno tracker$/)
    expect(readFileSync(join(dir, 'tasuki.log'), 'utf8')).toBe('an earlier run\nno tracker\n')
  })
})
