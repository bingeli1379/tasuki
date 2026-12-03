import {
  createStatusMap,
  DEFAULT_WORKFLOW,
  TASK_STATUS_DISPLAY,
  type RunExit,
  type RunnerPort,
  type RunSpec,
} from '@tasuki/core'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describeRunnerContract } from '@tasuki/testkit'
import { describe, expect, it } from 'vite-plus/test'
import plugin from './index'

// Stands in for the claude CLI: records how it was started, then does what FAKE says.
// no-session: refuses any --resume the way claude does. hang: starts a child of its own and
// waits, so terminate has a process tree to end. refused: is refused Bash with nobody to ask,
// over and over, the way claude 2.1.323 words it, until it is ended. denied: has one call
// refused and lists it in its last line.
const STAND_IN = `#!/usr/bin/env node
const { writeFileSync, appendFileSync } = require('node:fs')
const { spawn } = require('node:child_process')
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_OUT, JSON.stringify({ args, env: process.env, cwd: process.cwd() }) + '\\n')
if (process.env.FAKE === 'no-session' && args.includes('--resume')) {
  console.error('No conversation found with session ID: ' + args[args.indexOf('--resume') + 1])
  process.exit(1)
}
if (process.env.FAKE === 'bad-model' && args.includes('--model')) {
  console.log(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text',
    text: "There's an issue with the selected model (" + args[args.indexOf('--model') + 1] + '). It may not exist or you may not have access to it.' }] } }))
  process.exit(1)
}
if (process.env.FAKE === 'quotes-bad-model') {
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1',
    content: "an old comment: There's an issue with the selected model (hiku)." }] } }))
}
const dirs = args.flatMap((a, i) => (args[i - 1] === '--plugin-dir' ? [a] : []))
if (process.env.FAKE === 'init' && !args.includes('--version')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'ui_status' }))
  console.log(JSON.stringify({
    type: 'system',
    subtype: 'init',
    mcp_servers: [{ name: 'gitlab', status: 'connected' }, { name: 'jira', status: 'needs-auth' }],
    skills: ['sdd:apply'],
    // As the CLI says it: a plugin loaded, one whose manifest broke, and a folder with no plugin
    // in it, which it passes over without a word.
    plugins: dirs.filter((d) => /sdd$/.test(d)).map((path) => ({ name: 'sdd', path })),
    plugin_errors: dirs.filter((d) => /broken$/.test(d)).map((path) => ({ path, message: 'Failed to load plugin: corrupt manifest' })),
  }))
  setInterval(() => {}, 1000)
} else if (process.env.FAKE === 'refused') {
  let n = 0
  setInterval(() => {
    n++
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' + n, name: n % 2 ? 'Bash' : 'Write' }] } }))
    console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' + n, is_error: true,
      content: n % 2 ? "Permission to use Bash has been denied because Claude Code is running in don't ask mode." : 'PreToolUse:Write hook error: [exit 2]: no' }] } }))
    // A call that failed for its own reasons is not a refusal.
    console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true, content: 'Exit code 1' }] } }))
  }, 20)
} else if (process.env.FAKE === 'denied') {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [
    { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'git push --force' } },
  ] }))
} else if (process.env.FAKE === 'hang') {
  const child = spawn('sleep', ['1000'], { stdio: 'ignore' })
  writeFileSync(process.env.FAKE_OUT + '.child', String(child.pid))
  setInterval(() => {}, 1000)
} else {
  console.log(JSON.stringify({ type: 'result', subtype: 'success' }))
}
`

