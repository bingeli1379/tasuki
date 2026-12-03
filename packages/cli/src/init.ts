import * as p from '@clack/prompts'
import { createStatusMap } from '@tasuki/core'
import postgres from '@tasuki/postgres'
import { configFileIn, expandHome, seedFlow, tasukiHome } from '@tasuki/server'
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

// Kept when the folder's data is cleared: .env holds the connection strings, and secret.key
// decrypts the secrets a postgres store still holds when the config points back at it (D130).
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

// Asks until the database answers, so the config is never written pointing at one it cannot reach.
async function askPostgres(): Promise<string> {
  for (;;) {
    const url = answered(
      await p.text({
        message: 'Postgres connection string',
        placeholder: 'postgres://user:password@host:5432/tasuki',
        validate: (v) => (v?.trim() ? undefined : 'a connection string'),
      }),
    ).trim()
    try {
      const store = await postgres.store?.(
        {
          clock: { now: () => new Date() },
          configDir: '',
          dataDir: '',
          statuses: createStatusMap({}),
        },
        { url },
      )
      await store?.isPaused()
      return url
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
                hint: 'deletes its items, Runs, board settings and clones; .env and secret.key stay; a postgres store is not touched',
              },
            ],
          }),
        )
      : undefined
    const reuse = existing === 'cancel'
    // Before the seed below points TASUKI_DATA_DIR at it.
    const found = tasukiHome() === home
    if (!reuse) {
      const store = answered(
        await p.select({
          message: 'Store',
          options: [
            { value: 'sqlite', label: 'sqlite', hint: 'files in this folder' },
            { value: 'postgres', label: 'postgres', hint: 'a database several machines can reach' },
          ],
        }),
      )
      const postgresUrl = store === 'postgres' ? await askPostgres() : undefined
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
        ...(postgresUrl === undefined
          ? []
          : [
              '  "store": { "plugin": "@tasuki/postgres", "options": { "url": "${POSTGRES_URL}" } },',
            ]),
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
      if (postgresUrl !== undefined) {
        writeEnv(home, 'POSTGRES_URL', postgresUrl)
        // The environment wins over .env (D49): seed the database just checked, and say when
        // this shell would send tasuki start to another.
        const shell = process.env['POSTGRES_URL']
        if (shell !== undefined && shell !== postgresUrl)
          p.log.warn(
            'POSTGRES_URL is set in this shell to another database, and tasuki start would use that one. Unset it or change it.',
          )
        process.env['POSTGRES_URL'] = postgresUrl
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
