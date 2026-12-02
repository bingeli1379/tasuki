import * as p from '@clack/prompts'
import { configFileIn, expandHome, seedFlow, tasukiHome } from '@tasuki/server'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

class Cancelled extends Error {}

// Ctrl+C at any question ends init without writing anything.
function answered<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) throw new Cancelled('init cancelled: nothing was written')
  return value as Exclude<T, symbol>
}

// `tasuki init`: asks the folder the instance lives in and what has to be known before the
// board opens, and writes the config there; the tracker and the agents are picked on the board
// (D105). An existing config is kept as it is, or deleted with all the data beside it to start over (D112).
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
    if (taken)
      p.log.warn(
        `${home} already has a tasuki config. Starting over deletes everything in that folder but .env: the config, the items and Runs in its store, the settings saved on the board, the repository clones. Stop a tasuki start running on it first.`,
      )
    const reuse =
      taken &&
      !answered(
        await p.confirm({
          message: 'Delete it all and start over?',
          initialValue: false,
        }),
      )
    // Before the seed below points TASUKI_DATA_DIR at it.
    const found = tasukiHome() === home
    if (!reuse) {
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
        ...(auth
          ? ['  "auth": { "plugin": "@tasuki/auth-builtin", "session": { "ttl": "7d" } },']
          : []),
        '}',
      ]
      // Only once every question is answered: cancelling still leaves it all as it was.
      if (taken)
        for (const entry of readdirSync(home))
          if (entry !== '.env') rmSync(join(home, entry), { recursive: true, force: true })
      mkdirSync(home, { recursive: true })
      writeFileSync(configFileIn(home), `${lines.join('\n')}\n`)
      p.note(configFileIn(home), 'Written')
      // The config has no dataDir, so its store is the one in the home folder.
      process.env['TASUKI_DATA_DIR'] = home
      await seedFlow(undefined, { now: () => new Date() }, agent)
      p.note(
        `split, execute and rework on ${agent}. The engine starts paused: Resume on the board when the rules fit.`,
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
