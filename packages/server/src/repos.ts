import {
  assertEditsInstance,
  InvalidInput,
  saveInstance,
  type Account,
  type Clock,
  type StorePort,
} from '@tasuki/core'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { Secrets } from './secrets'

// The repositories agents work in (D120). tasuki keeps a bare clone of each under
// <dataDir>/repos and fetches it before Runs; an agent adds a worktree from it inside its
// workspace. Branches, merges and pull requests stay the agent's (workspace-and-git.md).

export interface RepoSettings {
  // A repository's url, or an account's: one ending in /* stands for every repository under
  // it, cloned the first time an agent asks for one by <name>/<repository>.
  url: string
  // The name of the SSH key it signs in with. Without one, git signs in the way this machine
  // does: its ssh-agent, ~/.ssh, its credential helper.
  key?: string
}

// SSH keys are kept apart from the repositories: an account's key serves many of them, a
// deploy key one. A repository names the one it uses, since ssh offering every key in turn
// gets a deploy key of another repository accepted, and then refused the repository.
export interface ReposSettings {
  // Private keys by name, in the clear here and sealed in the store.
  keys: Record<string, string>
  repos: Record<string, RepoSettings>
}

// What the Repositories page shows of one; of a key, never more than its name.
export interface RepoView {
  name: string
  url: string
  key?: string
  path: string
  defaultBranch?: string
  fetchedAt?: string
  error?: string
}

// One as a Run's prompt lists it. An account has no path: its repositories are opened by name.
export interface RepoEntry {
  name: string
  url: string
  path?: string
  defaultBranch?: string
}

// How git reaches a url with a key on the Repositories page: the entry's own url, and the ssh
// command that offers that key alone.
export interface GitAccess {
  url: string
  sshCommand: string
}

export interface LiveRepos {
  // Where the clones are, which agents may write in for their worktrees.
  readonly dir: string
  view(): { version?: number; keys: string[]; repos: RepoView[] }
  list(): RepoEntry[]
  // A repository an agent asks for: one on the page by its name, or one under an account as
  // <account>/<repository>. Cloned the first time, fetched when older than maxAgeMs. Throws
  // with git's own words when it cannot.
  open(name: string, maxAgeMs: number): Promise<RepoEntry & { path: string }>
  // A url some other part of tasuki fetches, e.g. a plugin: the key of the entry it falls
  // under. Undefined when none with a key covers it, and git signs in as this machine does.
  access(url: string): GitAccess | undefined
  // Saves, then fetches every repository before answering, so the page shows at once
  // whether each one is reachable.
  save(actor: Account, expected: number | undefined, raw: unknown): Promise<number>
  // Fetches the ones not fetched for maxAgeMs; 0 fetches all. A fetch that fails is kept on
  // the repository for the page; a Run still starts on what was fetched before.
  sync(maxAgeMs?: number): Promise<void>
  // Takes the worktrees under these folders off every clone, with their local branches, before
  // the folders go: an item finished or deleted (D120). Then removes a clone taken off the page
  // once no worktree is left on it. Branches on the remote stay.
  release(dirs: readonly string[]): Promise<void>
}

// The name an item and a prompt use for it, also its folder: never changes once made.
const NAME = /^[a-z0-9][a-z0-9._-]*$/
// A repository under an account, as its host names it.
const REPO = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

const isAccount = (url: string): boolean => /\/\*(\.git)?$/.test(url)

// host/path of a git url in any of its forms, so an https url of a plugin and the ssh one of an
// account on the page are seen as the same place.
function where(url: string): string {
  const scp = /^[^@/:]+@([^:/]+):(.+)$/.exec(url)
  const full = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url)
  const [host, path] =
    scp !== null ? [scp[1], scp[2]] : full !== null ? [full[1], full[2]] : ['', url]
  return `${host}/${path}`.replace(/\/+$/, '').replace(/\.git$/, '')
}

const sshCommandFor = (keyFile: string): string =>
  `ssh -i '${keyFile}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`

// The entry with a key a url falls under, from the settings alone: `tasuki doctor` uses it on
// the key files the engine wrote.
export function gitAccessOf(
  settings: ReposSettings,
  dataDir: string,
  url: string,
): GitAccess | undefined {
  const at = where(url)
  // Hosts take a name in any case; the repository keeps the one it was given.
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
  for (const repo of Object.values(settings.repos)) {
    if (repo.key === undefined) continue
    const sshCommand = sshCommandFor(join(dataDir, 'repos', 'keys', repo.key))
    if (!isAccount(repo.url)) {
      if (same(where(repo.url), at)) return { url: repo.url, sshCommand }
      continue
    }
    const under = `${where(repo.url.replace(/\/\*(\.git)?$/, ''))}/`
    const rest = same(at.slice(0, under.length), under) ? at.slice(under.length) : ''
    if (REPO.test(rest)) return { url: repo.url.replace('*', rest), sshCommand }
  }
  return undefined
}
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