function setup(fake = '', extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-claude-'))
  const command = join(dir, 'claude')
  writeFileSync(command, STAND_IN.replace('/usr/bin/env node', process.execPath))
  chmodSync(command, 0o755)
  // A plugin folder and a base prompt for the options that point at files.
  for (const plugin of ['sdd', 'broken', 'empty']) mkdirSync(join(dir, plugin))
  writeFileSync(join(dir, 'base.md'), 'Commit and push when done.')
  const out = join(dir, 'out.jsonl')
  const runner = plugin.runner?.(
    {
      clock: { now: () => new Date() },
      configDir: dir,
      dataDir: dir,
      statuses: createStatusMap({
        item: Object.fromEntries(DEFAULT_WORKFLOW.statuses.map((s) => [s.id, s.name])),
        task: TASK_STATUS_DISPLAY,
      }),
    },
    {
      command,
      ...extra,
      env: { FAKE: fake, FAKE_OUT: out, ...(extra['env'] as object | undefined) },
    },
  ) as RunnerPort
  const sessions: string[] = []
  const spawned: number[] = []
  let activity = 0
  const spec = (more: Partial<RunSpec> = {}): RunSpec => ({
    runId: 'run-1',
    target: 'T-1',
    workspace: dir,
    mcp: { url: 'http://127.0.0.1:8787/agent-mcp', token: 'secret-token' },
    prompt: 'Split T-1.',
    logPath: join(dir, 'run.log'),
    onActivity: () => activity++,
    onSession: (id) => sessions.push(id),
    onSpawn: (pid) => spawned.push(pid),
    ...more,
  })
  const calls = (): { args: string[]; env: Record<string, string>; cwd: string }[] =>
    readFileSync(out, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { args: string[]; env: Record<string, string>; cwd: string })
  const arg = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1]
  return {
    dir,
    out,
    runner,
    spec,
    calls,
    arg,
    sessions,
    spawned,
    activity: () => activity,
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('claude-cli runner', () => {
  it('runs claude headless in the workspace with the prompt, the facade and nothing else allowed', async () => {
    const t = setup('', { allowedTools: ['Read', 'Bash(git:*)'], model: 'haiku' })
    const exit = await t.runner.start(t.spec()).exit
    expect(exit).toEqual<RunExit>({ code: 0, signal: null })
    // The process group the engine records, to end it should the engine die first (D137).
    expect(t.spawned).toHaveLength(1)
    expect(t.spawned[0]).toBeGreaterThan(0)
    const [call] = t.calls()
    const args = call?.args ?? []
    // macOS tmpdir sits behind a symlink; the CLI reports the real path.
    expect(call?.cwd).toBe(realpathSync(t.dir))
    expect(t.arg(args, '-p')).toBe('Split T-1.')
    expect(t.arg(args, '--output-format')).toBe('stream-json')
    // Whatever allowedTools does not cover is asked of a person through tasuki, who may take a
    // while (D107).
    expect(call?.env['MCP_TOOL_TIMEOUT']).toBe('86400000')
    expect(t.arg(args, '--permission-mode')).toBe('default')
    expect(t.arg(args, '--permission-prompt-tool')).toBe('mcp__tasuki__ask_permission')
    expect(t.arg(args, '--allowedTools')).toBe('mcp__tasuki,Read,Bash(git:*)')
    expect(t.arg(args, '--model')).toBe('haiku')
    expect(JSON.parse(t.arg(args, '--mcp-config') ?? '')).toEqual({
      mcpServers: {
        tasuki: {
          type: 'http',
          url: 'http://127.0.0.1:8787/agent-mcp',
          headers: { Authorization: 'Bearer secret-token' },
        },
      },
    })
    // Isolated from this machine's Claude settings unless asked otherwise.
    expect(args).toContain('--strict-mcp-config')
    expect(t.arg(args, '--setting-sources')).toBe('')
    // A new session it names itself, reported to the engine.
    expect(t.sessions).toEqual([t.arg(args, '--session-id')])
    expect(readFileSync(join(t.dir, 'run.log'), 'utf8')).toContain('"type":"result"')
    expect(t.activity()).toBeGreaterThan(0)
  })

  it("gives the agent this config's plugins, MCP servers and standing instructions", async () => {
    const t = setup('', {
      plugins: ['sdd'],
      mcpServers: { docs: { type: 'http', url: 'http://docs' } },
      appendSystemPromptFile: 'base.md',
    })
    await t.runner.start(t.spec()).exit
    const args = t.calls()[0]?.args ?? []
    // Relative to the config folder, so the same config works on any machine.
    expect(t.arg(args, '--plugin-dir')).toBe(join(t.dir, 'sdd'))
    expect(t.arg(args, '--append-system-prompt')).toBe('Commit and push when done.')
    expect(Object.keys(JSON.parse(t.arg(args, '--mcp-config') ?? '').mcpServers)).toEqual([
      'docs',
      'tasuki',
    ])
    // Still isolated: only what the config names is loaded.
    expect(args).toContain('--strict-mcp-config')
  })

  it.each([
    ['auto', ['--permission-mode', 'auto', '--permission-prompts', 'none']],
    ['bypass', ['--permission-mode', 'bypassPermissions']],
  ])('permissions %s runs it with %j', async (permissions, flags) => {
    const t = setup('', { permissions, allowedTools: ['Read'] })
    await t.runner.start(t.spec()).exit
    const args = t.calls()[0]?.args ?? []
    const at = args.indexOf('--permission-mode')
    expect(args.slice(at, at + flags.length)).toEqual(flags)
    expect(t.arg(args, '--allowedTools')).toBe('mcp__tasuki,Read')
  })

  it('ends an agent refused three times with nobody to ask, saying so (D107)', async () => {
    const t = setup('refused', { permissions: 'auto' })
    const exit = await t.runner.start(t.spec()).exit
    expect(exit.signal).toBe('SIGTERM')
    expect(exit.stoppedFor).toContain('refused it 3 times with nobody to ask (Bash, Write, Bash)')
  })

  it('hands back what the CLI refused when it exits', async () => {
    const t = setup('denied')
    expect(await t.runner.start(t.spec()).exit).toEqual<RunExit>({
      code: 0,
      signal: null,
      denials: [{ tool: 'Bash', input: { command: 'git push --force' } }],
    })
  })

  it('writes a call allowed for good as Claude Code allows it: a command as typed, a tool whole', () => {
    const allow = plugin.forms?.runner?.allow
    expect(allow?.({ tool: 'Bash', input: { command: 'git push' } })).toEqual({
      key: 'allowedTools',
      entry: 'Bash(git push)',
    })
    expect(allow?.({ tool: 'WebFetch', input: { url: 'https://x' } })).toEqual({
      key: 'allowedTools',
      entry: 'WebFetch',
    })
  })

  it('hands claude the settings it is given, hooks and all', async () => {
    const settings = { hooks: { PreToolUse: [] }, permissions: { deny: ['Bash(rm:*)'] } }
    const t = setup('', { settings })
    await t.runner.start(t.spec()).exit
    expect(JSON.parse(t.arg(t.calls()[0]?.args ?? [], '--settings') ?? '')).toEqual(settings)
  })

  it('keeps only the sign-in it is told to use from what the Agents page holds', async () => {
    const t = setup('', {
      auth: 'oauth-token',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 't', ANTHROPIC_API_KEY: 'k' },
    })
    await t.runner.start(t.spec()).exit
    const env = t.calls()[0]?.env ?? {}
    expect(env['CLAUDE_CODE_OAUTH_TOKEN']).toBe('t')
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined()
  })

  it('loads the machine settings when inheritSettings is on', async () => {
    const t = setup('', { inheritSettings: true })
    await t.runner.start(t.spec()).exit
    const args = t.calls()[0]?.args ?? []
    expect(args).not.toContain('--strict-mcp-config')
    expect(args).not.toContain('--setting-sources')
    // The machine's setup goes with its login: under a token it stays off.
    const token = setup('', {
      inheritSettings: true,
      auth: 'oauth-token',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 't' },
    })
    await token.runner.start(token.spec()).exit
    expect(token.calls()[0]?.args).toContain('--strict-mcp-config')
    expect(() => setup('', { inheritSettings: 'true' })).toThrow(
      'options.inheritSettings must be true or false',
    )
  })

  it("lets the agent write in tasuki's clones and sign in to git with this machine's ssh-agent (D120)", async () => {
    process.env['SSH_AUTH_SOCK'] = '/tmp/agent.sock'
    try {
      const t = setup()
      await t.runner.start(t.spec({ repos: '/data/repos' })).exit
      const [call] = t.calls()
      expect(call?.args.join(' ')).toContain('--add-dir /data/repos')
      expect(call?.env).toMatchObject({
        TASUKI_REPOS: '/data/repos',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
      })
      await t.runner.start(t.spec()).exit
      expect(t.calls()[1]?.args).not.toContain('--add-dir')
    } finally {
      delete process.env['SSH_AUTH_SOCK']
    }
  })

  it("hands the agent its Run and options.env, never the engine's own secrets", async () => {
    process.env['JIRA_API_TOKEN'] = 'tracker-secret'
    try {
      const t = setup()
      await t.runner.start(t.spec()).exit
      const env = t.calls()[0]?.env ?? {}
      expect(env).toMatchObject({
        TASUKI_RUN_ID: 'run-1',
        TASUKI_TARGET: 'T-1',
        TASUKI_WORKSPACE: t.dir,
        FAKE_OUT: t.out,
      })
      expect(env['PATH']).toBe(process.env['PATH'])
      expect(env['JIRA_API_TOKEN']).toBeUndefined()
    } finally {
      delete process.env['JIRA_API_TOKEN']
    }
  })

  it('resumes the session it is given', async () => {
    const t = setup()
    await t.runner.start(t.spec({ resume: 'old-session' })).exit
    const args = t.calls()[0]?.args ?? []
    expect(t.arg(args, '--resume')).toBe('old-session')
    expect(args).not.toContain('--session-id')
    expect(t.sessions).toEqual(['old-session'])
  })

  it('starts a new session when the old one cannot be resumed', async () => {
    const t = setup('no-session')
    const exit = await t.runner.start(t.spec({ resume: 'gone' })).exit
    expect(exit.code).toBe(0)
    const [first, second] = t.calls()
    expect(t.arg(first?.args ?? [], '--resume')).toBe('gone')
    const fresh = t.arg(second?.args ?? [], '--session-id')
    expect(fresh).toBeDefined()
    expect(t.sessions).toEqual(['gone', fresh])
  })

  it('runs on the CLI default when it does not know the model, and says so in the log', async () => {
    const t = setup('bad-model', { model: 'hiku' })
    const spec = t.spec()
    const exit = await t.runner.start(spec).exit
    expect(exit.code).toBe(0)
    const [first, second] = t.calls()
    expect(t.arg(first?.args ?? [], '--model')).toBe('hiku')
    expect(second?.args).not.toContain('--model')
    expect(readFileSync(spec.logPath, 'utf8')).toContain(
      'model hiku was not accepted; running on the CLI default',
    )
    // Handed back for the Run's comment, so the person sees the name was wrong.
    expect(exit.notes?.[0]).toContain('"hiku" is not one the CLI knows')
  })

  it('keeps the model when the work only reads about a model the CLI turned down', async () => {
    const t = setup('quotes-bad-model', { model: 'haiku' })
    const exit = await t.runner.start(t.spec()).exit
    expect(exit.code).toBe(0)
    expect(t.calls()).toHaveLength(1)
    expect(exit.notes).toBeUndefined()
  })

  it('is not built on a plugin source it cannot fetch and never fetched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasuki-claude-'))
    const ctx = {
      clock: { now: () => new Date() },
      configDir: dir,
      dataDir: dir,
      statuses: createStatusMap({}),
    }
    await expect(
      Promise.resolve(plugin.runner?.(ctx, { plugins: [`file://${dir}/nowhere#main:skills/bar`] })),
    ).rejects.toThrow('could not be fetched')
  })

  it('is built at once on a plugin source fetched before, fetching it again behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasuki-claude-'))
    const remote = join(dir, 'remote')
    mkdirSync(join(remote, 'skills', 'bar'), { recursive: true })
    writeFileSync(join(remote, 'skills', 'bar', 'SKILL.md'), '---\nname: bar\n---\n')
    const git = (...args: string[]) => execFileSync('git', ['-C', remote, ...args])
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'v1')
    const ctx = {
      clock: { now: () => new Date() },
      configDir: dir,
      dataDir: dir,
      statuses: createStatusMap({}),
    }
    const raw = { plugins: [`file://${remote}#main:skills/bar`] }
    expect(await Promise.resolve(plugin.runner?.(ctx, raw))).toBeDefined()
    rmSync(remote, { recursive: true })
    const built = plugin.runner?.(ctx, raw)
    expect(built).not.toBeInstanceOf(Promise)
    await expect.poll(() => (built as RunnerPort).plugins?.()[0]?.error).toBeDefined()
    expect((built as RunnerPort).plugins?.()[0]?.commit).toBeDefined()
  })

  it('ends the whole process tree on terminate', async () => {
    const t = setup('hang')
    const handle = t.runner.start(t.spec())
    let child = 0
    for (let i = 0; i < 100 && child === 0; i++) {
      await sleep(50)
      child = Number(readFileSync(`${t.out}.child`, { encoding: 'utf8', flag: 'a+' }) || 0)
    }
    expect(alive(child)).toBe(true)
    handle.terminate('SIGTERM')
    expect(await handle.exit).toEqual<RunExit>({ code: null, signal: 'SIGTERM' })
    await sleep(100)
    expect(alive(child)).toBe(false)
  })

  it('exits with no code when the CLI is not there, which the engine records as not started', async () => {
    const t = setup()
    const runner = plugin.runner?.(
      {
        clock: { now: () => new Date() },
        configDir: '',
        dataDir: t.dir,
        statuses: createStatusMap({}),
      },
      { command: join(t.dir, 'missing') },
    ) as RunnerPort
    expect(await runner.start(t.spec()).exit).toEqual<RunExit>({ code: null, signal: null })
    expect(readFileSync(join(t.dir, 'run.log'), 'utf8')).toContain('could not start')
  })

  it('refuses options it cannot honour', () => {
    const make = (options: unknown) => () =>
      plugin.runner?.(
        {
          clock: { now: () => new Date() },
          configDir: '',
          dataDir: '',
          statuses: createStatusMap({}),
        },
        options,
      )
    expect(make({ auth: 'password' })).toThrow('options.auth must be inherit-login, api-key or')
    expect(make({ auth: 'api-key' })).toThrow('needs options.env.ANTHROPIC_API_KEY')
    expect(make({ auth: 'oauth-token', env: { CLAUDE_CODE_OAUTH_TOKEN: '' } })).toThrow(
      'needs options.env.CLAUDE_CODE_OAUTH_TOKEN',
    )
    expect(make({ auth: 'api-key', env: { ANTHROPIC_API_KEY: 'k' } })).not.toThrow()
    expect(make({ auth: 'oauth-token', env: { CLAUDE_CODE_OAUTH_TOKEN: 't' } })).not.toThrow()
    expect(make({ allowedTools: 'Read' })).toThrow('options.allowedTools must be a list')
    expect(make({ permissions: 'all' })).toThrow('options.permissions must be')
    expect(make({ settings: [] })).toThrow('options.settings must be an object')
    expect(make({ env: { A: 1 } })).toThrow('options.env must map names to strings')
    expect(make({ env: { 'GH TOKEN': 'x' } })).toThrow('GH TOKEN is not a variable name')
    expect(make({ plugins: ['/nowhere/sdd'] })).toThrow('/nowhere/sdd does not exist')
    expect(make({ plugins: ['~/nowhere-sdd'] })).toThrow(`${homedir()}/nowhere-sdd does not exist`)
    expect(make({ mcpServers: { tasuki: {} } })).toThrow('the name tasuki is taken')
    const gh = { github: { type: 'http', url: 'u', headers: { A: 'Bearer ${GH}' } } }
    expect(make({ mcpServers: gh })).toThrow('${GH} is not set: add GH under Environment')
    expect(make({ mcpServers: gh, env: { GH: 't' } })).not.toThrow()
    expect(make({ mcpServers: { x: { env: { A: '${NONE:-fallback}' } } } })).not.toThrow()
    expect(make({ appendSystemPrompt: 'a', appendSystemPromptFile: 'b.md' })).toThrow('not both')
    expect(make({ appendSystemPromptFile: '/nowhere.md' })).toThrow('/nowhere.md does not exist')
  })
})

