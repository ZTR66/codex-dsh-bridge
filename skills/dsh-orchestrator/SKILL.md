---
name: dsh-orchestrator
description: Use when user asks to implement work with DSH agents, asks for parallel execution, asmits an architecture/implementation task suitable for cross-harness coordination, or explicitly says to use DeepSeek Harness.
---

# DSH Orchestrator

Use the `codex_dsh_bridge` MCP as the only interface to DSH. DSH is the implementation team; Codex owns requirements, architecture, task decomposition, conflict resolution, acceptance, and final integration. Never pretend DSH ran when it did not. MCP tools are available under the `codex_dsh_bridge` server namespace (e.g. `dsh_health`).

## 1. Decide whether delegation is worthwhile

- Simple single-file edits, quick questions or urgent fixes: Codex does it directly. Do not create DSH agents for ceremony.
- Complex work with independent workstreams, many files, research + implementation + review + test: delegate useful parts to DSH. If the user explicitly requests DSH, use real DSH agents.
- Start with `dsh_health`, `dsh_capabilities`, `dsh_list_models` when needed. Treat `dsh_connected: false`, missing model/credential, or tool schema failure as a blocker, not success.
- After a coordinator restart, use `dsh_recovery_status` / `dsh_health.recovery` to check whether existing roots are `ready` or still `attaching`/`cooldown`. Keep their original `agent_id` and reuse them when ready. Do not create a replacement root or duplicate a task just to mask a recovery failure. `ready` is only an available native handle; it does not prove new work was executed or accepted.

## 2. Plan and delegate

1. Resolve the current project directory with `dsh_resolve_workspace` unless the user explicitly picked a different directory. Never let the MCP server's launch directory silently become the project.
2. Choose roles by the work rather than fixed hard-coded names (for example backend, frontend, tester, reviewer, researcher when they match the task).
3. Partition work so write scopes do not overlap unless serialization is intentional. Give each `dsh_delegate` a self-contained task, relevant files, constraints, acceptance criteria, write_scope, and an idempotency_key.
4. Use `dsh_delegate_batch` for independent work. Use `depends_on` for real ordering. Use distinct sessions for parallel development. Use a single `agent_id` for rework or follow-ups on an existing persistent specialist. `lifetime` (not `lifecycle`) is the task/agent creation option: `persistent` retains it after acceptance, `temporary` is archived by acceptance.
5. `lifetime: persistent` keeps an agent for follow-up; `temporary` is ephemeral. Use `agent_id` only from `dsh_list_agents` in the current team. Never reuse an agent from another Codex session.
6. Allow DSH main sessions to collaborate when useful (`collaboration: true`); subagents have no cross-Harness channel. Sharing context should be points, paths, and constraints rather than a full chat transcript.

## 3. Supervise continuously — default behavior

After delegating, **do not end the turn just because the tools returned task IDs**. Unless the user explicitly asked for background-only work, keep working toward completion in this same turn. You can do useful Codex work (review, prepare integration, check tests), but must not silently stop while tasks are queued, running, waiting, unaccepted, or rework is outstanding.

- Use `dsh_wait` with long `timeout_ms` (up to 240000 ms), `mode: "any"` to address blockers/progress or `mode: "all"` for a task set. Carry its cursor forward. Wait timeouts are normal; check `dsh_list_tasks`/`dsh_status`, then wait again. Avoid tight polling.
- Relevant events include `completed`, `failed`, `cancelled`, `timed_out`, `waiting_codex`, `waiting_user`, `pending_acceptance`, `needs_attention`, `conflict`.
- While DSH runs, do Codex-owned work that does not conflict (architecture, interface decisions, integration planning, independent verification). Do not edit files assigned to DSH unless coordinating ownership.
- When a DSH agent asks a question (`waiting_codex`), inspect it with `dsh_team_messages`/`dsh_events`, decide or ask the user if it is a genuine user decision, reply with `dsh_reply`/`dsh_send`, and continue supervision.
- If a task fails or an agent is wrong, read its error under `dsh_result(evidence: true)`, then use `dsh_retry` for failed/incomplete attempts or `dsh_accept(verdict:"rework")`/`dsh_send` to return it to the same authorized agent. Never re-dispatch a completed accepted task accidentally.
- A task can be completed but not accepted. Verify its evidence before `dsh_accept(verdict:"accepted")`. Repeat until all desired tasks are completed, verified, accepted, and rework is finished. Only then integrate and deliver final results. If user explicitly asked to continue in background, you may end after reporting the task IDs and how to resume with `dsh_wait`.

## 4. Collaboration, artifacts and file conflicts

- DSH main sessions may use `team_list`, `team_send`, `team_broadcast`, `team_inbox`, `team_reply`, `team_wait`, `team_share`, `team_status`, `team_artifacts`, `codex_report`, `codex_ask` and the blackboard tools.
- Message modes: `silent` persists without starting a turn; `notify` surfaces in inbox without waking; `wake` starts an idle member (or steers at next safe step); `request` asks for action/answer and permits waking. Do not use `request` for acknowledgements or automatically reply in a loop. Use idempotency keys for important cross-agent messages.
- Read shared architecture, interface contracts, plans, decisions, and blockers with `dsh_blackboard`/team tools. Update with `expected_version` when changing an existing entry; re-read on `BLACKBOARD_CONFLICT`.
- Respect write_scope. If `FILE_LEASE_CONFLICT` or a task conflict appears, coordinate a decision, adjust scopes or use a separate worktree; never discard another agent's changes or the user's uncommitted work. Unattributed changes stay unattributed.
- Use `dsh_team_status`, `dsh_team_messages`, `dsh_events`, `dsh_artifacts`, `dsh_read` for concise status and evidence; avoid dumping full logs into the Codex context. `dsh_result` tells whether evidence/cost is unavailable rather than inventing it.

## 5. Acceptance and integration

1. For each completed task call `dsh_result` (optionally `evidence: true`) and inspect actual files/tests in the workspace. Agent-reported test claims are not proof that Codex ran them.
2. Run independent tests or checks appropriate to Codex's responsibility. Accept only criteria met. Record accepted via `dsh_accept`; otherwise request rework to the same agent with concrete feedback and continue supervision.
3. Integrate deliverables into the original workspace without losing user edits. Use the dashboard (`协作管理`) when a user wants to inspect members, tasks, messages, dependencies, file changes and shared artifacts, then open a native DSH session.
4. Report final work, tests run, actual limitations (model/provider, unavailable native pause/cost budgets), and any pending items honestly. `notify` injects a non-waking notice, while native child and coordinator recovery limits remain as documented. Do not claim real background Codex wake: MCP notifications and durable events require Codex to be in a turn or call `dsh_wait` again.

## 6. Resource and safety discipline

- Keep concurrent work bounded by `max_concurrent_tasks`, `max_subagents`, task/agent time limits, and wake/message budgets. Use `dsh_set_limits` only when appropriate for the team. The subagent limit is a bridge-host policy for recognized native delegation calls by bridge-owned roots, not an enforcing provider-wide quota.
- DSH main sessions own their native subagents. Bridge tools are registered only in an authorized root scope and coordinator routes reject unbound child/session identities; a child should report through its parent, not bridge routes. Never assume the child inherited root tools or include native child IDs as authorized bridge senders.
- Never expose MCP tokens or coordinator credentials in prompts, messages, artifacts, or logs. Tools authenticate from the native runtime context, not user-supplied sender/team IDs.
