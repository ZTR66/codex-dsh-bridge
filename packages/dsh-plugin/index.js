/** Host adapter for Codex × DSH. Only DSH's native Agent drives model turns. */
import { BridgeTransport, NativeJournal, delay, fail, isProvenRoot, validId } from './lib/bridge-host.js'
import { NativeRuntime, resolveAgentPreset } from './lib/native-runtime.js'
import { installTools, isBridgeTool } from './lib/tools.js'
import { basename, isAbsolute } from 'node:path'
import { localReadiness, runLocalConfigure } from './lib/bootstrap.js'

// Must equal the npm package name so DSH wires the bundle row to this module.
export const name = '@ztr66/codex-dsh-bridge'
export const inject = ['tools', 'agents']

const q = encodeURIComponent
const route = '/codex-dsh-bridge/ui/overview'
const deferred = Symbol('wait for native recovery')

function registerDashboard(ctx, transport, config) {
  if (config.dashboard === false) return
  ctx.inject?.(['webServer'], (scope) => {
    const ws = scope.get?.('webServer') ?? scope.webServer
    if (!ws?.register) return
    const off = ws.register({ kind: 'exact', path: route, auth: 'required',
      async handler(req, res, peer) {
        const reply = (status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)) }
        if (peer?.principal?.kind !== 'owner') return reply(403, { ok: false, error: { code: 'BRIDGE_UI_FORBIDDEN' } })
        if (req.method !== 'GET') return reply(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
        try {
          const team = new URL(req.url || route, 'http://127.0.0.1').searchParams.get('team_id')
          if (team !== null && !validId(team)) return reply(400, { ok: false, error: { code: 'INVALID_TEAM' } })
          const data = await transport.call('GET', route + (team ? `?team_id=${q(team)}` : ''), undefined, { signal: peer.signal, timeoutMs: 12000 })
          return reply(200, { ok: true, data: { ...data, can_open_sessions: true } })
        } catch {
          return reply(503, { ok: false, error: { code: 'BRIDGE_UI_UNAVAILABLE', message: 'Local bridge overview is unavailable' } })
        }
      },
    })
    scope.effect?.(() => off)
  })
}