// The first clone of a large repository takes a while; past this it is taken for stuck.
const GIT_TIMEOUT_MS = 10 * 60 * 1000

function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // Never a prompt for a password: a repository this machine cannot read fails instead.
    const proc = spawn('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    proc.stdout.on('data', (d: Buffer) => (out += d.toString()))
    proc.stderr.on('data', (d: Buffer) => (err += d.toString()))
    const timer = setTimeout(() => proc.kill('SIGKILL'), GIT_TIMEOUT_MS)
    proc.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else {
        // git's own words are on its fatal or error line; the lines after only give advice,
        // e.g. "Please make sure you have the correct access rights".
        const lines = err.trim().split('\n')
        const said = lines.find((l) => /^(fatal|error): /.test(l))?.replace(/^\w+: /, '')
        reject(new Error(said ?? (lines.at(-1) || `git ${args[2] ?? ''} failed`)))
      }
    })
  })
}

// The repositories as last saved, their keys opened.
export async function readRepoSettings(
  store: StorePort,
  secrets: Secrets,
): Promise<{ settings: ReposSettings; version?: number }> {
  const latest = await store.latestSettings('repos')
  if (latest === undefined) return { settings: { keys: {}, repos: {} } }
  const saved = latest.value as ReposSettings
  return {
    settings: {
      keys: Object.fromEntries(
        Object.entries(saved.keys).map(([name, key]) => [name, secrets.open(key)]),
      ),
      repos: saved.repos,
    },
    version: latest.version,
  }
}

const named = (what: string, name: string): void => {
  if (!NAME.test(name))
    throw new InvalidInput(
      `${what} name ${name}: lowercase letters, digits, dots, dashes and _, starting with a letter or digit`,
    )
}

// The page takes a key in a password box, which loses its line breaks on paste (dropped, or
// turned into spaces). ssh needs them, so the body is laid out again 64 characters a line.
function armored(pasted: string): string {
  const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(pasted)
  if (m === null) return pasted
  const body = (m[2] ?? '').replace(/\s/g, '').match(/.{1,64}/g) ?? []
  return [`-----BEGIN ${m[1]}-----`, ...body, `-----END ${m[1]}-----`].join('\n')
}

