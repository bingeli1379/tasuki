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
import { join, sep } from 'node:path'
import type { Secrets } from './secrets'

// The repositories agents work in (D120). tasuki keeps a bare clone of each under
// <dataDir>/repos and fetches it before Runs; an agent adds a worktree from it inside its
// workspace. Branches, merges and pull requests stay the agent's (workspace-and-git.md).

export interface RepoSettings {
  url: string
  // A deploy key, in the clear here and sealed in the store. Without one, git signs in the
  // way this machine does: its ssh-agent, ~/.ssh, its credential helper.
  key?: string
}

export type ReposSettings = Record<string, RepoSettings>

// What the Repositories page shows of one: never the key, only whether there is one.
export interface RepoView {
  name: string
  url: string
  auth: 'machine' | 'key'
  path: string
  defaultBranch?: string
  fetchedAt?: string
  error?: string
}

// One as a Run's prompt lists it.
export interface RepoEntry {
  name: string
  url: string
  path: string
  defaultBranch?: string
}

export interface LiveRepos {
  // Where the clones are, which agents may write in for their worktrees.
  readonly dir: string
  view(): { version?: number; repos: RepoView[] }
  list(): RepoEntry[]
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
  if (latest === undefined) return { settings: {} }
  const settings: ReposSettings = {}
  for (const [name, repo] of Object.entries(latest.value as ReposSettings))
    settings[name] = {
      url: repo.url,
      ...(repo.key === undefined ? {} : { key: secrets.open(repo.key) }),
    }
  return { settings, version: latest.version }
}

// What the page sends: each name with its url and auth, a key only when a new one is pasted.
// Left out under auth key, the one saved stays.
function parse(raw: unknown, before: ReposSettings): ReposSettings {
  if (!isObject(raw)) throw new InvalidInput('repositories must map names to repositories')
  const next: ReposSettings = {}
  for (const [name, repo] of Object.entries(raw)) {
    if (!NAME.test(name))
      throw new InvalidInput(
        `repository name ${name}: lowercase letters, digits, dots, dashes and _, starting with a letter or digit`,
      )
    if (!isObject(repo)) throw new InvalidInput(`repository ${name} must be an object`)
    const url = typeof repo['url'] === 'string' ? repo['url'].trim() : ''
    if (url === '' || /\s/.test(url))
      throw new InvalidInput(`repository ${name}: url must be the address git clones it from`)
    const auth = repo['auth'] ?? 'machine'
    if (auth !== 'machine' && auth !== 'key')
      throw new InvalidInput(`repository ${name}: auth must be machine or key`)
    if (auth === 'machine') {
      next[name] = { url }
      continue
    }
    const pasted = typeof repo['key'] === 'string' ? repo['key'].trim() : ''
    const key = pasted === '' ? before[name]?.key : pasted
    if (key === undefined)
      throw new InvalidInput(`repository ${name}: paste the deploy key, or use this machine's`)
    if (!/PRIVATE KEY-----/.test(key))
      throw new InvalidInput(`repository ${name}: the deploy key must be a private key`)
    // A key is for ssh: over https git would never use it, and the push would fail later.
    if (/^https?:\/\//.test(url))
      throw new InvalidInput(
        `repository ${name}: a deploy key needs an ssh url, e.g. git@github.com:owner/repo.git`,
      )
    next[name] = { url, key }
  }
  return next
}

export function createLiveRepos(
  deps: { store: StorePort; secrets: Secrets; clock: Clock; dataDir: string },
  initial: { settings: ReposSettings; version?: number },
): LiveRepos {
  const { store, secrets, clock } = deps
  const dir = join(deps.dataDir, 'repos')
  let settings = initial.settings
  let version = initial.version
  const state = new Map<string, { fetchedAt?: Date; error?: string; defaultBranch?: string }>()
  // One fetch at a time for each repository: two at once trip over git's lock files.
  const busy = new Map<string, Promise<void>>()

  const pathOf = (name: string): string => join(dir, `${name}.git`)

  async function fetchOne(name: string, repo: RepoSettings): Promise<void> {
    const path = pathOf(name)
    const keyFile = join(dir, `${name}.key`)
    mkdirSync(dir, { recursive: true })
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
    if (repo.key === undefined) {
      rmSync(keyFile, { force: true })
      await git(['-C', path, 'config', '--unset-all', 'core.sshCommand']).catch(() => {})
    } else {
      writeFileSync(keyFile, `${repo.key}\n`, { mode: 0o600 })
      // In the clone's own config, so every worktree of it pushes with this key and nothing
      // else; a host seen the first time is trusted from then on.
      await git([
        '-C',
        path,
        'config',
        'core.sshCommand',
        `ssh -i '${keyFile}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
      ])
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
        repos: Object.entries(settings).map(([name, repo]) => {
          const s = state.get(name)
          return {
            name,
            url: repo.url,
            auth: repo.key === undefined ? 'machine' : 'key',
            path: pathOf(name),
            ...(s?.defaultBranch === undefined ? {} : { defaultBranch: s.defaultBranch }),
            ...(s?.fetchedAt === undefined ? {} : { fetchedAt: s.fetchedAt.toISOString() }),
            ...(s?.error === undefined ? {} : { error: s.error }),
          }
        }),
      }
    },
    list() {
      return Object.entries(settings).map(([name, repo]) => {
        const branch = state.get(name)?.defaultBranch
        return {
          name,
          url: repo.url,
          path: pathOf(name),
          ...(branch === undefined ? {} : { defaultBranch: branch }),
        }
      })
    },
    async save(actor, expected, raw) {
      assertEditsInstance(actor)
      const next = parse(raw, settings)
      const sealed = Object.fromEntries(
        Object.entries(next).map(([name, repo]) => [
          name,
          { url: repo.url, ...(repo.key === undefined ? {} : { key: secrets.seal(repo.key) }) },
        ]),
      )
      const saved = await saveInstance(store, 'repos', actor, expected, sealed)
      // A repository taken off loses its key now and its clone once no worktree is on it.
      for (const name of Object.keys(settings))
        if (next[name] === undefined) {
          rmSync(join(dir, `${name}.key`), { force: true })
          state.delete(name)
        }
      settings = next
      version = saved.version
      // A changed url or key is a different fetch: what failed before may work now.
      for (const name of Object.keys(next)) state.delete(name)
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
      for (const clone of readdirSync(dir).filter((f) => f.endsWith('.git'))) {
        const path = join(dir, clone)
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
        if (
          settings[clone.slice(0, -'.git'.length)] === undefined &&
          (await worktrees()).length === 0
        )
          rmSync(path, { recursive: true, force: true })
      }
    },
    async sync(maxAgeMs = 0) {
      const now = clock.now().getTime()
      await Promise.all(
        Object.entries(settings)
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
