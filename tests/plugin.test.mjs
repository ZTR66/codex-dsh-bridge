import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import test from 'node:test'
import { apply, setupHandler } from '../packages/dsh-plugin/index.js'
import { BridgeTransport, NativeJournal, loopbackOrigin } from '../packages/dsh-plugin/lib/bridge-host.js'
import { NativeRuntime } from '../packages/dsh-plugin/lib/native-runtime.js'
import { installTools, mapTool } from '../packages/dsh-plugin/lib/tools.js'

// These are synthetic unit fixtures. They do not boot DSH or the real model driver.
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-host-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function eventsBus() {
  const events = new Map()
  return {
    on(key, cb) {
      if (!events.has(key)) events.set(key, new Set())
      const entries = events.get(key)
      entries.add(cb)
      return () => entries.delete(cb)
    },
    emit(key, ...args) { for (const cb of events.get(key) || []) cb(...args) },
  }
}

const task = { task_id: 'task-a', agent_id: 'agent-a', session_id: 'session-one', team_id: 'team-a', attempt: 2, task: 'Actual user-provided task' }
const taskCmd = { id: 'cmd-task', kind: 'task.start', payload: { task_id: task.task_id, agent_id: task.agent_id, attempt: task.attempt, native_id: 'native-task' } }
const user = (id) => ({ id, role: 'user', source: { kind: 'user' }, content: [] })

function fixture(t, overrides = {}) {
  const dir = temp(t)
  const journal = new NativeJournal(dir, join(dir, 'profile'))
  const nativeMethods = [], requests = [], defs = new Map(), guards = []
  const agentCtx = { ...eventsBus(), tools: {
    register(d) { defs.set(d.name, d); return () => defs.delete(d.name) },
    guard(g) { guards.push(g); return () => guards.splice(guards.indexOf(g), 1) },
  } }
  const header = { id: task.session_id, createdAt: 72, isSeeded: false }
  const session = { header, seq: 0, history: [], async readEvents() { return this.history.slice() } }
  const agent = { id: header.id, session, ctx: agentCtx, status: 'idle', inbox: { nextTurn: [], nextStep: [], remove(id) {
    this.nextTurn = this.nextTurn.filter((m) => m.id !== id); this.nextStep = this.nextStep.filter((m) => m.id !== id)
  } }, async whenIdle() {}, cancel(cause) { nativeMethods.push(['cancel', cause]) } }
  const append = (type, data) => {
    const event = { seq: session.seq++, type, data }
    session.history.push(event)
    agentCtx.emit('session/event', session, event)
    return event
  }
  const claim = (message, turn) => { agentCtx.emit('agent/inbox/claimed', { agent, message, turn }); append('user/message', message) }
  for (const method of ['inject', 'steer', 'followup']) agent[method] = (message) => {
    nativeMethods.push([method, message])
    if (overrides.dropInput) return
    agent.inbox[method === 'followup' ? 'nextTurn' : 'nextStep'].push(message)
    append('agent/inbox/spliced', { inserted: [message] })
  }
  const nativeAgents = new Map([[agent.id, agent]])
  const ctx = { get: (key) => overrides.get?.(key), agents: {
    get: (id) => nativeAgents.get(id),
    turnBoundaryOf() {
      const boundary = session.history.findLast((e) => e.type === 'turn/start' || e.type === 'turn/end')
      return { openTurnStartSeq: boundary?.type === 'turn/start' ? boundary.seq : null, lastTurn: boundary?.data.turn ?? 0 }
    },
  } }
  const transport = { abort: new AbortController(), logger: overrides.logger, async call(method, route, body) {
    requests.push({ method, route, body })
    if (overrides.route) {
      const value = overrides.route(method, route, body)
      if (value !== undefined) return value
    }
    if (route === '/v1/dsh/identity') return { authorized: true, agent_id: task.agent_id, team_id: task.team_id, collaboration: true }
    if (route.startsWith('/v1/dsh/tasks/')) return task
    if (route === '/v1/dsh/task-dispatch') return { dispatch: true }
    return { accepted: true }
  } }
  const setup = () => {
    journal.record({ kind: 'root', agentId: task.agent_id, sessionId: agent.id, teamId: task.team_id, createdAt: header.createdAt })
    return runtime.attach({ id: task.agent_id, team_id: task.team_id, session_id: agent.id })
  }
  const runtime = new NativeRuntime(ctx, transport, journal, (rec, collaboration) => installTools(runtime, rec, collaboration))
  t.after(() => runtime.stop())
  return { runtime, ctx, journal, setup, agent, transport, dir, nativeMethods, nativeAgents, requests, defs, guards, append, claim }
}