describe('claude-cli doctor', () => {
  it('a CLI that does not run is the one error', async () => {
    const { runner } = setup('', { command: '/nonexistent/claude', allowedTools: [] })
    const findings = await runner.doctor?.()
    expect(findings).toHaveLength(1)
    expect(findings?.[0]?.level).toBe('error')
    expect(findings?.[0]?.message).toContain('/nonexistent/claude does not run')
    expect(findings?.[0]?.fix).toContain('install.sh')
  })

  it('warns on empty allowedTools, and starts nothing more when nothing is required', async () => {
    const { runner, calls } = setup('', { allowedTools: [] })
    expect(await runner.doctor?.()).toEqual([
      { level: 'warning', message: expect.stringContaining('allowedTools is empty') },
    ])
    expect(calls().map((c) => c.args)).toEqual([['--version']])
  })

  it('stops the start on a plugin that did not load, saying why when the CLI says', async () => {
    const { runner } = setup('init', {
      allowedTools: ['Read'],
      plugins: ['sdd', 'broken', 'empty'],
    })
    expect(await runner.doctor?.()).toEqual([
      { level: 'error', message: expect.stringMatching(/broken did not load: .*corrupt manifest/) },
      {
        level: 'error',
        message: expect.stringMatching(/empty did not load: no Claude Code plugin/),
      },
    ])
  })

  it('reads the init line for its MCP servers, then ends the CLI', async () => {
    const servers = {
      gitlab: { type: 'stdio', command: 'x' },
      jira: { type: 'http', url: 'https://jira.example/mcp' },
    }
    const { runner, calls } = setup('init', {
      allowedTools: ['Read'],
      mcpServers: servers,
      env: { CLAUDE_CONFIG_DIR: '/clean' },
    })
    // The sign-in has to land where this agent's CLI looks: its own config folder.
    expect(await runner.doctor?.()).toEqual([
      {
        level: 'error',
        message: expect.stringContaining('mcpServers: jira needs a sign-in'),
        fix: 'CLAUDE_CONFIG_DIR=/clean claude mcp add --transport http jira https://jira.example/mcp && CLAUDE_CONFIG_DIR=/clean claude mcp login jira',
      },
    ])
    // Each server as it stood, for the Agents page.
    expect(runner.connections?.()).toEqual({
      gitlab: { status: 'connected' },
      jira: {
        status: 'needs-auth',
        fix: 'CLAUDE_CONFIG_DIR=/clean claude mcp add --transport http jira https://jira.example/mcp && CLAUDE_CONFIG_DIR=/clean claude mcp login jira',
      },
    })
    const probe = calls()[1]?.args ?? []
    expect(probe).toContain('--strict-mcp-config')
    expect(JSON.parse(probe[probe.indexOf('--mcp-config') + 1] ?? '{}')).toEqual({
      mcpServers: servers,
    })
  })
})

describeRunnerContract('claude-cli', async () => ({
  runner: (behavior) => setup(behavior === 'succeed' ? '' : behavior).runner,
  missing: () =>
    plugin.runner?.(
      {
        clock: { now: () => new Date() },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({}),
      },
      { command: '/nowhere/claude' },
    ) as RunnerPort,
}))
