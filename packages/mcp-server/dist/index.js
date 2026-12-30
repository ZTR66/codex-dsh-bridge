#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPrivateLocalPaths, bridgeProof, BRIDGE_DIR_NAME, CODEX_BINDING_KEY_FILE, isRandomKey, readLocalKey, secureStringEqual, validId } from "@codex-dsh-bridge/shared";
const dataDir = resolve(process.env.CODEX_DSH_BRIDGE_DATA || join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), BRIDGE_DIR_NAME));
const endpoint = join(dataDir, "endpoint.json");
const bindingKeyPath = join(dataDir, CODEX_BINDING_KEY_FILE);
const bridgeError = (code, message, retryable = false) => Object.assign(new Error(message), { code, retryable });
let connection;
let boundThread;
let boundTeam;
let pendingBind;
function readEndpoint() {
    let record;
    try {
        record = JSON.parse(readFileSync(endpoint, "utf8"));
    }
    catch {
        throw bridgeError("BRIDGE_UNAVAILABLE", "Bridge coordinator endpoint unavailable; start the installed coordinator", true);
    }
    const url = record?.url;
    if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?![\s\S])/.test(url) || Number(url.slice(17)) > 65535
        || !Number.isSafeInteger(record.pid) || record.pid <= 0 || record.version !== 1) {
        throw bridgeError("BRIDGE_ENDPOINT_INVALID", "Bridge coordinator requires an exact IPv4 loopback endpoint");
    }
    return url;
}
function localHttp(url, method, path, input, token, timeout = 250_000) {
    return new Promise((resolveResponse, reject) => {
        const body = input === undefined ? undefined : JSON.stringify(input);
        // Use a direct local socket; neither proxy environment variables nor redirects may forward credentials.
        const req = request(url, { method, path, agent: false, signal: AbortSignal.timeout(timeout), headers: {
                ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }),
                ...(token ? { authorization: `Bearer cx.${token}` } : {}),
            } }, (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400) {
                res.resume();
                reject(new Error("Unexpected coordinator redirect"));
                return;
            }
            let size = 0;
            const chunks = [];
            res.on("error", reject);
            res.on("data", (part) => {
                size += part.length;
                if (size > 16_000_000)
                    res.destroy(new Error("Coordinator response too large"));
                else
                    chunks.push(part);
            });
            res.on("end", () => {
                try {
                    const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    if (typeof envelope?.ok !== "boolean" || envelope.ok !== (status >= 200 && status < 300))
                        throw new Error("Invalid coordinator response");
                    resolveResponse({ status, envelope });
                }
                catch (e) {
                    reject(e);
                }
            });
        });
        req.on("error", reject);
        req.end(body);
    });
}
async function bind(thread) {
    if (!existsSync(endpoint))
        throw bridgeError("BRIDGE_UNAVAILABLE", "Bridge coordinator endpoint unavailable; start the installed coordinator", true);
    assertPrivateLocalPaths([{ path: dataDir, directory: true }, { path: bindingKeyPath, ownerOnly: true }, { path: endpoint }]);
    const key = readLocalKey(bindingKeyPath);
    const url = readEndpoint();
    const clientNonce = randomBytes(32).toString("base64url");
    const cwd = (await optionalCwd()) ?? null;
    let challenge, registered;
    try {
        ({ envelope: challenge } = await localHttp(url, "POST", "/v1/codex/challenge", { client_nonce: clientNonce }, undefined, 10_000));
    }
    catch {
        throw bridgeError("BRIDGE_UNAVAILABLE", "Could not authenticate the local bridge coordinator", true);
    }
    const nonce = challenge.data?.nonce;
    if (!challenge.ok || !isRandomKey(nonce) || !isRandomKey(challenge.data?.proof) || !secureStringEqual(challenge.data.proof, bridgeProof(key, "challenge", url, clientNonce, nonce)))
        throw bridgeError("BRIDGE_COORDINATOR_UNVERIFIED", "Local coordinator could not prove its identity");
    try {
        ({ envelope: registered } = await localHttp(url, "POST", "/v1/codex/register", { thread_id: thread, nonce, cwd,
            proof: bridgeProof(key, "register", url, clientNonce, nonce, thread, cwd) }, undefined, 10_000));
    }
    catch {
        throw bridgeError("BRIDGE_UNAVAILABLE", "Could not complete the local bridge binding", true);
    }
    const token = registered.data?.token;
    const teamId = registered.data?.team_id;
    if (!registered.ok || !isRandomKey(token) || !validId(teamId) || !isRandomKey(registered.data?.proof)
        || !secureStringEqual(registered.data.proof, bridgeProof(key, "bound", url, clientNonce, nonce, thread, token, teamId))) {
        throw bridgeError("BIND_FAILED", "Local coordinator did not confirm the Codex thread binding");
    }
    return { url, token, teamId };
}
async function getConnection() {
    if (!boundThread)
        throw bridgeError("MCP_THREAD_REQUIRED", "MCP tool calls require host-provided _meta.threadId");
    if (connection)
        return connection;
    if (!pendingBind) {
        pendingBind = bind(boundThread).then((bound) => {
            if (boundTeam && boundTeam !== bound.teamId)
                throw bridgeError("MCP_TEAM_CHANGED", "This MCP transport cannot switch its bound Team; reconnect explicitly");
            boundTeam = bound.teamId;
            connection = bound;
            return bound;
        }).finally(() => { pendingBind = undefined; });
    }
    return pendingBind;
}
async function api(method, route, body) {
    const current = await getConnection();
    let reply;
    try {
        reply = await localHttp(current.url, method, route, body, current.token);
    }
    catch {
        if (connection === current)
            connection = undefined;
        if (method !== "GET")
            throw bridgeError("BRIDGE_WRITE_UNCERTAIN", "The coordinator response was lost. The operation was not retried; check its state before trying again.");
        throw bridgeError("BRIDGE_UNAVAILABLE", "Local coordinator response unavailable; the next call will reconnect", true);
    }
    if (!reply.envelope.ok) {
        const err = reply.envelope.error;
        if (reply.status === 401 && err?.code === "CODEX_BEARER_INVALID" && connection === current)
            connection = undefined;
        throw bridgeError(err?.code ?? "BRIDGE_ERROR", err?.message ?? "Coordinator rejected the request", !!err?.retryable);
    }
    return reply.envelope.data;
}
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description = "") => ({ type: "string", description });
const num = (description = "") => ({ type: "number", description });
const bool = (description = "") => ({ type: "boolean", description });
const arr = (items, description = "") => ({ type: "array", items, description });
const modes = ["silent", "notify", "wake", "request"];
const taskFields = {
    task: str("Self-contained task description. Include enough context for an independent DSH agent; do not copy the whole Codex conversation."),
    name: str("Human-readable Agent name, e.g. backend, reviewer, tester. Not a fixed role."),
    role: str("Agent responsibilities and expertise."),
    cwd: str("Explicit project directory. Prefer usually empty so MCP roots/default workspace matching is used."),
    agent_id: str("Reuse an existing Agent in this Team. The agent executes this task in its existing workspace."),
    model: str("DSH model id; omit to inherit the Agent/DSH default. Provider may be needed if ambiguous."),
    provider: str("DSH model provider when choosing a new model."),
    reasoning_effort: str("DSH-supported reasoning effort, validated against the live model catalog when available."),
    context: str("Small relevant context; not full chat history."),
    files: arr(str(), "Files to focus on (workspace-relative paths)."),
    write_scope: arr(str(), "Workspace-relative files/directories or globs this task expects to modify. Overlapping active scopes wait or conflict."),
    constraints: arr(str(), "Execution constraints; DSH native permissions still apply."),
    acceptance_criteria: arr(str(), "Observable acceptance criteria."),
    priority: num("Higher number runs first; default 0."),
    depends_on: arr(str(), "Prerequisite task ids or idempotency keys; waiting tasks do not run until accepted predecessor completes."),
    timeout_ms: num("Execution timeout in milliseconds, bounded by team max_task_ms."),
    allow_subagents: bool("Allow this Agent to create its native DSH subagents; false is enforced."),
    collaboration: bool("Allow authorized Team messaging for this root Agent; false removes collaboration tools."),
    idempotency_key: str("Client chosen deduplication key within this Team; resubmitting returns the existing task."),
    lifetime: { type: "string", enum: ["temporary", "persistent"], description: "temporary archives the Agent after an accepted task; persistent retains its context for further work." },
    create_new: bool("Force a fresh Agent even if a name exists; with name."),
};
const taskReq = ["task"];
const taskId = { type: "string", description: "Task ID." };
const cursor = { type: "string", description: "Opaque pagination cursor from the previous call." };
const modeSchema = { type: "string", enum: modes, description: "silent: persist for next read only; notify: persist and surface an inbox notice without starting a turn; wake: start an idle authorized Agent and consume at the next safe step; request: ask the peer to act/reply and allow a wake." };
const tools = [
    { name: "dsh_health", description: "Check local coordinator, DSH connection, runtime and team status. Returns concise diagnostics.", inputSchema: obj({}) },
    { name: "dsh_recovery_status", description: "Report sanitized native-root recovery codes and counters for this Team. A ready root is not proof that work completed; use dsh_wait/dsh_result.", inputSchema: obj({}) },
    { name: "dsh_capabilities", description: "Discover actual DSH bridge capabilities and unsupported features. Do not assume native pause, cost or budgets.", inputSchema: obj({}) },
    { name: "dsh_list_models", description: "List live DSH providers, models and reasoning efforts.", inputSchema: obj({}) },
    { name: "dsh_list_workspaces", description: "List existing DSH workspaces visible to the bridge.", inputSchema: obj({}) },
    { name: "dsh_resolve_workspace", description: "Resolve a real directory (absolute cwd, or client workspace fallback) to a matching DSH workspace, with no guessing from server cwd. With create=true, asks DSH to register a missing workspace using its native API.", inputSchema: obj({ cwd: str("Absolute project directory; required unless client workspace information is available."), create: bool("Create and load through DSH native registry when missing; default true.") }, []) },
    { name: "dsh_list_sessions", description: "List DSH sessions/history managed by this Team (does not expose other users' sessions).", inputSchema: obj({}) },
    { name: "dsh_create_agent", description: "Create a real DSH main Agent session in this Team. Async; return an Agent ID immediately, session link once native creation confirms it. Use persistent for a long-lived specialist.", inputSchema: obj({ ...taskFields, task: undefined, name: str("Unique Agent name in this Team."), lifetime: { type: "string", enum: ["temporary", "persistent"] }, cwd: str("Project directory. Omit to use resolved client workspace.") }, ["name"]) },
    { name: "dsh_list_agents", description: "List active authorized Team members, statuses and current tasks.", inputSchema: obj({ include_archived: bool("Include revoked/archived Agents.") }) },
    { name: "dsh_get_agent", description: "Get one authorized Agent, workspace, task history and status.", inputSchema: obj({ agent_id: str("Agent ID.") }, ["agent_id"]) },
    { name: "dsh_close_agent", description: "Archive/revoke an Agent without deleting project files or native history. Cancels active tasks; archive=true is non-destructive (default).", inputSchema: obj({ agent_id: str("Agent ID."), archive: bool("Archive only (default true).") }, ["agent_id"]) },
    { name: "dsh_delegate", description: "Async delegate one real DSH task. Returns task_id and agent_id immediately. Use existing agent_id for rework/follow-up (serial on that Agent); otherwise a fresh session per task unless persistent is chosen. It never waits for the model here.", inputSchema: obj(taskFields, taskReq) },
    { name: "dsh_delegate_batch", description: "Async bulk delegate up to 50 shared tasks. Items are validated independently; failures are reported per item. Each Agent runs at most one task; distinct Agents run in parallel up to resource limits. Use depends_on for ordering.", inputSchema: obj({ tasks: arr(obj(taskFields, taskReq), "Tasks to enqueue.") }, ["tasks"]) },
    { name: "dsh_list_tasks", description: "List Team tasks with compact status, optional agent/status filters and cursor paging.", inputSchema: obj({ agent_id: str(), status: str(), cursor, limit: { type: "number" } }) },
    { name: "dsh_status", description: "Check one task's real execution state, report/acceptance flags and recent events. Status is based on DSH turn/tool events and explicit result reports, not send success.", inputSchema: obj({ task_id: taskId }, ["task_id"]) },
    { name: "dsh_read", description: "Read detailed Team execution logs incrementally: messages, events, sessions or blackboard. Defaults to concise messages; use type=events for tool/step records; use cursor for delta.", inputSchema: obj({ type: { type: "string", enum: ["messages", "events", "sessions", "blackboard"] }, cursor, task_id: str(), agent_id: str(), category: str(), limit: { type: "number" } }) },
    { name: "dsh_send", description: "Send follow-up instruction or answer to a Team Agent. Delivery modes: wake (default, wakes idle and steers running at safe step), notify (stored+notice only), silent (no turn), request (asks for action/reply). To a failed/cancelled Agent, use retry first.", inputSchema: obj({ agent_id: str(), message: str(), mode: modeSchema, reply_to: str(), idempotency_key: str() }, ["agent_id", "message"]) },
    { name: "dsh_reply", description: "Reply to a specific message from a Team Agent; binds the original sender, mode wake/notify/silent.", inputSchema: obj({ reply_to: str(), message: str(), mode: modeSchema, idempotency_key: str() }, ["reply_to", "message"]) },
    { name: "dsh_wait", description: "Wait on persistent Team events, not model polling. mode=any returns on next relevant change, all waits until every target is terminal/completed. timeout is normal (not task failure). Use long timeout (up to 240000 ms) for supervision; cursor is opaque and resuming from it never consumes events.", inputSchema: obj({ task_ids: arr(str(), "Tasks to watch; omit for team-wide interesting events."), events: arr(str(), "Events of interest, e.g. completed,failed,waiting_codex,waiting_user,pending_acceptance,needs_attention."), mode: { type: "string", enum: ["any", "all"] }, cursor: str("Wait cursor returned previously."), timeout_ms: { type: "number" } }) },
    { name: "dsh_result", description: "Get structured task result. execution status=completed means DSH submitted a report; examine accepted to know Codex verification. Unavailable evidence/cost fields are explicit, never fabricated.", inputSchema: obj({ task_id: taskId, include_diff: bool(), evidence: bool("Include runtime events and observed write attribution.") }, ["task_id"]) },
    { name: "dsh_accept", description: "Record Codex verdict on a completed task: accepted=fulfills acceptance criteria, or verdict=rework with feedback and optional follow-up to original Agent. Predecessors unblock only after completed and accepted.", inputSchema: obj({ task_id: taskId, verdict: { type: "string", enum: ["accepted", "rework"], description: "accepted marks verified; rework creates a follow-up for the original Agent." }, note: str(), followup: obj({ task: str(), write_scope: arr(str()), acceptance_criteria: arr(str()), context: str() }) }, ["task_id", "verdict"]) },
    { name: "dsh_cancel", description: "Request native cancellation on an active task and mark it cancelled. Returns immediately; native confirmation is a separate event. No rollback of allocated external effects.", inputSchema: obj({ task_id: taskId, reason: str() }, ["task_id"]) },
    { name: "dsh_retry", description: "Retry a failed/cancelled/interrupted/timed_out attempt in the same authorized Agent context (new attempt). Refuses to rerun confirmed completed work.", inputSchema: obj({ task_id: taskId, note: str(), context: str() }, ["task_id"]) },
    { name: "dsh_pause", description: "Pause a task if native runtime supports it. Currently returns CAPABILITY_UNSUPPORTED; never emulates pause by falsely reporting it.", inputSchema: obj({ task_id: taskId }, ["task_id"]) },
    { name: "dsh_resume", description: "Resume a paused task at a native safe point if supported. Currently unavailable; use follow-up for completed work or retry for terminal attempts.", inputSchema: obj({ task_id: taskId }, ["task_id"]) },
    { name: "dsh_team_status", description: "Team summary: members, task counts, waiting_codex, dependency edges, blackboard headers and resource limits.", inputSchema: obj({}) },
    { name: "dsh_team_messages", description: "Incrementally read Team message history, sender, receiver, task, reply and delivery states. Defaults bounded; cursor pagination.", inputSchema: obj({ cursor, since_id: str(), sender_id: str(), receiver_id: str(), mode: { type: "string", enum: modes }, limit: { type: "number" } }) },
    { name: "dsh_broadcast", description: "Broadcast one logical message from Codex to every active authorized Team Agent. Mode notify (default), wake or silent; request is not broadcast. Creates delivery receipts per recipient.", inputSchema: obj({ message: str(), mode: { type: "string", enum: ["silent", "notify", "wake"] }, idempotency_key: str() }, ["message"]) },
    { name: "dsh_events", description: "Incrementally read durable Team events (task, messages, wakes, conflicts). Use recent=true for latest, types filter, cursor or after_id. MCP notifications never start Codex inference.", inputSchema: obj({ cursor, after_id: str(), task_id: str(), agent_id: str(), types: arr(str()), limit: { type: "number" }, recent: bool() }) },
    { name: "dsh_artifacts", description: "List shared Team artifacts (file references, docs, interfaces, tests, summaries) with cursor, task/agent/kind filters.", inputSchema: obj({ cursor, task_id: str(), agent_id: str(), kind: str(), limit: { type: "number" } }) },
    { name: "dsh_share", description: "Share artifact/reference/document summary with this Team.", inputSchema: obj({ title: str(), path: str(), kind: { type: "string", enum: ["file", "document", "image", "interface", "test", "change_summary", "research", "other"] }, content: str(), task_id: str(), media_type: str() }, ["title"]) },
    { name: "dsh_blackboard", description: "Read or update the team's versioned shared blackboard. action list (metadata), get (one key, optional version), put (requires expected_version for concurrency check), archive, history.", inputSchema: obj({ action: { type: "string", enum: ["list", "get", "put", "archive", "history"] }, key: str(), category: { type: "string", enum: ["architecture", "interface", "plan", "decision", "blocker", "note"] }, title: str(), value: str(), expected_version: { type: "number" }, cursor, limit: { type: "number" }, idempotency_key: str() }, ["action"]) },
    { name: "dsh_set_limits", description: "Update this Team's resource limits (not another Team): max_concurrent_tasks, max_subagents, max_task_ms, max_agent_ms, max_wakes, max_wakes_per_hour, max_messages_per_hour, max_tokens if native token budget supported.", inputSchema: obj({ limits: obj({ max_concurrent_tasks: { type: "number" }, max_subagents: { type: "number" }, max_task_ms: { type: "number" }, max_agent_ms: { type: "number" }, max_wakes: { type: "number" }, max_wakes_per_hour: { type: "number" }, max_messages_per_hour: { type: "number" }, max_tokens: { type: "number" } }) }, ["limits"]) }
];
async function callTool(name, a) {
    switch (name) {
        case "dsh_health": {
            const team = await api("GET", "/v1/codex/team");
            const coordinator = await api("GET", "/v1/health");
            return { coordinator, team, connected: (await api("GET", "/v1/codex/capabilities")).dsh_connected, recovery: await api("GET", "/v1/codex/recovery") };
        }
        case "dsh_capabilities": return api("GET", "/v1/codex/capabilities");
        case "dsh_recovery_status": return api("GET", "/v1/codex/recovery");
        case "dsh_list_models": return api("GET", "/v1/codex/models");
        case "dsh_list_workspaces": return api("GET", "/v1/codex/workspaces");
        case "dsh_resolve_workspace": {
            const cwd = a.cwd ?? await defaultCwd();
            return api("POST", "/v1/codex/workspaces/resolve", { cwd, create: a.create ?? true });
        }
        case "dsh_list_sessions": return api("GET", "/v1/codex/agents");
        case "dsh_create_agent": return api("POST", "/v1/codex/agents", { ...a, cwd: a.cwd ?? await defaultCwd() });
        case "dsh_list_agents": return { items: await api("GET", `/v1/codex/agents?archived=${a.include_archived ? "1" : "0"}`) };
        case "dsh_get_agent": return api("GET", `/v1/codex/agents/${encodeURIComponent(a.agent_id)}`);
        case "dsh_close_agent": return api("DELETE", `/v1/codex/agents/${encodeURIComponent(a.agent_id)}?archive=${a.archive !== false ? "1" : "0"}`);
        case "dsh_delegate": return api("POST", "/v1/codex/tasks", { ...a, cwd: a.cwd ?? (a.agent_id ? undefined : await optionalCwd()) });
        case "dsh_delegate_batch": {
            const cwd = a.tasks.some((t) => t.cwd === undefined && !t.agent_id) ? await optionalCwd() : undefined;
            return api("POST", "/v1/codex/tasks/batch", { tasks: a.tasks.map((t) => ({ ...t, cwd: t.cwd ?? (t.agent_id ? undefined : cwd) })) });
        }
        case "dsh_list_tasks": return api("GET", "/v1/codex/tasks?" + new URLSearchParams(Object.entries(a).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString());
        case "dsh_status": return api("GET", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}`);
        case "dsh_read": {
            const q = new URLSearchParams({ type: a.type ?? "messages" });
            for (const k of ["cursor", "task_id", "agent_id", "category", "limit"])
                if (a[k] !== undefined)
                    q.set(k, String(a[k]));
            return api("GET", "/v1/codex/read?" + q.toString());
        }
        case "dsh_send": return api("POST", "/v1/codex/messages", a);
        case "dsh_reply": return api("POST", "/v1/codex/messages/reply", a);
        case "dsh_wait": return api("POST", "/v1/codex/wait", { ...a, timeout_ms: a.timeout_ms ?? 30_000 });
        case "dsh_result": return api("GET", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}/result?include_diff=${a.include_diff ? "1" : "0"}&evidence=${a.evidence ? "1" : "0"}`);
        case "dsh_accept": return api("POST", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}/acceptance`, a);
        case "dsh_cancel": return api("POST", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}/cancel`, a);
        case "dsh_retry": return api("POST", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}/retry`, a);
        case "dsh_pause": return api("POST", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}/pause`, a);
        case "dsh_resume": return api("POST", `/v1/codex/tasks/${encodeURIComponent(a.task_id)}/resume`, a);
        case "dsh_team_status": return api("GET", "/v1/codex/team");
        case "dsh_team_messages": {
            const q = new URLSearchParams();
            for (const [k, v] of Object.entries(a))
                if (v !== undefined)
                    q.set(k, String(v));
            return api("GET", "/v1/codex/messages?" + q.toString());
        }
        case "dsh_broadcast": return api("POST", "/v1/codex/broadcast", a);
        case "dsh_events": {
            const q = new URLSearchParams();
            for (const [k, v] of Object.entries(a))
                if (v !== undefined)
                    q.set(k, Array.isArray(v) ? v.join(",") : String(v));
            return api("GET", "/v1/codex/events?" + q.toString());
        }
        case "dsh_artifacts": {
            const q = new URLSearchParams();
            for (const [k, v] of Object.entries(a))
                if (v !== undefined)
                    q.set(k, String(v));
            return api("GET", "/v1/codex/artifacts?" + q.toString());
        }
        case "dsh_share": return api("POST", "/v1/codex/artifacts", a);
        case "dsh_blackboard": {
            if (a.action === "list") {
                const q = new URLSearchParams({ type: "blackboard" });
                for (const k of ["cursor", "category", "limit"])
                    if (a[k] !== undefined)
                        q.set(k, String(a[k]));
                return api("GET", "/v1/codex/read?" + q.toString());
            }
            if (a.action === "get")
                return api("GET", "/v1/codex/read?" + new URLSearchParams({ type: "blackboard", key: a.key, ...(a.version !== undefined ? { version: String(a.version) } : {}) }));
            if (a.action === "put")
                return api("POST", "/v1/codex/blackboard", { key: a.key, category: a.category, title: a.title, value: a.value, expected_version: a.expected_version, idempotency_key: a.idempotency_key });
            if (a.action === "archive")
                return api("POST", "/v1/codex/blackboard/archive", { key: a.key, expected_version: a.expected_version });
            if (a.action === "history")
                return api("POST", "/v1/codex/blackboard/history", { key: a.key, limit: a.limit });
            throw Object.assign(new Error("Unknown blackboard action"), { code: "INVALID_BLACKBOARD_ACTION" });
        }
        case "dsh_set_limits": return api("PATCH", "/v1/codex/limits", a.limits);
        default: throw Object.assign(new Error(`Unknown tool ${name}`), { code: "UNKNOWN_TOOL" });
    }
}
async function defaultCwd() {
    const configured = process.env.CODEX_DSH_BRIDGE_DEFAULT_CWD;
    if (configured) {
        if (isExplicitAbsolute(configured))
            return configured;
        throw bridgeError("CWD_REQUIRED", "Configured workspace directory must be an absolute project path");
    }
    if (mcpServerRef?.getClientCapabilities()?.roots) {
        try {
            const { roots } = await mcpServerRef.listRoots(undefined, { timeout: 3000 });
            if (roots.length > 1)
                throw bridgeError("CWD_AMBIGUOUS", "Multiple MCP roots; specify cwd explicitly");
            if (roots[0]) {
                const local = fileURLToPath(roots[0].uri);
                if (isExplicitAbsolute(local))
                    return local;
            }
        }
        catch (e) {
            if (e?.code === "CWD_AMBIGUOUS")
                throw e;
        }
    }
    const roots = (process.env.CODEX_DSH_BRIDGE_ROOTS ?? "").split(";").filter(Boolean);
    if (roots.length === 1 && isExplicitAbsolute(roots[0]))
        return roots[0];
    if (roots.length > 1)
        throw bridgeError("CWD_AMBIGUOUS", "Multiple configured MCP roots; specify cwd explicitly");
    throw bridgeError("CWD_REQUIRED", "No confirmed project directory: pass cwd explicitly or ensure the client provides one root");
}
async function optionalCwd() {
    try {
        const cwd = await defaultCwd();
        return statSync(cwd).isDirectory() ? cwd : undefined;
    }
    catch {
        return undefined;
    }
}
let mcpServerRef = null;
const isExplicitAbsolute = (path) => isAbsolute(path) && (process.platform !== "win32" || win32.parse(path).root.length > 1);
async function main() {
    const server = new Server({ name: "codex-dsh-bridge", version: "0.1.0" }, { capabilities: {
            tools: { listChanged: true }, logging: {}
        }, instructions: "Use real DSH agents through these tools for execution. Delegate asynchronously, keep working, wait long on important events, verify results, then accept or request rework. A completed execution is not acceptance. Use dsh_capabilities for native limits." });
    mcpServerRef = server;
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
        try {
            // The installed stdio host owns _meta. It is not a credential, and tool arguments never supply identity.
            const thread = req.params._meta?.threadId;
            if (!validId(thread) || thread.trim() !== thread)
                throw bridgeError("MCP_THREAD_REQUIRED", "Each MCP tool call requires valid host-provided _meta.threadId");
            if (boundThread && boundThread !== thread)
                throw bridgeError("MCP_THREAD_MISMATCH", "This MCP transport is already bound to another Codex thread");
            boundThread = thread; // Claim before the first await, even when first calls run in parallel.
            await getConnection();
            const data = await callTool(req.params.name, req.params.arguments ?? {});
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, data, error: null }) }], structuredContent: { ok: true, data, error: null } };
        }
        catch (e) {
            const error = { code: e.code ?? "TOOL_FAILED", message: e.message ?? String(e), retryable: !!e.retryable };
            return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, data: null, error }) }], structuredContent: { ok: false, data: null, error } };
        }
    });
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
main().catch((e) => { console.error(e); process.exit(1); });
//# sourceMappingURL=index.js.map