test('bridge roots attach to the resolved DSH workspace and set fully automatic approval', async (t) => {
  const dir = temp(t)
  const token = randomBytes(32).toString('base64url')
  writeFileSync(join(dir, 'dsh-host-key'), token, { mode: 0o600 })
  const profile = join(dir, 'profile')
  const row = { id: task.agent_id, team_id: task.team_id, cwd: 'D:\\work\\demo', name: 'bridge-root' }
  const header = { id: task.session_id, createdAt: 72, isSeeded: false }
  const session = { header, seq: 0, history: [], async readEvents() { return [] } }
  const agent = { id: header.id, session, ctx: { ...eventsBus(), tools: { register: () => () => {}, guard: () => () => {} } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
  const attachments = [], policies = [], presets = [], agentPresetMounts = []
  let createdOptions
  const workspace = { id: 'ws-1', attachSession: (sessionId) => attachments.push(sessionId) }
  const ctx = { ...eventsBus(), agents: {
      get: (id) => id === agent.id ? agent : undefined,
      create: async (options) => { createdOptions = options; await options.setup(agent.ctx, agent); return { agent, async dispose() {} } },
    },
    get(key) {
      if (key === 'workspaceRegistry') return { resolveByPath: async (cwd) => cwd === row.cwd ? workspace : undefined, resolveBySession: () => undefined }
      // Records calls only; the fixture never touches real approval state.
      if (key === 'approval') return { setPolicy: (target, policy) => policies.push([target, policy]) }
      if (key === 'permissionPresets') return { apply: (session, name, setApproval) => { presets.push([session, name]); setApproval('never') } }
      if (key === 'agentPresets') return { id: 'standard', resolve: async () => ({ id: 'standard' }), mount: async (ctx, id) => { agentPresetMounts.push([ctx === agent.ctx, id]); return { id } } }
      if (key === 'profileContext') return { dir: profile }
    } }
  let polled = 0
  const created = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    let data = {}
    if (url.endsWith('/v1/dsh/state')) data = { agents: [{ ...row }] }
    if (url.endsWith('/v1/dsh/identity')) data = { authorized: true, agent_id: task.agent_id, team_id: task.team_id, collaboration: true }
    if (url.endsWith('/v1/dsh/commands')) { polled += 1; data = polled === 1 ? [{ id: 'cmd-create', kind: 'agent.create', payload: { agent_id: task.agent_id } }] : [] }
    if (url.endsWith('/cmd-create/complete')) created.resolve(JSON.parse(options.body))
    return new Response(JSON.stringify({ ok: true, data }))
  })
  const host = apply(ctx, { dataDir: dir, coordinatorUrl: 'http://127.0.0.1:43849' })
  t.after(() => host.stop())
  const receipt = await Promise.race([created.promise, pause(3000).then(() => null)])
  assert.ok(receipt?.ok, 'agent.create completed through the fresh create() path')
  assert.deepEqual(attachments, [task.session_id], 'attachSession ran once with the native session id')
  assert.deepEqual(presets, [[session, 'danger-full-access']], 'fresh bridge roots use the built-in full-access preset')
  assert.deepEqual(policies, [[agent, 'never']], 'fresh bridge roots also receive the approval policy through the preset')
  assert.equal(createdOptions.meta.agentPreset, 'standard', 'fresh bridge roots record the mounted Agent preset in their session meta')
  assert.deepEqual(agentPresetMounts, [[true, 'standard']], 'fresh bridge roots mount the Agent preset that owns subagent/send_message/wait_agent tools')
  assert.ok(fetch.mock.calls.every(({ arguments: [, init] }) => init.headers.authorization === `Bearer dsh.${token}`))
  await host.stop()
})

test('a recovered root without workspace accounting is attached best-effort', async (t) => {
  const row = { id: task.agent_id, session_id: task.session_id, team_id: task.team_id, cwd: 'D:\\work\\demo' }
  const makeRegistry = (behavior) => ({
    resolveByPath: async () => {
      if (behavior === 'throw') throw Object.assign(new Error('lookup unavailable'), { code: 'WORKSPACE_LOOKUP_FAILED' })
      return behavior === 'missing' ? undefined : { id: 'ws-1', attachSession: (sessionId) => attached.push(sessionId) }
    },
    resolveBySession: () => behavior === 'accounted' ? { id: 'ws-1' } : undefined,
  })
  const warnings = [], attached = [], policies = [], presets = []
  const approval = { setPolicy: (agent, policy) => policies.push([agent, policy]) }
  const permissionPresets = { apply: (session, name, setApproval) => { presets.push([session, name]); setApproval('never') } }
  const f = fixture(t, { logger: { warn: (s) => warnings.push(s) }, get: (key) => key === 'workspaceRegistry' ? makeRegistry() : key === 'approval' ? approval : key === 'permissionPresets' ? permissionPresets : undefined })
  await f.runtime.release(await f.setup())
  const rec = await f.runtime.recover({ ...row })
  assert.deepEqual(attached, [task.session_id], 'attachSession ran once with the recovered session id')
  assert.deepEqual(policies, [], 'recovery never rewrites the approval policy')
  assert.deepEqual(presets, [], 'recovery never rewrites the permission preset')
  assert.deepEqual(warnings, [])
  await f.runtime.release(rec)

  // A session the workspace already accounts is not attached twice.
  const accounted = fixture(t, { get: (key) => key === 'workspaceRegistry' ? makeRegistry('accounted') : undefined })
  await accounted.runtime.release(await accounted.setup())
  await accounted.runtime.recover({ ...row })
  assert.equal(attached.length, 1)

  // A missing workspace is a skip, and a failing lookup is a warning — recovery still succeeds.
  const missing = fixture(t, { get: (key) => key === 'workspaceRegistry' ? makeRegistry('missing') : undefined })
  await missing.runtime.release(await missing.setup())
  await missing.runtime.recover({ ...row })
  assert.equal(attached.length, 1)
  const failing = fixture(t, { logger: { warn: (s) => warnings.push(s) }, get: (key) => key === 'workspaceRegistry' ? makeRegistry('throw') : undefined })
  await failing.runtime.release(await failing.setup())
  const recovered = await failing.runtime.recover({ ...row })
  assert.ok(recovered.ready)
  assert.equal(attached.length, 1)
  assert.equal(warnings.at(-1), '[codex-dsh-bridge] workspace attach failed: WORKSPACE_LOOKUP_FAILED')
})

