# MCP Tool Reference

Server name after install: `codex_dsh_bridge`. Every tool returns a JSON envelope:

```json
{ "ok": true, "data": {}, "error": null }
{ "ok": false, "data": null, "error": { "code": "TASK_NOT_FOUND", "message": "...", "retryable": false } }
```

## Management

| Tool | Required / optional args | Behavior |
|---|---|---|
| `dsh_health` | — | Coordinator, DSH connected flag, current Team summary and bounded recovery status. Fixed diagnostic codes only; no native error text. |
| `dsh_recovery_status` | — | Per-root recovery state and bounded diagnostics for this Team. `ready` means a bridge-owned native handle is available, not that a new task has run; retain `dsh_wait` and independent `dsh_result` checks. |
| `dsh_capabilities` | — | Live DSH version, workspaces, models and unsupported features. Unsupported features are never silently accepted. |
| `dsh_list_models` | — | Models reported by the live DSH runtime with provider and reasoning efforts. |
| `dsh_list_workspaces` | — | DSH durable workspace registry entries, including real paths where exposed. |
| `dsh_resolve_workspace` | `cwd?`, `create?` | Confirms a project directory; native DSH creates/reuses the workspace. Uses explicit `cwd`, configured/root/client fallback only. Ambiguous/absent cwd errors with `CWD_REQUIRED`. |
| `dsh_list_sessions` | — | Authorized agents in the current Team (owned session IDs, status, URLs). Does not list unrelated DSH sessions. |
| `dsh_create_agent` | `name`; optional role/cwd/lifetime/model/provider/reasoning_effort/allow_subagents/collaboration | Creates an agent identity and native DSH root session; persistent retains it for reuse. |
| `dsh_list_agents` | `include_archived?` | Authorized Team agents. |
| `dsh_get_agent` | `agent_id` | One agent plus its task IDs. |
| `dsh_close_agent` | `agent_id`, `archive?` | Cancels active work, revokes authorization and archives without deleting project/native history. |
| `dsh_set_limits` | `limits` | Updates Team concurrency, subagent, duration, wake and message budgets. Native token/cost budget is reported unavailable if DSH cannot enforce it. |

## Task lifecycle

`dsh_delegate` accepts: `task` (required), `name`, `role`, `cwd`, `agent_id`, `model`, `provider`, `reasoning_effort`, `context`, `files`, `write_scope`, `constraints`, `acceptance_criteria`, `priority`, `depends_on`, `timeout_ms`, `allow_subagents`, `collaboration`, `idempotency_key`, `lifetime`, `create_new`.

It persists the task and returns immediately with `task_id`, `agent_id`, and current `status`. `session_id`/`session_url` are filled only after the real DSH plugin acknowledges native creation. `dsh_delegate_batch` returns per-item `{ok,data|error}` results for 1–50 tasks.

| Tool | Behavior |
|---|---|
| `dsh_delegate` / `dsh_delegate_batch` | Asynchronous scheduling. Reusing `agent_id` serializes work on that same native session. Different roots run concurrently up to limits. |
| `dsh_list_tasks` | Compact Team tasks; filters `agent_id`/`status`, opaque numeric cursor and limit. |
| `dsh_status` | Task state, recent events, full task details and report/acceptance flags. `started_at` comes from matching native turn evidence. A start receipt alone is not proof of execution. |
| `dsh_read` | Read detailed `messages`, `events`, `sessions` or `blackboard`; incremental cursor, bounded size. |
| `dsh_send` | `agent_id`, `message`, `mode?` (`wake` default, `notify`, `silent`, `request`), `reply_to?`, `idempotency_key?`. Busy agents get a safe-step steer; idle wake/request may start a turn; notify/silent never start one. |
| `dsh_reply` | Reply to a specific message ID from DSH and bind the Team's original sender. |
| `dsh_wait` | Wait on durable events/tasks; `mode:"any"` or `"all"`, `events[]`, `task_ids[]`, opaque cursor, up to 240000 ms. Timeout is not failure. |
| `dsh_result` | Structured result. `completed` = matching DSH report and native completion; `accepted` = separate Codex verification. Missing diffs, costs and evidence are explicit. Use `evidence:true` for runtime observations. |
| `dsh_accept` | `agent_id` implied from task; `verdict:"accepted"` records independent Codex verification, or `"rework"` creates follow-up for the original Agent. Predecessors unblock only after accepted completion. |
| `dsh_cancel` | Requests cancellation of the owned native execution; the write lease stays until the native Agent confirms settlement. A finished turn alone cannot confirm that no activity remains. |
| `dsh_retry` | Resumes the same authorized agent for failed/cancelled/timed-out/interrupted attempt with a new attempt number. Never reruns confirmed completed work. |
| `dsh_pause` / `dsh_resume` | Return `CAPABILITY_UNSUPPORTED` on the installed DSH; no false pause/resume. |

