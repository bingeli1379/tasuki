import * as p from '@clack/prompts'
import { createStatusMap, type OptionField } from '@tasuki/core'
import {
  configFileIn,
  expandHome,
  loadStore,
  loadStoreForm,
  seedFlow,
  tasukiHome,
} from '@tasuki/server'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

class Cancelled extends Error {}

// Ctrl+C at any question ends init without writing anything.
function answered<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) throw new Cancelled('init cancelled: nothing was written')
  return value as Exclude<T, symbol>
}

// Kept when the folder's data is cleared: .env holds the store's secrets, and secret.key
// decrypts the secrets a store elsewhere still holds when the config points back at it (D130).
const KEPT = new Set(['.env', 'secret.key'])

// One line per name in the .env beside the config, readable by its owner only.
function writeEnv(home: string, name: string, value: string): void {
  const file = join(home, '.env')
  const lines = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '' && !l.startsWith(`${name}=`))
    : []
  writeFileSync(file, `${[...lines, `${name}=${value}`].join('\n')}\n`)
  chmodSync(file, 0o600)
}

const OTHER = '_other'
const SQLITE = '@tasuki/sqlite'

// The name a store's secret is kept under in .env, the config naming it: url -> TASUKI_STORE_URL.
const envName = (key: string): string =>
  `TASUKI_STORE_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

function setPath(options: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.')
  let at = options
  for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Record<string, unknown>
  at[parts.at(-1) ?? key] = value
}

// One answer per field the plugin describes; one init cannot ask is left to the config.
async function askField(f: OptionField): Promise<string | undefined> {
  const validate = (v: string | undefined) =>
    f.required === true && !v?.trim() ? `${f.label} is required` : undefined
  if (f.type === 'secret') return answered(await p.password({ message: f.label, validate }))
  if (f.type === 'boolean')
    return answered(await p.confirm({ message: f.label, initialValue: false })) ? 'true' : ''
  if (f.type === 'select' && f.choices !== undefined)
    return answered(
      await p.select({
        message: f.label,
        options: f.choices.map((c) => ({ value: c.value, label: c.label })),
      }),
    )
  if (f.type === 'text' || f.type === 'textarea')
    return answered(
      await p.text({
        message: f.label,
        ...(f.placeholder === undefined ? {} : { placeholder: f.placeholder }),
        validate,
      }),
    ).trim()
  p.log.warn(`${f.label}: set it under "store" in the config, init does not ask this kind`)
  return undefined
}

interface StoreAnswer {
  plugin: string
  // As the config writes them: a secret is ${TASUKI_STORE_...}, its value in secrets.
  options: Record<string, unknown>
  secrets: Record<string, string>
}

// Asks the store plugin's own form (D131) until the store opens with the answers, so the
// config is never written pointing at one it cannot reach. A plugin with nothing to ask is
// not opened here: sqlite would make its file before the last question is answered.
async function askStore(home: string): Promise<StoreAnswer> {
  const picked = answered(
    await p.select({
      message: 'Store',
      options: [
        { value: SQLITE, label: 'sqlite', hint: 'files in this folder' },
        {
          value: '@tasuki/postgres',
          label: 'postgres',
          hint: 'a database several machines can reach',
        },
        { value: OTHER, label: 'Another plugin', hint: 'an npm package or a built plugin folder' },
      ],
    }),
  )
  let plugin: string = picked
  let fields: OptionField[] | undefined
  while (fields === undefined) {
    if (picked === OTHER)
      plugin = answered(
        await p.text({
          message: 'Store plugin: package or folder',
          placeholder: '@acme/tasuki-mysql',
          validate: (v) => (v?.trim() ? undefined : 'a package or a folder'),
        }),
      ).trim()
    try {
      fields = (await loadStoreForm(plugin, home))?.fields ?? []
    } catch (e) {
      if (picked !== OTHER) throw e
      p.log.warn(e instanceof Error ? e.message : String(e))
    }
  }
  for (;;) {
    const values: Record<string, string> = {}
    for (const f of fields) {
      if (f.showWhen !== undefined && values[f.showWhen.key] !== f.showWhen.value) continue
      const v = await askField(f)
      if (v !== undefined) values[f.key] = v
    }
    const options: Record<string, unknown> = {}
    const opened: Record<string, unknown> = {}
    const secrets: Record<string, string> = {}
    for (const f of fields) {
      const v = values[f.key]
      if (v === undefined || v === '') continue
      const value = f.type === 'boolean' ? true : v
      setPath(opened, f.key, value)
      if (f.type === 'secret') {
        secrets[envName(f.key)] = v
        setPath(options, f.key, `\${${envName(f.key)}}`)
      } else setPath(options, f.key, value)
    }
    if (fields.length === 0) return { plugin, options, secrets }
    try {
      const store = await loadStore(plugin, opened, home, {
        clock: { now: () => new Date() },
        configDir: home,
        dataDir: home,
        statuses: createStatusMap({}),
      })
      await store.isPaused()
      return { plugin, options, secrets }
    } catch (e) {
      p.log.warn(`could not use it: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