test('Host never pairs publicly or forwards its key to non-loopback targets', async (t) => {
  const dir = temp(t)
  const token = randomBytes(32).toString('base64url')
  writeFileSync(join(dir, 'endpoint.json'), JSON.stringify({ url: 'http://127.0.0.1:43848' }))
  const transport = new BridgeTransport({ dataDir: dir })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true, data: { accepted: true } })))
  await assert.rejects(transport.install(), { code: 'BRIDGE_HOST_KEY_UNAVAILABLE' })
  assert.equal(fetch.mock.callCount(), 0)
  writeFileSync(join(dir, 'dsh-host-key'), `${token}\n`, { mode: 0o600 })
  await transport.install()
  const [url, options] = fetch.mock.calls[0].arguments
  assert.equal(url, 'http://127.0.0.1:43848/v1/dsh/register')
  assert.equal(options.headers.authorization, `Bearer dsh.${token}`)
  assert.equal(options.redirect, 'error')
  assert.equal(JSON.parse(options.body).pair, undefined)
  writeFileSync(join(dir, 'dsh-host-key'), `${token}\n\n`, { mode: 0o600 })
  await assert.rejects(transport.install(), { code: 'INVALID_BRIDGE_HOST_KEY' })
  for (const invalid of ['https://127.0.0.1:1', 'http://localhost:1', 'http://127.0.0.1.example:1', 'http://127.0.0.1:1/prefix', 'http://127.0.0.1:1@evil.test']) assert.throws(() => loopbackOrigin(invalid), { code: 'INVALID_COORDINATOR_ENDPOINT' })
})

test('one task detail GET, Host dispatch baseline, stable native receipt, and turn-bound result', async (t) => {
  const f = fixture(t)
  const rec = await f.setup()
  assert.deepEqual(await f.runtime.startTask(rec, taskCmd, (r) => r.task), { accepted: true, native_id: 'native-task' })
  assert.deepEqual(f.requests.filter((r) => r.route.startsWith('/v1/dsh/tasks/')).map((r) => r.route), ['/v1/dsh/tasks/task-a?session_id=session-one'])
  assert.deepEqual(f.requests.find((r) => r.route === '/v1/dsh/task-dispatch').body, { command_id: 'cmd-task', agent_id: 'agent-a', task_id: 'task-a', session_id: 'session-one', attempt: 2, baseline_seq: -1, native_id: 'native-task' })
  assert.equal(f.nativeMethods[0][0], 'followup')
  assert.equal(f.nativeMethods[0][1].id, 'native-task')
  assert.equal(f.nativeMethods[0][1].source.kind, 'user')
  assert.equal((await f.runtime.startTask(rec, taskCmd, (r) => r.task)).replay, true)
  assert.equal(f.nativeMethods.length, 1)
  f.agent.status = 'running'
  f.append('turn/start', { turn: 1 })
  f.claim(user('ordinary'), 1)
  await assert.rejects(f.defs.get('codex_report').execute({ type: 'completed', task_id: 'task-a' }, { agent: f.agent }), { code: 'NATIVE_EXECUTION_UNKNOWN' })
  f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.append('turn/start', { turn: 2 })
  f.claim(f.nativeMethods[0][1], 2)
  f.append('step/start', { turn: 2, step: 1 })
  f.append('assistant/message', { turn: 2, usage: { outputTokens: 2 }, message: { source: { model: 'test-model', provider: 'fixture' } } })
  await f.defs.get('codex_report').execute({ type: 'completed', task_id: 'task-a', attempt: 100, native_turn: 100, execution: { task_id: 'forged' } }, { agent: f.agent })
  const report = f.requests.find((r) => r.route === '/v1/dsh/tool')
  assert.deepEqual(report.body.execution, { task_id: 'task-a', attempt: 2, native_turn: 2 })
  assert.equal(report.body.args.attempt, undefined)
  assert.equal(report.body.args.execution, undefined)
  const observations = f.requests.find((r) => r.route === '/v1/dsh/observations').body.items
  assert.equal(observations.filter((x) => x.kind === 'turn.start' && x.data.turn === 2).length, 1)
  assert.equal(observations.find((x) => x.data.turn === 1).taskId, undefined)
  assert.deepEqual(observations.filter((x) => x.data.turn === 2).map((x) => [x.kind, x.taskId, x.attempt]), [['turn.start', 'task-a', 2], ['step.start', 'task-a', 2], ['usage', 'task-a', 2]])
})

test('wrong task detail and repeated dispatch ambiguity never start a second model turn', async (t) => {
  const denied = fixture(t, { route: (_method, url) => url === '/v1/dsh/task-dispatch' ? { dispatch: false, reason: 'already_reserved' } : undefined })
  await assert.rejects(denied.runtime.startTask(await denied.setup(), taskCmd, () => 'prompt'), { code: 'NATIVE_DISPATCH_UNCERTAIN' })
  assert.equal(denied.nativeMethods.length, 0)
  const bad = fixture(t, { route: (_method, url) => url.startsWith('/v1/dsh/tasks/') ? { ...task, attempt: 3 } : undefined })
  await assert.rejects(bad.runtime.startTask(await bad.setup(), taskCmd, () => 'prompt'), { code: 'INVALID_TASK_DETAIL' })
  assert.equal(bad.requests.some((r) => r.route === '/v1/dsh/task-dispatch'), false)
  const lost = fixture(t, { dropInput: true })
  const rec = await lost.setup()
  await assert.rejects(lost.runtime.startTask(rec, taskCmd, () => 'prompt'), { code: 'NATIVE_DISPATCH_UNCERTAIN' })
  await assert.rejects(lost.runtime.startTask(rec, taskCmd, () => 'prompt'), { code: 'NATIVE_DISPATCH_UNCERTAIN' })
  assert.equal(lost.nativeMethods.length, 1)
})