## Communication, artifacts and blackboard

| Tool | Main fields / semantics |
|---|---|
| `dsh_team_status` | Team counts, active agents, waiting Codex, dependency edges and blackboard headers. |
| `dsh_team_messages` | `cursor`/`since_id`, `sender_id`, `receiver_id`, `mode`, `limit`; returns per-receiver delivery status. |
| `dsh_broadcast` | One logical Codex broadcast persisted as a recipient receipt per active root; `silent`/`notify`/`wake`; no `request` broadcast loops. |
| `dsh_events` | Cursor/`after_id` event log; `recent:true`, `types`, task/agent filters, bounded pages. |
| `dsh_artifacts` / `dsh_share` | Lists/shares file references, documents, interfaces, tests, summaries; records sha256 and provenance. |
| `dsh_blackboard` | `action:"list"|"get"|"put"|"archive"|"history"`; `get` takes `key` and optional `version`, `put` takes `value/category/title/expected_version/idempotency_key`, `archive`/`history` take the key. Conflicting optimistic writes return `BLACKBOARD_CONFLICT` with current version. |

### Delivery states

`saved` (coordinator durable) → `notified` (native non-waking inbox notice) → `delivered` (stable-ID native receipt) → `processed` (explicit ack/reply). `silent` stays saved without native insertion. `wake/request` may reserve a bounded followup for an idle root or a safe delivery during confirmed active work. `suppressed` means the wake budget was exhausted; `failed` means no confirmed native insertion. Budget reset and explicit retry retain audit events. Codex is a distinct recipient for questions/reports and is observed by `dsh_wait`, not woken in the background.

### Error codes

`UNAUTHORIZED`, `AGENT_ARCHIVED`, `AGENT_NAME_CONFLICT`, `AGENT_NOT_FOUND`, `TASK_NOT_FOUND`, `TASK_NOT_COMPLETED`, `TASK_NOT_RETRYABLE`, `TASK_ACTIVE`, `INVALID_DEPENDENCY`, `DEPENDENCY_CYCLE`, `MODEL_NOT_AVAILABLE`, `MODEL_AMBIGUOUS`, `REASONING_EFFORT_NOT_SUPPORTED`, `CWD_REQUIRED`, `CWD_NOT_FOUND`, `INVALID_SCOPE`, `FILE_LEASE_CONFLICT`, `LIMIT_EXCEEDED`, `MESSAGE_RATE_LIMIT`, `BLACKBOARD_CONFLICT`, `INVALID_CURSOR`, `CAPABILITY_UNSUPPORTED`, `WORKSPACE_UNAVAILABLE` (retryable). Retryable errors can be retried; do not repeatedly resubmit completed tasks.

## Skill usage rule

After dispatch Codex must continue working or call long `dsh_wait` in the same turn until all intended tasks are completed, verified and accepted (including rework), unless the user explicitly requested background execution. This supervision contract is installed in the Skill; its autonomous end-to-end behavior with a live Codex model is not yet verified. Coordinator restart recovery with a live Host has been tested; a DSH host restart is outside that result. See `skills/dsh-orchestrator/SKILL.md` and `docs/VERIFICATION_LOG.md`.
