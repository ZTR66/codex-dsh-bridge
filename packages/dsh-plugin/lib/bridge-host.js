import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const bridgeDataDir = (config) => resolve(config?.dataDir || process.env.CODEX_DSH_BRIDGE_DATA || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'codex-dsh-bridge'))
export const fail = (code, message) => Object.assign(new Error(message), { code })
export const validId = (id) => typeof id === 'string' && id.length >= 1 && id.length <= 180 && !/[^A-Za-z0-9._:-]/.test(id) && id !== '.' && id !== '..'
export const validAttempt = (attempt) => Number.isSafeInteger(attempt) && attempt > 0
export const userMessage = (id, value) => ({ id, role: 'user', content: [{ type: 'text', text: value }], source: { kind: 'user' } })
export const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

export function loopbackOrigin(raw) {
  // No DNS resolution, credentials, redirect, path, or ambient browser origin.
  if (typeof raw !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/?(?![\s\S])/.test(raw)) {
    throw fail('INVALID_COORDINATOR_ENDPOINT', 'Bridge coordinator must use an explicit loopback HTTP origin')
  }
  try { return new URL(raw).origin } catch { throw fail('INVALID_COORDINATOR_ENDPOINT', 'Invalid loopback port') }
}

export class BridgeTransport {
  constructor(config, logger) {
    this.config = config
    this.logger = logger
    this.dataDir = bridgeDataDir(config)
    this.abort = new AbortController()
    this.ready = false
    this.runtime = null
  }

  endpoint() {
    try {
      const raw = this.config.coordinatorUrl || JSON.parse(readFileSync(join(this.dataDir, 'endpoint.json'), 'utf8')).url
      return loopbackOrigin(raw)
    } catch (error) {
      if (error.code === 'INVALID_COORDINATOR_ENDPOINT') throw error
      throw fail('BRIDGE_UNAVAILABLE', 'Local bridge coordinator endpoint is unavailable')
    }
  }

  key() {
    let raw
    try {
      const file = join(this.dataDir, 'dsh-host-key')
      const dir = lstatSync(this.dataDir)
      const stat = lstatSync(file)
      if (!dir.isDirectory() || !stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' &&
        [dir, stat].some((s) => s.uid !== process.getuid() || !!(s.mode & 0o077)))) throw new Error('insecure path')
      // Windows uses the installer-created user-only ACL; unlike POSIX mode bits it is not exposed by node:fs.
      raw = readFileSync(file)
    } catch { throw fail('BRIDGE_HOST_KEY_UNAVAILABLE', 'Private bridge Host key is unavailable') }
    // latin1 preserves every byte; the regular expression therefore rejects all non-ASCII input.
    const match = /^([A-Za-z0-9_-]{43})(?:\r?\n)?(?![\s\S])/.exec(raw.toString('latin1'))
    if (!match || Buffer.from(match[1], 'base64url').toString('base64url') !== match[1]) throw fail('INVALID_BRIDGE_HOST_KEY', 'Private bridge Host key is malformed')
    return match[1]
  }

  async call(method, route, body, opts = {}) {
    const url = this.endpoint()
    if (!/^\/(?![\\/])/.test(route)) throw fail('INVALID_COORDINATOR_ROUTE', 'Invalid local bridge route')
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(opts.timeoutMs ?? 20000), ...(opts.signal ? [opts.signal] : [])])
    const response = await fetch(url + route, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer dsh.${this.key()}` }, redirect: 'error',
      body: body === undefined ? undefined : JSON.stringify(body), signal,
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || result?.ok !== true) throw fail(result?.error?.code || 'BRIDGE_ERROR', result?.error?.message || `Bridge HTTP ${response.status}`)
    return result.data
  }

  async install() {
    await this.call('POST', '/v1/dsh/register', { capabilities: { ...this.runtime, workspaceControl: true, dashboard: this.config.dashboard !== false, nativeWorktree: false, nativeTokenBudget: false, nativeCostBudget: false } }, { timeoutMs: 5000 })
    this.ready = true
  }
}

/** Append-only Host-owned provenance and at-most-once journal. A corrupt journal fails closed. */
export class NativeJournal {
  constructor(dataDir, profileDir) {
    this.file = join(dataDir, 'native-host-journal.jsonl')
    this.profile = profileDir ? resolve(profileDir) : ''
    this.roots = new Map()
    this.inputs = new Map()
    this.restrictedTasks = new Set()
    this.latestTaskPolicy = new Map()
    let raw
    try { raw = readFileSync(this.file, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error; return }
    for (const line of raw.split('\n')) {
      if (!line) continue
      try { this.accept(JSON.parse(line)) } catch { throw fail('INVALID_NATIVE_PROVENANCE', 'Native Host journal is unreadable; refusing to attach Sessions') }
    }
  }

  accept(entry) {
    if (entry?.version !== 1 || typeof entry.profile !== 'string' || !validId(entry.agentId) || !validId(entry.sessionId)) throw new Error('Invalid journal entry')
    if (entry.kind === 'root' || entry.kind === 'revoke') {
      if (entry.kind === 'root' && (!validId(entry.teamId) || !Number.isSafeInteger(entry.createdAt))) throw new Error('Invalid root provenance')
      if (entry.profile === this.profile) this.roots.set(entry.agentId, entry.kind === 'root' ? entry : null)
    } else if (entry.kind === 'input') {
      if (!validId(entry.nativeId) || !validId(entry.commandId) || !['task', 'message'].includes(entry.inputKind) ||
          (entry.taskId !== undefined && (!validId(entry.taskId) || !validAttempt(entry.attempt)))) throw new Error('Invalid native input provenance')
      if (entry.profile === this.profile) {
        this.inputs.set(entry.nativeId, entry)
        if (entry.inputKind === 'task') {
          this.latestTaskPolicy.set(entry.agentId, entry.toolsOnly === true)
          if (entry.toolsOnly === true) this.restrictedTasks.add(`${entry.agentId}/${entry.taskId}/${entry.attempt}`)
        }
      }
    } else throw new Error('Unknown journal entry')
  }

  record(data) {
    const entry = { ...data, version: 1, profile: this.profile }
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const fd = openSync(this.file, 'a', 0o600)
    try { writeFileSync(fd, JSON.stringify(entry) + '\n', 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
    this.accept(entry)
    return entry
  }
}

export function isProvenRoot(agent, provenance) {
  const header = agent?.session?.header
  return !!(provenance && header && agent.id === provenance.sessionId && header.id === provenance.sessionId && header.createdAt === provenance.createdAt &&
    !header.parentSession && !header.origin && !header.isSeeded && !header.delegationDepth)
}

export function nativeInputIds(event) {
  if (event.type === 'agent/inbox/spliced') return (event.data?.inserted ?? []).map((m) => m.id)
  if (event.type === 'user/message') return [event.data?.id]
  return []
}