// `tasuki init`: asks the folder the instance lives in and what has to be known before the
// board opens, and writes the config there; the tracker and the agents are picked on the board
// (D105). Run again on a folder with a config, it changes nothing, rewrites the config keeping
// the data, or clears this folder's data to start over (D112, D130).
export async function init(): Promise<void> {
  p.intro('tasuki init')
  try {
    const home = resolve(
      expandHome(
        answered(
          await p.text({
            message: 'Folder for the config and the data',
            initialValue: tasukiHome(),
            validate: (v) => (v?.trim() ? undefined : 'a folder'),
          }),
        ).trim(),
      ),
    )
    const taken = existsSync(configFileIn(home))
    const existing = taken
      ? answered(
          await p.select({
            message: `${home} already has a tasuki config. Stop a tasuki start running on it first.`,
            initialValue: 'cancel',
            options: [
              { value: 'cancel', label: 'Cancel', hint: 'change nothing' },
              {
                value: 'keep',
                label: 'Rewrite the config',
                hint: 'the data stays, and a store pointed back at later still has its own',
              },
              {
                value: 'clear',
                label: 'Clear this folder and start over',
                hint: 'deletes its items, Runs, board settings and clones; .env and secret.key stay; a store elsewhere is not touched',
              },
            ],
          }),
        )
      : undefined
    const reuse = existing === 'cancel'
    // Before the seed below points TASUKI_DATA_DIR at it.
    const found = tasukiHome() === home
    if (!reuse) {
      const store = await askStore(home)
      const auth = answered(
        await p.select({
          message: 'Sign-in',
          options: [
            { value: false, label: 'none', hint: 'only this machine reaches the board' },
            {
              value: true,
              label: 'auth-builtin',
              hint: 'accounts kept in tasuki, the first admin from the setup token',
            },
          ],
        }),
      )
      const port = Number(
        answered(
          await p.text({
            message: 'Port',
            initialValue: '8787',
            validate: (v) =>
              /^\d+$/.test(v ?? '') && Number(v) >= 1 && Number(v) <= 65535
                ? undefined
                : 'a port number',
          }),
        ),
      )
      const agent = answered(
        await p.select({
          message: 'Agent for the default rules',
          options: [
            { value: 'claude', label: 'claude', hint: 'Claude Code' },
            { value: 'codex', label: 'codex', hint: 'OpenAI Codex' },
          ],
        }),
      )
      const lines = [
        '{',
        '  // Written by tasuki init. The data lives in this folder too. ${VAR} expands from the',
        '  // environment and the .env next to this file. The tracker, the agents, the poll',
        '  // interval and the limits are picked on the board, under the gear.',
        '  "version": 1,',
        `  "server": { "host": "127.0.0.1", "port": ${port} },`,
        ...(store.plugin === SQLITE && Object.keys(store.options).length === 0
          ? []
          : [`  "store": ${JSON.stringify({ plugin: store.plugin, options: store.options })},`]),
        ...(auth
          ? ['  "auth": { "plugin": "@tasuki/auth-builtin", "session": { "ttl": "7d" } },']
          : []),
        '}',
      ]
      // Only once every question is answered: cancelling still leaves it all as it was.
      if (existing === 'clear')
        for (const entry of readdirSync(home))
          if (!KEPT.has(entry)) rmSync(join(home, entry), { recursive: true, force: true })
      mkdirSync(home, { recursive: true })
      for (const [name, value] of Object.entries(store.secrets)) {
        writeEnv(home, name, value)
        // The environment wins over .env (D49): seed the store just checked, and say when this
        // shell would send tasuki start to another.
        const shell = process.env[name]
        if (shell !== undefined && shell !== value)
          p.log.warn(
            `${name} is set in this shell to something else, and tasuki start would use that. Unset it or change it.`,
          )
        process.env[name] = value
      }
      writeFileSync(configFileIn(home), `${lines.join('\n')}\n`)
      p.note(configFileIn(home), 'Written')
      // The config has no dataDir, so a sqlite store is the one in the home folder. A store
      // that already has a flow keeps it.
      process.env['TASUKI_DATA_DIR'] = home
      await seedFlow(undefined, { now: () => new Date() }, agent)
      p.note(
        `split and execute on ${agent}. The engine starts paused: Resume on the board when the rules fit.`,
        'Default rules',
      )
    }
    // The other commands look in TASUKI_DATA_DIR, else ~/.tasuki; a folder they would not find
    // has to be named in the shell that runs them.
    if (!found)
      p.note(`export TASUKI_DATA_DIR=${JSON.stringify(home)}`, 'Add to your shell profile')
    p.outro('next: tasuki doctor, then tasuki start')
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e
    p.cancel(e.message)
  }
}