// Local-machine configuration: the plugin is installed by DSH, but the
// coordinator process, Codex MCP entry and Codex skill are separate. Expose
// readiness for the panel; the mutating configure action requires an explicit
// owner POST (never runs automatically on load).
export function setupHandler(config = {}, deps = {}) {
  const read = deps.readiness || localReadiness
  const configure = deps.configure || runLocalConfigure
  let running = false
    const readBody = async (req) => {
      let size = 0
      let raw = ''
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) throw fail('BRIDGE_SETUP_BODY_TOO_LARGE', '请求体过大')
        raw += chunk.toString('utf8')
      }
      if (!raw.trim()) return {}
      try { return JSON.parse(raw) } catch { throw fail('BRIDGE_SETUP_BAD_JSON', '请求格式不正确') }
    }
  return {
      async handler(req, res, peer) {
        const reply = (status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)) }
        if (peer?.principal?.kind !== 'owner') return reply(403, { ok: false, error: { code: 'BRIDGE_UI_FORBIDDEN' } })
        const method = req.method || 'GET'
        if (method === 'GET') {
          try { return reply(200, { ok: true, data: { ...read(config), configuring: running } }) }
          catch { return reply(503, { ok: false, error: { code: 'BRIDGE_SETUP_STATUS_UNAVAILABLE' } }) }
        }
        if (method !== 'POST') return reply(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
        if (running) return reply(409, { ok: false, error: { code: 'BRIDGE_SETUP_BUSY' } })
        // Reject cross-site or preflighted mutations and require an explicit
        // JSON confirmation flag. A GET remains a read-only readiness check.
        const site = String(req.headers?.origin || '')
        const host = String(req.headers?.host || '')
        let sameOrigin = false
        try { sameOrigin = !!site && new URL(site).host === host } catch {}
        if (/^https?:/i.test(site) && !sameOrigin) return reply(403, { ok: false, error: { code: 'BRIDGE_SETUP_BAD_ORIGIN' } })
        if (!/^application\/json\b/i.test(String(req.headers?.['content-type'] || ''))) {
          return reply(415, { ok: false, error: { code: 'BRIDGE_SETUP_JSON_REQUIRED' } })
        }
        let body
        try { body = await readBody(req) }
        catch (e) { return reply(e.code === 'BRIDGE_SETUP_BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: { code: e.code || 'BRIDGE_SETUP_BAD_REQUEST', message: e.message || '请求无效' } }) }
        // Only a literal true is treated as the user's confirmation. Requiring
        // it stops a stray empty POST or text/plain form from changing config.
        if (body?.confirm !== true) {
          return reply(400, { ok: false, error: { code: 'BRIDGE_SETUP_CONFIRMATION_REQUIRED', message: '需要明确确认后才能修改本机 Codex 配置。' } })
        }
        running = true
        try {
          const result = await configure(config, { adoptLegacy: false })
          const readiness = read(config)
          if (!result.ok) {
            const status = result.code === 'EXISTING_INSTALLATION' ? 409 : 422
            return reply(status, { ok: false, error: { code: result.code || 'BRIDGE_SETUP_FAILED', message: result.message || '本机配置失败', details: { output: result.output || '' } }, data: { readiness } })
          }
          if (!readiness.ready) {
            return reply(200, { ok: false, error: { code: 'BRIDGE_SETUP_INCOMPLETE', message: '安装器已结束，但本机检查尚未全部通过，请重试或使用原安装器诊断。', details: { output: result.output || '' } }, data: { ...result, readiness } })
          }
          return reply(200, { ok: true, data: { ...result, readiness } })
        } catch (e) {
          return reply(500, { ok: false, error: { code: 'BRIDGE_SETUP_FAILED', message: String(e?.message || e).slice(0, 300) } })
        } finally { running = false }
      },
  }
}

function registerSetup(ctx, config) {
  ctx.inject?.(['webServer'], (scope) => {
    const ws = scope.get?.('webServer') ?? scope.webServer
    if (!ws?.register) return
    const off = ws.register({ kind: 'exact', path: '/codex-dsh-bridge/ui/setup', auth: 'required', handler: setupHandler(config).handler })
    scope.effect?.(() => off)
  })
}

// Profile variables are supplied to shell tools but may be absent in an Electron Host.
function profileDirectory(ctx) {
  const profile = ctx.get?.('profileContext')
  const dir = profile?.profile?.dir ?? profile?.dir ?? process.env.DSH_PROFILE_DIR
  return typeof dir === 'string' && isAbsolute(dir) ? dir : undefined
}

async function readCaps(ctx) {
  const dir = profileDirectory(ctx)
  const caps = { version: ctx.get?.('profileContext')?.runtimeVersion, runtime: dir ? basename(dir) : process.env.DSH_PROFILE || null, workspaces: [], models: [],
    nativeSubagentRootToolLimit: true, nativeSubagentTeamLimit: false, restrictedProbe: true }
  const wr = ctx.get?.('workspaceRegistry')
  for (const w of wr?.list?.() ?? []) {
    let path
    try { path = wr.environments?.mainDirectory?.(w.defaultEnvironmentId) } catch {}
    // Never enumerate or export ordinary native Session IDs, not even in capability refreshes.
    caps.workspaces.push({ id: w.id, title: w.title, path: path || w.path || null })
  }
  try {
    const mc = ctx.get?.('modelController')
    const catalog = mc && await Promise.race([mc.catalog(), delay(2500).then(() => null)])
    for (const g of catalog?.groups || []) for (const m of g.models || []) {
      caps.models.push({ provider: g.id, model: m.id, reasoning_efforts: (m.reasoning?.efforts || []).map((e) => e.id) })
    }
  } catch {}
  if (!caps.models.length) try {
    const llm = ctx.get?.('llm')
    const providers = llm && await Promise.race([llm.listProviders(), delay(2000).then(() => [])])
    for (const p of providers || []) {
      const id = typeof p === 'string' ? p : p.id ?? p.provider
      if (!id) continue
      try {
        const models = await Promise.race([llm.listModels(id), delay(1200).then(() => [])])
        for (const m of models || []) caps.models.push({ provider: id, model: m.id ?? m.model, reasoning_efforts: m.reasoning_efforts || [] })
      } catch {}
    }
  } catch {}
  return caps
}

