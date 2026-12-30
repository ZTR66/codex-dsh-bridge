import { fail } from './bridge-host.js'

const string = { type: 'string' }
const number = { type: 'number' }
const boolean = { type: 'boolean' }
const mode = { type: 'string', enum: ['silent', 'notify', 'wake', 'request'] }
const broadcastMode = { type: 'string', enum: ['silent', 'notify', 'wake'] }
const def = (name, description, properties, required = [], safe = true) => ({ name, description, safe, parameters: { type: 'object', properties, required, additionalProperties: false } })
const defs = [
  def('team_list', '查看当前协作组成员、职责、工作区与任务状态。只可看到自己所属 Team。', {}),
  def('team_send', '向同组主 Agent 发送消息。silent 仅保存，notify 不唤醒，wake 可唤醒，request 明确请求行动或答复。', { to: string, message: string, mode, reply_to: string, idempotency_key: string }, ['to', 'message'], false),
  def('team_broadcast', '向本组其他授权主 Agent 广播同一消息；不可广播 request。', { message: string, mode: broadcastMode, idempotency_key: string }, ['message'], false),
  def('team_inbox', '查看自己的收件记录与投递状态。after 为增量游标；显式 full=true 读取完整内容。', { after: number, full: boolean }),
  def('team_reply', '回复指定消息；只有原接收方可回复。', { message_id: string, message: string, mode, idempotency_key: string }, ['message_id', 'message'], false),
  def('team_wait', '在本工具调用中等待定向消息或共享黑板键变化，不启动额外模型轮次。单次等待最长 18 秒（受 DSH 工具超时限制）；超时返回 timed_out=true，模型可再次调用继续等待。', { timeout_ms: number, after_cursor: number, wait_for: string, keys: { type: 'array', items: string } }),
  def('team_share', '向团队登记真实成果或文档引用，不复制秘密。', { title: string, kind: { type: 'string', enum: ['file', 'document', 'image', 'interface', 'test', 'change_summary', 'research', 'other'] }, path: string, content: string, media_type: string }, ['title'], false),
  def('team_status', '更新自己的工作状态并附进展摘要。', { status: { type: 'string', enum: ['idle', 'running', 'waiting', 'blocked', 'review_ready', 'failed'] }, summary: string }, ['status']),
  def('team_artifacts', '按游标查询团队共享成果与文档引用。', { cursor: string, limit: number, task_id: string }),
  def('team_ack', '标记自己已处理指定消息，不唤醒发送方。', { message_id: string }, ['message_id']),
  def('codex_report', '向 Codex 汇报当前尝试。使用 completed 或 failed 必须提交可核验摘要与真实证据；任务完成后仍待 Codex 验收。', { type: { type: 'string', enum: ['progress', 'completed', 'failed', 'blocked', 'request'] }, summary: string, task_id: string, data: { type: 'object', description: '可核验文件、工件、测试、问题和待完成事项等真实证据。', additionalProperties: true }, idempotency_key: string }, ['type'], false),
  def('codex_ask', '向 Codex 请求必要决策，不代替 Codex 决定。', { question: string, context: string, idempotency_key: string }, ['question'], false),
  def('team_blackboard_list', '列出本团队黑板条目标题和版本。', { cursor: string, category: string, limit: number }),
  def('team_blackboard_get', '读取本团队黑板的一个键。', { key: string, version: number, history: boolean, limit: number }, ['key']),
  def('team_blackboard_history', '查看一个黑板键的历史版本。', { key: string, limit: number }, ['key']),
  def('team_blackboard_put', '写入或更新黑板；可使用 expected_version 避免覆盖并发修改。', { key: string, category: { type: 'string', enum: ['architecture', 'interface', 'plan', 'decision', 'blocker', 'note'] }, title: string, value: string, expected_version: number, idempotency_key: string }, ['key', 'value'], false),
]
const names = new Set(defs.map((d) => d.name))
const reportTools = new Set(['codex_report', 'codex_ask'])
export const isBridgeTool = (name) => names.has(name)

export function mapTool(name, args) {
  if (name === 'team_list') return ['agents', {}]
  if (name === 'team_send') {
    const { to, ...rest } = args
    if (to === 'codex' && ['request', 'wake'].includes(rest.mode)) return ['report', { type: rest.mode === 'request' ? 'request' : 'progress', summary: rest.message, idempotency_key: rest.idempotency_key }]
    return ['message', { ...rest, target: to }]
  }
  if (name === 'team_broadcast') return ['message', { ...args, broadcast: true }]
  if (name === 'team_wait') return ['wait', { ...args, timeout_ms: Math.min(Number(args.timeout_ms) || 30000, 18000) }]
  if (name === 'codex_report') return ['report', args]
  if (name === 'codex_ask') return ['report', { type: 'request', summary: args.question + (args.context ? `\n\n${args.context}` : ''), idempotency_key: args.idempotency_key }]
  if (name.startsWith('team_blackboard_')) return ['blackboard', { ...args, action: name.slice('team_blackboard_'.length) }]
  return [name.slice('team_'.length), args]
}

export function installTools(runtime, rec, collaboration = true) {
  const agent = runtime.assertLive(rec)
  const disposers = []
  const close = () => { for (const off of disposers.splice(0).reverse()) { try { off() } catch {} } }
  try {
    disposers.push(agent.ctx.tools.guard((exec) => {
      if (!names.has(exec.name)) {
        if (exec.agent === agent && runtime.restrictToCollaborationTools(rec)) return { reason: 'This task attempt is restricted to collaboration tools', info: { name: 'BridgeProbeDenied', code: 'DSH_BRIDGE_PROBE_RESTRICTED' } }
        return
      }
      try { runtime.assertLive(rec, exec.agent) } catch { return { reason: 'Bridge tools belong to one exact native Agent', info: { name: 'BridgeToolDenied', code: 'DSH_BRIDGE_UNAUTHORIZED' } } }
    }))
    for (const d of defs.filter((d) => collaboration || reportTools.has(d.name))) disposers.push(agent.ctx.tools.register({
      name: d.name, description: d.description, parameters: d.parameters,
      isConcurrencySafe: () => d.safe,
      async execute(args, exec) {
        const identity = await runtime.identity(rec, exec?.agent)
        if (!reportTools.has(d.name) && identity.collaboration !== true) throw fail('DSH_BRIDGE_UNAUTHORIZED', 'Peer collaboration authority was revoked')
        const { execution: _ignored, attempt: _attempt, native_turn: _turn, ...modelArgs } = args || {}
        const [tool, mapped] = mapTool(d.name, modelArgs)
        let execution
        if (tool === 'report') {
          execution = runtime.execution(rec)
          if (!execution) throw fail('NATIVE_EXECUTION_UNKNOWN', 'Report requires a matching native turn for this task attempt')
          // The coordinator must see the durable turn evidence before it admits a result.
          await runtime.flush()
          if (runtime.execution(rec)?.native_turn !== execution.native_turn) throw fail('NATIVE_EXECUTION_UNKNOWN', 'Native turn ended before its report could be submitted')
        }
        return runtime.transport.call('POST', '/v1/dsh/tool', { session_id: rec.sessionId, tool, args: mapped, ...(execution ? { execution } : {}) }, { signal: exec?.signal, timeoutMs: tool === 'wait' ? 25000 : 20000 })
      },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    }))
  } catch (error) { close(); throw error }
  return close
}