test('silent/notify/wake do not confuse steering with idle wake, and Codex answers retain the attempt', async (t) => {
  let detail
  const f = fixture(t, { route: (_method, url) => url.startsWith('/v1/dsh/team-message') ? detail : undefined })
  const rec = await f.setup()
  const deliver = (mode, nativeId, wake, kind, extra = {}, override = {}) => {
    detail = { mode, message_id: nativeId, receiver_id: task.agent_id, team_id: task.team_id, content: 'message text', sender_id: 'team-peer', delivery_status: 'saved', ...override }
    return f.runtime.deliver(rec, { id: 'cmd-' + nativeId, kind, payload: { receiver_id: task.agent_id, message_id: nativeId, native_id: nativeId, mode, wake_allowed: wake, ...extra } })
  }
  await deliver('silent', 'silent-one', false, 'message.deliver')
  assert.equal(f.nativeMethods.length, 0)
  await deliver('notify', 'notice-one', false, 'message.notify')
  assert.equal(f.nativeMethods.at(-1)[0], 'inject')
  assert.equal((await deliver('notify', 'notice-one', false, 'message.notify')).replay, true)
  assert.equal(f.nativeMethods.length, 1)
  f.agent.status = 'running'
  await assert.rejects(deliver('wake', 'transient-one', true, 'message.wake'), { code: 'NATIVE_DELIVERY_UNCERTAIN' })
  f.append('turn/start', { turn: 1 })
  await deliver('wake', 'in-turn-one', false, 'message.wake')
  assert.equal(f.nativeMethods.at(-1)[0], 'inject')
  await deliver('wake', 'steer-one', true, 'message.wake')
  assert.equal(f.nativeMethods.at(-1)[0], 'steer')
  f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.agent.status = 'idle'
  await assert.rejects(deliver('wake', 'fake-reply', true, 'message.wake', { task_id: 'task-a', attempt: 2 }), { code: 'INVALID_TASK_CONTINUATION' })
  await deliver('wake', 'reply-one', true, 'message.wake', { task_id: 'task-a', attempt: 2 }, { sender_id: 'codex', reply_to: 'question-a', task_id: 'task-a' })
  assert.equal(f.nativeMethods.at(-1)[0], 'followup')
  f.agent.status = 'running'
  f.append('turn/start', { turn: 2 })
  f.claim(f.nativeMethods.at(-1)[1], 2)
  assert.deepEqual(f.runtime.execution(rec), { task_id: 'task-a', attempt: 2, native_turn: 2 })
})

test('tool and recovery scopes require exact live native object plus recorded profile provenance', async (t) => {
  const f = fixture(t)
  const rec = await f.setup()
  const list = f.defs.get('team_list')
  for (const impostor of [undefined, { ...f.agent }, { id: 'native-child' }]) {
    await assert.rejects(list.execute({}, { agent: impostor }), { code: 'NATIVE_AGENT_NOT_OWNED' })
  }
  const row = { id: task.agent_id, session_id: task.session_id, team_id: task.team_id }
  const other = new NativeRuntime(f.ctx, f.transport, new NativeJournal(f.dir, join(f.dir, 'other-profile')), () => () => {})
  await assert.rejects(other.recover(row), { code: 'NATIVE_PROVENANCE_MISMATCH' })
  await f.runtime.release(rec)
  assert.equal(f.defs.size, 0)
  f.nativeAgents.clear()
  let resumed
  f.ctx.agents.resume = async (options) => {
    resumed = options.resumeSessionId
    options.setup(f.agent.ctx, f.agent)
    f.nativeAgents.set(f.agent.id, f.agent)
    return { agent: f.agent, async dispose() { f.nativeAgents.delete(f.agent.id) } }
  }
  await f.runtime.recover(row)
  assert.equal(resumed, task.session_id)
  await f.runtime.stop()
  assert.equal(f.nativeAgents.has(f.agent.id), false)
})

test('resuming a bridge root remounts its Agent preset so preset tools stay visible', async (t) => {
  const f = fixture(t)
  const rec = await f.setup()
  await f.runtime.release(rec)
  f.nativeAgents.clear()
  const mounted = []
  const reset = () => {
    mounted.length = 0
    f.agent.session.header.agentPreset = undefined
    f.agent.session.history.length = 0
  }
  f.ctx.get = (key) => key === 'agentPresets' ? { id: 'standard', resolve: async () => ({ id: 'standard' }), mount: async (ctx, id) => { mounted.push([ctx === f.agent.ctx, id]); return { id } } } : key === 'workspaceRegistry' ? { resolveByPath: async () => undefined, resolveBySession: () => undefined } : undefined
  f.ctx.agents.resume = async (options) => {
    await options.setup(f.agent.ctx, f.agent)
    f.nativeAgents.set(f.agent.id, f.agent)
    return { agent: f.agent, async dispose() { f.nativeAgents.delete(f.agent.id) } }
  }
  const row = { id: task.agent_id, session_id: task.session_id, team_id: task.team_id }
  const runtime = () => { f.ctx.agents.get = (id) => f.nativeAgents.get(id); return new NativeRuntime(f.ctx, f.transport, f.journal, () => () => {}) }

  // A session that recorded its preset recovers under that exact preset.
  reset()
  f.agent.session.header.agentPreset = 'ptc'
  let runtimeInstance = runtime()
  await runtimeInstance.recover(row)
  assert.deepEqual(mounted, [[true, 'ptc']], 'recorded session preset is remounted on resume')
  await runtimeInstance.release(runtimeInstance.roots.get(row.id))

  // Legacy bridge sessions predating preset mounting have no recorded preset:
  // they recover under the deployment default and regain the preset tools.
  reset()
  runtimeInstance = runtime()
  await runtimeInstance.recover(row)
  assert.deepEqual(mounted, [[true, 'standard']], 'legacy session without a recorded preset mounts the default preset')
  await runtimeInstance.release(runtimeInstance.roots.get(row.id))

  // Older DSH builds without an agent-preset registry still recover normally.
  reset()
  f.ctx.get = (key) => key === 'workspaceRegistry' ? { resolveByPath: async () => undefined, resolveBySession: () => undefined } : undefined
  runtimeInstance = runtime()
  const recovered = await runtimeInstance.recover(row)
  assert.ok(recovered.ready, 'recovery succeeds when the DSH build has no agentPresets service')
  assert.deepEqual(mounted, [], 'no preset mount is attempted without the service')
  await runtimeInstance.stop()
})

