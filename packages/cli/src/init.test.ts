import { configFileIn, runDoctor } from '@tasuki/server'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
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
const CLEAR = 'Clear this folder and start over'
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
    scripted([home, 'sqlite', 'none', '8787', 'claude'])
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
    scripted([home, 'sqlite', 'auth-builtin', '9000', 'claude'])
    await init()
    const text = readFileSync(configFileIn(home), 'utf8')
    expect(text).toContain('"port": 9000')
    expect(text).toContain('"@tasuki/auth-builtin"')
  })

  it('makes a folder that is not there yet', async () => {
    const home = join(folder(), 'a', 'b')
    scripted([home, 'sqlite', 'none', '8787', 'claude'])
    await init()
    expect(existsSync(configFileIn(home))).toBe(true)
  })

  it('tells the shell variable only for a folder the other commands would not find (D112)', async () => {
    const home = folder()
    scripted([home, 'sqlite', 'none', '8787', 'claude'])
    await init()
    expect(notes).toContain(`export TASUKI_DATA_DIR=${JSON.stringify(home)}`)
    const other = folder()
    process.env['TASUKI_DATA_DIR'] = other
    scripted([other, 'sqlite', 'none', '8787', 'claude'])
    await init()
    expect(notes.some((n) => n.startsWith('export'))).toBe(false)
  })

  it('saves the default rules on the agent picked, the engine left paused (D114)', async () => {
    const home = folder()
    scripted([home, 'sqlite', 'none', '8787', 'codex'])
    await init()
    const db = new DatabaseSync(join(home, 'store.db'))
    const row = db.prepare("SELECT value FROM settings_version WHERE doc = 'flow'").get() as {
      value: string
    }
    const flow = JSON.parse(row.value) as { rules: { id: string; agent: string }[] }
    expect(flow.rules.map((r) => [r.id, r.agent])).toEqual([
      ['split', 'codex'],
      ['execute', 'codex'],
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

  it('starts over in a folder that has a config, deleting all but .env and secret.key (D112, D130)', async () => {
    const home = folder()
    scripted([home, 'sqlite', 'none', '8787', 'codex'])
    await init()
    mkdirSync(join(home, 'repos', 'web.git'), { recursive: true })
    writeFileSync(join(home, '.env'), 'X=1\n')
    writeFileSync(join(home, 'secret.key'), 'k')
    scripted([home, CLEAR, 'sqlite', 'none', '9000', 'claude'])
    await init()
    expect(answers).toEqual([])
    expect(readFileSync(configFileIn(home), 'utf8')).toContain('"port": 9000')
    expect(existsSync(join(home, 'repos'))).toBe(false)
    expect(readFileSync(join(home, '.env'), 'utf8')).toBe('X=1\n')
    expect(readFileSync(join(home, 'secret.key'), 'utf8')).toBe('k')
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
    scripted([home, CLEAR, CANCEL])
    await init()
    expect(readFileSync(configFileIn(home), 'utf8')).toBe('{}')
  })

  it('changes nothing in a folder that has a config unless asked to', async () => {
    const taken = folder()
    writeFileSync(configFileIn(taken), '{}')
    scripted([taken, 'Cancel'])
    await init()
    expect(answers).toEqual([])
    expect(readFileSync(configFileIn(taken), 'utf8')).toBe('{}')
  })

  it('asks another store plugin its own form, its secret into .env, until the store opens (D131)', async () => {
    const home = folder()
    // Remembers what it was opened with; refuses any token but the right one.
    writeFileSync(
      join(home, 'my-store.mjs'),
      `const settings = []
export default {
  name: 'my-store',
  apiVersion: 1,
  store: (ctx, options) => {
    if (options.auth?.token !== 'right') throw new Error('wrong token')
    globalThis.openedWith = options
    return {
      isPaused: async () => true,
      latestSettings: async () => settings.at(-1),
      saveSettings: async (doc, expected, value, savedBy) => {
        settings.push({ version: settings.length + 1, value, savedBy, savedAt: '' })
        return settings.at(-1)
      },
    }
  },
  forms: {
    store: {
      fields: [
        { key: 'site', label: 'Site', type: 'text', required: true },
        { key: 'auth.token', label: 'Token', type: 'secret', required: true },
      ],
    },
  },
}
`,
    )
    scripted([
      home,
      'Another plugin',
      './nowhere.mjs',
      './my-store.mjs',
      'db.example',
      'wrong',
      'db.example',
      'right',
      'none',
      '8787',
      'claude',
    ])
    try {
      await init()
      expect(answers).toEqual([])
      expect(readFileSync(configFileIn(home), 'utf8')).toContain(
        '"store": {"plugin":"./my-store.mjs","options":{"site":"db.example","auth":{"token":"${TASUKI_STORE_AUTH_TOKEN}"}}}',
      )
      expect(readFileSync(join(home, '.env'), 'utf8')).toBe('TASUKI_STORE_AUTH_TOKEN=right\n')
      expect((globalThis as { openedWith?: unknown }).openedWith).toEqual({
        site: 'db.example',
        auth: { token: 'right' },
      })
    } finally {
      delete process.env['TASUKI_STORE_AUTH_TOKEN']
    }
  })

  it('rewrites the config and keeps the data beside it, its flow included (D130)', async () => {
    const home = folder()
    scripted([home, 'sqlite', 'none', '8787', 'codex'])
    await init()
    mkdirSync(join(home, 'repos', 'web.git'), { recursive: true })
    scripted([home, 'Rewrite the config', 'sqlite', 'none', '9000', 'claude'])
    await init()
    expect(answers).toEqual([])
    expect(readFileSync(configFileIn(home), 'utf8')).toContain('"port": 9000')
    expect(existsSync(join(home, 'repos', 'web.git'))).toBe(true)
    const db = new DatabaseSync(join(home, 'store.db'))
    const rows = db.prepare("SELECT value FROM settings_version WHERE doc = 'flow'").all() as {
      value: string
    }[]
    db.close()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.value).toContain('"codex"')
  })
})

// A schema of its own in the database POSTGRES_URL names, through the connection string.
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const pgUrl = process.env['POSTGRES_URL']
describe.runIf(pgUrl !== undefined && pgUrl !== '')('tasuki init on postgres (D130)', () => {
  afterEach(() => {
    delete process.env['TASUKI_DATA_DIR']
    delete process.env['TASUKI_STORE_URL']
  })

  it('writes a postgres store into the config, its connection only in .env, after one it can reach', async () => {
    const schema = `t_${randomUUID().replaceAll('-', '')}`
    const admin = new pg.Pool({ connectionString: pgUrl })
    await admin.query(`CREATE SCHEMA ${schema}`)
    const url = `${pgUrl}?options=${encodeURIComponent(`-c search_path=${schema}`)}`
    const home = folder()
    try {
      scripted([
        home,
        'postgres',
        'postgres://nobody@127.0.0.1:1/none',
        url,
        'none',
        '8787',
        'codex',
      ])
      await init()
      expect(answers).toEqual([])
      const config = readFileSync(configFileIn(home), 'utf8')
      expect(config).toContain('"@tasuki/postgres"')
      expect(config).toContain('${TASUKI_STORE_URL}')
      expect(config).not.toContain(url)
      expect(readFileSync(join(home, '.env'), 'utf8')).toBe(`TASUKI_STORE_URL=${url}\n`)
      expect(statSync(join(home, '.env')).mode & 0o777).toBe(0o600)
      expect(existsSync(join(home, 'store.db'))).toBe(false)
      const { rows } = await admin.query(
        `SELECT value FROM ${schema}.settings_version WHERE doc = 'flow'`,
      )
      expect(String(rows[0]?.value)).toContain('"codex"')
    } finally {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`)
      await admin.end()
    }
  })
})