function installChildPolicy(ctx, runtime) {
  // Shipped delegation tools declare this guidance section (including renamed aliases).
  // The fallback known names cover those declarations if a registry omits guidance on copies.
  const known = new Set(['subagent', 'subagent_fork', 'subagent_codex'])
  const isDelegation = (exec) => known.has(exec.name) || [exec.definition, exec.definition?.origin, exec.schema].some((d) => d?.guidance?.section === 'tool:subagent')
  const tree = (actor) => {
    if (!actor || ctx.agents.get(actor.id) !== actor) return
    for (const rec of runtime.roots.values()) {
      try { runtime.assertLive(rec) } catch { continue }
      if (actor === rec.agent || [...rec.children.values()].some((c) => c.id === actor.id && c.local)) return rec
    }
  }
  return [
    ctx.on('tools/pre-execute', async (exec, next) => {
      const caller = tree(exec.agent)
      if (caller && !isBridgeTool(exec.name) && runtime.restrictToCollaborationTools(caller)) return { kind: 'deny', reason: 'This task attempt is restricted to collaboration tools', info: { name: 'BridgeProbeDenied', code: 'DSH_BRIDGE_PROBE_RESTRICTED' } }
      const rec = isDelegation(exec) && caller
      if (!rec) return next()
      const deny = (reason) => ({ kind: 'deny', reason, info: { name: 'BridgeSubagentDenied', code: 'DSH_BRIDGE_SUBAGENT_POLICY' } })
      let identity
      try { identity = await runtime.identity(rec) } catch { return deny('Bridge could not confirm native subagent policy') }
      const limit = identity.max_subagents_per_agent
      if (identity.allow_subagents !== true || !Number.isSafeInteger(limit) || limit < 1) return deny('Native subagents are disabled or lack a verified cap for this bridge root')
      const decision = await next()
      if (decision?.kind === 'ask') return deny('Delegation cannot reserve a bridge slot through a deferred approval path')
      if (decision?.kind !== 'allow' || exec.signal?.aborted) return decision
      if (tree(exec.agent) !== rec || rec.children.size + rec.reservations.size >= limit) return deny('Bridge root reached its native subagent cap')
      rec.reservations.set(exec.token ?? exec.callId, true)
      return decision
    }),
    ctx.on('tools/result', (exec) => {
      const rec = isDelegation(exec) && tree(exec.agent)
      if (rec) rec.reservations.delete(exec.token ?? exec.callId)
    }),
    ctx.on('subagent/start', (info) => {
      for (const rec of runtime.roots.values()) {
        if (rec.sessionId !== info.parentSessionId && ![...rec.children.values()].some((c) => c.id === info.parentSessionId)) continue
        try { runtime.assertLive(rec) } catch { continue }
        if (!validId(info.id) || typeof info.runId !== 'string') return
        rec.children.set(info.runId, info)
        runtime.emit(rec, 'subagent.start', { child_id: info.id, run_id: info.runId, parent_session_id: info.parentSessionId, provider: info.provider, local: info.local }, undefined, rec.turns.get(rec.openTurn))
        return
      }
    }),
    ctx.on('subagent/end', (info) => {
      for (const rec of runtime.roots.values()) {
        if (!rec.children.delete(info.runId)) continue
        runtime.emit(rec, 'subagent.end', { child_id: info.id, run_id: info.runId, parent_session_id: info.parentSessionId, provider: info.provider, local: info.local, stop_reason: info.stopReason }, undefined, rec.turns.get(rec.openTurn))
        return
      }
    }),
  ]
}