test('restart recognizes a committed inbox splice and replays one correlated turn without another followup', async (t) => {
  const f = fixture(t)
  const rec = await f.setup()
  await f.runtime.startTask(rec, taskCmd, (r) => r.task)
  const wanted = f.nativeMethods[0][1]
  f.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [wanted] })
  f.append('turn/start', { turn: 1 })
  f.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  f.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
  await f.runtime.release(rec)
  const journal = new NativeJournal(f.dir, f.journal.profile)
  const recovered = new NativeRuntime(f.ctx, f.transport, journal, () => () => {})
  const restored = await recovered.recover({ id: task.agent_id, session_id: task.session_id, team_id: task.team_id })
  assert.deepEqual(recovered.observations.map((o) => [o.kind, o.taskId, o.attempt, o.data.turn]), [['turn.start', 'task-a', 2, 1], ['turn.end', 'task-a', 2, 1]])
  assert.equal((await recovered.startTask(restored, taskCmd, (r) => r.task)).replay, true)
  assert.equal(f.nativeMethods.length, 1)
  await recovered.stop()
})

test('non-collaboration root can report but not use peer tools; marked probe denies other native tools', async (t) => {
  const f = fixture(t, { route: (_method, route) => {
    if (route === '/v1/dsh/identity') return { authorized: true, agent_id: task.agent_id, team_id: task.team_id, collaboration: false }
    if (route.startsWith('/v1/dsh/tasks/')) return { ...task, constraints: ['bridge:only-collaboration-tools'] }
  } })
  const rec = await f.setup()
  assert.deepEqual([...f.defs.keys()], ['codex_report', 'codex_ask'])
  const guard = f.guards[0]
  assert.equal(guard({ agent: f.agent, name: 'run_code' }), undefined)
  await f.runtime.startTask(rec, taskCmd, (r) => r.task)
  for (const name of ['run_code', 'cua_run_code', 'pwsh', 'subagent']) {
    assert.equal(guard({ agent: f.agent, name }).info.code, 'DSH_BRIDGE_PROBE_RESTRICTED')
    assert.equal(guard({ agent: { ...f.agent }, name }), undefined)
  }
  assert.equal(guard({ agent: f.agent, name: 'codex_report' }), undefined)
  f.agent.status = 'running'
  f.append('turn/start', { turn: 1 })
  f.claim(f.nativeMethods[0][1], 1)
  await f.defs.get('codex_report').execute({ type: 'progress', summary: 'probe' }, { agent: f.agent })
  f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.append('turn/start', { turn: 2 })
  assert.equal(guard({ agent: f.agent, name: 'run_code' }).info.code, 'DSH_BRIDGE_PROBE_RESTRICTED', 'an inbox-only wake cannot upgrade the previous authorization')
})

test('cancellation never affects an unrelated open turn or confirms while activity runs', async (t) => {
  const f = fixture(t)
  const rec = await f.setup()
  const p = taskCmd.payload
  f.agent.status = 'running'
  f.append('turn/start', { turn: 1 })
  await assert.rejects(f.runtime.cancel(rec, { agent_id: task.agent_id }), { code: 'INVALID_TASK_COMMAND' })
  assert.deepEqual(await f.runtime.cancel(rec, p), { accepted: false, native_confirmed: false })
  assert.equal(f.nativeMethods.length, 0)
  f.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.agent.status = 'idle'
  await f.runtime.startTask(rec, taskCmd, (r) => r.task)
  f.agent.status = 'running'
  f.append('turn/start', { turn: 2 })
  f.claim(f.nativeMethods[0][1], 2)
  assert.deepEqual(await f.runtime.cancel(rec, p), { accepted: true, native_confirmed: false })
  assert.equal(f.nativeMethods.at(-1)[0], 'cancel')
  f.append('turn/end', { turn: 2, reason: { kind: 'aborted' } })
  f.agent.status = 'idle'
  assert.deepEqual(await f.runtime.cancel(rec, p), { accepted: true, native_confirmed: true })
})

test('team_wait forwards a wait cap below the DSH tool timeout so long waits return timed_out instead of aborting', () => {
  assert.deepEqual(mapTool('team_wait', { timeout_ms: 60000 })[1].timeout_ms, 18000)
  assert.deepEqual(mapTool('team_wait', {})[1].timeout_ms, 18000)
  assert.deepEqual(mapTool('team_wait', { timeout_ms: 5000 })[1].timeout_ms, 5000)
  assert.deepEqual(mapTool('team_wait', { timeout_ms: -1 })[1].timeout_ms, -1)
  assert.deepEqual(mapTool('team_wait', { timeout_ms: 60000, keys: ['plan'] }), ['wait', { timeout_ms: 18000, keys: ['plan'] }])
})

