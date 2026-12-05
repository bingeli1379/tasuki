import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseJsonc } from './jsonc'
import { loadSecrets } from './secrets'
import { readStorePointer } from './store-pointer'

export interface PluginRef {
  plugin: string
  options: unknown
}

export interface AuthConfig extends PluginRef {
  // As written, e.g. "7d" or "never": a session issued under another value is over (D89).
  ttl: string
  // Unset for never.
  ttlSeconds?: number
}

export interface Config {
  configDir: string
  dataDir: string
  // What the server binds to; anything but loopback needs publicUrl (security-and-auth.md).
  host: string
  port: number
  // The https address people open, behind the proxy that does TLS (D60).
  publicUrl?: string
  // Where the engine keeps its Runs, the pause and the settings (D78, D91, D105).
  store: PluginRef
  // board: picked on the Store page, which wins over the file (D131); config: the file's;
  // default: neither names one, so sqlite (D132).
  storeSource: 'board' | 'config' | 'default'
  // Unset: nobody signs in (security-and-auth.md).
  auth?: AuthConfig
}

type Raw = Record<string, unknown>

// The file holds what has to be known before the store opens or anyone signs in; the rest is
// in the store (D91, D105).
const FIELDS = ['$schema', 'version', 'dataDir', 'server', 'auth', 'store']

// Each wins over the file, so a deployment needs no file at all (D105).
const ENV = {
  dataDir: 'TASUKI_DATA_DIR',
  host: 'TASUKI_HOST',
  port: 'TASUKI_PORT',
  publicUrl: 'TASUKI_PUBLIC_URL',
} as const

const FILE = 'tasuki.config.jsonc'

const isObject = (value: unknown): value is Raw =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function pluginRef(value: unknown, path: string): PluginRef {
  if (!isObject(value) || typeof value['plugin'] !== 'string')
    throw new Error(`config ${path}.plugin must be a package name or a folder`)
  return { plugin: value['plugin'], options: value['options'] ?? {} }
}

export const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)

// An unauthenticated engine on the network lets anyone drive an agent with tool access, and a
// password typed at the login page crosses the network as typed. allowInsecure owns both, for
// a container whose port is only published on the host's loopback (D90).
function checkBinding(server: Raw, hasAuth: boolean): { host: string; publicUrl?: string } {
  const host = server['host'] ?? '127.0.0.1'
  if (typeof host !== 'string' || host === '')
    throw new Error('config server.host must be a string')
  const raw = server['publicUrl']
  let publicUrl: URL | undefined
  if (raw !== undefined) {
    try {
      publicUrl = typeof raw === 'string' ? new URL(raw) : undefined
    } catch {}
    if (publicUrl === undefined) throw new Error('config server.publicUrl must be a URL')
  }
  const binding = publicUrl === undefined ? { host } : { host, publicUrl: publicUrl.origin }
  if (isLoopback(host) || server['allowInsecure'] === true) return binding
  if (!hasAuth)
    throw new Error(
      `config server.host is ${host} with no auth: anyone who reaches it can drive the agents. Set auth, or server.allowInsecure: true`,
    )
  if (publicUrl?.protocol !== 'https:')
    throw new Error(
      `config server.publicUrl must be the https address people open when server.host is ${host}, behind a proxy that does TLS`,
    )
  return binding
}

const UNIT_SECONDS = { m: 60, h: 3600, d: 86400 } as const

function parseAuth(value: unknown): AuthConfig | undefined {
  if (value === undefined) return undefined
  const ref = pluginRef(value, 'auth')
  const session = isObject(value) && isObject(value['session']) ? value['session'] : {}
  const ttl = session['ttl'] ?? '7d'
  if (ttl === 'never') return { ...ref, ttl }
  const match = typeof ttl === 'string' ? /^([1-9]\d*)([mhd])$/.exec(ttl) : null
  if (typeof ttl !== 'string' || match === null)
    throw new Error('config auth.session.ttl must be a length such as 30m, 24h, 7d, or "never"')
  const unit = match[2] as keyof typeof UNIT_SECONDS
  return { ...ref, ttl, ttlSeconds: Number(match[1]) * UNIT_SECONDS[unit] }
}