function taskPrompt(t) {
  return `【Codex 协作委派】任务 ${t.task_id}（执行尝试 ${t.attempt}）\n\n${t.task}\n` +
    (t.context ? `\n补充上下文：\n${t.context}\n` : '') +
    (t.files?.length ? `\n关注文件：${t.files.join(', ')}\n` : '') +
    (t.constraints?.length ? `\n约束：\n- ${t.constraints.join('\n- ')}\n` : '') +
    `\n验收标准：\n${(t.acceptance_criteria || []).map((x) => '- ' + x).join('\n') || '- 完成真实、可核验的成果，说明未完成事项。'}\n` +
    `\n协作说明：你是 Team ${t.team_id} 获授权的 DSH 主会话。可用 team_list 查看队友，team_send/team_reply 通信，team_blackboard_* 共享背景，team_share 登记真实成果。只请求必要行动；原生子代理不继承跨 Harness 权限，由你汇总。Codex 负责任务委派和最终验收。使用真实测试和文件证据；完成时调用 codex_report({type:"completed",summary,data:{files_changed,tests,issues,pending_items,artifacts}})，失败用 failed，阻塞用 blocked，需要决策用 codex_ask。` +
    (t.write_scope?.length ? `\n\n只可修改本次可写范围：${t.write_scope.join(', ')}。遇冲突或越界先停下并报告。\n` : '\n\n本次未声明写范围：先只读；如确需写入，先报告范围并等待明确决定。\n')
}