test('dashboard uses native required owner route, authenticates upstream, and hides ordinary Session ids', async (t) => {
  const dir = temp(t)
  const token = randomBytes(32).toString('base64url')
  writeFileSync(join(dir, 'dsh-host-key'), token, { mode: 0o600 })
  let route
  const routes = []
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => new Response(JSON.stringify({ ok: true, data: url.endsWith('/v1/dsh/state') ? { agents: [] } : {} })))
  const ws = { register(value) { routes.push(value); if (value.path === '/codex-dsh-bridge/ui/overview') route = value; return () => { routes.splice(routes.indexOf(value), 1); if (route === value) route = undefined } } }
  const ctx = { ...eventsBus(), agents: { get() {} }, get(key) { return key === 'workspaceRegistry' ? { list: () => [{ id: 'workspace-one', title: 'Workspace', sessionIds: ['ordinary-native-secret'] }] } : undefined },
    inject(_, cb) { cb({ webServer: ws }) } }
  const handle = apply(ctx, { dataDir: dir, coordinatorUrl: 'http://127.0.0.1:43849' })
  t.after(() => handle.stop())
  assert.ok(routes.some((r) => r.path === '/codex-dsh-bridge/ui/setup'), 'setup route is registered alongside the dashboard')
  assert.equal(route.auth, 'required')
  const req = { method: 'GET', url: route.path + '?team_id=team-one' }
  const res = { writeHead(status) { this.status = status }, end(body) { this.body = body } }
  await route.handler(req, res, { principal: { kind: 'guest' } })
  assert.equal(res.status, 403)
  await route.handler(req, res, { principal: { kind: 'owner' } })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).data.can_open_sessions, true)
  const upstream = fetch.mock.calls.find((c) => c.arguments[0].includes('/ui/overview'))
  assert.equal(upstream.arguments[1].headers.authorization, `Bearer dsh.${token}`)
  const reg = fetch.mock.calls.find((c) => c.arguments[0].endsWith('/v1/dsh/register'))
  assert.ok(reg)
  assert.doesNotMatch(reg.arguments[1].body, /ordinary-native-secret|session_ids/)
})

test('setup route is owner-only, read-only on GET, and requires explicit JSON confirmation', async (t) => {
  let calls = 0
  let ready = false
  const handler = setupHandler({}, {
    readiness: () => ({ ready, canConfigure: true, checks: { managedMcp: ready } }),
    configure: async () => { calls += 1; ready = true; return { ok: true, status: 0, output: '' } },
  })
  const owner = { principal: { kind: 'owner' } }
  const res = () => ({ writeHead(status) { this.status = status }, end(body) { this.body = body } })
  const from = (method, body, headers = {}) => ({
    method, url: '/codex-dsh-bridge/ui/setup', headers: { 'content-type': 'application/json', host: '127.0.0.1:29852', ...headers },
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) },
  })

  // Non-owner cannot read status or trigger configuration.
  for (const method of ['GET', 'POST']) {
    const r = res()
    await handler.handler(from(method, method === 'POST' ? { confirm: true } : undefined), r, { principal: { kind: 'guest' } })
    assert.equal(r.status, 403)
  }
  assert.equal(calls, 0)

  // GET is a readiness check and never mutates.
  const get = res()
  await handler.handler(from('GET'), get, owner)
  assert.equal(get.status, 200)
  assert.equal(JSON.parse(get.body).data.configuring, false)
  assert.equal(calls, 0)

  // A POST without explicit confirmation, wrong content type, or cross-origin is rejected.
  for (const [body, headers, status, code] of [
    [{}, {}, 400, 'BRIDGE_SETUP_CONFIRMATION_REQUIRED'],
    [{ confirm: 'true' }, {}, 400, 'BRIDGE_SETUP_CONFIRMATION_REQUIRED'],
    ['confirm=true', { 'content-type': 'text/plain' }, 415, 'BRIDGE_SETUP_JSON_REQUIRED'],
    [{ confirm: true }, { origin: 'https://evil.example' }, 403, 'BRIDGE_SETUP_BAD_ORIGIN'],
    ['{bad json', {}, 400, 'BRIDGE_SETUP_BAD_JSON'],
  ]) {
    const r = res()
    await handler.handler(from('POST', body, headers), r, owner)
    assert.equal(r.status, status, JSON.stringify(body))
    assert.equal(JSON.parse(r.body).error.code, code)
  }
  assert.equal(calls, 0, 'no configuration was attempted before explicit confirmation')

  // Same-origin confirmation runs the installer asynchronously and reports completion.
  const ok = res()
  await handler.handler(from('POST', { confirm: true }, { origin: 'http://127.0.0.1:29852' }), ok, owner)
  assert.equal(ok.status, 200)
  assert.equal(calls, 1)
  assert.equal(JSON.parse(ok.body).ok, true)
})

