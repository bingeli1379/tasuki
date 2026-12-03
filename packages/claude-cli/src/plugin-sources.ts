import type { AgentSkill, Clock, FetchedPlugin, PluginContext, RowChoice } from '@tasuki/core'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, posix, resolve } from 'node:path'

// Where the agent's plugins come from (D118): a folder on this machine, or a folder of a git
// repository that tasuki fetches into its data folder. Either may be a plugin, or a single
// skill (a folder with SKILL.md), which goes into one plugin named skills.

export interface GitSource {
  url: string
  // A branch or tag, fetched again on each check; a full commit, fetched once. None: HEAD.
  ref?: string
  // The folder in the repository; '' for the whole of it.
  path: string
}

const tidy = (path: string | undefined): string => (path ?? '').replace(/^\/+|\/+$/g, '')

// A GitHub or GitLab page of a repository or one of its folders, or any git URL with an
// optional #ref:folder. Undefined: a folder on this machine.
export function gitSource(line: string): GitSource | undefined {
  const at = (url: string, ref: string | undefined, path: string | undefined): GitSource => ({
    url,
    ...(ref === undefined || ref === '' ? {} : { ref }),
    path: tidy(path),
  })
  const github =
    /^https:\/\/github\.com\/([^/]+)\/([^/#]+?)(?:\.git)?(?:\/tree\/([^/]+)(\/.*)?)?\/?$/.exec(line)
  if (github !== null)
    return at(`https://github.com/${github[1]}/${github[2]}.git`, github[3], github[4])
  const gitlab = /^(https:\/\/[^/]+\/.+?)\/-\/tree\/([^/]+)(\/.*)?$/.exec(line)
  if (gitlab !== null) return at(`${gitlab[1]}.git`, gitlab[2], gitlab[3])
  if (!/^(https?|ssh|git|file):\/\//.test(line) && !/^[\w.-]+@[\w.-]+:/.test(line)) return undefined
  const [url = '', fragment = ''] = line.split('#', 2)
  const [ref, path] = fragment.split(':', 2)
  return at(url, ref, path)
}

const pinned = (source: GitSource): boolean => /^[0-9a-f]{40}$/.test(source.ref ?? '')

// A fetched version stays this long after a newer one, for a Run that started on it.
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
// A branch is looked at again at most this often, when a Run starts.
const STALE_MS = 60 * 60 * 1000

const MARKET = posix.join('.claude-plugin', 'marketplace.json')
const MANIFEST = posix.join('.claude-plugin', 'plugin.json')
const IS_MARKET = 'is a marketplace, not a plugin: pick its plugins under it on the Agents page'

type Access = PluginContext['gitAccess']

// A fetch from a url the Repositories page has a key for goes out with that key (D120).
const git = (args: string[], sshCommand?: string): Promise<string> =>
  new Promise((resolveGit, reject) => {
    const proc = spawn('git', args, {
      // Never a prompt for a password: a source the machine cannot read fails instead.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        ...(sshCommand === undefined ? {} : { GIT_SSH_COMMAND: sshCommand }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    proc.stdout.on('data', (d: Buffer) => (out += d.toString()))
    proc.stderr.on('data', (d: Buffer) => (err += d.toString()))
    const timer = setTimeout(() => proc.kill('SIGKILL'), 120_000)
    proc.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolveGit(out.trim())
      else {
        // git's own words are on its fatal or error line; the lines after only give advice,
        // e.g. "Please make sure you have the correct access rights".
        const lines = err.trim().split('\n')
        const said = lines.find((l) => /^(fatal|error): /.test(l))?.replace(/^\w+: /, '')
        reject(new Error(said ?? (lines.at(-1) || `git ${args[2] ?? ''} failed`)))
      }
    })
  })

const isSkill = (dir: string): boolean =>
  existsSync(join(dir, 'SKILL.md')) && !existsSync(join(dir, '.claude-plugin', 'plugin.json'))

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)

// Two agents on one source share its folder; a fetch waits for the one already going.
const busy = new Map<string, Promise<unknown>>()
// A repository being fetched: every folder taken from it waits on that one fetch.
const fetching = new Map<string, Promise<string>>()

interface Entry {
  source: string
  // The skill's name, when it is one: the folder's own name, not the commit's.
  name: string
  git?: GitSource
  home?: string
  dir?: string
  commit?: string
  checkedAt?: Date
  error?: string
}

export interface PluginSet {
  readonly git: boolean
  // The folders to hand the CLI, each a plugin, single skills wrapped in one.
  dirs(): string[]
  // What each folder handed over came from, for a message about it.
  sourceOf(dir: string): string
  // The skills the wrapping plugin has to show, as skills:<name>.
  skills(): string[]
  fetched(): FetchedPlugin[]
  // The one source given, or all of them.
  update(source?: string): Promise<FetchedPlugin[]>
  // A Run starting: a branch not looked at for an hour is fetched again behind it, for the
  // Runs after; this one runs on what is there.
  refreshIfStale(): void
}

export function createPluginSet(
  lines: string[],
  ctx: { configDir: string; dataDir: string; clock: Clock; gitAccess?: Access },
): PluginSet {
  const root = join(ctx.dataDir, 'plugins')
  const entries: Entry[] = lines.map((source) => {
    const fromGit = gitSource(source)
    if (fromGit === undefined) {
      const dir = resolve(
        ctx.configDir,
        source === '~' || source.startsWith('~/') ? homedir() + source.slice(1) : source,
      )
      if (!existsSync(dir)) throw new Error(`options.plugins: ${dir} does not exist`)
      if (existsSync(join(dir, MARKET)) && !existsSync(join(dir, MANIFEST)))
        throw new Error(`options.plugins: ${source} ${IS_MARKET}`)
      return { source, name: basename(dir), dir }
    }
    const home = join(root, hash(`${fromGit.url}#${fromGit.ref ?? ''}:${fromGit.path}`))
    const name = basename(fromGit.path || fromGit.url.replace(/\.git$/, ''))
    // What an earlier fetch left, in use until the next one.
    const current = join(home, 'current')
    const commit = existsSync(current) ? readFileSync(current, 'utf8').trim() : undefined
    return commit !== undefined && existsSync(join(home, commit))
      ? { source, name, git: fromGit, home, commit, dir: join(home, commit) }
      : { source, name, git: fromGit, home }
  })

  // Folders of one repository and ref share one clone and one fetch.
  const repoOf = (source: GitSource): string =>
    join(root, 'git', hash(`${source.url}#${source.ref ?? ''}`))

  function fetchRepo(source: GitSource): Promise<string> {
    const repo = repoOf(source)
    const going = fetching.get(repo)
    if (going !== undefined) return going
    const run = (async () => {
      if (!existsSync(repo)) {
        mkdirSync(repo, { recursive: true })
        await git(['init', '--bare', '-q', repo])
      }
      const access = ctx.gitAccess?.(source.url)
      await git(
        [
          '--git-dir',
          repo,
          'fetch',
          '-q',
          '--depth',
          '1',
          access?.url ?? source.url,
          source.ref ?? 'HEAD',
        ],
        access?.sshCommand,
      )
      return git(['--git-dir', repo, 'rev-parse', 'FETCH_HEAD'])
    })().finally(() => fetching.delete(repo))
    fetching.set(repo, run)
    return run
  }

  async function fetchOne(entry: Entry & { git: GitSource; home: string }): Promise<void> {
    const { git: source, home } = entry
    if (pinned(source) && entry.commit === source.ref) return
    const repo = repoOf(source)
    const commit = await fetchRepo(source)
    const dir = join(home, commit)
    if (!existsSync(dir)) {
      const tmp = `${dir}.tmp`
      rmSync(tmp, { recursive: true, force: true })
      mkdirSync(tmp, { recursive: true })
      const tar = join(tmp, 'tree.tar')
      await git([
        '--git-dir',
        repo,
        'archive',
        '--format=tar',
        '-o',
        tar,
        commit,
        ...(source.path === '' ? [] : ['--', source.path]),
      ]).catch((e: unknown) => {
        throw source.path !== '' && /did not match any files/.test(String(e))
          ? new Error(`the repository has no folder ${source.path}`)
          : e
      })
      await new Promise<void>((done, fail) =>
        spawn('tar', ['-xf', tar, '-C', tmp], { stdio: 'ignore' }).on('close', (code) =>
          code === 0 ? done() : fail(new Error('could not unpack the fetched tree')),
        ),
      )
      rmSync(tar)
      const from = source.path === '' ? tmp : join(tmp, source.path)
      if (!existsSync(from)) throw new Error(`${source.path} is not in the repository`)
      if (existsSync(join(from, MARKET)) && !existsSync(join(from, MANIFEST)))
        throw new Error(`it ${IS_MARKET}`)
      renameSync(from, dir)
      rmSync(tmp, { recursive: true, force: true })
    }
    writeFileSync(join(home, 'current'), commit)
    entry.commit = commit
    entry.dir = dir
    for (const old of readdirSync(home))
      if (
        /^[0-9a-f]{40}$/.test(old) &&
        old !== commit &&
        ctx.clock.now().getTime() - statSync(join(home, old)).mtimeMs > KEEP_MS
      )
        rmSync(join(home, old), { recursive: true, force: true })
  }

  // Being looked at now, so a Run starting meanwhile does not queue another look behind it.
  const checking = new Set<Entry>()

  async function check(entry: Entry & { git: GitSource; home: string }): Promise<void> {
    checking.add(entry)
    const before = busy.get(entry.home)
    const run = (before ?? Promise.resolve())
      .catch(() => {})
      .then(() => fetchOne(entry))
      .then(
        () => delete entry.error,
        (e: unknown) => (entry.error = e instanceof Error ? e.message : String(e)),
      )
      .finally(() => {
        entry.checkedAt = ctx.clock.now()
        checking.delete(entry)
      })
    busy.set(entry.home, run)
    await run
  }

  const fetchedOnes = (): (Entry & { git: GitSource; home: string })[] =>
    entries.filter((e): e is Entry & { git: GitSource; home: string } => e.git !== undefined)

  const set: PluginSet = {
    git: fetchedOnes().length > 0,
    dirs() {
      const ready = entries.filter((e) => e.dir !== undefined)
      const skills = ready.filter((e) => isSkill(e.dir as string))
      const plugins = ready.filter((e) => !skills.includes(e)).map((e) => e.dir as string)
      if (skills.length === 0) return plugins
      const wrapper = join(root, 'skills', hash(skills.map((e) => `${e.name}=${e.dir}`).join('\n')))
      if (!existsSync(wrapper)) {
        mkdirSync(join(wrapper, '.claude-plugin'), { recursive: true })
        writeFileSync(
          join(wrapper, '.claude-plugin', 'plugin.json'),
          JSON.stringify({ name: 'skills' }),
        )
        mkdirSync(join(wrapper, 'skills'))
        for (const e of skills) symlinkSync(e.dir as string, join(wrapper, 'skills', e.name))
      }
      return [...plugins, wrapper]
    },
    sourceOf(dir) {
      return entries.find((e) => e.dir === dir)?.source ?? 'the single skills'
    },
    skills() {
      return entries
        .filter((e) => e.dir !== undefined && isSkill(e.dir))
        .map((e) => `skills:${e.name}`)
    },
    fetched() {
      return fetchedOnes().map((e) => ({
        source: e.source,
        ...(e.commit === undefined ? {} : { commit: e.commit }),
        ...(e.checkedAt === undefined ? {} : { checkedAt: e.checkedAt.toISOString() }),
        ...(e.error === undefined ? {} : { error: e.error }),
      }))
    },
    async update(source) {
      await Promise.all(
        fetchedOnes()
          .filter((e) => source === undefined || e.source === source)
          .map(check),
      )
      return set.fetched()
    },
    refreshIfStale() {
      const now = ctx.clock.now().getTime()
      for (const e of fetchedOnes())
        if (!pinned(e.git) && !checking.has(e) && now - (e.checkedAt?.getTime() ?? 0) > STALE_MS)
          void check(e)
    },
  }
  const names = entries.map((e) => e.name)
  const twice = entries.find(
    (e, i) => e.dir !== undefined && isSkill(e.dir) && names.indexOf(e.name) !== i,
  )
  if (twice !== undefined) throw new Error(`options.plugins: two skills are named ${twice.name}`)
  return set
}

// A line for a folder of a git repository: a GitHub page where one can be written, any other
// URL with #ref:folder. No ref: the default branch.
function gitLine(url: string, ref: string | undefined, path: string): string {
  const folder = tidy(posix.normalize(path === '' ? '.' : path).replace(/^\.$/, ''))
  const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
  if (github !== null && ref !== undefined && !ref.includes('/'))
    return `https://github.com/${github[1]}/${github[2]}/tree/${ref}${folder === '' ? '' : `/${folder}`}`
  return ref === undefined && folder === '' ? url : `${url}#${ref ?? ''}:${folder}`
}

interface Marketplace {
  metadata?: { pluginRoot?: string }
  plugins?: { name?: unknown; description?: unknown; source?: unknown }[]
}

// The plugins a marketplace lists (Claude Code's .claude-plugin/marketplace.json), each as a
// line of options.plugins. at: the line for a folder of the marketplace's own.
function listed(market: Marketplace, at: (folder: string) => string): RowChoice[] {
  return (market.plugins ?? []).flatMap((p): RowChoice[] => {
    if (typeof p.name !== 'string') return []
    const named = {
      label: p.name,
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
    }
    const source = p.source
    if (typeof source === 'string') {
      const folder = /^\.\.?\//.test(source)
        ? source
        : posix.join(market.metadata?.pluginRoot ?? '', source)
      return [{ ...named, value: at(folder) }]
    }
    const s = (source ?? {}) as {
      source?: unknown
      repo?: unknown
      url?: unknown
      ref?: unknown
      path?: unknown
    }
    const ref = typeof s.ref === 'string' && s.ref !== '' ? s.ref : undefined
    const path = typeof s.path === 'string' ? s.path : ''
    if (s.source === 'github' && typeof s.repo === 'string')
      return [{ ...named, value: gitLine(`https://github.com/${s.repo}.git`, ref, path) }]
    if ((s.source === 'url' || s.source === 'git-subdir') && typeof s.url === 'string')
      return [{ ...named, value: gitLine(s.url, ref, path) }]
    return [
      {
        ...named,
        value: '',
        unavailable: `comes from ${typeof s.source === 'string' ? s.source : 'a source'}, which tasuki cannot fetch`,
      },
    ]
  })
}

// What a line of options.plugins opens into when it names a marketplace rather than a plugin
// or a skill: its plugins, each a line of their own. Undefined: not a marketplace.
export async function marketplaceOf(
  line: string,
  ctx: { configDir: string; dataDir: string; gitAccess?: Access },
): Promise<RowChoice[] | undefined> {
  const source = gitSource(line)
  if (source === undefined) {
    const dir = resolve(
      ctx.configDir,
      line === '~' || line.startsWith('~/') ? homedir() + line.slice(1) : line,
    )
    if (!existsSync(join(dir, MARKET)) || existsSync(join(dir, MANIFEST))) return undefined
    return listed(JSON.parse(readFileSync(join(dir, MARKET), 'utf8')) as Marketplace, (folder) =>
      posix.join(line, folder),
    )
  }
  const access = ctx.gitAccess?.(source.url)
  const url = access?.url ?? source.url
  // A branch to name in each line, so each follows it as its own plugin would.
  const ref =
    source.ref ??
    /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(
      await git(['ls-remote', '--symref', url, 'HEAD'], access?.sshCommand),
    )?.[1]
  const repo = join(ctx.dataDir, 'plugins', 'marketplaces', hash(source.url), 'repo.git')
  if (!existsSync(repo)) {
    mkdirSync(repo, { recursive: true })
    await git(['init', '--bare', '-q', repo])
  }
  await git(
    ['--git-dir', repo, 'fetch', '-q', '--depth', '1', url, ref ?? 'HEAD'],
    access?.sshCommand,
  )
  const at = (file: string): string =>
    `FETCH_HEAD:${source.path === '' ? file : posix.join(source.path, file)}`
  const read = (file: string): Promise<string | undefined> =>
    git(['--git-dir', repo, 'show', at(file)]).catch(() => undefined)
  const market = await read(MARKET)
  if (market === undefined || (await read(MANIFEST)) !== undefined) return undefined
  return listed(JSON.parse(market) as Marketplace, (folder) =>
    gitLine(source.url, ref, posix.join(source.path, folder)),
  )
}

// The skills an agent on these plugin folders can call on its own, as plugin:skill (D126).
// One marked disable-model-invocation is left out: only a prompt that starts with it runs it,
// and a Run's prompt starts with the engine's contract.
export function callableSkills(dirs: readonly string[]): AgentSkill[] {
  const found: AgentSkill[] = []
  for (const dir of dirs) {
    const plugin = readJson(join(dir, '.claude-plugin', 'plugin.json'))?.['name']
    const skillsDir = join(dir, 'skills')
    if (typeof plugin !== 'string' || !existsSync(skillsDir)) continue
    for (const folder of readdirSync(skillsDir).sort()) {
      const file = join(skillsDir, folder, 'SKILL.md')
      if (!existsSync(file)) continue
      const head = frontMatter(readFileSync(file, 'utf8'))
      if (head['disable-model-invocation'] === 'true' || head['description'] === undefined) continue
      found.push({ name: `${plugin}:${head['name'] ?? folder}`, description: head['description'] })
    }
  }
  return found
}

const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

// The flat keys of a SKILL.md's YAML header, enough for name, description and flags: a value
// folded over more lines (>, |) is joined into one.
function frontMatter(text: string): Record<string, string> {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  const out: Record<string, string> = {}
  let key: string | undefined
  for (const line of block?.split(/\r?\n/) ?? []) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (pair?.[1] !== undefined) {
      key = pair[1]
      const value = (pair[2] ?? '').trim()
      out[key] = /^[>|][-+]?$/.test(value) ? '' : value.replace(/^(["'])(.*)\1$/, '$2')
    } else if (key !== undefined && /^\s+\S/.test(line))
      out[key] = `${out[key] ?? ''} ${line.trim()}`.trim()
  }
  return out
}
