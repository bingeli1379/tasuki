#!/usr/bin/env node
import type { Clock } from '@tasuki/core'
import {
  pauseCommand,
  resumeCommand,
  runDoctor,
  startDetached,
  startEngine,
  statusCommand,
  stopCommand,
} from '@tasuki/server'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { init } from './init'
import { pluginAdd } from './plugin-add'

const clock: Clock = { now: () => new Date() }
const COMMANDS = ['init', 'start', 'stop', 'status', 'doctor', 'pause', 'resume', 'plugin']

try {
  const { values, positionals } = parseArgs({
    options: {
      // Left out: tasuki.config.jsonc in TASUKI_DATA_DIR or ~/.tasuki when there is one, else
      // defaults and the environment only (D105, D112).
      config: { type: 'string' },
      kill: { type: 'boolean', default: false },
      detach: { type: 'boolean', short: 'd', default: false },
      // Open to the other machines on the network, as Vite's --host (D157).
      host: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  })
  const command = positionals[0] ?? 'start'
  if (!COMMANDS.includes(command))
    throw new Error(`unknown command ${command}: ${COMMANDS.join(', ')}`)
  if (command === 'init') await init()
  if (command === 'plugin') {
    const [, action, spec] = positionals
    if (action !== 'add' || spec === undefined)
      throw new Error('usage: tasuki plugin add <package> [--config <file>]')
    console.log(`${spec} installed in ${pluginAdd(spec, values.config)}`)
  }
  if (command === 'doctor') process.exit(await runDoctor(values.config, clock))
  if (command === 'pause') await pauseCommand(values.config, clock, values.kill)
  if (command === 'resume') await resumeCommand(values.config, clock)
  if (command === 'stop') await stopCommand(values.config)
  if (command === 'status') process.exit(statusCommand(values.config))
  if (command === 'start' && values.detach) {
    const config = values.config === undefined ? [] : ['--config', values.config]
    const host = values.host ? ['--host'] : []
    await startDetached(values.config, [process.argv[1] ?? '', 'start', ...config, ...host])
  } else if (command === 'start') {
    // The build copies the board next to dist; a workspace that never built it runs without.
    const webDir = join(import.meta.dirname, '..', 'web')
    await startEngine(values.config, clock, {
      ...(existsSync(webDir) ? { webDir } : {}),
      host: values.host,
    })
  }
  // A store plugin may keep its connections open (MongoDB's client cannot let go of the event
  // loop), so a short command ends itself once its output is out (D146).
  if (command !== 'start') {
    await new Promise<void>((done) => process.stdout.write('', () => done()))
    process.exit(0)
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
}