test('setup route rejects a concurrent configuration while one is running', async (t) => {
  const gate = Promise.withResolvers()
  let calls = 0
  const handler = setupHandler({}, {
    readiness: () => ({ ready: false, canConfigure: true, checks: {} }),
    configure: () => { calls += 1; return gate.promise },
  })
  const owner = { principal: { kind: 'owner' } }
  const res = () => ({ writeHead(status) { this.status = status }, end(body) { this.body = body } })
  const req = () => ({ method: 'POST', url: '/codex-dsh-bridge/ui/setup', headers: { 'content-type': 'application/json', host: '127.0.0.1:29852' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ confirm: true })) } })
  const first = res()
  const firstRun = handler.handler(req(), first, owner)
  await pause(10)
  const second = res()
  await handler.handler(req(), second, owner)
  assert.equal(second.status, 409)
  assert.equal(JSON.parse(second.body).error.code, 'BRIDGE_SETUP_BUSY')
  // GET while busy reports the running state without starting another run.
  const status = res()
  await handler.handler({ method: 'GET', url: req().url, headers: {} }, status, owner)
  assert.equal(JSON.parse(status.body).data.configuring, true)
  assert.equal(calls, 1)
  gate.resolve({ ok: true, message: 'done', output: '' })
  await firstRun
  assert.equal(first.status, 200)
  // After completion a new explicit request is accepted.
  const third = res()
  const handler2 = setupHandler({}, { readiness: () => ({ ready: true }), configure: async () => ({ ok: true }) })
  await handler2.handler(req(), third, owner)
  assert.equal(third.status, 200)
})

test('setup route surfaces external installation and installer failures without claiming readiness', async (t) => {
  const owner = { principal: { kind: 'owner' } }
  const res = () => ({ writeHead(status) { this.status = status }, end(body) { this.body = body } })
  const req = () => ({ method: 'POST', url: '/codex-dsh-bridge/ui/setup', headers: { 'content-type': 'application/json', host: '127.0.0.1:29852' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ confirm: true })) } })
  const external = setupHandler({}, {
    readiness: () => ({ ready: false, canConfigure: false, installation: 'external', checks: {} }),
    configure: async () => ({ ok: false, code: 'EXISTING_INSTALLATION', message: 'managed elsewhere', output: '' }),
  })
  const first = res()
  await external.handler(req(), first, owner)
  assert.equal(first.status, 409)
  assert.equal(JSON.parse(first.body).error.code, 'EXISTING_INSTALLATION')

  const failed = setupHandler({}, {
    readiness: () => ({ ready: false, canConfigure: true, checks: {} }),
    configure: async () => ({ ok: false, code: 'EXEC_FAILURE', message: 'installer failed', output: 'secret=[redacted]' }),
  })
  const second = res()
  await failed.handler(req(), second, owner)
  assert.equal(second.status, 422)
  assert.equal(JSON.parse(second.body).ok, false)

  const incomplete = setupHandler({}, {
    readiness: () => ({ ready: false, canConfigure: true, checks: { managedMcp: false } }),
    configure: async () => ({ ok: true, status: 0, output: 'finished' }),
  })
  const third = res()
  await incomplete.handler(req(), third, owner)
  assert.equal(third.status, 200)
  assert.equal(JSON.parse(third.body).ok, false)
  assert.equal(JSON.parse(third.body).error.code, 'BRIDGE_SETUP_INCOMPLETE')
  assert.equal(JSON.parse(third.body).data.readiness.ready, false)
})

test('native recovery times out, deduplicates abort-ignoring resume, and rejects late publication', async (t) => {
  const f = fixture(t)
  await f.runtime.release(await f.setup())
  f.nativeAgents.clear()
  const warnings = []
  const runtime = new NativeRuntime(f.ctx, { ...f.transport, logger: { warn: (s) => warnings.push(s) } }, f.journal, () => () => {}, { recoveryTimeoutMs: 10, recoveryBackoffMs: 60000 })
  t.after(() => runtime.stop())
  let resumes = 0, signal, resolveResume, disposals = 0
  f.ctx.agents.resume = (options) => {
    resumes += 1
    signal = options.signal
    return new Promise((resolve) => { resolveResume = resolve })
  }
  const row = { id: task.agent_id, session_id: task.session_id, team_id: task.team_id }
  runtime.sync({ agents: [row] })
  const first = runtime.recoveries.get(row.id)
  await pause(30)
  assert.equal(signal.aborted, true)
  assert.equal(runtime.recoveryError(row.id).code, 'NATIVE_RECOVERY_TIMEOUT')
  for (let i = 0; i < 10; i++) runtime.sync({ agents: [row] })
  assert.equal(resumes, 1)
  f.nativeAgents.set(f.agent.id, f.agent)
  resolveResume({ agent: f.agent, async dispose() { disposals += 1; f.nativeAgents.clear() } })
  await first.promise
  runtime.sync({ agents: [row] })
  assert.equal(resumes, 1)
  assert.equal(disposals, 1)
  assert.equal(runtime.roots.size, 0)
  assert.deepEqual(warnings, ['[codex-dsh-bridge] NATIVE_RECOVERY_TIMEOUT: native Session recovery did not complete; other commands remain available'])
})

