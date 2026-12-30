import { delay, fail, isProvenRoot, nativeInputIds, userMessage, validAttempt, validId } from './bridge-host.js'

const q = encodeURIComponent
const ownedInput = (rec, entry) => entry?.agentId === rec.agentId && entry?.sessionId === rec.sessionId
const sameAttempt = (a, b) => a?.taskId === b?.taskId && a?.attempt === b?.attempt

/**
 * Resolve the Agent preset a bridge root should compose under. DSH Desktop's
 * Web surface disables the base-plane tool rows and lets each session mount an
 * Agent preset (standard/ptc/cordis) that owns subagent, send_message,
 * wait_agent and list_agents. Prefer the deployment's configured default (or
 * its selected default) and fall back to the shipped `standard` preset.
 * Returns undefined when the running DSH build has no agent-preset registry.
 */
export async function resolveAgentPreset(ctx) {
  const presets = ctx.get?.('agentPresets')
  if (!presets || typeof presets.resolve !== 'function') return undefined
  try { const resolved = await presets.resolve(undefined); if (typeof resolved?.id === 'string' && resolved.id) return resolved.id } catch {}
  const fallback = typeof presets.defaultId === 'string' && presets.defaultId ? presets.defaultId : 'standard'
  try { const resolved = await presets.resolve(fallback); if (typeof resolved?.id === 'string' && resolved.id) return resolved.id } catch {}
  return undefined
}

/** Native-only operations; coordinator data cannot confer Host-side Agent ownership. */
export class NativeRuntime {
  constructor(ctx, transport, journal, registerTools, { recoveryTimeoutMs = 10000, recoveryBackoffMs = 60000 } = {}) {
    this.ctx = ctx
    this.transport = transport
    this.journal = journal
    this.registerTools = registerTools
    this.roots = new Map()
    this.observations = []
    this.flushing = null
    this.releasing = new Set()
    this.recoveries = new Map()
    this.recoveryTimeoutMs = recoveryTimeoutMs
    this.recoveryBackoffMs = recoveryBackoffMs
    this.stopped = false
  }

  assertLive(rec, ...actors) {
    const actual = actors.length ? actors[0] : rec?.agent
    if (this.stopped || !rec || actual !== rec.agent || this.roots.get(rec.agentId) !== rec || this.ctx.agents.get(rec.sessionId) !== actual || !isProvenRoot(actual, rec.provenance)) {
      throw fail('NATIVE_AGENT_NOT_OWNED', 'No exact live bridge-owned root Agent')
    }
    return actual
  }

  identity(rec, ...actors) {
    return this.readIdentity(rec, actors.length ? actors[0] : rec?.agent)
  }

  async readIdentity(rec, actual, signal) {
    this.assertLive(rec, actual)
    const identity = await this.transport.call('POST', '/v1/dsh/identity', { session_id: rec.sessionId }, { signal })
    signal?.throwIfAborted()
    this.assertLive(rec, actual)
    if (!identity?.authorized || identity.agent_id !== rec.agentId || identity.team_id !== rec.teamId) {
      const released = this.release(rec).catch((error) => this.transport.logger?.debug?.(error.message)).finally(() => this.releasing.delete(released))
      this.releasing.add(released)
      throw fail('NATIVE_AGENT_REVOKED', 'Coordinator revoked this bridge-owned Agent')
    }
    rec.identity = identity
    return identity
  }

