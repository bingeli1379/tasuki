import { configFileIn, runDoctor } from '@tasuki/server'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { init } from './init'

// Each question takes the next answer, in the order init asks them. A select answer is the
// label of the option to pick; a multiselect answer lists labels.
const answers: unknown[] = []
const next = (): unknown => {
  if (answers.length === 0) throw new Error('asked more than the script answers')
  return answers.shift()
}
const pick = (opts: { options: { value: unknown; label: string }[] }, label: unknown) => {
  const found = opts.options.find((o) => o.label === label)
  if (found === undefined) throw new Error(`no option ${String(label)}`)
  return found.value
}
const CANCEL = Symbol('cancel')
const notes: string[] = []
vi.mock('@clack/prompts', () => ({
  isCancel: (v: unknown) => v === CANCEL,
  intro: () => {},
  outro: () => {},
  note: (text: string) => void notes.push(text),
  cancel: () => {},
  log: { info: () => {}, warn: () => {} },
  spinner: () => ({ start: () => {}, stop: () => {}, error: () => {} }),
  text: async () => next(),
  password: async () => next(),
  confirm: async () => next(),
  select: async (opts: { options: { value: unknown; label: string }[] }) => {
    const answer = next()
    return answer === CANCEL ? CANCEL : pick(opts, answer)
  },
  multiselect: async (opts: { options: { value: unknown; label: string }[] }) =>
    (next() as string[]).map((label) => pick(opts, label)),
}))
const scripted = (list: unknown[]): void => {
  answers.splice(0, answers.length, ...list)
  notes.splice(0)
}

const folder = (): string => mkdtempSync(join(tmpdir(), 'tasuki-init-'))
const clock = { now: () => new Date() }
vi.spyOn(console, 'log').mockImplementation(() => {})

describe('tasuki init', () => {
  afterEach(() => {
    delete process.env['TASUKI_DATA_DIR']
  })

  it('writes a config into the folder that doctor passes, the tracker and agents left to the board (D105)', async () => {
    const home = folder()
    process.env['TASUKI_DATA_DIR'] = home
    scripted([home, 'none', '8787', 'claude'])
    await init()
    expect(answers).toEqual([])
    const text = readFileSync(configFileIn(home), 'utf8')
    expect(text).not.toContain('"tracker"')
    expect(text).not.toContain('"agents"')
    expect(text).not.toContain('"dataDir"')
    expect(await runDoctor(undefined, clock)).toBe(0)
  })

  it('writes the port and the sign-in picked', async () => {
    const home = folder()
    scripted([home, 'auth-builtin', '9000', 'claude'])
    await init()
    const text = readFileSync(configFileIn(home), 'utf8')
    expect(text).toContain('"port": 9000')
    expect(text).toContain('"@tasuki/auth-builtin"')
  })

  it('makes a folder that is not there yet', async () => {
    const home = join(folder(), 'a', 'b')
    scripted([home, 'none', '8787', 'claude'])
    await init()
    expect(existsSync(configFileIn(home))).toBe(true)
  })

  it('tells the shell variable only for a folder the other commands would not find (D112)', async () => {
    const home = folder()
    scripted([home, 'none', '8787', 'claude'])
    await init()
    expect(notes).toContain(`export TASUKI_DATA_DIR=${JSON.stringify(home)}`)
    const other = folder()
    process.env['TASUKI_DATA_DIR'] = other
    scripted([other, 'none', '8787', 'claude'])
    await init()
    expect(notes.some((n) => n.startsWith('export'))).toBe(false)
  })

  it('saves the default rules on the agent picked, the engine left paused (D114)', async () => {
    const home = folder()
    scripted([home, 'none', '8787', 'codex'])
    await init()
    const db = new DatabaseSync(join(home, 'store.db'))
    const row = db.prepare("SELECT value FROM settings_version WHERE doc = 'flow'").get() as {
      value: string
    }
    const flow = JSON.parse(row.value) as { rules: { id: string; agent: string }[] }
    expect(flow.rules.map((r) => [r.id, r.agent])).toEqual([
      ['split', 'codex'],
      ['execute', 'codex'],
      ['rework', 'codex'],
    ])
    expect(db.prepare("SELECT 1 FROM engine_state WHERE key = 'running'").get()).toBeUndefined()
    db.close()
  })

  it('writes nothing when cancelled', async () => {
    const home = folder()
    scripted([home, CANCEL])
    await init()
    expect(existsSync(configFileIn(home))).toBe(false)
  })

  it('starts over in a folder that has a config, deleting all but .env, after a warning (D112)', async () => {
    const home = folder()
    scripted([home, 'none', '8787', 'codex'])
    await init()
    mkdirSync(join(home, 'repos', 'web.git'), { recursive: true })
    writeFileSync(join(home, '.env'), 'X=1\n')
    scripted([home, true, 'none', '9000', 'claude'])
    await init()
    expect(answers).toEqual([])
    expect(readFileSync(configFileIn(home), 'utf8')).toContain('"port": 9000')
    expect(existsSync(join(home, 'repos'))).toBe(false)
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe('X=1\n')
    const db = new DatabaseSync(join(home, 'store.db'))
    const rows = db.prepare("SELECT value FROM settings_version WHERE doc = 'flow'").all() as {
      value: string
    }[]
    db.close()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.value).toContain('"claude"')
  })

  it('deletes nothing when cancelled after agreeing to start over', async () => {
    const home = folder()
    writeFileSync(configFileIn(home), '{}')
    scripted([home, true, CANCEL])
    await init()
    expect(readFileSync(configFileIn(home), 'utf8')).toBe('{}')
  })

  it('keeps an existing config as it is when no new one is asked for', async () => {
    const taken = folder()
    writeFileSync(configFileIn(taken), '{}')
    scripted([taken, false])
    await init()
    expect(answers).toEqual([])
    expect(readFileSync(configFileIn(taken), 'utf8')).toBe('{}')
  })
})