test('the Host keeps authenticated command polling while native Session resume is hung', async (t) => {
  const dir = temp(t)
  const token = randomBytes(32).toString('base64url')
  writeFileSync(join(dir, 'dsh-host-key'), token, { mode: 0o600 })
  const profile = join(dir, 'profile')
  new NativeJournal(dir, profile).record({ kind: 'root', agentId: task.agent_id, teamId: task.team_id, sessionId: task.session_id, createdAt: 72 })
  let polls = 0, resumes = 0, resumeSignal
  const receipt = Promise.withResolvers()
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    let data = {}
    if (url.endsWith('/v1/dsh/state')) data = { agents: [{ id: task.agent_id, team_id: task.team_id, session_id: task.session_id }] }
    if (url.endsWith('/v1/dsh/commands')) {
      polls += 1
      data = polls === 1 ? [taskCmd, { id: 'other-command', kind: 'message.ack', payload: { agent_id: 'unrelated' } }] : []
    }
    if (url.endsWith('/other-command/complete')) receipt.resolve(JSON.parse(options.body))
    return new Response(JSON.stringify({ ok: true, data }))
  })
  const ctx = { ...eventsBus(), get: (key) => key === 'profileContext' ? { dir: profile } : undefined, agents: {
    get() {}, resume(opts) { resumes += 1; resumeSignal = opts.signal; return new Promise(() => {}) },
  } }
  const host = apply(ctx, { dataDir: dir, coordinatorUrl: 'http://127.0.0.1:43849' })
  t.after(() => host.stop())
  assert.ok((await Promise.race([receipt.promise, pause(1500).then(() => null)]))?.ok)
  for (let i = 0; i < 10 && polls < 2; i++) await pause(50)
  assert.ok(polls >= 2)
  assert.equal(resumes, 1)
  assert.equal(fetch.mock.calls.some(({ arguments: [url] }) => url.endsWith('/cmd-task/complete')), false)
  assert.ok(fetch.mock.calls.filter(({ arguments: [url] }) => url.endsWith('/v1/dsh/commands')).every(({ arguments: [, init] }) => init.headers.authorization === `Bearer dsh.${token}`))
  await host.stop()
  assert.equal(resumeSignal.aborted, true)
})

test('ready recovery handles have a persistent bounded status and do not duplicate a cooldown projection', async (t) => {
  const f = fixture(t)
  const rec = await f.setup()
  assert.deepEqual(f.runtime.recoverySummary(), [{agent_id:task.agent_id, state:'ready', code:'READY', failures:0, native_started:true, native_settled:true}])
  f.runtime.recoveries = new Map([[task.agent_id, {sessionId:task.session_id, working:false, nativeStarted:true, failures:2, retryAt:Date.now()+60000, code:'NATIVE_RECOVERY_TIMEOUT'}]])
  assert.equal(f.runtime.recoveryStatus()[0].state,'cooldown')
  assert.equal(f.runtime.recoverySummary().length,1)
  assert.equal(f.runtime.recoverySummary()[0].failures,2)
  assert.deepEqual(Object.keys(f.runtime.recoverySummary()[0]).sort(), ['agent_id','code','failures','native_settled','native_started','state'])
  f.runtime.recoveries.clear()
  assert.equal(f.runtime.recoverySummary()[0].state,'ready')
  await f.runtime.release(rec)
  assert.deepEqual(f.runtime.recoverySummary(), [])
})

test('the collaboration panel heading carries a Star on GitHub link that opens externally and stays theme-native', () => {
  // The client bundle is plain browser JavaScript loaded through DSH's module
  // loader; exercise its factory with a stub React that records the tree.
  const source = readFileSync(new URL('../packages/dsh-plugin/client.js', import.meta.url), 'utf8')
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useState: (initial) => [initial, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useSyncExternalStore: (_sub, _getSnapshot, getServerSnapshot) => getServerSnapshot ? getServerSnapshot() : { active: 'zh-CN' },
  }
  let definition
  const window = { __ModuleLoader__: { load(def) { definition = def } } }
  new Function('window', source)(window)
  assert.equal(definition.id, '@ztr66/codex-dsh-bridge')
  const module = definition.factory((name) => { assert.equal(name, 'react'); return React })

  // Register into stub slots and capture the main panel component.
  let Page
  const ctx = {
    locale: { subscribe: () => () => {}, getSnapshot: () => ({ active: 'zh-CN' }) },
    slots: {
      inject: (_name, fn) => fn(),
      register: (spec, component) => {
        if (spec.name === 'sidebar.panellist') assert.equal(spec.label().toString(), 'Codex 协作管理')
        if (spec.name === 'main') Page = component
        return () => {}
      },
    },
  }
  module.apply(ctx)
  assert.equal(typeof Page, 'function')
  const tree = Page()
  // Run the board render once so the heading and its Star link are built.
  const placeholder = tree.type({ ctx })
  assert.ok(placeholder && placeholder.props && placeholder.props.className === 'cdb-panel')
  const css = source.match(/const css = `([\s\S]*?)`;/)[1]
  assert.match(css, /\.cdb-star\{[^}]*text-decoration:none[^}]*\}/)
  assert.match(css, /\.cdb-star svg\{[^}]*width:16px;height:16px[^}]*\}/)
  assert.doesNotMatch(css, /https?:\/\//, 'styles never load remote assets')
  // While loading, the placeholder panel children still include the heading;
  // verify the rendered anchor carries the external-link contract.
  const rendered = JSON.stringify(placeholder, (key, value) => typeof value === 'function' ? '[fn]' : value)
  assert.match(rendered, /cdb-btn cdb-star/)
  const link = source.match(/h\('a', \{ className: 'cdb-btn cdb-star'[\s\S]*?Star on GitHub'\)\)/)[0]
  assert.match(link, /href: repoUrl/)
  assert.match(link, /target: '_blank'/)
  assert.match(link, /rel: 'noopener noreferrer'/)
  assert.match(source, /const repoUrl = 'https:\/\/github\.com\/ZTR66\/codex-dsh-bridge'/)
  assert.match(link, /'aria-label': tr\(/)
  assert.match(link, /title: tr\(/)
  assert.match(link, /'aria-hidden': true/)
  assert.match(link, /Star 仓库/)
  assert.match(link, /Star on GitHub/)
})
