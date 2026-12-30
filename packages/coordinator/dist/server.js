import http from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertPrivateLocalPaths, bridgeProof, BRIDGE_DIR_NAME, BridgeError, CODEX_BINDING_KEY_FILE, DSH_HOST_KEY_FILE, isRandomKey, readLocalKey, secureStringEqual, validId } from "@codex-dsh-bridge/shared";
import { Store, parseJson } from "./db.js";
import { CoordinatorCore, pathKey, validProjectDirectory } from "./core.js";
export function defaultDataDir() {
    return process.env.CODEX_DSH_BRIDGE_DATA || join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), BRIDGE_DIR_NAME);
}
export function hashToken(token) { return createHash("sha256").update(token).digest("hex"); }
export const safeStringEqual = secureStringEqual;
const BIND_CHALLENGE_MS = 30_000;
const CODEX_BEARER_MS = 60 * 60_000;
const randomKey = () => randomBytes(32).toString("base64url");
const unauthorized = () => new BridgeError("UNAUTHORIZED", "Credential is not authorized for this bridge role", false, undefined, 401);
const route = (method, pattern, auth, handler) => ({ method, auth, path: new RegExp("^" + pattern.replace(/:([A-Za-z]+)/g, "(?<$1>[^/]+)") + "$"), handler });
export class BridgeServer {
    store;
    core;
    server;
    port = 0;
    dataDir;
    routes = [];
    closePromise;
    bindingKey;
    hostKey;
    lastHostContact = 0;
    challenges = new Map();
    codexBearers = new Map();
    constructor(opts = {}) {
        this.dataDir = resolve(opts.dataDir ?? defaultDataDir());
        const codexKey = join(this.dataDir, CODEX_BINDING_KEY_FILE);
        const hostKey = join(this.dataDir, DSH_HOST_KEY_FILE);
        const database = join(this.dataDir, "bridge.sqlite");
        const durablePaths = [database, database + "-wal", database + "-shm", database + "-journal", join(this.dataDir, "endpoint.json")];
        assertPrivateLocalPaths([{ path: this.dataDir, directory: true }, { path: codexKey, ownerOnly: true }, { path: hostKey, ownerOnly: true },
            ...durablePaths.filter(existsSync).map((path) => ({ path }))]);
        this.bindingKey = readLocalKey(codexKey);
        this.hostKey = readLocalKey(hostKey);
        if (safeStringEqual(this.bindingKey, this.hostKey))
            throw new BridgeError("BRIDGE_KEYS_NOT_SEPARATE", "The Codex and DSH install keys must be independent");
        this.store = new Store(database);
        this.core = new CoordinatorCore(this.store, (teamId, type, data, o) => this.emit(teamId, type, data, o), async (provider, model, effort) => {
            const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
            if (!Array.isArray(caps.models))
                throw new BridgeError("DSH_NOT_READY", "DSH has not reported its live model catalog", true, undefined, 503);
            const match = caps.models.find((m) => m.provider === provider && m.model === model);
            if (!match)
                throw new BridgeError("MODEL_NOT_AVAILABLE", `Requested model/provider is not available: ${provider}/${model}`);
            if (effort && Array.isArray(match.reasoning_efforts) && match.reasoning_efforts.length && !match.reasoning_efforts.includes(effort)) {
                throw new BridgeError("REASONING_EFFORT_NOT_SUPPORTED", `Reasoning effort ${effort} is unsupported for ${provider}/${model}`);
            }
        }, async (cwd) => {
            const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
            const w = (caps.workspaces ?? []).find((x) => x && pathKey(x.path) === pathKey(cwd));
            return { id: w?.id };
        }, (cwd) => this.ensureWorkspace(cwd));
        this.registerRoutes();
        this.server = http.createServer((req, res) => { this.handle(req, res).catch((e) => this.sendError(res, e)); });
        this.server.keepAliveTimeout = 3000;
        this.server.headersTimeout = 5000;
        this.server.requestTimeout = 30_000;
    }
    emit(teamId, type, data, o = {}) {
        const r = this.store.run("INSERT INTO events(team_id,type,entity_id,task_id,agent_id,payload,timestamp,importance) VALUES(?,?,?,?,?,?,?,?)", teamId, type, data.task_id ?? data.agent_id ?? data.key ?? null, o.taskId ?? null, o.agentId ?? null, JSON.stringify(data), Date.now(), o.importance ?? "normal");
        return Number(r.lastInsertRowid);
    }
    async listen(port = 0) {
        const bind = (p) => new Promise((resolve, reject) => {
            const onError = (e) => { this.server.off("listening", onListening); reject(e); };
            const onListening = () => { this.server.off("error", onError); resolve(); };
            this.server.once("error", onError);
            this.server.once("listening", onListening);
            this.server.listen(p, "127.0.0.1");
        });
        try {
            await bind(port);
        }
        catch (e) {
            if (port === 0 || e?.code !== "EADDRINUSE")
                throw e;
            await bind(0);
        }
        const addr = this.server.address();
        if (!addr || typeof addr === "string")
            throw new Error("Unexpected server listen address");
        const actualPort = addr.port;
        this.port = actualPort;
        this.persistEndpoint(actualPort);
        return actualPort;
    }
    persistEndpoint(port) {
        const target = join(this.dataDir, "endpoint.json");
        const temp = join(this.dataDir, `endpoint.${randomUUID()}.tmp`);
        try {
            writeFileSync(temp, JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: 1 }), { encoding: "utf8", mode: 0o600, flag: "wx" });
            renameSync(temp, target);
        }
        finally {
            try {
                unlinkSync(temp);
            }
            catch { }
        }
    }
    dashboardOverview(requestedTeam) {
        const st = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
        if (!st.dashboard)
            throw new BridgeError("DASHBOARD_NOT_ENABLED", "Dashboard has not been enabled by the DSH plugin", false, undefined, 404);
        // Codex connections share the default team name, so the picker must carry live
        // activity summaries and surface the most recently active team first.
        const teams = this.store.all(`SELECT t.id,t.name,t.workspace_root,t.created_at,
         (SELECT COUNT(*) FROM agents a WHERE a.team_id=t.id AND a.archived=0) AS agents,
         (SELECT COUNT(*) FROM tasks k WHERE k.team_id=t.id AND k.finished_at IS NULL) AS active_tasks,
         MAX((SELECT MAX(k.created_at) FROM tasks k WHERE k.team_id=t.id),
             (SELECT MAX(m.timestamp) FROM messages m WHERE m.team_id=t.id)) AS last_activity
       FROM teams t ORDER BY COALESCE(last_activity, 0) DESC, t.created_at DESC`);
        const teamId = requestedTeam && teams.some((t) => t.id === requestedTeam) ? requestedTeam : teams[0]?.id;
        if (!teamId)
            return { team: { counts: { agents: 0, tasks: 0, active: 0, awaiting_acceptance: 0, waiting_codex: 0, failed: 0 }, blackboard: [], dependencies: [] }, teams, agents: [], tasks: [], messages: [], artifacts: [], files: [], can_open_sessions: false };
        const p = { kind: "codex", teamId, clientId: "dashboard", installationId: "dashboard" };
        const t = this.core.teamStatus(p);
        const agents = this.core.listAgents(p);
        const allTasks = this.store.all("SELECT * FROM tasks WHERE team_id=? ORDER BY created_at DESC,seq DESC LIMIT 200", teamId);
        const tasks = allTasks.map((x) => {
            const report = parseJson(x.report, {});
            return { ...this.core.taskView(x), summary: typeof report.summary === "string" && !x.error ? report.summary.slice(0, 500) : parseJson(x.error, {})?.message ?? null };
        });
        const messages = this.store.all("SELECT rowid,* FROM messages WHERE team_id=? ORDER BY rowid DESC LIMIT 80", teamId).map((m) => this.core.messageView(m));
        const blackboard = this.core.blackboardList(teamId, { limit: 60 }).items;
        const artifacts = this.store.all("SELECT rowid,* FROM artifacts WHERE team_id=? ORDER BY rowid DESC LIMIT 60", teamId).map((r) => ({ id: r.id, title: r.title, kind: r.kind, path: r.path, agent_id: r.agent_id, content: r.content == null ? null : String(r.content).slice(0, 1600) }));
        const files = this.store.all("SELECT payload,timestamp FROM observations WHERE team_id=? AND kind='file.change' ORDER BY id DESC LIMIT 80", teamId).map((r) => parseJson(r.payload, {}));
        return { team: { ...t, blackboard }, teams, selected_team: teamId, agents, tasks, messages, artifacts, files, can_open_sessions: false };
    }
    registerRoutes() {
        const c = this.core;
        this.routes.push(route("GET", "/v1/health", "public", () => ({ ok: true, pid: process.pid, version: 1 })), route("POST", "/v1/codex/challenge", "binding", (_p, b) => this.challengeCodex(b)), route("POST", "/v1/codex/register", "binding", (_p, b) => this.registerCodex(b)), route("POST", "/v1/dsh/register", "install", (p, b) => this.registerDsh(p, b)), route("GET", "/v1/dsh/live", "install", () => {
            const caps = this.capabilities();
            return { connected: caps.dsh_connected, version: caps.dsh.version ?? null, dashboard: !!caps.dsh.dashboard,
                restricted_probe: !!caps.dsh.restrictedProbe, runtime: caps.dsh.runtime ?? null };
        }), route("POST", "/v1/dsh/recovery-report", "install", (p, b) => c.recordRecoveryReport(p.installationId, b.items, b.telemetry)), route("POST", "/v1/dsh/tool", "dsh", (p, b) => this.dshTool(p, b)), route("GET", "/v1/dsh/team-message", "dsh", (p, _b, _r, u) => {
            const sid = u.searchParams.get("session_id") ?? "";
            const agent = this.store.get("SELECT * FROM agents WHERE session_id=? AND instance_id='desktop' AND archived=0", sid);
            if (!agent)
                throw new BridgeError("UNAUTHORIZED", "Receiver not authorized", false, undefined, 403);
            const m = this.store.get("SELECT m.*,d.status AS dstatus FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=? AND d.receiver_id=?", u.searchParams.get("message_id"), agent.id);
            if (!m)
                throw new BridgeError("MESSAGE_NOT_FOUND", "No message for this receiver", false, undefined, 404);
            return { ...this.core.messageView(m), delivery_status: m.dstatus };
        }), route("POST", "/v1/dsh/claim", "install", (p, b) => this.claimDsh(p, b)), route("POST", "/v1/dsh/task-dispatch", "install", (p, b) => c.reserveTaskDispatch(p.installationId, b)), route("GET", "/v1/codex/team", "codex", (p) => c.teamStatus(p)), route("PATCH", "/v1/codex/limits", "codex", (p, b) => c.setTeamLimits(p, b)), route("GET", "/v1/codex/agents", "codex", (p, b, _r, u) => c.listAgents(p, u.searchParams.get("archived") === "1")), route("POST", "/v1/codex/agents", "codex", (p, b) => c.createAgent(p, b)), route("POST", "/v1/codex/use-agent", "codex", (p, b) => this.useAgent(p, b)), route("DELETE", "/v1/codex/agents/:id", "codex", async (p, _b, _r, u) => c.closeAgent(p, u.pathname.split("/").pop(), u.searchParams.get("archive") === "1")), route("POST", "/v1/codex/workspaces", "codex", (p, b) => this.createWorkspace(p, b)), route("GET", "/v1/codex/workspaces", "codex", async (p) => c.listWorkspaces(p)), route("POST", "/v1/codex/workspaces/resolve", "codex", (p, b) => this.createWorkspace(p, b)), route("GET", "/v1/codex/models", "codex", async (p) => c.listModels(p)), route("GET", "/v1/codex/capabilities", "codex", () => this.capabilities()), route("POST", "/v1/codex/tasks", "codex", (p, b) => c.delegate(p, b)), route("POST", "/v1/codex/tasks/batch", "codex", (p, b) => this.delegateBatch(p, b)), route("GET", "/v1/codex/tasks", "codex", (p, _b, _r, u) => c.listTasks(p, { compact: true, agent_id: u.searchParams.get("agent_id") ?? undefined, status: u.searchParams.get("status") ?? undefined, cursor: u.searchParams.get("cursor") ?? undefined, limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined })), route("GET", "/v1/codex/tasks/:id", "codex", (p, _b, _r, u) => c.status(p, (u.pathname.split("/")[4] ?? ""))), route("GET", "/v1/codex/tasks/:id/result", "codex", (p, _b, _r, u) => c.result(p, (u.pathname.split("/")[4] ?? ""), u.searchParams.get("include_diff") === "1", u.searchParams.get("evidence") === "1")), route("GET", "/v1/codex/recovery", "codex", (p) => ({ items: c.recoveryView(c.requireCodex(p)), diagnostic: c.recoveryDiagnosticView() })), route("POST", "/v1/codex/tasks/:id/acceptance", "codex", (p, b, _r, u) => c.accept(p, (u.pathname.split("/")[4] ?? ""), b.verdict, b.note ?? "", b.followup)), route("POST", "/v1/codex/tasks/:id/retry", "codex", (p, b, _r, u) => c.retry(p, (u.pathname.split("/")[4] ?? ""), b.note ?? "", b.context)), route("POST", "/v1/codex/tasks/:id/cancel", "codex", (p, b, _r, u) => c.cancel(p, (u.pathname.split("/")[4] ?? ""), b.reason ?? "Cancelled by Codex")), route("POST", "/v1/codex/tasks/:id/pause", "codex", () => { throw new BridgeError("CAPABILITY_UNSUPPORTED", "Running-task pause is not supported by this DSH runtime; cancel or wait for a safe step, or use cooperative status", false, undefined, 501); }), route("POST", "/v1/codex/tasks/:id/resume", "codex", () => { throw new BridgeError("CAPABILITY_UNSUPPORTED", "Running-task resume is not supported; continue an Agent with dsh_send or retry an interrupted attempt", false, undefined, 501); }), route("POST", "/v1/codex/tasks/:id/wait", "codex", (p, b, _r, u) => c.wait(p, { ...b, task_ids: [(u.pathname.split("/")[4] ?? "")] })), route("POST", "/v1/codex/messages", "codex", (p, b) => c.send(p, b)), route("POST", "/v1/codex/messages/reply", "codex", (p, b) => c.reply(p, b)), route("POST", "/v1/codex/broadcast", "codex", (p, b) => c.broadcast(p, b)), route("GET", "/v1/codex/messages", "codex", (p, _b, _r, u) => c.teamMessages(p, { cursor: u.searchParams.get("cursor") ?? undefined, since_id: u.searchParams.get("since_id") ?? undefined, sender_id: u.searchParams.get("sender_id") ?? undefined, receiver_id: u.searchParams.get("receiver_id") ?? undefined, mode: u.searchParams.get("mode") ?? undefined, limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined, full: u.searchParams.get("full") === "1" })), route("POST", "/v1/codex/wait", "codex", (p, b) => c.wait(p, b)), route("GET", "/v1/codex/events", "codex", (p, _b, _r, u) => c.listEvents(p, { cursor: u.searchParams.get("cursor") ?? undefined, after_id: u.searchParams.get("after_id") ?? undefined, task_id: u.searchParams.get("task_id") ?? undefined, agent_id: u.searchParams.get("agent_id") ?? undefined, recent: u.searchParams.get("recent") === "1", limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined, types: u.searchParams.get("types")?.split(",") })), route("GET", "/v1/codex/read", "codex", (p, _b, _r, u) => {
            const type = u.searchParams.get("type") ?? "messages";
            const id = u.searchParams.get("cursor") ?? u.searchParams.get("id");
            if (type === "blackboard") {
                const teamId = c.requireCodex(p);
                const key = u.searchParams.get("key");
                const version = u.searchParams.get("version");
                if (key)
                    return c.blackboardRead(teamId, key, version === null ? undefined : Number(version));
                return c.blackboardList(teamId, { cursor: id ?? undefined, category: u.searchParams.get("category") ?? undefined, limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined });
            }
            if (type === "events")
                return c.listEvents(p, { cursor: id ?? undefined, task_id: u.searchParams.get("task_id") ?? undefined, agent_id: u.searchParams.get("agent_id") ?? undefined, limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined });
            if (type === "sessions")
                return c.listAgents(p);
            return c.teamMessages(p, { cursor: id ?? undefined, limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined, full: true });
        }), route("GET", "/v1/codex/artifacts", "codex", (p, _b, _r, u) => ({ ...c.listArtifacts(p, { cursor: u.searchParams.get("cursor") ?? undefined, task_id: u.searchParams.get("task_id") ?? undefined, agent_id: u.searchParams.get("agent_id") ?? undefined, kind: u.searchParams.get("kind") ?? undefined, limit: u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : undefined }) })), route("POST", "/v1/codex/artifacts", "codex", (p, b) => c.shareArtifact(p, c.requireCodex(p), "codex", b)), route("POST", "/v1/codex/blackboard", "codex", (p, b) => { const out = c.blackboardWrite(c.requireCodex(p), "codex", b); c.changed(); return out; }), route("POST", "/v1/codex/blackboard/archive", "codex", (p, b) => { const out = c.blackboardArchive(c.requireCodex(p), "codex", b.key, b.expected_version); c.changed(); return out; }), route("POST", "/v1/codex/blackboard/history", "codex", (p, b) => ({ versions: c.blackboardHistory(c.requireCodex(p), b.key, b.limit) })), route("POST", "/v1/codex/retry-wakes", "codex", (p, b) => c.retryWake(p, b)), route("GET", "/codex-dsh-bridge/ui/overview", "install", (_p, _b, _r, u) => this.dashboardOverview(u.searchParams.get("team_id") ?? undefined)), route("GET", "/v1/dsh/state", "dsh", (p, _b, _r, u) => this.dshState(p, u.searchParams.get("session_id") ?? undefined)), route("POST", "/v1/dsh/identity", "install", (p, b) => this.resolveDsh(p, b)), route("POST", "/v1/dsh/capabilities", "install", (p, b) => this.reportDshCapabilities(p, b)), route("GET", "/v1/dsh/commands", "install", (p) => {
            this.lastHostContact = Date.now();
            c.pump(p.installationId);
            return c.takeCommands(p.installationId);
        }), route("POST", "/v1/dsh/commands/:id/complete", "install", (p, b, _r, u) => { c.completeCommand(p.installationId, (u.pathname.split("/")[4] ?? ""), !!b.ok, b.data, b.error, b.command_id); return { accepted: true }; }), route("POST", "/v1/dsh/observations", "install", (p, b) => c.observationBatch(p, b.items ?? [])), route("POST", "/v1/dsh/reconciled", "install", (p, b) => this.core.dshReconcile({ kind: "dsh", installationId: "desktop" }, b)), route("POST", "/v1/dsh/report", "dsh", (p, b) => c.codexReport(p, b.session_id, b, b.execution)), route("POST", "/v1/dsh/message", "dsh", (p, b) => c.dshMessage(p, b.session_id, b)), route("POST", "/v1/dsh/reply", "dsh", (p, b) => c.dshReply(p, b.session_id, b)), route("GET", "/v1/dsh/agents", "dsh", (p, _b, _r, u) => ({ items: c.dshAgents(p, u.searchParams.get("session_id") ?? "") })), route("GET", "/v1/dsh/inbox", "dsh", (p, _b, _r, u) => c.dshInbox(p, u.searchParams.get("session_id") ?? "", Number(u.searchParams.get("after") ?? 0), u.searchParams.get("full") === "1")), route("POST", "/v1/dsh/ack", "dsh", (p, b) => c.dshAck(p, b.session_id, b.message_id)), route("POST", "/v1/dsh/status", "dsh", (p, b) => c.dshStatus(p, b.session_id, b)), route("POST", "/v1/dsh/wake-done", "dsh", async (p, b) => { await c.dshImplicitWakeDone(p, b.agent_id, b.message_ids); return { accepted: true }; }), route("POST", "/v1/dsh/share", "dsh", (p, b) => c.dshShare(p, b.session_id, b)), route("GET", "/v1/dsh/artifacts", "dsh", (p, _b, _r, u) => { const a = c.authorizeDsh(p, u.searchParams.get("session_id") ?? ""); return c.listArtifacts({ kind: "dsh", teamId: a.team_id, agentId: a.id, installationId: p.installationId }, { cursor: u.searchParams.get("cursor") ?? undefined, task_id: u.searchParams.get("task_id") ?? undefined, kind: u.searchParams.get("kind") ?? undefined }); }), route("GET", "/v1/dsh/blackboard", "dsh", (p, _b, _r, u) => c.dshBlackboardGet(p, u.searchParams.get("session_id") ?? "", { key: u.searchParams.get("key") ?? undefined, version: u.searchParams.get("version") ? Number(u.searchParams.get("version")) : undefined, cursor: u.searchParams.get("cursor") ?? undefined, category: u.searchParams.get("category") ?? undefined })), route("POST", "/v1/dsh/blackboard", "dsh", (p, b) => c.dshBlackboardPut(p, b.session_id, b)), route("POST", "/v1/dsh/wait", "dsh", (p, b) => this.dshWait(p, b)), route("GET", "/v1/dsh/tasks/:id", "dsh", (p, b, _r, u) => {
            const a = c.authorizeDsh(p, u.searchParams.get("session_id") ?? "", { reportOnly: true });
            const t = c.ownedTask(a.team_id, (u.pathname.split("/")[4] ?? ""));
            if (t.agent_id !== a.id)
                throw new BridgeError("UNAUTHORIZED", "Task belongs to a different Agent", false, undefined, 403);
            return c.taskView(t, true);
        }));
    }
    capabilities() {
        const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop' AND token_hash='private-dsh-host-key'")?.capabilities, {});
        return {
            protocol_version: 1,
            dsh_connected: Date.now() - this.lastHostContact < 30_000 && Object.keys(caps).length > 0,
            dsh: caps,
            features: {
                live_sessions: true, native_subagents: true, delivery_modes: ["silent", "notify", "wake", "request"],
                temporary_agents: true, persistent_agents: true, team_blackboard: true, team_blackboard_versions: true,
                resource_controls: { concurrency: true, subagents: !!caps.nativeSubagentRootToolLimit, team_subagents: !!caps.nativeSubagentTeamLimit, task_duration: true, agent_duration: true, auto_wakes: true, tokens: !!caps.nativeTokenBudget },
                artifacts: true, native_pause_resume: false, native_cost_budget: !!caps.nativeCostBudget,
                codex_background_model_wake: false, notifications: caps.mcpNotifications ?? "unverified",
                workspace_lease: "declared write scopes; live file attribution depends on runtime hooks",
                native_worktree: !!caps.nativeWorktree,
                dashboard: !!caps.dashboard
            },
            unsupported: ["dsh_pause/dsh_resume are cooperative/unavailable until verified", "no direct Codex model wake or DSH reverse subagent dispatch",
                ...(caps.nativeTokenBudget ? [] : ["native token budget enforcement is not reported by this DSH"]),
                ...(caps.nativeCostBudget ? [] : ["native cost budget is not available"])]
        };
    }
    get origin() { return `http://127.0.0.1:${this.port}`; }
    challengeCodex(b) {
        if (!isRandomKey(b.client_nonce))
            throw unauthorized();
        const at = Date.now();
        for (const [id, value] of this.challenges)
            if (value.expiresAt <= at)
                this.challenges.delete(id);
        if (this.challenges.size >= 1024)
            throw new BridgeError("BIND_BUSY", "Too many pending binding challenges; try again shortly", true, undefined, 503);
        const nonce = randomKey();
        this.challenges.set(nonce, { clientNonce: b.client_nonce, expiresAt: at + BIND_CHALLENGE_MS });
        return { nonce, proof: bridgeProof(this.bindingKey, "challenge", this.origin, b.client_nonce, nonce) };
    }
    registerCodex(b) {
        const { thread_id: thread, nonce, proof } = b;
        const cwdInput = b.cwd ?? null;
        if (!validId(thread) || thread.trim() !== thread || !isRandomKey(nonce) || !isRandomKey(proof) || (cwdInput !== null && typeof cwdInput !== "string"))
            throw unauthorized();
        const challenge = this.challenges.get(nonce);
        if (!challenge || challenge.expiresAt <= Date.now() || !safeStringEqual(proof, bridgeProof(this.bindingKey, "register", this.origin, challenge.clientNonce, nonce, thread, cwdInput)))
            throw unauthorized();
        this.challenges.delete(nonce);
        const cwd = cwdInput === null ? null : validProjectDirectory(cwdInput);
        // This v2 keyed namespace never looks up legacy, caller-chosen bindings.
        const clientId = `cx-v2:${bridgeProof(this.bindingKey, "binding", thread)}`;
        const teamId = this.store.tx(() => {
            const team = this.core.ensureTeam(clientId, "Codex Team");
            if (cwd)
                this.store.run("UPDATE teams SET workspace_root=? WHERE id=? AND workspace_root IS NULL", cwd, team.team_id);
            return team.team_id;
        });
        const token = randomKey();
        const at = Date.now();
        for (const [id, grant] of this.codexBearers)
            if (grant.expiresAt <= at)
                this.codexBearers.delete(id);
        const installationId = `codex-connection:${randomUUID()}`;
        this.codexBearers.set(hashToken(token), { principal: { kind: "codex", teamId, clientId, installationId }, expiresAt: at + CODEX_BEARER_MS });
        return { token, team_id: teamId, installation_id: installationId,
            proof: bridgeProof(this.bindingKey, "bound", this.origin, challenge.clientNonce, nonce, thread, token, teamId) };
    }
    async registerDsh(p, b) {
        if (b.pair === true)
            throw new BridgeError("PAIRING_REMOVED", "DSH Host must use its install-created key; pairing is not supported", false, undefined, 410);
        const caps = b.capabilities ?? {};
        if (!caps || typeof caps !== "object" || Array.isArray(caps))
            throw new BridgeError("INVALID_CAPABILITIES", "capabilities must be an object");
        if (Array.isArray(caps.workspaces))
            caps.workspaces = caps.workspaces.map((w) => ({ id: w.id, path: w.path, title: w.title }));
        const at = Date.now();
        this.lastHostContact = at;
        this.store.run(`INSERT INTO installations(id,token_hash,pid,hostname,version,capabilities,heartbeat_at,called_at,started_at) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash,capabilities=excluded.capabilities,version=excluded.version,heartbeat_at=excluded.heartbeat_at,stopped_at=NULL`, "desktop", "private-dsh-host-key", process.pid, "dsh-runtime", String(caps.version ?? "unknown"), JSON.stringify(caps), at, at, at);
        this.core.pump(p.installationId);
        return { accepted: true };
    }
    async reportDshCapabilities(p, b) {
        return this.registerDsh(p, b);
    }
    async dshTool(p, b) {
        const sid = String(b.session_id ?? "");
        const args = b.args ?? {};
        const tool = String(b.tool ?? "");
        if (!sid)
            throw new BridgeError("UNAUTHORIZED", "session_id required", false, undefined, 403);
        switch (tool) {
            case "agents": return { items: this.core.dshAgents(p, sid) };
            case "message": return this.core.dshMessage(p, sid, { ...args, subagent: false });
            case "inbox": return this.core.dshInbox(p, sid, args.after, !!args.full);
            case "reply": return this.core.dshReply(p, sid, args);
            case "wait": return this.dshWait(p, { ...args, session_id: sid });
            case "share": return this.core.dshShare(p, sid, args);
            case "status": return this.core.dshStatus(p, sid, args);
            case "ack": return this.core.dshAck(p, sid, args.message_id);
            case "report": return this.core.codexReport(p, sid, args, b.execution);
            case "blackboard":
                if (args.action === "put")
                    return this.core.dshBlackboardPut(p, sid, args);
                if (args.action === "list") {
                    const a = this.core.authorizeDsh(p, sid);
                    return this.core.blackboardList(a.team_id, { meta_only: true, cursor: args.cursor, category: args.category, limit: args.limit });
                }
                if (args.action === "get")
                    return this.core.dshBlackboardGet(p, sid, { key: args.key, version: args.version });
                if (args.action === "history")
                    return this.core.dshBlackboardGet(p, sid, { key: args.key, history: true, limit: args.limit });
                throw new BridgeError("INVALID_BLACKBOARD_ACTION", "Unknown blackboard action");
            case "artifacts": {
                const a = this.core.authorizeDsh(p, sid);
                return this.core.listArtifacts({ kind: "dsh", teamId: a.team_id, agentId: a.id, installationId: p.installationId }, { cursor: args.cursor, task_id: args.task_id, kind: args.kind });
            }
            default: throw new BridgeError("UNKNOWN_TOOL", `Unknown DSH bridge tool: ${tool}`);
        }
    }
    async claimDsh(p, b) {
        const inst = p.installationId;
        if (!b.agent_id)
            throw new BridgeError("INVALID_AGENT", "agent_id required");
        const a = this.core.attachDshAgent({ kind: "dsh", installationId: inst }, b.agent_id, b.session_id, b);
        return { agent: a };
    }
    async resolveDsh(p, b) {
        const inst = p.installationId;
        const sessionId = String(b.session_id ?? "");
        const row = this.store.get("SELECT * FROM agents WHERE session_id=? AND instance_id=? AND archived=0", sessionId, inst);
        if (!row)
            return { authorized: false };
        const sub = !!b.subagent;
        if (sub)
            return { authorized: false, subagent: true };
        return { authorized: true, agent_id: row.id, team_id: row.team_id, collaboration: !!row.collaboration, allow_subagents: !!row.allow_subagents,
            max_subagents_per_agent: this.core.effectiveLimits(row.team_id).max_subagents };
    }
    async dshState(p, sessionId) {
        const inst = p.installationId;
        if (sessionId) {
            const a = this.store.get("SELECT * FROM agents WHERE instance_id=? AND session_id=? AND archived=0", inst, sessionId);
            if (!a)
                return { authorized: false };
            return { authorized: true, agent: this.core.agentView(a), inbox: this.core.dshInbox(p, sessionId), current_task: a.current_task_id ? this.core.taskView(this.core.ownedTask(a.team_id, a.current_task_id)) : null };
        }
        return { agents: this.store.all("SELECT id,team_id,name,cwd,session_id,lifecycle,provider,model,reasoning_effort,allow_subagents,collaboration,archived,status,current_task_id,model_effective,session_url FROM agents WHERE instance_id=?", inst),
            pending: this.store.all("SELECT kind,payload FROM commands WHERE installation_id=? AND state='pending' ORDER BY created_at LIMIT 20", inst).map((x) => ({ kind: x.kind, payload: parseJson(x.payload, {}) })) };
    }
    async reconcile(p, b) {
        const inst = p.installationId;
        const live = Array.isArray(b.live_sessions) ? b.live_sessions : [];
        const liveSet = new Set(live);
        this.core.requeueExpired(inst);
        for (const a of this.store.all("SELECT * FROM agents WHERE instance_id=? AND archived=0 AND session_id IS NOT NULL", inst)) {
            if (!liveSet.has(a.session_id)) {
                this.store.run("UPDATE agents SET status='disconnected',updated_at=? WHERE id=?", Date.now(), a.id);
            }
            else
                this.store.run("UPDATE agents SET status='idle' WHERE id=? AND status='disconnected'", a.id);
        }
        // Only native pre-start states must be reconciled; never rerun a terminal task without a fresh instruction.
        this.core.pump(inst);
        return { ok: true };
    }
    async useAgent(p, b) {
        const teamId = this.core.requireCodex(p);
        const a = this.core.ownedAgent(teamId, b.agent_id);
        if (a.archived)
            throw new BridgeError("AGENT_ARCHIVED", "Agent has been archived");
        if (b.name)
            this.store.run("UPDATE agents SET name=?,updated_at=? WHERE id=?", String(b.name).slice(0, 80), Date.now(), a.id);
        if (b.role !== undefined)
            this.store.run("UPDATE agents SET role=?,updated_at=? WHERE id=?", String(b.role).slice(0, 4000), a.id);
        if (b.lifetime && ["temporary", "persistent"].includes(b.lifetime))
            this.store.run("UPDATE agents SET lifecycle=?,updated_at=? WHERE id=?", b.lifetime, Date.now(), a.id);
        this.core.changed();
        return this.core.agentView(this.core.agent(a.id));
    }
    async createWorkspace(p, b) {
        this.core.requireCodex(p);
        const cwd = validProjectDirectory(b.cwd);
        const out = await this.ensureWorkspace(cwd, 20_000);
        // Callers (MCP tools, Codex runners) historically read workspace_id; keep
        // the coordinator-internal ensureWorkspace returning {cwd,id} for core.
        return { ...out, workspace_id: out.id ?? null, available: !!out.id };
    }
    /** Enqueue a workspace.ensure command for the DSH host and poll until it reports a result. */
    async ensureWorkspace(cwd, pollMs = 10_000) {
        const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
        if (!caps.workspaceControl)
            throw new BridgeError("DSH_NOT_READY", "DSH native workspace interface has not reported capabilities", true, undefined, 503);
        const id = `wscmd:${randomUUID()}`;
        this.store.run("INSERT INTO commands(id,installation_id,kind,payload,state,created_at) VALUES(?,?,?,?,?,?)", id, "desktop", "workspace.ensure", JSON.stringify({ cwd }), "pending", Date.now());
        const deadline = Date.now() + pollMs;
        while (Date.now() < deadline) {
            const cmd = this.store.get("SELECT * FROM commands WHERE id=?", id);
            if (cmd?.state === "completed") {
                const result = parseJson(cmd.result, { cwd, available: true });
                return { cwd, id: result.workspace_id ?? result.id };
            }
            if (cmd?.state === "failed")
                throw new BridgeError("WORKSPACE_NOT_AVAILABLE", parseJson(cmd.error, {})?.message ?? "DSH could not register workspace", true, undefined, 503);
            await new Promise((r) => setTimeout(r, 80));
        }
        throw new BridgeError("WORKSPACE_TIMEOUT", "DSH did not respond to workspace resolution", true, undefined, 504);
    }
    async delegateBatch(p, b) {
        if (!Array.isArray(b.tasks) || b.tasks.length === 0 || b.tasks.length > 50)
            throw new BridgeError("INVALID_BATCH", "tasks must contain 1..50 entries");
        const results = [];
        for (let i = 0; i < b.tasks.length; i++) {
            try {
                results.push({ index: i, ok: true, data: await this.core.delegate(p, b.tasks[i]) });
            }
            catch (e) {
                results.push({ index: i, ok: false, error: { code: e instanceof BridgeError ? e.code : "BATCH_ITEM_FAILED", message: e.message ?? String(e) } });
            }
        }
        return { items: results, accepted: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
    }
    async dshWait(p, b) {
        // DSH tools must wait on the underlying coordinator; a second team read is not sufficient because delivery state changes without events.
        const sid = b.session_id;
        const a = this.core.authorizeDsh(p, sid);
        const timeout = Math.max(0, Math.min(120_000, Number(b.timeout_ms) || 30_000));
        const deadline = Date.now() + timeout;
        const keys = b.keys ?? [];
        const after = Number(b.after_cursor ?? b.after_id ?? 0) || 0;
        // This method is awaitable from the native tool. Polling here touches only local SQLite, never the model.
        let waited = 0;
        while (true) {
            this.core.pump();
            const rows = this.store.all("SELECT m.rowid,m.*,d.status AS dstatus FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE d.receiver_id=? AND d.status IN ('saved','notified') AND m.rowid>?", a.id, after);
            const urgent = rows.filter((m) => m.mode === "wake" || m.mode === "request");
            if (urgent.length || rows.some((m) => ("message:" + m.id) === b.wait_for) || (keys.length && this.core.blackboardList(a.team_id, { limit: 200 }).items.some((k) => keys.includes(k.key) && k.updated_at > deadline - timeout && k.updated_by !== a.id && k.updated_at >= Date.now() - timeout)))
                return { timed_out: false, wake: urgent.length > 0, items: this.core.dshInbox(p, sid, after).items, cursor: this.core.dshInbox(p, sid, after).next_cursor };
            if (Date.now() >= deadline)
                return { timed_out: true, wake: false, items: [] };
            await new Promise((r) => setTimeout(r, 75));
            waited++;
        }
    }
    auth(req, role) {
        if (role === "public" || role === "binding")
            return { kind: "install", installationId: "" };
        const header = req.headers.authorization ?? "";
        if (role === "install" || role === "dsh") {
            if (!safeStringEqual(header, `Bearer dsh.${this.hostKey}`))
                throw unauthorized();
            return { kind: "dsh", installationId: "desktop" };
        }
        const token = header.startsWith("Bearer cx.") ? header.slice(10) : null;
        if (!isRandomKey(token))
            throw unauthorized();
        const key = hashToken(token);
        const grant = this.codexBearers.get(key);
        if (grant && grant.expiresAt > Date.now())
            return grant.principal;
        this.codexBearers.delete(key);
        throw new BridgeError("CODEX_BEARER_INVALID", "Codex connection credential is invalid or expired; reconnect to the same thread", true, undefined, 401);
    }
    async handle(req, res) {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method ?? "")) {
            res.statusCode = 405;
            res.end();
            return;
        }
        const r = this.routes.find((x) => x.method === req.method && x.path.test(url.pathname));
        if (!r)
            throw new BridgeError("NOT_FOUND", "Unknown bridge route", false, undefined, 404);
        let principal = this.auth(req, r.auth);
        let body = {};
        if (req.method !== "GET") {
            let bytes = 0;
            const chunks = [];
            for await (const ch of req) {
                bytes += ch.length;
                if (bytes > 2_000_000)
                    throw new BridgeError("PAYLOAD_TOO_LARGE", "Request body exceeds 2 MB", false, undefined, 413);
                chunks.push(ch);
            }
            if (bytes) {
                try {
                    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                }
                catch {
                    throw new BridgeError("INVALID_JSON", "Malformed JSON body");
                }
            }
            if (!body || typeof body !== "object" || Array.isArray(body))
                throw new BridgeError("INVALID_BODY", "Body must be a JSON object");
        }
        if (body.session_id !== undefined && typeof body.session_id !== "string")
            throw new BridgeError("INVALID_SESSION", "session_id must be a string");
        if (r.auth === "dsh" && principal.kind === "dsh") {
            const state = req.method === "GET" && url.pathname === "/v1/dsh/state";
            const wake = req.method === "POST" && url.pathname === "/v1/dsh/wake-done";
            const identity = req.method === "GET" ? url.searchParams.get("session_id") : wake ? body.agent_id : body.session_id;
            const a = typeof identity === "string" && identity ? this.store.get(`SELECT id,team_id FROM agents WHERE ${wake ? "id" : "session_id"}=? AND instance_id=? AND archived=0`, identity, principal.installationId) : undefined;
            if (a)
                principal = { ...principal, teamId: a.team_id, agentId: a.id };
            else if (!state)
                throw new BridgeError("UNAUTHORIZED", "No active authorized DSH Agent", false, undefined, 403);
        }
        const out = await r.handler(principal, body, req, url);
        res.statusCode = 200;
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: true, data: out, error: null }));
    }
    sendError(res, e) {
        const be = e instanceof BridgeError ? e : new BridgeError("INTERNAL_ERROR", "Coordinator internal error", false, undefined, 500);
        if (!(e instanceof BridgeError))
            console.error("[bridge] ", e);
        if (!res.headersSent)
            res.statusCode = be.httpStatus;
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, data: null, error: { code: be.code, message: be.message, retryable: be.retryable, details: be.details } }));
    }
    async close() {
        if (this.closePromise)
            return this.closePromise;
        this.closePromise = new Promise((resolve) => {
            this.server.closeAllConnections();
            this.server.close(() => { try {
                this.store.close();
            }
            catch { } resolve(); });
        });
        return this.closePromise;
    }
}
//# sourceMappingURL=server.js.map