// What the page sends: each key's name with the key only when one is pasted (left out, the
// one saved stays), and each repository with its url and the name of its key, if any.
function parse(raw: unknown, before: ReposSettings): ReposSettings {
  if (!isObject(raw) || !isObject(raw['keys'] ?? {}) || !isObject(raw['repos'] ?? {}))
    throw new InvalidInput('repositories must be { keys, repos }, each mapping names')
  const keys: Record<string, string> = {}
  for (const [name, entry] of Object.entries((raw['keys'] ?? {}) as Record<string, unknown>)) {
    named('key', name)
    const pasted = isObject(entry) && typeof entry['key'] === 'string' ? entry['key'].trim() : ''
    const key = pasted === '' ? before.keys[name] : armored(pasted)
    if (key === undefined) throw new InvalidInput(`key ${name}: paste the private key`)
    if (/^ssh-|^ecdsa-/.test(key))
      throw new InvalidInput(`key ${name}: paste the private key, not the .pub one`)
    if (!/PRIVATE KEY-----/.test(key))
      throw new InvalidInput(
        `key ${name}: paste the whole private key, from -----BEGIN … PRIVATE KEY----- to its END line`,
      )
    keys[name] = key
  }
  const repos: Record<string, RepoSettings> = {}
  for (const [name, repo] of Object.entries((raw['repos'] ?? {}) as Record<string, unknown>)) {
    named('repository', name)
    if (!isObject(repo)) throw new InvalidInput(`repository ${name} must be an object`)
    const url = typeof repo['url'] === 'string' ? repo['url'].trim() : ''
    if (url === '' || /\s/.test(url))
      throw new InvalidInput(`repository ${name}: url must be the address git clones it from`)
    if (url.includes('*') && !(isAccount(url) && url.indexOf('*') === url.lastIndexOf('*')))
      throw new InvalidInput(
        `repository ${name}: * only stands for a whole account, at the end, e.g. git@github.com:owner/*`,
      )
    const key = repo['key'] ?? undefined
    if (key === undefined || key === null || key === '') {
      repos[name] = { url }
      continue
    }
    if (typeof key !== 'string' || keys[key] === undefined)
      throw new InvalidInput(`repository ${name}: there is no key ${String(key)}`)
    // A key is for ssh: over https git would never use it, and the push would fail later.
    if (/^https?:\/\//.test(url))
      throw new InvalidInput(
        `repository ${name}: an SSH key needs an ssh url, e.g. git@github.com:owner/repo.git`,
      )
    repos[name] = { url, key }
  }
  return { keys, repos }
}

export function createLiveRepos(
  deps: { store: StorePort; secrets: Secrets; clock: Clock; dataDir: string },
  initial: { settings: ReposSettings; version?: number },
): LiveRepos {
  const { store, secrets, clock } = deps
  const dir = join(deps.dataDir, 'repos')
  let settings = initial.settings
  let version = initial.version
  // By name: a repository on the page, or <account>/<repository> for one opened under an account.
  const state = new Map<string, { fetchedAt?: Date; error?: string; defaultBranch?: string }>()
  // One fetch at a time for each repository: two at once trip over git's lock files.
  const busy = new Map<string, Promise<void>>()

  // <account>/<repository> is a folder of the account's clones.
  const pathOf = (name: string): string => join(dir, `${name}.git`)
  const keysDir = join(dir, 'keys')

  // ssh reads a key from a file: each one saved is written out, readable by this user alone,
  // and one taken off is deleted.
  function writeKeys(): void {
    mkdirSync(keysDir, { recursive: true, mode: 0o700 })
    for (const [name, key] of Object.entries(settings.keys))
      writeFileSync(join(keysDir, name), `${key}\n`, { mode: 0o600 })
    for (const file of readdirSync(keysDir))
      if (settings.keys[file] === undefined) rmSync(join(keysDir, file), { force: true })
  }
  writeKeys()

  async function fetchOne(name: string, repo: RepoSettings): Promise<void> {
    const path = pathOf(name)
    mkdirSync(dirname(path), { recursive: true })
    if (!existsSync(path)) {
      await git(['init', '--bare', '-q', path])
      await git(['-C', path, 'remote', 'add', 'origin', repo.url])
      // Branches land as origin/*, so a worktree starts from what the remote has now.
      await git([
        '-C',
        path,
        'config',
        'remote.origin.fetch',
        '+refs/heads/*:refs/remotes/origin/*',
      ])
    } else await git(['-C', path, 'remote', 'set-url', 'origin', repo.url])
    if (repo.key === undefined)
      await git(['-C', path, 'config', '--unset-all', 'core.sshCommand']).catch(() => {})
    else {
      // In the clone's own config, so every worktree of it pushes with this key and nothing
      // else; a host seen the first time is trusted from then on.
      await git(['-C', path, 'config', 'core.sshCommand', sshCommandFor(join(keysDir, repo.key))])
    }
    await git(['-C', path, 'fetch', '-q', '--prune', 'origin'])
    await git(['-C', path, 'remote', 'set-head', 'origin', '--auto']).catch(() => {})
    const head = await git(['-C', path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      .then((ref) => ref.replace(/^origin\//, ''))
      .catch(() => undefined)
    state.set(name, {
      fetchedAt: clock.now(),
      ...(head === undefined ? {} : { defaultBranch: head }),
    })
  }

  function fetchQueued(name: string, repo: RepoSettings): Promise<void> {
    const run = (busy.get(name) ?? Promise.resolve())
      .then(() => fetchOne(name, repo))
      .catch((e: unknown) => {
        const before = state.get(name)
        state.set(name, {
          ...before,
          fetchedAt: before?.fetchedAt ?? clock.now(),
          error: e instanceof Error ? e.message : String(e),
        })
      })
    busy.set(name, run)
    return run
  }

  const live: LiveRepos = {
    dir,
    view() {
      return {
        ...(version === undefined ? {} : { version }),
        keys: Object.keys(settings.keys),
        // An account's repositories are cloned when asked for: nothing to show until then.
        repos: Object.entries(settings.repos).map(([name, repo]) => {
          const s = isAccount(repo.url) ? undefined : state.get(name)
          return {
            name,
            url: repo.url,
            ...(repo.key === undefined ? {} : { key: repo.key }),
            path: isAccount(repo.url) ? join(dir, name) : pathOf(name),
            ...(s?.defaultBranch === undefined ? {} : { defaultBranch: s.defaultBranch }),
            ...(s?.fetchedAt === undefined ? {} : { fetchedAt: s.fetchedAt.toISOString() }),
            ...(s?.error === undefined ? {} : { error: s.error }),
          }
        }),
      }
    },
    list() {
      return Object.entries(settings.repos).map(([name, repo]) => {
        if (isAccount(repo.url)) return { name, url: repo.url }
        const branch = state.get(name)?.defaultBranch
        return {
          name,
          url: repo.url,
          path: pathOf(name),
          ...(branch === undefined ? {} : { defaultBranch: branch }),
        }
      })
    },
    async open(name, maxAgeMs) {
      const [entry = '', under, ...more] = name.split('/')
      const repo = settings.repos[entry]
      if (repo === undefined || isAccount(repo.url) !== (under !== undefined) || more.length > 0)
        throw new Error(
          `${name} is not on the Repositories page: name one listed there, or <account>/<repository> for an account`,
        )
      if (under !== undefined && !REPO.test(under))
        throw new Error(`${under} is not a repository name`)
      const url = under === undefined ? repo.url : repo.url.replace('*', under)
      const at = state.get(name)?.fetchedAt
      if (at === undefined || clock.now().getTime() - at.getTime() >= maxAgeMs)
        await fetchQueued(name, { ...repo, url })
      const s = state.get(name)
      // A fetch that failed on a clone fetched before still leaves that to work on.
      const fetched =
        s?.error === undefined ||
        (await git(['-C', pathOf(name), 'for-each-ref', '--count=1', 'refs/remotes/origin']).catch(
          () => '',
        )) !== ''
      if (!fetched) throw new Error(`git could not clone ${url}: ${s?.error ?? ''}`)
      return {
        name,
        url,
        path: pathOf(name),
        ...(s?.defaultBranch === undefined ? {} : { defaultBranch: s.defaultBranch }),
      }
    },
    access: (url) => gitAccessOf(settings, deps.dataDir, url),
    async save(actor, expected, raw) {
      assertEditsInstance(actor)
      const next = parse(raw, settings)
      const sealed: ReposSettings = {
        keys: Object.fromEntries(
          Object.entries(next.keys).map(([name, key]) => [name, secrets.seal(key)]),
        ),
        repos: next.repos,
      }
      const saved = await saveInstance(store, 'repos', actor, expected, sealed)
      settings = next
      version = saved.version
      writeKeys()
      // A changed url or key is a different fetch: what failed before may work now. A
      // repository taken off loses its clone once no worktree is on it (release).
      state.clear()
      await live.release([])
      await live.sync(0)
      return saved.version
    },
    async release(dirs) {
      if (!existsSync(dir)) return
      // git lists a worktree by its real path: /var is /private/var on macOS.
      const under = dirs.flatMap((d) => [d, existsSync(d) ? realpathSync(d) : d])
      const inside = (path: string): boolean =>
        under.some((d) => path === d || path.startsWith(d + sep))
      // A clone is kept while its entry is on the page as what made it: a repository for
      // <name>.git, an account for <name>/*.git.
      const clones = readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
        if (!f.isDirectory() || f.name === 'keys') return []
        if (f.name.endsWith('.git')) {
          const repo = settings.repos[f.name.slice(0, -'.git'.length)]
          return [{ path: join(dir, f.name), kept: repo !== undefined && !isAccount(repo.url) }]
        }
        const repo = settings.repos[f.name]
        const kept = repo !== undefined && isAccount(repo.url)
        return readdirSync(join(dir, f.name))
          .filter((g) => g.endsWith('.git'))
          .map((g) => ({ path: join(dir, f.name, g), kept }))
      })
      for (const { path, kept } of clones) {
        const worktrees = async (): Promise<{ path: string; branch?: string }[]> =>
          (await git(['-C', path, 'worktree', 'list', '--porcelain']).catch(() => ''))
            .split('\n\n')
            .flatMap((block) => {
              const at = /^worktree (.+)$/m.exec(block)?.[1]
              const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
              // The first is the clone itself, which is bare.
              return at === undefined || /^bare$/m.test(block)
                ? []
                : [{ path: at, ...(branch === undefined ? {} : { branch }) }]
            })
        for (const w of (await worktrees()).filter((w) => inside(w.path))) {
          await git(['-C', path, 'worktree', 'remove', '--force', w.path]).catch(() => {})
          if (w.branch !== undefined)
            await git(['-C', path, 'branch', '-D', w.branch]).catch(() => {})
        }
        await git(['-C', path, 'worktree', 'prune']).catch(() => {})
        if (!kept && (await worktrees()).length === 0) {
          rmSync(path, { recursive: true, force: true })
          // The account's folder goes with its last clone.
          if (readdirSync(dirname(path)).length === 0 && dirname(path) !== dir)
            rmSync(dirname(path), { recursive: true, force: true })
        }
      }
    },
    async sync(maxAgeMs = 0) {
      const now = clock.now().getTime()
      // An account's repositories are fetched when an agent opens one.
      await Promise.all(
        Object.entries(settings.repos)
          .filter(([, repo]) => !isAccount(repo.url))
          .filter(([name]) => {
            const at = state.get(name)?.fetchedAt
            return maxAgeMs === 0 || at === undefined || now - at.getTime() >= maxAgeMs
          })
          .map(([name, repo]) => fetchQueued(name, repo)),
      )
    },
  }
  return live
}
