import { configFileIn, runDoctor } from '@tasuki/server'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  log: { info: () => {} },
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
    scripted([home, 'none', '8787'])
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
    scripted([home, 'auth-builtin', '9000'])
    await init()
    const text = readFileSync(configFileIn(home), 'utf8')
    expect(text).toContain('"port": 9000')
    expect(text).toContain('"@tasuki/auth-builtin"')
  })

  it('makes a folder that is not there yet', async () => {
    const home = join(folder(), 'a', 'b')
    scripted([home, 'none', '8787'])
    await init()
    expect(existsSync(configFileIn(home))).toBe(true)
  })

  it('tells the shell variable only for a folder the other commands would not find (D112)', async () => {
    const home = folder()
    scripted([home, 'none', '8787'])
    await init()
    expect(notes).toContain(`export TASUKI_DATA_DIR=${JSON.stringify(home)}`)
    const other = folder()
    process.env['TASUKI_DATA_DIR'] = other
    scripted([other, 'none', '8787'])
    await init()
    expect(notes.some((n) => n.startsWith('export'))).toBe(false)
  })

  it('writes nothing when cancelled', async () => {
    const home = folder()
    scripted([home, CANCEL])
    await init()
    expect(existsSync(configFileIn(home))).toBe(false)
  })

  it('asks for another folder when the one picked has a config and it is not taken over', async () => {
    const taken = folder()
    writeFileSync(configFileIn(taken), '{}')
    const home = folder()
    scripted([taken, false, home, 'none', '8787'])
    await init()
    expect(readFileSync(configFileIn(taken), 'utf8')).toBe('{}')
    expect(existsSync(configFileIn(home))).toBe(true)
  })

  it('takes over an existing config as it is', async () => {
    const taken = folder()
    writeFileSync(configFileIn(taken), '{}')
    scripted([taken, true])
    await init()
    expect(answers).toEqual([])
    expect(readFileSync(configFileIn(taken), 'utf8')).toBe('{}')
  })
})