function expandEnv(value: unknown, path: string): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const v = process.env[name]
      if (v === undefined)
        throw new Error(`config ${path}: environment variable ${name} is not set`)
      return v
    })
  }
  if (Array.isArray(value)) return value.map((v, i) => expandEnv(v, `${path}[${i}]`))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expandEnv(v, path ? `${path}.${k}` : k)]),
    )
  }
  return value
}

// The folder an instance lives in: its config and, unless the file says otherwise, its data.
// The same one wherever a command is typed (D112).
export function tasukiHome(): string {
  const v = process.env[ENV.dataDir]
  return v === undefined || v === '' ? join(homedir(), '.tasuki') : resolve(v)
}

export const configFileIn = (home: string): string => join(home, FILE)

// A path typed on a page or at a prompt never went through a shell, so ~ is still literal.
export const expandHome = (path: string): string =>
  path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path

// path: the --config given, which has to exist. Without one, tasuki.config.jsonc in
// tasukiHome() when there is one, and nothing but defaults and the environment when not.
// What the command line says over the file: `start --host` opens to every address.
export interface CommandLine {
  host?: boolean
}

export function loadConfig(
  path?: string,
  workingDir: string = process.cwd(),
  commandLine: CommandLine = {},
): Config {
  const file = path === undefined ? configFileIn(tasukiHome()) : resolve(workingDir, path)
  const hasFile = existsSync(file)
  if (path !== undefined && !hasFile) throw new Error(`config file not found: ${file}`)
  const configDir = dirname(file)
  // Variables already in the environment win over .env (D49).
  const envFile = join(configDir, '.env')
  if (existsSync(envFile)) process.loadEnvFile(envFile)

  const raw = (hasFile ? expandEnv(parseJsonc(readFileSync(file, 'utf8')), '') : {}) as Raw
  for (const key of Object.keys(raw))
    if (!FIELDS.includes(key))
      throw new Error(`config ${key}: not a field of the config file (${FIELDS.join(', ')})`)
  const fromEnv = (name: string): string | undefined => {
    const v = process.env[name]
    return v === undefined || v === '' ? undefined : v
  }
  const server: Raw = { ...(isObject(raw['server']) ? raw['server'] : {}) }
  const host = fromEnv(ENV.host)
  if (host !== undefined) server['host'] = host
  const publicUrl = fromEnv(ENV.publicUrl)
  if (publicUrl !== undefined) server['publicUrl'] = publicUrl
  // Typing --host is saying it out loud, as allowInsecure is in the file: with or without
  // sign-in is the person's call (D157).
  if (commandLine.host === true) {
    server['host'] = '0.0.0.0'
    server['allowInsecure'] = true
  }
  const envPort = fromEnv(ENV.port)
  const port = envPort === undefined ? (server['port'] ?? 8787) : Number(envPort)
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(
      `${envPort === undefined ? 'config server.port' : ENV.port} must be a port number`,
    )
  const store = pluginRef(raw['store'] ?? { plugin: '@tasuki/sqlite' }, 'store')
  const dataDir =
    fromEnv(ENV.dataDir) === undefined && typeof raw['dataDir'] === 'string'
      ? resolve(configDir, raw['dataDir'])
      : tasukiHome()

  const picked = readStorePointer(dataDir, loadSecrets(dataDir))

  return {
    configDir,
    dataDir,
    ...checkBinding(server, raw['auth'] !== undefined),
    port,
    store: picked ?? store,
    storeSource: picked !== undefined ? 'board' : raw['store'] !== undefined ? 'config' : 'default',
    ...(raw['auth'] === undefined ? {} : { auth: parseAuth(raw['auth']) as AuthConfig }),
  }
}