  async attach(row, handle, { authorize = !!row.session_id, signal } = {}) {
    const agent = handle?.agent ?? this.ctx.agents.get(row.session_id)
    const provenance = this.journal.roots.get(row.id)
    if (signal?.aborted || provenance?.teamId !== row.team_id || !isProvenRoot(agent, provenance) || this.ctx.agents.get(agent.id) !== agent || this.stopped) {
      await handle?.dispose()
      signal?.throwIfAborted()
      throw fail('NATIVE_PROVENANCE_MISMATCH', 'Native Session cannot be attributed to this bridge-owned root')
    }
    const rec = { agent, handle, provenance, agentId: row.id, sessionId: agent.id, teamId: row.team_id, disposers: [], ready: false,
      nativeIds: new Set(), turns: new Map(), starts: new Map(), tools: new Map(), children: new Map(), reservations: new Map() }
    this.roots.set(row.id, rec)
    const onAbort = () => this.releaseSoon(rec)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const live = []
      let replaying = true
      rec.disposers.push(agent.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || this.roots.get(rec.agentId) !== rec) return
        if (replaying) live.push(event)
        else this.onEvent(rec, event)
      }))
      rec.disposers.push(agent.ctx.on('agent/inbox/claimed', (p) => {
        if (p.agent !== agent || this.roots.get(rec.agentId) !== rec) return
        this.correlate(rec, this.journal.inputs.get(p.message.id), p.turn)
      }))
      const events = await agent.session.readEvents(0)
      signal?.throwIfAborted()
      this.assertLive(rec)
      // First establish the actual turns that consumed an input, then publish the matching history in order.
      const queues = { 'next-turn': [], 'next-step': [] }
      let turn
      for (const event of events) {
        const d = event.data
        if (event.type === 'turn/start') turn = d.turn
        if (event.type === 'agent/inbox/spliced' && Object.hasOwn(queues, d.target) && Number.isSafeInteger(d.start)) {
          const removed = queues[d.target].splice(d.start, d.removedCount ?? 0, ...nativeInputIds(event))
          // In the installed native loop a non-canceled removal is a driver claim.
          // Reconstruct it from persisted events, never from an in-memory turn number after restart.
          if (turn && d.outcome !== 'canceled') for (const id of removed) this.correlate(rec, this.journal.inputs.get(id), turn)
        }
        if (event.type === 'user/message' && turn) this.correlate(rec, this.journal.inputs.get(d.id), turn)
        if (event.type === 'turn/end') turn = undefined
      }
      for (const event of events) this.onEvent(rec, event)
      const lastSeq = events.at(-1)?.seq ?? -1
      replaying = false
      for (const event of live) if (event.seq > lastSeq) this.onEvent(rec, event)
      if (authorize) await this.registerIfAuthorized(rec, signal)
      await this.attachWorkspaceBestEffort(rec, row.cwd, signal)
      signal?.throwIfAborted()
      rec.ready = true
      return rec
    } catch (error) { await this.releaseSoon(rec); throw error }
    finally { signal?.removeEventListener('abort', onAbort) }
  }

  /**
   * A bridge-created Session joins its workspace accounting slot through
   * attachSession: the Host startup header index only covers sessions that
   * existed before Host start. Workspace creation stays with the coordinator
   * (workspace.ensure), so a missing workspace here is a skip, and any failure
   * is a warning — accounting must never fail creation or recovery.
   */
  async attachWorkspaceBestEffort(rec, cwd, signal) {
    try {
      signal?.throwIfAborted()
      const wr = this.ctx.get?.('workspaceRegistry')
      if (!wr?.resolveByPath || typeof cwd !== 'string' || !cwd) return rec
      const workspace = await wr.resolveByPath(cwd)
      if (!workspace) return rec
      // resolveBySession is synchronous today; await keeps this correct if it ever returns a promise.
      if ((await wr.resolveBySession?.(rec.sessionId))?.id !== workspace.id) await workspace.attachSession?.(rec.sessionId)
    } catch (error) {
      this.transport.logger?.warn?.('[codex-dsh-bridge] workspace attach failed: ' + (error?.code || error?.message || error))
    }
    return rec
  }

  async registerIfAuthorized(rec, signal) {
    const identity = await this.readIdentity(rec, rec.agent, signal)
    const collaboration = identity.collaboration === true
    if (!rec.unregisterTools || rec.toolCollaboration !== collaboration) {
      this.dropTools(rec)
      rec.unregisterTools = this.registerTools(rec, collaboration)
      rec.toolCollaboration = collaboration
    }
    return rec
  }

  async recover(row, { authorize = true, signal = this.transport.abort.signal } = {}) {
    signal.throwIfAborted()
    const previous = this.roots.get(row.id)
    if (previous?.ready && this.ctx.agents.get(previous.sessionId) === previous.agent && previous.sessionId === row.session_id) return previous
    if (previous) await this.release(previous)
    signal.throwIfAborted()
    const prov = this.journal.roots.get(row.id)
    if (!prov || prov.sessionId !== row.session_id || prov.teamId !== row.team_id || !this.journal.profile) throw fail('NATIVE_PROVENANCE_MISMATCH', 'No recorded bridge ownership in this DSH profile; Session was not resumed')
    const existing = this.ctx.agents.get(prov.sessionId)
    if (existing) return this.attach(row, undefined, { authorize, signal })
    const presets = this.ctx.get?.('agentPresets')
    const defaultPreset = await resolveAgentPreset(this.ctx)
    const handle = await this.ctx.agents.resume({ resumeSessionId: prov.sessionId, signal,
      setup: async (agentCtx, agent) => {
        signal.throwIfAborted()
        if (!isProvenRoot(agent, prov)) throw fail('NATIVE_PROVENANCE_MISMATCH', 'Persisted native Session is not the recorded root')
        // Re-mount the Agent preset on resume, mirroring DSH's own session
        // controller. Sessions created before presets were recorded have no
        // header preset, so they recover under the deployment default and gain
        // the native subagent/messaging tools again.
        if (presets && typeof presets.mount === 'function') {
          let recorded
          try { recorded = agent.session.header?.agentPreset } catch {}
          const presetId = typeof recorded === 'string' && recorded ? recorded : defaultPreset
          if (presetId) await presets.mount(agentCtx, presetId)
        }
      },
    })
    return this.attach(row, handle, { authorize, signal })
  }

  sync(state) {
    if (this.stopped || !Array.isArray(state?.agents)) return
    const rows = new Map(state.agents.map((a) => [a.id, a]))
    for (const [id, attempt] of this.recoveries) {
      const row = rows.get(id)
      if (row?.archived || (row?.session_id && row.session_id !== attempt.sessionId)) this.abortRecovery(id)
    }
    for (const rec of this.roots.values()) {
      const row = rows.get(rec.agentId)
      if (row?.archived || (row?.session_id && row.session_id !== rec.sessionId)) this.releaseSoon(rec)
      // An asynchronously fetched snapshot may simply predate a fresh claim. Check identity, not absence alone.
      else if (!row && rec.identity && rec.ready) this.scheduleRecovery({ id: rec.agentId, team_id: rec.teamId, session_id: rec.sessionId })
    }
    for (const row of rows.values()) if (!row.archived && row.session_id && this.journal.roots.get(row.id)) this.scheduleRecovery(row)
  }

  scheduleRecovery(row, { authorize = true } = {}) {
    if (this.stopped) return
    const prior = this.recoveries.get(row.id)
    // Keep an abort-ignoring native operation fenced until it really settles; do not open a second writer.
    if (prior?.working || (prior?.sessionId === row.session_id && prior.retryAt > Date.now())) return prior
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.transport.abort.signal])
    const attempt = { sessionId: row.session_id, working: true, controller, retryAt: 0, failures: prior?.failures ?? 0, nativeStarted: false }
    this.recoveries.set(row.id, attempt)
    const diagnose = (code) => {
      if (this.stopped || attempt.code) return
      attempt.code = code
      attempt.failures += 1
      attempt.retryAt = Date.now() + Math.min(this.recoveryBackoffMs * 2 ** (attempt.failures - 1), 300000)
      this.transport.logger?.warn?.(`[codex-dsh-bridge] ${code}: native Session recovery did not complete; other commands remain available`)
    }
    const timer = setTimeout(() => {
      diagnose('NATIVE_RECOVERY_TIMEOUT')
      controller.abort(fail('NATIVE_RECOVERY_TIMEOUT', 'Native Session recovery exceeded its deadline'))
    }, this.recoveryTimeoutMs)
    timer.unref?.()
    attempt.promise = Promise.resolve().then(async () => {
      const existing = this.roots.get(row.id)
      const alreadyLive = existing?.ready && existing.sessionId === row.session_id && this.ctx.agents.get(existing.sessionId) === existing.agent
      attempt.nativeStarted = true
      const rec = await this.recover(row, { authorize, signal })
      if (alreadyLive && authorize) await this.registerIfAuthorized(rec, signal)
      signal.throwIfAborted()
    }).catch((error) => {
      if (!signal.aborted) diagnose(error?.code === 'NATIVE_PROVENANCE_MISMATCH' ? 'NATIVE_PROVENANCE_MISMATCH' : 'NATIVE_RECOVERY_FAILED')
    }).finally(() => {
      clearTimeout(timer)
      attempt.working = false
      if (!attempt.code && this.recoveries.get(row.id) === attempt) this.recoveries.delete(row.id)
    })
    return attempt
  }

  abortRecovery(id) {
    const attempt = this.recoveries.get(id)
    if (!attempt) return
    if (attempt.working) attempt.controller.abort(fail('NATIVE_RECOVERY_ABORTED', 'Native Session recovery was superseded'))
    else this.recoveries.delete(id)
  }

  recoveryError(id) {
    const attempt = this.recoveries.get(id)
    if (attempt?.code) return fail(attempt.code, 'Native Session recovery did not complete; no native operation was invoked')
  }

  /** Fixed status projection only. Never return native exceptions, messages, paths, or handles. */
  recoveryStatus() {
    return [...this.recoveries.entries()].map(([agent_id, attempt]) => ({
      agent_id,
      state: attempt.code ? 'cooldown' : attempt.working ? 'recovering' : 'settled_without_ready_handle',
      code: attempt.code ?? (attempt.working ? 'NEEDS_ATTACH' : 'SESSION_UNAVAILABLE'),
      failures: attempt.failures,
      retry_in_ms: Math.max(0, attempt.retryAt - Date.now()),
      native_started: attempt.nativeStarted === true,
      native_settled: attempt.working === false,
    }))
  }
  recoverySummary() {
    const report = this.recoveryStatus().map(({ retry_in_ms: _retry, ...safe }) => safe);
    const included = new Set(report.map((r) => r.agent_id));
    for (const [id, rec] of this.roots) if (!included.has(id)) report.push({ agent_id: id, state: rec.ready ? "ready" : "attaching", code: rec.ready ? "READY" : "ATTACHING", failures: 0, native_started: true, native_settled: true });
    return report;
  }

  releaseSoon(rec) {
    if (rec.releasing) return rec.releasing
    const operation = this.release(rec).catch(() => {}).finally(() => this.releasing.delete(operation))
    rec.releasing = operation
    this.releasing.add(operation)
    return operation
  }

  async release(rec) {
    if (this.roots.get(rec.agentId) === rec) this.roots.delete(rec.agentId)
    this.dropTools(rec)
    for (const off of rec.disposers.splice(0).reverse()) { try { off?.() } catch {} }
    const handle = rec.handle
    rec.handle = undefined
    if (handle) await handle.dispose()
  }

  dropTools(rec) {
    try { rec.unregisterTools?.() } catch {}
    rec.unregisterTools = undefined
    rec.toolCollaboration = undefined
  }

  async stop() {
    this.stopped = true
    for (const id of this.recoveries.keys()) this.abortRecovery(id)
    for (const rec of this.roots.values()) this.releaseSoon(rec)
    // Do not await a driver which ignores teardown; it is no longer authorized and late handles are disposed by attach().
    let timer
    await Promise.race([Promise.allSettled([...this.releasing]), new Promise((resolve) => { timer = setTimeout(resolve, 1000) })])
    clearTimeout(timer)
  }

  remember(rec, c, inputKind, taskId, attempt, toolsOnly = false) {
    const nativeId = c.payload.native_id
    const old = this.journal.inputs.get(nativeId)
    if (old && (!ownedInput(rec, old) || old.commandId !== c.id || old.inputKind !== inputKind || old.taskId !== taskId || old.attempt !== attempt)) throw fail('NATIVE_ID_COLLISION', 'Stable native input identifier belongs to a different command')
    if (old) return old
    return this.journal.record({ kind: 'input', nativeId, inputKind, commandId: c.id, agentId: rec.agentId, sessionId: rec.sessionId, ...(taskId === undefined ? {} : { taskId, attempt }), ...(toolsOnly ? { toolsOnly } : {}) })
  }

  receipt(rec, id) {
    const agent = this.assertLive(rec)
    return rec.nativeIds.has(id) || agent.inbox?.nextTurn?.some((m) => m.id === id) || agent.inbox?.nextStep?.some((m) => m.id === id)
  }

  correlate(rec, entry, turn) {
    if (!ownedInput(rec, entry) || !entry.taskId || !validAttempt(turn)) return
    const old = rec.turns.get(turn)
    // Never attribute a turn that claims inconsistent task attempts to either one.
    if (old === null || (old && !sameAttempt(old, entry))) { rec.turns.set(turn, null); return }
    if (old) return
    rec.turns.set(turn, entry)
    const start = rec.starts.get(turn)
    if (start) this.emit(rec, 'turn.start', { turn, native_id: entry.nativeId }, start.seq, entry)
  }

  onEvent(rec, event) {
    const d = event.data || {}
    for (const id of nativeInputIds(event)) rec.nativeIds.add(id)
    if (event.type === 'turn/start') { rec.openTurn = d.turn; rec.starts.set(d.turn, event) }
    if (event.type === 'user/message' && rec.openTurn) this.correlate(rec, this.journal.inputs.get(d.id), rec.openTurn)
    if (event.type === 'tool/call') rec.tools.set(d.callId, d.name)
    const task = rec.turns.get(d.turn)
    if (task) {
      const turn = d.turn
      switch (event.type) {
        case 'turn/start': this.emit(rec, 'turn.start', { turn, native_id: task.nativeId }, event.seq, task); break
        case 'step/start': this.emit(rec, 'step.start', { turn, step: d.step }, event.seq, task); break
        case 'tool/call': this.emit(rec, 'tool.call', { turn, name: d.name, callId: d.callId, arguments_chars: String(d.arguments || '').length }, event.seq, task); break
        case 'tool/result': {
          const id = d.message?.toolCallId
          this.emit(rec, 'tool.result', { turn, name: rec.tools.get(id), callId: id, call_id: id, isError: !!d.message?.isError || !!d.error, errorCode: d.error?.code }, event.seq, task)
          break
        }
        case 'assistant/message':
          if (d.usage) this.emit(rec, 'usage', { turn, usage: d.usage, model: d.message?.source?.model, provider: d.message?.source?.provider }, event.seq, task)
          break
        case 'turn/end': {
          const reason = d.reason || { kind: 'unknown' }
          this.emit(rec, 'turn.end', { turn, reason: { kind: reason.kind || String(reason), detail: reason.kind === 'error' ? { message: reason.error?.message, code: reason.error?.code } : undefined } }, event.seq, task)
          break
        }
      }
    }
    if (event.type === 'tool/result') rec.tools.delete(d.message?.toolCallId)
    if (event.type === 'turn/end') {
      if (!task) {
        const start = rec.starts.get(d.turn)
        if (start) this.emit(rec, 'turn.start', { turn: d.turn }, start.seq)
        this.emit(rec, 'turn.end', { turn: d.turn, reason: { kind: d.reason?.kind ?? 'unknown' } }, event.seq)
      }
      rec.openTurn = undefined
      rec.starts.delete(d.turn)
      if (task && sameAttempt(task, rec.toolsOnlyPending)) rec.toolsOnlyPending = undefined
    }
  }

  emit(rec, kind, data, seq, task) {
    this.observations.push({ teamId: rec.teamId, agentId: rec.agentId, sessionId: rec.sessionId, kind, data, seq, ...(task ? { taskId: task.taskId, attempt: task.attempt } : {}) })
  }

  async flush() {
    if (!this.flushing && this.observations.length) {
      this.flushing = (async () => {
        while (this.observations.length && !this.stopped) {
          const items = this.observations.slice(0, 100)
          await this.transport.call('POST', '/v1/dsh/observations', { items })
          this.observations.splice(0, items.length)
        }
      })().finally(() => { this.flushing = null })
    }
    await this.flushing
  }

  currentTurn(rec) {
    const agent = this.assertLive(rec)
    const state = this.ctx.agents.turnBoundaryOf(agent.session)
    return agent.status === 'running' && state?.openTurnStartSeq != null && validAttempt(state.lastTurn) ? state.lastTurn : undefined
  }

  execution(rec) {
    const turn = this.currentTurn(rec)
    const entry = rec.turns.get(turn)
    return entry && { task_id: entry.taskId, attempt: entry.attempt, native_turn: turn }
  }

  restrictToCollaborationTools(rec) {
    if (rec.toolsOnlyPending) return true
    const task = rec.turns.get(this.currentTurn(rec))
    if (task) return this.journal.restrictedTasks.has(`${rec.agentId}/${task.taskId}/${task.attempt}`)
    // A message-only wake is not a new authorization. Preserve stricter task
    // policy until the next explicit task, including after journal recovery.
    return this.journal.latestTaskPolicy.get(rec.agentId) === true
  }

  async startTask(rec, c, buildPrompt) {
    const p = c.payload
    const agent = this.assertLive(rec)
    if (p.agent_id !== rec.agentId || !validId(c.id) || !validId(p.task_id) || !validAttempt(p.attempt) || !validId(p.native_id) || (p.session_id !== undefined && p.session_id !== rec.sessionId)) {
      throw fail('INVALID_TASK_COMMAND', 'Invalid task dispatch identifiers or attempt')
    }
    const t = await this.transport.call('GET', `/v1/dsh/tasks/${q(p.task_id)}?session_id=${q(rec.sessionId)}`)
    if (t?.task_id !== p.task_id || t.agent_id !== rec.agentId || t.session_id !== rec.sessionId || t.team_id !== rec.teamId || t.attempt !== p.attempt || typeof t.task !== 'string' || !t.task.trim()) {
      throw fail('INVALID_TASK_DETAIL', 'Task detail did not match the owned Session, attempt, or non-empty prompt')
    }
    const old = this.journal.inputs.get(p.native_id)
    if (old && (!ownedInput(rec, old) || old.commandId !== c.id || old.inputKind !== 'task' || old.taskId !== p.task_id || old.attempt !== p.attempt)) throw fail('NATIVE_ID_COLLISION', 'Stable task input identifier was reused')
    if (old && this.receipt(rec, p.native_id)) return { accepted: true, native_id: p.native_id, replay: true }
    if (old) throw fail('NATIVE_DISPATCH_UNCERTAIN', 'Prior task dispatch has no native receipt; not issuing a duplicate turn')
    const prompt = buildPrompt(t)
    this.assertLive(rec)
    const seq = agent.session.seq
    if (!Number.isSafeInteger(seq) || seq < 0) throw fail('NATIVE_SEQUENCE_UNAVAILABLE', 'Cannot prove native Session sequence')
    const grant = await this.transport.call('POST', '/v1/dsh/task-dispatch', {
      command_id: c.id, agent_id: rec.agentId, task_id: p.task_id, session_id: rec.sessionId, attempt: p.attempt, baseline_seq: seq - 1, native_id: p.native_id,
    })
    if (grant?.dispatch !== true) {
      if (grant?.reason === 'already_reserved') throw fail('NATIVE_DISPATCH_UNCERTAIN', 'Coordinator already reserved this dispatch but no native receipt exists; not issuing a duplicate turn')
      throw fail('NATIVE_DISPATCH_NOT_GRANTED', 'Coordinator did not grant task dispatch; no native turn started')
    }
    this.assertLive(rec)
    if (agent.session.seq !== seq) throw fail('NATIVE_BASELINE_CHANGED', 'Native Session advanced while authorizing dispatch; no turn started')
    const toolsOnly = Array.isArray(t.constraints) && t.constraints.includes('bridge:only-collaboration-tools')
    const input = this.remember(rec, c, 'task', p.task_id, p.attempt, toolsOnly)
    if (toolsOnly) rec.toolsOnlyPending = input
    try { agent.followup(userMessage(p.native_id, prompt)) } catch { if (!this.receipt(rec, p.native_id)) throw fail('NATIVE_DISPATCH_UNCERTAIN', 'Native followup did not return a verifiable receipt') }
    if (!this.receipt(rec, p.native_id)) throw fail('NATIVE_DISPATCH_UNCERTAIN', 'Native followup did not commit the identified input')
    return { accepted: true, native_id: p.native_id }
  }

  async deliver(rec, c) {
    const p = c.payload
    const agent = this.assertLive(rec)
    if (p.receiver_id !== rec.agentId || !validId(c.id) || !validId(p.message_id) || !validId(p.native_id) || typeof p.wake_allowed !== 'boolean' || (p.session_id !== undefined && p.session_id !== rec.sessionId)) {
      throw fail('INVALID_MESSAGE_COMMAND', 'Invalid message delivery identifiers or wake policy')
    }
    const m = await this.transport.call('GET', `/v1/dsh/team-message?session_id=${q(rec.sessionId)}&message_id=${q(p.message_id)}`)
    if (m?.message_id !== p.message_id || m.team_id !== rec.teamId || typeof m.content !== 'string' || !m.content.trim() || (m.receiver_id !== rec.agentId && !m.deliveries?.some((d) => d.receiver_id === rec.agentId))) throw fail('INVALID_MESSAGE_DETAIL', 'Message detail did not match the owned receiver')
    if (m.mode === 'silent') return { accepted: true, recorded: true }
    if (!['notify', 'wake', 'request'].includes(m.mode) || (p.mode !== undefined && p.mode !== m.mode) || (c.kind === 'message.wake' && m.mode === 'notify') || ['revoked', 'processed'].includes(m.delivery_status)) throw fail('INVALID_MESSAGE_DETAIL', 'Message mode or delivery state does not authorize native delivery')
    let taskId, attempt
    if (p.task_id !== undefined || p.attempt !== undefined) {
      if (c.kind !== 'message.wake' || m.sender_id !== 'codex' || !validId(m.reply_to) || m.task_id !== p.task_id || !validId(p.task_id) || !validAttempt(p.attempt)) throw fail('INVALID_TASK_CONTINUATION', 'Incoming message is not the verified Codex reply for this attempt')
      taskId = p.task_id
      attempt = p.attempt
    }
    const old = this.journal.inputs.get(p.native_id)
    // A manual retry can hold a different command id but must never redeliver the same native input.
    if (old && (!ownedInput(rec, old) || old.messageId !== p.message_id || old.inputKind !== 'message' || old.taskId !== taskId || old.attempt !== attempt)) throw fail('NATIVE_ID_COLLISION', 'Stable message input identifier was reused')
    if (old && this.receipt(rec, p.native_id)) return { accepted: true, native_id: p.native_id, replay: true }
    if (old || m.delivery_status === 'delivered') throw fail('NATIVE_DELIVERY_UNCERTAIN', 'Prior message delivery has no native receipt; not redelivering')
    this.assertLive(rec)
    const method = c.kind !== 'message.wake' || m.mode === 'notify' ? 'inject'
      : this.currentTurn(rec) !== undefined && p.wake_allowed ? 'steer'
      : !p.wake_allowed || this.currentTurn(rec) !== undefined ? 'inject'
      : agent.status === 'idle' ? 'followup' : null
    if (!method) throw fail('NATIVE_DELIVERY_UNCERTAIN', 'Native driver is between verified turns; no wake or steering was issued')
    this.journal.record({ kind: 'input', inputKind: 'message', nativeId: p.native_id, messageId: p.message_id, commandId: c.id,
      agentId: rec.agentId, sessionId: rec.sessionId, ...(taskId ? { taskId, attempt } : {}) })
    try { agent[method](userMessage(p.native_id, `【协作消息 ${m.mode}｜来自 ${m.sender_id}｜id=${m.message_id}】\n${m.content}`)) }
    catch { if (!this.receipt(rec, p.native_id)) throw fail('NATIVE_DELIVERY_UNCERTAIN', 'Native delivery did not return a verifiable receipt') }
    if (!this.receipt(rec, p.native_id)) throw fail('NATIVE_DELIVERY_UNCERTAIN', 'No committed native inbox receipt')
    return { accepted: true, native_id: p.native_id }
  }

  async cancel(rec, p) {
    const agent = this.assertLive(rec)
    if (p.agent_id !== rec.agentId || !validId(p.task_id) || !validAttempt(p.attempt) || (p.session_id !== undefined && p.session_id !== rec.sessionId)) {
      throw fail('INVALID_TASK_COMMAND', 'Cancellation does not identify the owned Agent task attempt')
    }
    const turn = this.currentTurn(rec)
    const entry = rec.turns.get(turn)
    const same = (v) => v?.taskId === p.task_id && v.attempt === p.attempt
    // Never cancel an unrelated native turn just because it shares the Session.
    if (turn !== undefined && !same(entry)) return { accepted: false, native_confirmed: false }
    const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])]
    for (const m of pending) {
      const input = this.journal.inputs.get(m.id)
      if (ownedInput(rec, input) && same(input)) agent.inbox.remove(m.id)
    }
    if (turn !== undefined) agent.cancel({ kind: 'hook', reason: String(p.reason || 'codex-dsh-bridge cancel') }, { keepInbox: true })
    if (typeof agent.whenIdle !== 'function') return { accepted: true, native_confirmed: false }
    const quiescent = await Promise.race([agent.whenIdle().then(() => true, () => false), delay(1000).then(() => false)])
    return { accepted: true, native_confirmed: quiescent && this.ctx.agents.get(rec.sessionId) === agent && agent.status === 'idle' && this.currentTurn(rec) === undefined }
  }
}