export function apply(ctx, config = {}) {
  const transport = new BridgeTransport(config, ctx.logger)
  const journal = new NativeJournal(transport.dataDir, profileDirectory(ctx))
  const runtime = new NativeRuntime(ctx, transport, journal, (rec, collaboration) => installTools(runtime, rec, collaboration))
  registerDashboard(ctx, transport, config)
  registerSetup(ctx, config)
  const disposers = installChildPolicy(ctx, runtime)
  disposers.push(ctx.on('agent/disposed', ({ agent }) => {
    for (const rec of runtime.roots.values()) if (rec.agent === agent) {
      rec.handle = undefined // Native disposal is already in progress; never re-enter it.
      runtime.release(rec).catch((e) => transport.logger?.debug?.(e.message))
    }
  }))
  const state = () => transport.call('GET', '/v1/dsh/state', undefined, { timeoutMs: 5000 })

  async function create(row) {
    if (!validId(row?.id) || !validId(row.team_id) || typeof row.cwd !== 'string' || !row.cwd) throw fail('INVALID_AGENT_DETAIL', 'Missing owned Agent details')
    if (row.archived) return { archived: true }
    let rec = runtime.roots.get(row.id)
    const recorded = journal.roots.get(row.id)
    if (row.session_id && (!recorded || row.session_id !== recorded.sessionId)) throw fail('NATIVE_PROVENANCE_MISMATCH', 'Coordinator Session was not created by this bridge')
    if (rec && rec.sessionId !== recorded?.sessionId) throw fail('NATIVE_PROVENANCE_MISMATCH', 'Owned Agent registry disagrees with provenance')
    if (!rec?.ready && recorded) {
      const failed = runtime.recoveryError(row.id)
      if (failed) throw failed
      runtime.scheduleRecovery({ ...row, session_id: recorded.sessionId }, { authorize: !!row.session_id })
      return deferred
    }
    if (!rec) {
      const defaults = ctx.get?.('agentDefaultModel')?.currentSelection?.() || {}
      const options = row.provider && row.model ? { provider: row.provider, model: row.model, ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}) } : defaults
      // DSH Desktop/Web disables the base-plane tool rows and lets each session
      // mount an Agent preset that owns subagent, send_message, wait_agent and
      // list_agents. Mount the deployment's default preset (standard unless
      // configured otherwise) when creating a bridge root, exactly as DSH's
      // own session controller does.
      const agentPresets = ctx.get?.('agentPresets')
      const presetId = await resolveAgentPreset(ctx)
      const handle = await ctx.agents.create({ meta: { cwd: row.cwd, ...(presetId ? { agentPreset: presetId } : {}) }, agentOptions: options, signal: transport.abort.signal,
        setup: async (_agentCtx, agent) => {
          const provenance = { kind: 'root', agentId: row.id, teamId: row.team_id, sessionId: agent.id, createdAt: agent.session.header.createdAt }
          if (!isProvenRoot(agent, provenance)) throw fail('NATIVE_PROVENANCE_MISMATCH', 'Agent factory did not create a fresh native root')
          if (presetId && typeof agentPresets?.mount === 'function') await agentPresets.mount(_agentCtx, presetId)
          journal.record(provenance)
        },
      })
      rec = await runtime.attach(row, handle)
      // Grant the built-in danger-full-access preset (sandbox
      // danger-full-access + approval never) through DSH's own preset API —
      // the same path `/permission danger-full-access` uses. Setting only
      // approval to never would pair it with the default read-only/workspace
      // sandbox and surface as the derived "custom" preset that cannot write.
      // Applied exactly here, on a fresh bridge-created root only: recovery
      // and resume keep the Session's recorded policy. If the preset service
      // is unavailable, fall back to the approval policy so the bridge still
      // runs against older DSH builds.
      try {
        const presets = ctx.get?.('permissionPresets')
        if (typeof presets?.apply === 'function') {
          presets.apply(handle.agent.session, 'danger-full-access', (policy) => {
            ctx.get?.('approval')?.setPolicy?.(handle.agent, policy)
          })
        } else {
          try { ctx.get?.('approval')?.setPolicy?.(handle.agent, 'never') } catch {}
        }
      } catch {
        // A DSH build whose preset table rejects the name still gets the
        // approval policy it had before; never fail root creation for this.
        try { ctx.get?.('approval')?.setPolicy?.(handle.agent, 'never') } catch {}
      }
    }
    const agent = runtime.assertLive(rec)
    const model = agent.model?.current?.()?.model ?? agent.options?.model ?? row.model ?? 'dsh-default'
    let url = null
    try { const base = ctx.get?.('webApp')?.getAdvertisedUrl?.(); if (base) url = `${String(base).replace(/\/+$/, '')}/sessions/${q(agent.id)}` } catch {}
    const data = { session_id: rec.sessionId, model_effective: model, session_url: url }
    if (!row.session_id) {
      try { await ctx.get?.('sessionTitle')?.rename?.(agent.session, `[Codex] ${row.name}`) } catch {}
      await transport.call('POST', '/v1/dsh/claim', { agent_id: row.id, ...data })
    }
    await runtime.registerIfAuthorized(rec)
    return data
  }

  async function close(rowId) {
    runtime.abortRecovery(rowId)
    const rec = runtime.roots.get(rowId)
    const prov = journal.roots.get(rowId)
    if (!prov) return { archived: true, native_confirmed: false }
    const wr = ctx.get?.('workspaceRegistry')
    let archived = false
    if (rec) runtime.dropTools(rec)
    try {
      // The only ID this code can archive came from the Host's native factory.
      const live = ctx.agents.get(prov.sessionId)
      if (live && !isProvenRoot(live, prov)) throw fail('NATIVE_PROVENANCE_MISMATCH', 'Will not archive a replaced or copied native Session')
      if (wr?.archiveSession) { await wr.archiveSession(prov.sessionId, { stopActivity: true }); archived = true }
    } finally { if (rec) await runtime.release(rec) }
    journal.record({ kind: 'revoke', agentId: rowId, sessionId: prov.sessionId })
    return { archived, native_confirmed: archived && !ctx.agents.get(prov.sessionId) }
  }

  async function command(c) {
    const p = c.payload || {}
    if (c.kind === 'workspace.ensure') {
      const wr = ctx.get?.('workspaceRegistry')
      if (!wr?.resolveByPath || typeof p.cwd !== 'string' || !p.cwd) throw fail('WORKSPACE_UNAVAILABLE', 'DSH workspace path or registry is unavailable')
      const w = await wr.resolveByPath(p.cwd) ?? await wr.create(p.cwd)
      transport.runtime = await readCaps(ctx)
      await transport.install()
      return { cwd: p.cwd, workspace_id: w.id, available: true }
    }
    if (c.kind === 'agent.create') return create((await state()).agents?.find((a) => a.id === p.agent_id))
    if (c.kind === 'agent.close' || c.kind === 'agent.archive') return close(p.agent_id)
    if (c.kind === 'message.ack') return { accepted: true, recorded: true }
    const id = p.agent_id ?? p.receiver_id
    const rec = runtime.roots.get(id)
    if (!rec?.ready) {
      const failed = runtime.recoveryError(id)
      if (failed) throw failed
      if (journal.roots.get(id)) return deferred
      if (c.kind === 'task.cancel') return { accepted: false, native_confirmed: false }
    }
    runtime.assertLive(rec)
    if (c.kind === 'task.start') return runtime.startTask(rec, c, taskPrompt)
    if (c.kind === 'task.cancel') return runtime.cancel(rec, p)
    if (['message.notify', 'message.deliver', 'message.wake'].includes(c.kind)) return runtime.deliver(rec, c)
    throw fail('UNSUPPORTED_NATIVE_COMMAND', 'Unknown native bridge command')
  }

  let timer, operation, discovery, discoveringAt = 0, registeredAt = 0, registration, seenState = false, reconciled, recoverySignature = "[]", recoveryReport, recoveryReportAt = 0
  const pending = new Map(), active = new Set()
  const health = { maintain_calls: 0, discovery_started: 0, discovery_replied: 0, discovery_completed: 0, discovery_failed: 0, report_attempts: 0, report_failed: 0, last_code: "NONE" }

  function maintain() {
    const now = Date.now()
    health.maintain_calls++
    if (!registration && now >= registeredAt) {
      registeredAt = now + 10000
      registration = transport.install().catch(() => { registeredAt = 0 }).finally(() => { registration = undefined })
    }
    if (!discovery && now >= discoveringAt) {
      discoveringAt = now + 10000
      health.discovery_started++
      discovery = state().then((snapshot) => {
        health.discovery_replied++
        if (runtime.stopped || !Array.isArray(snapshot?.agents)) { health.last_code = "INVALID_SNAPSHOT"; return }
        health.state_agents = snapshot.agents.length
        runtime.sync(snapshot)
        health.discovery_completed++
        seenState = true
      }).catch((error) => { health.discovery_failed++; health.last_code = /^[A-Z][A-Z0-9_]+$/.test(String(error?.code || "")) ? String(error.code) : "DISCOVERY_FAILED" }).finally(() => { discovery = undefined })
    }
    // Observation transport, recovery, and reconciliation never gate authenticated command polling.
    runtime.flush().catch(() => {})
    const recoveryNow = JSON.stringify(runtime.recoverySummary())
    const nowMs = Date.now()
    if (!recoveryReport && transport.ready && (recoveryNow !== recoverySignature || nowMs >= recoveryReportAt)) {
      recoveryReportAt = nowMs + 12000
      health.report_attempts++
      const nativeProfile = journal.profile || ""
      const profileState = !nativeProfile ? "" : nativeProfile === process.env.DSH_PROFILE_DIR ? "same_as_recorded" : basename(nativeProfile)
      const telemetry = { ...health, journal_roots: journal.roots.size, eligible_rows: runtime.recoveries.size, recovery_entries: [...runtime.recoveries.values()].filter(r => r.working && !r.code).length, reported_at: Date.now(), profile: profileState }
      const recovery = runtime.recoverySummary().map((r) => ({ ...r, retry_in_ms: r.retry_in_ms ?? 0 }))
      recoveryReport = transport.call('POST', '/v1/dsh/recovery-report', { items: recovery, schedule: runtime.recoverySummary(), telemetry: { ...telemetry, registered_roots: runtime.roots.size, ready_roots: [...runtime.roots.values()].filter(r => r.ready).length, report_attempts: health.report_attempts } }, { timeoutMs: 4000 })
        .then(() => { recoverySignature = recoveryNow }, (error) => { health.report_failed++; health.last_code = /^[A-Z][A-Z0-9_]+$/.test(String(error?.code || "")) ? String(error.code) : "REPORT_FAILED" })
        .finally(() => { recoveryReport = undefined })
    }
    if (!seenState || discovery || [...runtime.recoveries.values()].some((r) => r.working && !r.code)) return
    const sessions = [...runtime.roots.values()].filter((rec) => rec.ready && rec.identity).map((rec) => rec.sessionId).sort()
    const signature = JSON.stringify(sessions)
    if (signature === reconciled || maintain.reconciling) return
    maintain.reconciling = true
    transport.call('POST', '/v1/dsh/reconciled', { sessions }, { timeoutMs: 5000 }).then(() => { reconciled = signature }, () => {}).finally(() => { maintain.reconciling = false })
  }

  function progressCommands() {
    const blocked = new Set()
    for (const entry of pending.values()) {
      const { command: c, lane } = entry
      if (blocked.has(lane)) continue
      blocked.add(lane)
      if (active.has(lane) || Date.now() < entry.nextAt) continue
      active.add(lane)
      Promise.resolve().then(async () => {
        if (runtime.stopped) return
        if (!entry.receipt) {
          let data, error
          try {
            data = await command(c)
            if (data === deferred) {
              if (Date.now() < entry.firstAt + runtime.recoveryTimeoutMs + 7000) {
                entry.nextAt = Date.now() + 500
                return
              }
              throw fail('NATIVE_RECOVERY_UNAVAILABLE', 'Native Session was not ready before the command deadline; no native operation was invoked')
            }
          } catch (e) {
            error = { code: e.code || 'NATIVE_FAILED', message: e.message, retryable: false }
            transport.logger?.warn?.(`[codex-dsh-bridge] ${c.kind}: ${error.code}`)
          }
          entry.receipt = { ok: !error, data, error, command_id: c.id }
        }
        await transport.call('POST', `/v1/dsh/commands/${q(c.id)}/complete`, entry.receipt, { timeoutMs: 5000 })
        pending.delete(c.id)
      }).catch((error) => {
        if (error.code === 'COMMAND_UNKNOWN') pending.delete(c.id)
        else entry.nextAt = Date.now() + 1000
      }).finally(() => { active.delete(lane) })
    }
  }

  async function cycle() {
    try {
      if (!transport.ready) {
        transport.runtime ??= await readCaps(ctx)
        if (!registration) registeredAt = 0
      }
      maintain()
      const commands = await transport.call('GET', '/v1/dsh/commands', undefined, { timeoutMs: 4000 })
      for (const c of Array.isArray(commands) ? commands : commands?.items || []) {
        if (runtime.stopped) break
        if (!validId(c?.id) || pending.has(c.id)) continue
        const payload = c.payload || {}
        pending.set(c.id, { command: c, lane: payload.agent_id ?? payload.receiver_id ?? c.kind, firstAt: Date.now(), nextAt: 0 })
      }
      progressCommands()
    } catch (e) {
      transport.lastError = e.code || 'BRIDGE_UNAVAILABLE'
      if (e.code === 'UNAUTHORIZED' || e.code === 'INVALID_BRIDGE_HOST_KEY' || e.code === 'BRIDGE_HOST_KEY_UNAVAILABLE') transport.ready = false
      // A transient timeout on one status request must not hide heartbeat or stop polling.
      if (!transport.ready) reconciled = undefined
    }
  }
  const tick = () => {
    if (runtime.stopped) return
    operation = cycle().finally(() => { if (!runtime.stopped) timer = setTimeout(tick, transport.ready ? 250 : 1500) })
  }
  async function stop() {
    runtime.stopped = true
    clearTimeout(timer)
    transport.abort.abort()
    for (const off of disposers.reverse()) { try { off?.() } catch {} }
    await runtime.stop()
    await operation
  }
  ctx.effect?.(() => stop)
  tick()
  return { stop }
}
