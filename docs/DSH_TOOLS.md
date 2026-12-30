# DSH Collaboration Tools

Only a DSH root session explicitly created/bound by this Codex bridge receives these tools, registered in that exact Agent's native scope. Host-side identity uses `exec.agent.id`; sender ID, Team ID and session ID are never accepted from model arguments. Native subagents use a separate scope and receive no bridge tools; routes also reject subagents, unrelated, copied and revoked sessions.

| Native tool | Purpose |
|---|---|
| `team_list` | List Team roots with roles, cwd, status and current task. |
| `team_send` | Send `to` (root name or agent_id), `message`, mode `silent|notify|wake|request`, optional reply/idempotency. Sender is bound from the calling native Agent. |
| `team_broadcast` | Broadcast to all other authorized Team roots with `silent|notify|wake` (not request). |
| `team_inbox` | Incremental inbox by numeric `after` cursor; `full:true` for untruncated content. |
| `team_reply` | Reply to an inbox `message_id`, marking it processed and routing to the true sender. |
| `team_wait` | Wait within a tool call for a message or watched blackboard keys; timeout is a normal result and starts no new model turn. |
| `team_share` | Share artifacts (file path, interface/document/test/summary content). |
| `team_status` | Update own status and short progress summary; never other agents. |
| `team_artifacts` | Cursor-paginated artifacts. |
| `team_ack` | Mark one received message processed without causing auto-reply/wake. |
| `codex_report` | First-person report to Codex: `progress`, `completed`, `failed`, `blocked`, `request`; `completed` finalizes the task's execution only when the matching native turn is still live. Still awaits Codex acceptance. |
| `codex_ask` | Ask Codex for a decision; records a `waiting_codex` request. |
| `team_blackboard_list/get/history/put` | Shared persistent team memory for architecture, interfaces, plans, decisions, blockers and notes. Put uses optimistic `expected_version`; conflicts must be re-read and resolved. Every update is versioned and history is queryable. |

## Modes and wake policy

- `silent`: persist only; no notice injected; no inference started.
- `notify`: persist and inject a model-facing notice without waking an idle Agent.
- `wake`: if idle, one native followup is accepted at the safe boundary; if running, a steer enters at the next step boundary; no parallel turn is started.
- `request`: wake/steer like `wake`, plus mark expectation of action/reply; counts toward a Team hourly request budget. Use only when action is truly needed, never for thanks/acknowledgement chains.

Budgets (`max_wakes`, `max_wakes_per_hour`, `max_messages_per_hour`, `max_subagents`, task/agent duration, concurrency) live in coordinator. Native token/cost limits are reported unsupported unless the installed DSH exposes a real enforcement path.

## Prompt and context

The plugin injects a concise collaboration brief into delegated root sessions only: identity/role, task/acceptance, tools, peer discovery, reporting/decision requests, artifact sharing, conflict handling, subagent rules and anti-loop instructions. It does not copy Codex chat history or change the global prompt.

## Native session panel

When loaded in DSH web/desktop, the plugin's client registers a native `协作管理` navigation entry using the `main` and `sidebar.panellist` slots. It reads `/codex-dsh-bridge/ui/overview` through DSH's authenticated webserver and displays members, tasks, messages, dependencies, files, artifacts and blackboard; `打开原生会话` calls DSH's `uiWorkspace.openSession(sessionId)`. The panel heading also carries a `Star 仓库` / `Star on GitHub` link to the public repository (`https://github.com/ZTR66/codex-dsh-bridge`) with `target="_blank"` and `rel="noopener noreferrer"`, so DSH Desktop hands it to the system browser while the browser build opens a new tab; it stays behind the same read-only overview poll and never changes data. The panel is read-only and never controls the mouse/keyboard or steals OS focus.
