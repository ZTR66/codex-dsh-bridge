import { BridgeError, DEFAULT_LIMITS, DELIVERY_MODES, clampInt, nonEmpty, now, scopesMayOverlap, validId, validateDelegate, jsonText } from "@codex-dsh-bridge/shared";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseJson } from "./db.js";
export function pathKey(p) {
    let real;
    try {
        real = realpathSync.native(p);
    }
    catch {
        real = resolve(p);
    }
    real = real.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? real.toLowerCase() : real;
}
export function validProjectDirectory(input, base) {
    if (!nonEmpty(input) || input.includes("\0"))
        throw new BridgeError("INVALID_CWD", "A non-empty project directory is required");
    const abs = isAbsolute(input) ? input : base ? resolve(base, input) : null;
    if (!abs)
        throw new BridgeError("CWD_REQUIRED", "Relative cwd needs an unambiguous client workspace root");
    let real;
    try {
        real = realpathSync.native(abs);
    }
    catch {
        throw new BridgeError("CWD_NOT_FOUND", `Project directory does not exist: ${input}`);
    }
    if (!statSync(real).isDirectory())
        throw new BridgeError("CWD_NOT_DIRECTORY", `Project path is not a directory: ${input}`);
    return real;
}
export function normalizeRelative(cwd, file) {
    const rel = relative(cwd, resolve(cwd, file)).replace(/\\/g, "/");
    if (!rel || rel.startsWith("../") || rel === ".." || isAbsolute(rel))
        throw new BridgeError("PATH_OUTSIDE_WORKSPACE", `Path must name an entry inside the workspace: ${file}`);
    return rel;
}
export function stableJson(value) {
    if (value === null || typeof value !== "object")
        return JSON.stringify(value);
    if (Array.isArray(value))
        return `[${value.map(stableJson).join(",")}]`;
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}
export function digest(value) {
    return createHash("sha256").update(typeof value === "string" ? value : stableJson(value)).digest("hex");
}
/**
 * Domain owner for coordinator state. All methods take the authenticated principal, never a
 * model-supplied sender/team. A standalone DSH installation may only claim an already-created
 * agent through its dedicated authenticated attach operation, not through general tool calls.
 */
export class CoordinatorCore {
    store;
    emit;
    validateModel;
    workspaceFor;
    ensureWorkspace;
    watchers = new Set();
    constructor(store, emit, validateModel, workspaceFor = async () => ({}), ensureWorkspace = async () => ({})) {
        this.store = store;
        this.emit = emit;
        this.validateModel = validateModel;
        this.workspaceFor = workspaceFor;
        this.ensureWorkspace = ensureWorkspace;
    }
    onChange(fn) { this.watchers.add(fn); return () => this.watchers.delete(fn); }
    changed() { for (const w of this.watchers) {
        try {
            w();
        }
        catch { }
    } }
    ensureTeam(clientId, name, limits) {
        if (!validId(clientId))
            throw new BridgeError("INVALID_CLIENT_ID", "clientId must be a bounded identifier");
        let t = this.store.get("SELECT * FROM teams WHERE codex_client_id=?", clientId);
        const at = now();
        if (!t) {
            const id = `team-${randomUUID().slice(0, 12)}`;
            this.store.run("INSERT INTO teams(id,codex_client_id,name,limits,created_at,updated_at) VALUES(?,?,?,?,?,?)", id, clientId, name ?? null, JSON.stringify(limits ?? {}), at, at);
            t = this.store.get("SELECT * FROM teams WHERE id=?", id);
        }
        else if (limits && Object.keys(limits).length) {
            const merged = { ...parseJson(t.limits, {}), ...limits };
            this.store.run("UPDATE teams SET limits=?,updated_at=? WHERE id=?", JSON.stringify(merged), at, t.id);
            t = this.store.get("SELECT * FROM teams WHERE id=?", t.id);
        }
        return this.teamView(t);
    }
    teamView(t) {
        return { team_id: t.id, name: t.name, limits: this.effectiveLimits(t.id), created_at: t.created_at };
    }
    requireTeam(teamId) {
        const t = this.store.get("SELECT * FROM teams WHERE id=?", teamId);
        if (!t)
            throw new BridgeError("TEAM_NOT_FOUND", "Team does not exist", false, undefined, 404);
        return t;
    }
    effectiveLimits(teamId) {
        const t = this.requireTeam(teamId);
        const supplied = parseJson(t.limits, {});
        const out = { ...DEFAULT_LIMITS };
        for (const k of Object.keys(DEFAULT_LIMITS)) {
            if (typeof supplied[k] === "number" && Number.isFinite(supplied[k]))
                out[k] = supplied[k];
        }
        // Current runtime configuration cannot be increased retroactively by a client payload.
        return out;
    }
    updateLimits(teamId, patch) {
        const current = this.effectiveLimits(teamId);
        for (const [k, v] of Object.entries(patch)) {
            if (!(k in DEFAULT_LIMITS))
                throw new BridgeError("INVALID_LIMIT", `Unsupported resource limit: ${k}`);
            if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0))
                throw new BridgeError("INVALID_LIMIT", `${k} must be a non-negative number`);
            if (v !== undefined)
                current[k] = Math.trunc(v);
        }
        if (current.max_concurrent_tasks < 1)
            throw new BridgeError("INVALID_LIMIT", "max_concurrent_tasks must be at least 1");
        if (current.max_task_ms < 1000 || current.max_agent_ms < 1000)
            throw new BridgeError("INVALID_LIMIT", "duration limits must be at least 1000 ms");
        this.store.run("UPDATE teams SET limits=?,updated_at=? WHERE id=?", JSON.stringify(current), now(), teamId);
        return current;
    }
    requireCodex(p) {
        if (p.kind !== "codex" || !p.teamId)
            throw new BridgeError("UNAUTHORIZED", "A bound Codex client is required for this operation", false, undefined, 401);
        return p.teamId;
    }
    /** The DSH plugin supplies session id in the route; core verifies the authorization every time. */
    authorizeDsh(p, sessionId, opts = {}) {
        if (p.kind !== "dsh" || !p.agentId || !p.teamId || !sessionId)
            throw new BridgeError("UNAUTHORIZED", "No active authorized DSH agent", false, undefined, 403);
        const a = this.store.get("SELECT * FROM agents WHERE id=? AND team_id=?", p.agentId, p.teamId);
        if (!a || a.archived)
            throw new BridgeError("UNAUTHORIZED", "Agent is not authorized or has been revoked", false, undefined, 403);
        if (a.session_id !== sessionId)
            throw new BridgeError("UNAUTHORIZED", "Session does not belong to this authorized Agent", false, undefined, 403);
        if (a.instance_id !== p.installationId)
            throw new BridgeError("UNAUTHORIZED", "DSH installation does not own this Agent", false, undefined, 403);
        if (opts.subagent)
            throw new BridgeError("UNAUTHORIZED", "Native subagents cannot use bridge tools", false, undefined, 403);
        if (!opts.reportOnly && a.collaboration !== 1)
            throw new BridgeError("COLLABORATION_DISABLED", "Collaboration is disabled for this Agent", false, undefined, 403);
        return a;
    }
    agentView(a, forCodex = true) {
        return {
            agent_id: a.id, name: a.name, role: a.role, team_id: a.team_id, session_id: a.session_id,
            workspace_id: a.workspace_id, cwd: a.cwd, lifecycle: a.lifecycle, model: a.model ?? "dsh-default",
            model_effective: a.model_effective, reasoning_effort: a.reasoning_effort, allow_subagents: !!a.allow_subagents,
            collaboration: !!a.collaboration, status: a.status, current_task_id: a.current_task_id,
            archived: !!a.archived, session_url: a.session_url, created_at: a.created_at, updated_at: a.updated_at,
            auto_wakes_total: a.auto_wakes_total
        };
    }
    parseList(v) { return Array.isArray(v) ? v.map(String) : []; }
    taskView(t, detail = false) {
        const status = this.effectiveTaskStatus(t);
        const out = {
            task_id: t.id, agent_id: t.agent_id, team_id: t.team_id, session_id: this.agent(t.agent_id)?.session_id,
            status, execution_phase: t.phase, priority: t.priority, depends_on: this.parseList(parseJson(t.depends_on, [])),
            acceptance_criteria: this.parseList(parseJson(t.acceptance_criteria, [])),
            write_scope: this.parseList(parseJson(t.write_scope, [])), created_at: t.created_at, started_at: t.started_at,
            finished_at: t.finished_at, attempt: t.attempt, idempotency_key: t.idempotency_key,
            timeout_ms: t.timeout_ms, accepted: !!t.accepted_at, cancel_requested: !!t.cancel_requested,
            error: parseJson(t.error)
        };
        if (detail) {
            Object.assign(out, {
                task: t.task, context: t.context, constraints: this.parseList(parseJson(t.constraints, [])),
                files: this.parseList(parseJson(t.files, [])), create_new: !!t.create_new,
                native_turn: t.native_turn, native_baseline_seq: t.native_baseline_seq, report_deadline_at: t.report_deadline_at,
                accepted_at: t.accepted_at, accepted_by: t.accepted_by, agent_time_used_ms: t.agent_time_used_ms,
                session_url: this.agent(t.agent_id)?.session_url
            });
        }
        return out;
    }
    agent(id) { return this.store.get("SELECT * FROM agents WHERE id=?", id); }
    ownedTask(teamId, taskId) {
        const t = this.store.get("SELECT * FROM tasks WHERE id=? AND team_id=?", taskId, teamId);
        if (!t)
            throw new BridgeError("TASK_NOT_FOUND", "Task does not exist in this team", false, undefined, 404);
        return t;
    }
    ownedAgent(teamId, agentId) {
        const a = this.store.get("SELECT * FROM agents WHERE id=? AND team_id=?", agentId, teamId);
        if (!a)
            throw new BridgeError("AGENT_NOT_FOUND", "Agent does not exist in this team", false, undefined, 404);
        return a;
    }
    effectiveTaskStatus(t) {
        // A dependency can be an idempotency key resolved after both rows are created.
        if (t.status === "queued" || t.status === "waiting_dependency") {
            const deps = this.parseList(parseJson(t.depends_on, []));
            if (deps.length) {
                const rows = deps.map((d) => this.store.get(`SELECT id,status,accepted_at FROM tasks WHERE team_id=? AND (id=? OR idempotency_key=?)`, t.team_id, d, d)).filter(Boolean);
                const unresolved = rows.filter((r) => r.status !== "completed" || !r.accepted_at);
                if (unresolved.some((r) => ["failed", "cancelled", "interrupted", "timed_out"].includes(r.status)))
                    return "failed";
                if (rows.length !== deps.length || unresolved.length)
                    return "waiting_dependency";
                return "queued";
            }
        }
        return t.status;
    }
    async listWorkspaces(_p) {
        const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
        return Array.isArray(caps.workspaces) ? caps.workspaces : [];
    }
    async resolveWorkspace(p, inputCwd) {
        this.requireCodex(p);
        const cwd = validProjectDirectory(inputCwd);
        const resolved = await this.workspaceFor(cwd);
        return { cwd, workspace_id: resolved.id ?? null, available: !!resolved.id };
    }
    async listModels(_p) {
        const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
        return Array.isArray(caps.models) ? caps.models : [];
    }
    async setTeamLimits(p, limits) {
        return this.updateLimits(this.requireCodex(p), limits);
    }
    async createAgent(p, input) {
        const teamId = this.requireCodex(p);
        if (!nonEmpty(input.name))
            throw new BridgeError("INVALID_NAME", "name is required to create an agent");
        const cwd = input.cwd ? validProjectDirectory(input.cwd) : this.requireTeam(teamId).workspace_root;
        if (!cwd)
            throw new BridgeError("CWD_REQUIRED", "cwd is required when the team has no default workspace");
        const ws = await this.workspaceWithEnsure(cwd);
        if (!ws.id)
            throw new BridgeError("WORKSPACE_UNAVAILABLE", "DSH workspace is not available; ensure the plugin is connected and the directory exists", true, undefined, 503);
        const a = this.insertAgent(teamId, {
            name: input.name, role: input.role ?? "", cwd, workspace_id: ws.id ?? null,
            lifetime: input.lifetime ?? "persistent", model: input.model, provider: input.provider,
            reasoning_effort: input.reasoning_effort, allow_subagents: input.allow_subagents ?? true,
            collaboration: input.collaboration ?? true
        });
        this.enqueueCommand("desktop", "agent.create", { agent_id: a.id });
        this.changed();
        return this.agentView(a);
    }
    insertAgent(teamId, v) {
        const id = `agent-${randomUUID().slice(0, 8)}`;
        const at = now();
        try {
            this.store.run(`INSERT INTO agents(id,team_id,name,role,cwd,workspace_id,lifecycle,provider,model,reasoning_effort,
        allow_subagents,collaboration,created_at,updated_at,instance_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, teamId, v.name, v.role, v.cwd, v.workspace_id, v.lifetime, v.provider ?? null, v.model ?? null, v.reasoning_effort ?? null, v.allow_subagents ? 1 : 0, v.collaboration ? 1 : 0, at, at, "desktop");
        }
        catch (e) {
            if (String(e.message).includes("UNIQUE"))
                throw new BridgeError("AGENT_NAME_CONFLICT", `An active agent named ${v.name} already exists in this team`);
            throw e;
        }
        return this.agent(id);
    }
    async delegate(p, input) {
        const teamId = this.requireCodex(p);
        validateDelegate(input);
        if (input.idempotency_key) {
            const existing = this.store.get("SELECT * FROM tasks WHERE team_id=? AND idempotency_key=?", teamId, input.idempotency_key);
            if (existing)
                return { ...this.taskView(existing), deduplicated: true };
        }
        const team = this.requireTeam(teamId);
        const cwd = input.cwd ? validProjectDirectory(input.cwd) : input.agent_id ? this.ownedAgent(teamId, input.agent_id).cwd
            : team.workspace_root ? validProjectDirectory(team.workspace_root) : null;
        const ws = cwd ? await this.workspaceWithEnsure(cwd) : {};
        if (cwd && !ws.id)
            throw new BridgeError("WORKSPACE_UNAVAILABLE", "DSH workspace is not available; ensure the plugin is connected and the directory exists", true, undefined, 503);
        if (input.model || input.reasoning_effort) {
            const route = await this.resolveRoute(teamId, input.agent_id, input.provider, input.model, input.reasoning_effort);
            if (!route)
                throw new BridgeError("MODEL_REQUIRED", "An explicit model/provider is required for a new Agent with override parameters");
            await this.validateModel(route.provider, route.model, route.effort);
        }
        const writeScope = [...new Set((input.write_scope ?? []).map((s) => s.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")))];
        if (input.idempotency_key) {
            const existing = this.store.get("SELECT * FROM tasks WHERE team_id=? AND idempotency_key=?", teamId, input.idempotency_key);
            if (existing)
                return { ...this.taskView(existing), deduplicated: true };
        }
        if (input.depends_on?.includes(input.idempotency_key ?? "\0") || this.wouldCycle(teamId, input.idempotency_key, input.depends_on ?? []))
            throw new BridgeError("DEPENDENCY_CYCLE", "A task cannot depend on itself");
        const depInvalid = (input.depends_on ?? []).find((d) => !this.dependencyExists(teamId, d));
        if (depInvalid !== undefined)
            throw new BridgeError("INVALID_DEPENDENCY", `Unknown dependency: ${depInvalid}`);
        const max = this.effectiveLimits(teamId).max_task_ms;
        const timeout = input.timeout_ms === undefined ? max : Math.trunc(input.timeout_ms);
        if (timeout < 1 || timeout > max)
            throw new BridgeError("LIMIT_EXCEEDED", `timeout_ms must be between 1 and ${max}`);
        let agent;
        if (input.agent_id && !input.create_new) {
            agent = this.ownedAgent(teamId, input.agent_id);
            if (agent.archived)
                throw new BridgeError("AGENT_ARCHIVED", "Cannot delegate to an archived agent");
            if (!agent.collaboration && input.collaboration)
                throw new BridgeError("COLLABORATION_REVOKED", "Cannot re-enable collaboration for an archived/revoked agent");
            if (cwd && pathKey(cwd) !== pathKey(agent.cwd))
                throw new BridgeError("AGENT_WORKSPACE_MISMATCH", "An existing agent retains its original workspace");
        }
        else if (input.create_new) {
            if (!cwd)
                throw new BridgeError("CWD_REQUIRED", "create_new requires an explicit cwd or a team default workspace");
            if (!input.name)
                throw new BridgeError("INVALID_NAME", "create_new requires name");
            agent = this.insertAgent(teamId, { name: input.name, role: input.role ?? "", cwd, workspace_id: ws.id ?? null,
                lifetime: input.lifetime ?? "persistent", model: input.model, provider: input.provider, reasoning_effort: input.reasoning_effort,
                allow_subagents: input.allow_subagents ?? true, collaboration: input.collaboration ?? true });
        }
        else {
            if (!cwd)
                throw new BridgeError("CWD_REQUIRED", "Delegation requires an explicit/roots-confirmed project cwd");
            agent = this.insertAgent(teamId, { name: input.name ?? `worker-${randomUUID().slice(0, 4)}`, role: input.role ?? "",
                cwd, workspace_id: ws.id ?? null, lifetime: input.lifetime ?? "temporary", model: input.model, provider: input.provider,
                reasoning_effort: input.reasoning_effort, allow_subagents: input.allow_subagents ?? true, collaboration: input.collaboration ?? true });
        }
        const id = `task-${randomUUID().slice(0, 10)}`;
        const at = now();
        this.store.tx(() => {
            if (!team.workspace_root && cwd)
                this.store.run("UPDATE teams SET workspace_root=? WHERE id=?", cwd, teamId);
            const seq = (this.store.get("SELECT COALESCE(MAX(seq),0)+1 AS n FROM tasks WHERE team_id=?", teamId)?.n ?? 1);
            const deps = [...new Set(input.depends_on ?? [])];
            const waiting = deps.length > 0;
            this.store.run(`INSERT INTO tasks(id,team_id,agent_id,seq,task,context,files,write_scope,constraints,acceptance_criteria,
        priority,depends_on,status,timeout_ms,idempotency_key,create_new,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, teamId, agent.id, seq, input.task, input.context ?? null, JSON.stringify(input.files ?? []), JSON.stringify(writeScope), JSON.stringify(input.constraints ?? []), JSON.stringify(input.acceptance_criteria ?? []), input.priority ?? 0, JSON.stringify(deps), waiting ? "waiting_dependency" : "queued", timeout, input.idempotency_key ?? null, input.create_new ? 1 : 0, at);
            for (const d of deps)
                this.store.run("INSERT INTO dependencies(task_id,depends_on) VALUES(?,?)", id, d);
        });
        this.emit(teamId, "task.queued", { task_id: id, agent_id: agent.id, depends_on: input.depends_on ?? [] }, { taskId: id, agentId: agent.id });
        if (!agent.session_id && !this.store.get("SELECT id FROM commands WHERE kind='agent.create' AND state IN ('pending','dispatched') AND json_extract(payload,'$.agent_id')=?", agent.id))
            this.enqueueCommand(agent.instance_id ?? "desktop", "agent.create", { agent_id: agent.id });
        this.changed();
        return { ...this.taskView(this.ownedTask(teamId, id)), deduplicated: false };
    }
    /**
     * Resolve a workspace for a validated project directory. A cache miss triggers the DSH
     * workspace.ensure flow (bounded retries for capability-refresh lag) instead of failing
     * immediately; a directory that already has a workspace never triggers an ensure call.
     */
    async workspaceWithEnsure(cwd) {
        const cached = await this.workspaceFor(cwd);
        if (cached.id)
            return cached;
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                if (attempt > 0)
                    await new Promise((r) => setTimeout(r, 500));
                await this.ensureWorkspace(cwd);
                const refreshed = await this.workspaceFor(cwd);
                if (refreshed.id)
                    return refreshed;
            }
        }
        catch { }
        return {};
    }
    dependencyExists(teamId, ref) {
        return !!this.store.get("SELECT id FROM tasks WHERE team_id=? AND (id=? OR idempotency_key=?)", teamId, ref, ref);
    }
    wouldCycle(teamId, newKey, deps) {
        if (!newKey)
            return false;
        const graph = new Map();
        for (const r of this.store.all("SELECT id,idempotency_key,depends_on FROM tasks WHERE team_id=?", teamId)) {
            for (const n of [r.id, r.idempotency_key].filter(Boolean))
                graph.set(n, parseJson(r.depends_on, []));
        }
        graph.set(newKey, deps);
        const visit = (n, trail) => {
            if (n === newKey)
                return true;
            if (trail.has(n))
                return false;
            trail.add(n);
            return (graph.get(n) ?? []).some((d) => visit(d, trail));
        };
        return deps.some((d) => visit(d, new Set()));
    }
    async resolveRoute(teamId, agentId, provider, model, effort) {
        const a = agentId ? this.ownedAgent(teamId, agentId) : null;
        if (!provider && !model && !effort) {
            if (!a)
                return null;
            return a.provider && a.model ? { provider: a.provider, model: a.model, effort: a.reasoning_effort ?? undefined } : null;
        }
        const caps = parseJson(this.store.get("SELECT capabilities FROM installations WHERE id='desktop'")?.capabilities, {});
        const models = Array.isArray(caps.models) ? caps.models : [];
        if (!provider && !model) {
            if (!a?.provider || !a.model)
                throw new BridgeError("MODEL_REQUIRED", "Reasoning override needs an explicit model/provider on the Agent");
            return { provider: a.provider, model: a.model, effort };
        }
        const candidates = models.filter((m) => (!provider || m.provider === provider) && (!model || m.model === model) && (!a?.model || provider || model === a.model));
        if (candidates.length === 0)
            throw new BridgeError("MODEL_NOT_AVAILABLE", "Requested model/provider is not available in the live DSH catalog");
        if (candidates.length > 1)
            throw new BridgeError("MODEL_AMBIGUOUS", "Model exists in several providers; specify provider explicitly");
        return { provider: candidates[0].provider, model: candidates[0].model, effort };
    }
    listAgents(p, includeArchived = false) {
        const teamId = this.requireCodex(p);
        return this.store.all(`SELECT * FROM agents WHERE team_id=? ${includeArchived ? "" : "AND archived=0"} ORDER BY created_at,id`, teamId).map((a) => this.agentView(a));
    }
    getAgent(p, agentId) {
        const a = this.ownedAgent(this.requireCodex(p), agentId);
        return { ...this.agentView(a), tasks: this.listTasks(p, { agent_id: agentId }).items.map((t) => t.task_id) };
    }
    async closeAgent(p, agentId, archiveOnly = false) {
        const teamId = this.requireCodex(p);
        const a = this.ownedAgent(teamId, agentId);
        if (a.archived)
            return { ...this.agentView(a), already_archived: true };
        let cancelled = [];
        for (const t of this.store.all("SELECT id FROM tasks WHERE agent_id=? AND status IN ('queued','starting','running','waiting_dependency','waiting_agent','waiting_codex')", agentId)) {
            await this.cancel(p, t.id, "Owner archived");
            cancelled.push(t.id);
        }
        this.store.tx(() => {
            this.store.run("UPDATE agents SET archived=1,collaboration=0,updated_at=? WHERE id=?", now(), agentId);
            this.store.run("UPDATE commands SET state='cancelled' WHERE state='pending' AND kind<>'task.cancel' AND json_extract(payload,'$.agent_id')=?", agentId);
            // Pending delivery rows are revoked immediately, including messages accepted before archival.
            this.store.run("UPDATE deliveries SET status='revoked',last_error=?,updated_at=? WHERE receiver_id=? AND status IN ('saved','notified','delivered')", "Agent revoked", now(), agentId);
        });
        this.enqueueCommand("desktop", archiveOnly ? "agent.archive" : "agent.close", { agent_id: agentId, session_id: a.session_id });
        this.emit(teamId, "agent.archived", { agent_id: agentId, cancelled }, { agentId });
        this.changed();
        return { ...this.agentView(this.agent(agentId)), cancelled_tasks: cancelled };
    }
    listTasks(p, filter = {}) {
        const teamId = this.requireCodex(p);
        const after = Number(filter.cursor ?? 0);
        if (!Number.isSafeInteger(after) || after < 0)
            throw new BridgeError("INVALID_CURSOR", "Task cursor is invalid");
        const limit = clampInt(filter.limit, 50, 1, 200);
        let where = "team_id=? AND seq>?";
        const args = [teamId, after];
        if (filter.agent_id) {
            this.ownedAgent(teamId, filter.agent_id);
            where += " AND agent_id=?";
            args.push(filter.agent_id);
        }
        if (filter.depends_on) {
            where += " AND id IN (SELECT task_id FROM dependencies WHERE depends_on=?)";
            args.push(filter.depends_on);
        }
        const rows = this.store.all(`SELECT * FROM tasks WHERE ${where} ORDER BY seq`, ...args)
            .filter((t) => !filter.status || this.effectiveTaskStatus(t) === filter.status);
        const items = rows.slice(0, limit).map((t) => this.taskView(t, !filter.compact && rows.length <= 5));
        return { items, next_cursor: rows.length > limit ? String(rows[limit - 1].seq) : null };
    }
    status(p, taskId) {
        const t = this.ownedTask(this.requireCodex(p), taskId);
        const events = this.store.all("SELECT id,type,payload,timestamp FROM events WHERE team_id=? AND task_id=? ORDER BY id DESC LIMIT 5", t.team_id, t.id);
        return { ...this.taskView(t, true), recent_events: events.map((e) => ({ ...e, payload: parseJson(e.payload, {}) })) };
    }
    async result(p, taskId, wantDiff = false, evidence = false) {
        const t = this.ownedTask(this.requireCodex(p), taskId);
        const a = this.agent(t.agent_id);
        const report = parseJson(t.report, {});
        const out = {
            task_id: t.id, agent_id: t.agent_id, session_id: a?.session_id ?? null, status: this.effectiveTaskStatus(t),
            summary: report.summary ?? null, files_changed: report.files_changed ?? [], artifacts: this.listArtifacts(p, { task_id: t.id }).items.map((r) => ({ id: r.id, kind: r.kind, title: r.title, path: r.path, sha256: r.sha256 })),
            tests: report.tests ?? [], issues: report.issues ?? [], pending_items: report.pending_items ?? [],
            model: parseJson(t.usage, {})?.model ?? a?.model_effective ?? a?.model ?? "unavailable",
            duration_ms: t.started_at ? ((t.finished_at ?? now()) - t.started_at) : 0, usage: parseJson(t.usage, {}),
            session_url: a?.session_url ?? null, accepted: !!t.accepted_at, accepted_at: t.accepted_at, accepted_by: t.accepted_by,
            error: parseJson(t.error),
            unavailable: ["cost", "subagent_details"].concat(t.status === "completed" ? [] : ["final_summary"]),
            evidence_scope: report.evidence_scope ?? "agent_report_only",
            report_warning: "Agent-reported tests and file lists are unverified claims; inspect evidence or accept separately."
        };
        if (evidence) {
            out.runtime_evidence = report.runtime_evidence ?? null;
            out.observed_writes = this.store.all("SELECT DISTINCT payload FROM observations WHERE team_id=? AND task_id=? AND kind IN ('tool.file','file.change') ORDER BY id", t.team_id, t.id).map((o) => parseJson(o.payload, {}));
            out.events = this.store.all("SELECT id,type,payload,timestamp FROM events WHERE team_id=? AND task_id=? AND type IN ('task.progress','task.report','task.acceptance','task.conflict') ORDER BY id", t.team_id, t.id).map((e) => ({ ...e, payload: parseJson(e.payload, {}) }));
        }
        if (wantDiff) {
            out.diff = report.diff ?? null;
            out.diff_available = typeof report.diff === "string";
        }
        return out;
    }
    async accept(p, taskId, verdict, note = "", followup) {
        const teamId = this.requireCodex(p);
        const t = this.ownedTask(teamId, taskId);
        const status = this.effectiveTaskStatus(t);
        if (verdict === "accepted") {
            if (status !== "completed" || !t.finished_at)
                throw new BridgeError("TASK_NOT_COMPLETED", "Only a completed task can be accepted");
            if (t.accepted_at)
                return { ...this.taskView(t), already_accepted: true };
            this.store.run("UPDATE tasks SET accepted_at=?,accepted_by=?,finished_at=? WHERE id=?", now(), "codex", t.finished_at, t.id);
            this.emit(teamId, "task.acceptance", { task_id: t.id, verdict: "accepted", note }, { taskId: t.id, agentId: t.agent_id });
            const owner = this.agent(t.agent_id);
            if (owner?.lifecycle === "temporary" && !this.store.get("SELECT id FROM tasks WHERE agent_id=? AND finished_at IS NULL", owner.id)) {
                await this.closeAgent(p, owner.id, true);
            }
            this.drainDependencies(teamId);
            this.changed();
            return this.result(p, t.id, false, false);
        }
        if (status !== "completed" && status !== "failed")
            throw new BridgeError("TASK_NOT_FINISHED", "Rework requires a finished attempt");
        this.emit(teamId, "task.acceptance", { task_id: t.id, verdict: "rework", note }, { taskId: t.id, agentId: t.agent_id });
        return this.rework(p, t, note || "Codex requested rework", followup ?? {});
    }
    async rework(p, old, note, followup) {
        if (old.accepted_at)
            throw new BridgeError("ALREADY_ACCEPTED", "Accepted work cannot be rewritten in place");
        if (this.effectiveTaskStatus(old) !== "completed" && this.effectiveTaskStatus(old) !== "failed")
            throw new BridgeError("TASK_ACTIVE", "A running task must be paused/cancelled before rework submission");
        const teamId = this.requireCodex(p);
        const task = followup.task ?? `返工请求：${note}\n\n请基于原任务与现有成果修复，并重新提交结果与验证证据。原任务：${old.task}`;
        const next = await this.delegate(p, {
            ...followup, task: task.includes(note) ? task : `${note}\n\n${task}`, agent_id: old.agent_id,
            name: undefined, role: undefined, cwd: undefined, write_scope: followup.write_scope ?? this.parseList(parseJson(old.write_scope, [])),
            constraints: followup.constraints ?? this.parseList(parseJson(old.constraints, [])),
            files: followup.files ?? this.parseList(parseJson(old.files, [])),
            context: followup.context ?? old.context ?? undefined,
            acceptance_criteria: followup.acceptance_criteria ?? this.parseList(parseJson(old.acceptance_criteria, [])),
            allow_subagents: followup.allow_subagents ?? !!this.agent(old.agent_id).allow_subagents,
            collaboration: followup.collaboration ?? !!this.agent(old.agent_id).collaboration,
            idempotency_key: followup.idempotency_key ?? `rework:${old.id}:${randomUUID().slice(0, 8)}`
        });
        this.store.run("UPDATE tasks SET accepted_at=NULL WHERE id=?", old.id);
        this.emit(teamId, "task.rework_requested", { previous_task_id: old.id, task_id: next.task_id, note }, { taskId: next.task_id, agentId: old.agent_id });
        this.changed();
        return { original_task_id: old.id, rework_task: next };
    }
    async retry(p, taskId, note = "", context) {
        const t = this.ownedTask(this.requireCodex(p), taskId);
        const status = this.effectiveTaskStatus(t);
        if (!["failed", "cancelled", "timed_out", "interrupted"].includes(status))
            throw new BridgeError("TASK_NOT_RETRYABLE", `Task in state ${status} cannot be retried; use rework for finished work`);
        if (this.agent(t.agent_id).archived)
            throw new BridgeError("AGENT_ARCHIVED", "Agent was archived; create a new authorized Agent instead");
        this.store.tx(() => {
            this.store.run(`UPDATE tasks SET status='queued',phase=NULL,attempt=attempt+1,started_at=NULL,finished_at=NULL,
        report_deadline_at=NULL,report=NULL,result=NULL,error=NULL,native_turn=NULL,native_baseline_seq=NULL,
        cancel_requested=0,cancel_kind=NULL,pending_report=NULL,wake_deadline_at=NULL,usage=NULL,agent_time_used_ms=0,context=COALESCE(?,context) WHERE id=?`, context ?? (note ? `${t.context ? t.context + "\n" : ""}Retry note: ${note}` : null), t.id);
        });
        this.emit(t.team_id, "task.retry_requested", { task_id: t.id, attempt: t.attempt + 1, note }, { taskId: t.id, agentId: t.agent_id });
        this.changed();
        return this.taskView(this.ownedTask(t.team_id, t.id), true);
    }
    async cancel(p, taskId, reason = "Cancelled by Codex") {
        const t = this.ownedTask(this.requireCodex(p), taskId);
        if (t.finished_at !== null)
            return { ...this.taskView(t), already_terminal: true };
        this.requestStop(t, "cancelled", reason);
        return this.taskView(this.ownedTask(t.team_id, t.id), true);
    }
    requestStop(t, kind, reason) {
        const requested = this.store.run("UPDATE tasks SET cancel_requested=1,cancel_kind=?,phase='cancel_requested' WHERE id=? AND attempt=? AND finished_at IS NULL AND cancel_requested=0", kind, t.id, t.attempt);
        if (Number(requested.changes) !== 1)
            return;
        this.store.run("UPDATE deliveries SET status='revoked',updated_at=? WHERE message_id IN (SELECT id FROM messages WHERE task_id=?) AND status IN ('saved','notified')", now(), t.id);
        const active = ["starting", "running", "waiting_codex"].includes(t.status);
        if (active && !t.report_deadline_at && (t.native_turn !== null || this.store.get("SELECT 1 FROM task_dispatches WHERE task_id=? AND attempt=?", t.id, t.attempt))) {
            this.enqueueCommand(this.agent(t.agent_id)?.instance_id ?? "desktop", "task.cancel", { task_id: t.id, agent_id: t.agent_id, attempt: t.attempt, reason });
            this.emit(t.team_id, "task.cancel_requested", { task_id: t.id, reason }, { taskId: t.id, agentId: t.agent_id });
        }
        else
            this.finishTask(t, kind, kind, { code: kind === "timed_out" ? "TASK_TIMEOUT" : "TASK_CANCELLED", message: reason });
        this.changed();
    }
    countQueuedDependencies(teamId) {
        for (const t of this.store.all("SELECT * FROM tasks WHERE team_id=? AND status IN ('queued','waiting_dependency')", teamId)) {
            const st = this.effectiveTaskStatus(t);
            if (st === "failed" && t.finished_at === null) {
                this.finishTask(t, "failed", "dependency_failed", { code: "DEPENDENCY_FAILED", message: "A required predecessor failed or was cancelled" });
            }
            else if (st !== t.status) {
                this.store.run("UPDATE tasks SET status=?,finished_at=CASE WHEN ?='failed' THEN ? ELSE finished_at END WHERE id=?", st, st, now(), t.id);
                if (st === "failed")
                    this.emit(t.team_id, "task.failed", { task_id: t.id, error: { code: "DEPENDENCY_FAILED" } }, { taskId: t.id, agentId: t.agent_id });
            }
        }
    }
    drainDependencies(teamId) {
        this.countQueuedDependencies(teamId);
        this.changed();
    }
    finishTask(t, status, phase, error) {
        if (!this.store.tx(() => this.commitFinish(t, status, phase, error)))
            return;
        this.changed();
    }
    commitFinish(t, status, phase, error, report) {
        const at = now();
        const duration = t.started_at ? Math.max(0, at - t.started_at) : 0;
        const updated = this.store.run(`UPDATE tasks SET status=?,phase=?,finished_at=?,error=?,pending_report=NULL,report_deadline_at=NULL,
      report=COALESCE(?,report),result=COALESCE(?,result),agent_time_used_ms=agent_time_used_ms+? WHERE id=? AND attempt=? AND finished_at IS NULL`, status, phase, at, error === undefined ? null : JSON.stringify(error), report ? JSON.stringify(report) : null, report && status === "completed" ? JSON.stringify({ summary: report.summary }) : null, duration, t.id, t.attempt);
        if (Number(updated.changes) !== 1)
            return false;
        this.store.run("DELETE FROM leases WHERE task_id=?", t.id);
        this.store.run("UPDATE agents SET agent_time_used_ms=agent_time_used_ms+? WHERE id=?", duration, t.agent_id);
        this.store.run("UPDATE agents SET current_task_id=NULL,status=CASE WHEN archived=1 THEN 'archived' ELSE 'idle' END,updated_at=? WHERE id=? AND current_task_id=?", at, t.agent_id, t.id);
        const event = status === "completed" ? "task.completed" : status === "cancelled" ? "task.cancelled" : "task.failed";
        this.emit(t.team_id, event, { task_id: t.id, agent_id: t.agent_id, status, ...(report ? { summary: report.summary } : {}), error }, { taskId: t.id, agentId: t.agent_id, importance: "high" });
        return true;
    }
    emitProgress(t, kind, data) {
        this.emit(t.team_id, "task.progress", { task_id: t.id, kind, ...data }, { taskId: t.id, agentId: t.agent_id });
    }
    hasActiveLeaseConflict(teamId, task) {
        const mine = this.parseList(parseJson(task.write_scope, []));
        if (!mine.length)
            return null;
        for (const l of this.store.all("SELECT * FROM leases WHERE team_id=? AND task_id<>?", teamId, task.id)) {
            const other = this.store.get("SELECT * FROM tasks WHERE id=?", l.task_id);
            if (other && other.finished_at === null && scopesMayOverlap(mine, [l.path]))
                return l;
        }
        return null;
    }
    /** Called by the plugin pump and after state changes. It is intentionally idempotent. */
    pump(installationId = "desktop") {
        if (this.store.get("SELECT stopped_at FROM installations WHERE id=?", installationId)?.stopped_at)
            return;
        this.requeueExpired(installationId);
        for (const a of this.store.all("SELECT * FROM agents WHERE archived=0 AND session_id IS NULL AND instance_id=?", installationId)) {
            if (!this.store.get("SELECT id FROM commands WHERE kind='agent.create' AND state IN ('pending','dispatched') AND payload LIKE ?", `%${a.id}%`)) {
                this.enqueueCommand(installationId, "agent.create", { agent_id: a.id });
            }
        }
        this.countQueuedDependenciesForAll();
        for (const t of this.store.all("SELECT * FROM tasks WHERE instance_id=? AND status IN ('starting','running','waiting_codex') AND finished_at IS NULL ORDER BY priority DESC,created_at,seq", installationId)) {
            const nowMs = now();
            if (this.settleObservedTurn(t, nowMs))
                continue;
            const limits = this.effectiveLimits(t.team_id);
            const allowedMs = Math.min(t.timeout_ms, limits.max_task_ms, limits.max_agent_ms - this.agent(t.agent_id).agent_time_used_ms);
            if (!t.cancel_requested && t.started_at && nowMs - t.started_at >= allowedMs) {
                this.requestStop(t, "timed_out", `Exceeded ${allowedMs} ms`);
                continue;
            }
            if (!t.started_at && t.wake_deadline_at && t.wake_deadline_at <= nowMs && !t.cancel_requested) {
                this.requestStop(t, "timed_out", "Native Agent did not claim the dispatched task before the start deadline");
                continue;
            }
        }
        for (const t of this.store.all("SELECT * FROM tasks WHERE status='queued' ORDER BY priority DESC,created_at,seq")) {
            const team = this.requireTeam(t.team_id);
            const limits = this.effectiveLimits(team.id);
            const busy = this.store.get("SELECT id FROM tasks WHERE agent_id=? AND status IN ('starting','running','waiting_codex')", t.agent_id);
            if (busy)
                continue;
            const agent = this.agent(t.agent_id);
            if (agent.archived || !agent.session_id || agent.wake_message_id || agent.instance_id !== installationId || agent.status === "disconnected")
                continue;
            if (this.hasActiveLeaseConflict(t.team_id, t)) {
                this.emitProgress(t, "waiting_file_lease", {});
                continue;
            }
            const teamRunning = this.store.get("SELECT COUNT(*) AS n FROM tasks WHERE team_id=? AND status IN ('starting','running','waiting_codex') AND finished_at IS NULL", t.team_id)?.n ?? 0;
            if (teamRunning >= limits.max_concurrent_tasks)
                continue;
            // Reserve resources before the native process handles the start command.
            try {
                if (agent.agent_time_used_ms >= limits.max_agent_ms)
                    throw new BridgeError("AGENT_TIME_LIMIT", "Agent execution-time budget exhausted");
                this.store.tx(() => {
                    const claimed = this.store.run("UPDATE tasks SET status='starting',phase='starting',native_turn=NULL,instance_id=?,wake_deadline_at=? WHERE id=? AND status='queued'", installationId, now() + 60_000, t.id);
                    if (Number(claimed.changes) !== 1)
                        return;
                    this.enqueueCommand(installationId, "task.start", { task_id: t.id, agent_id: agent.id, attempt: t.attempt, native_id: randomUUID() });
                    for (const p of this.parseList(parseJson(t.write_scope, [])))
                        this.store.run("INSERT INTO leases(task_id,team_id,agent_id,path,created_at) VALUES(?,?,?,?,?)", t.id, t.team_id, agent.id, p, now());
                    this.store.run("UPDATE agents SET current_task_id=? WHERE id=?", t.id, agent.id);
                });
            }
            catch (e) {
                const retryable = e instanceof BridgeError && e.retryable;
                if (retryable)
                    this.store.run("UPDATE tasks SET status='queued',phase=NULL WHERE id=?", t.id);
                else
                    this.finishTask(t, "failed", "start_rejected", { code: e.code ?? "START_FAILED", message: e.message });
            }
        }
        for (const m of this.store.all(`SELECT m.* FROM deliveries d JOIN messages m ON m.id=d.message_id JOIN agents a ON a.id=d.receiver_id
      WHERE d.status='saved' AND m.mode<>'silent' AND a.instance_id=? AND a.archived=0 AND a.session_id IS NOT NULL
      ORDER BY m.timestamp,m.rowid`, installationId)) {
            this.wakeIfNeeded(m);
        }
        this.changed();
    }
    countQueuedDependenciesForAll() { for (const t of this.store.all("SELECT id FROM teams"))
        this.countQueuedDependencies(t.id); }
    enqueueCommand(installationId, kind, payload) {
        const id = `cmd-${randomUUID()}`;
        this.store.run("INSERT INTO commands(id,installation_id,kind,payload,state,created_at) VALUES(?,?,?,?,?,?)", id, installationId, kind, JSON.stringify(payload), "pending", now());
        return id;
    }
    takeCommands(installationId, limit = 30) {
        const commands = this.store.all("SELECT * FROM commands WHERE installation_id=? AND state='pending' ORDER BY created_at,id LIMIT ?", installationId, limit);
        this.store.tx(() => {
            for (const c of commands)
                this.store.run("UPDATE commands SET state='dispatched',sent_at=?,lease_until=? WHERE id=? AND state='pending'", now(), now() + 30_000, c.id);
        });
        return commands.filter(() => true).map((c) => ({ ...c, payload: parseJson(c.payload, {}) }));
    }
    /** Re-enqueue a dispatched command if the DSH plugin vanished before replying. */
    requeueExpired(installationId) {
        this.store.run("UPDATE commands SET state='pending',lease_until=NULL WHERE installation_id=? AND state='dispatched' AND lease_until<?", installationId, now());
    }
    reserveTaskDispatch(installationId, input) {
        const cmd = this.store.get("SELECT * FROM commands WHERE id=? AND installation_id=? AND kind='task.start'", input.command_id ?? null, installationId);
        const payload = parseJson(cmd?.payload, {});
        const agent = input.agent_id ? this.agent(input.agent_id) : null;
        if (!cmd || !agent || agent.archived || agent.instance_id !== installationId || agent.session_id !== input.session_id ||
            payload.agent_id !== agent.id || payload.task_id !== input.task_id || payload.attempt !== input.attempt ||
            !validId(input.native_id) || input.native_id !== payload.native_id || !Number.isSafeInteger(input.baseline_seq) || input.baseline_seq < -1) {
            throw new BridgeError("INVALID_TASK_DISPATCH", "Command does not match its authorized native task attempt", false, undefined, 403);
        }
        return this.store.tx(() => {
            const existing = this.store.get("SELECT 1 FROM task_dispatches WHERE task_id=? AND attempt=?", input.task_id, input.attempt);
            if (existing)
                return { dispatch: false, reason: "already_reserved" };
            const task = this.store.get("SELECT * FROM tasks WHERE id=?", input.task_id);
            if (cmd.state !== "dispatched" || !task || task.finished_at !== null || task.status !== "starting" || task.cancel_requested ||
                agent.current_task_id !== task.id || task.attempt !== input.attempt)
                return { dispatch: false, reason: "not_startable" };
            this.store.run("INSERT INTO task_dispatches(task_id,attempt,command_id,session_id,native_id,baseline_seq,reserved_at) VALUES(?,?,?,?,?,?,?)", task.id, task.attempt, cmd.id, agent.session_id, input.native_id, input.baseline_seq, now());
            this.store.run("UPDATE tasks SET native_baseline_seq=? WHERE id=?", input.baseline_seq, task.id);
            return { dispatch: true };
        });
    }
    completeCommand(installationId, commandId, ok, data, error, rawCommandId) {
        // Node/HTTP route params may arrive percent-encoded for identifiers that
        // contain ':' / other punctuation. Decode once, and cross-check the body's
        // unmodified id when present so a misrouted command is never acknowledged.
        let id = commandId;
        try {
            id = decodeURIComponent(commandId);
        }
        catch { }
        if (rawCommandId && rawCommandId !== id)
            throw new BridgeError("COMMAND_UNKNOWN", "Command id mismatch");
        const c = this.store.get("SELECT * FROM commands WHERE id=? AND installation_id=?", id, installationId);
        if (!c)
            throw new BridgeError("COMMAND_UNKNOWN", "Unknown command for this installation");
        if (["completed", "failed", "cancelled"].includes(c.state))
            return;
        this.store.run("UPDATE commands SET state=?,result=?,error=?,completed_at=?,lease_until=NULL WHERE id=?", ok ? "completed" : "failed", data === undefined ? null : JSON.stringify(data), error === undefined ? null : JSON.stringify(error), now(), c.id);
        if (!ok) {
            const p = parseJson(c.payload, {});
            const t = p.task_id ? this.store.get("SELECT * FROM tasks WHERE id=?", p.task_id) : null;
            if (t && c.kind === "task.start" && t.attempt === p.attempt && t.finished_at === null) {
                if (this.store.get("SELECT 1 FROM task_dispatches WHERE task_id=? AND attempt=?", t.id, t.attempt)) {
                    this.emit(t.team_id, "task.needs_attention", { task_id: t.id, reason: "Native task dispatch receipt uncertain" }, { taskId: t.id, agentId: t.agent_id });
                }
                else
                    this.finishTask(t, "failed", "start_failed", { code: error?.code ?? "NATIVE_COMMAND_FAILED", message: error?.message ?? "DSH rejected command" });
            }
            if (t && c.kind === "task.cancel" && t.attempt === p.attempt) {
                this.emit(t.team_id, "task.native_cancel_result", { task_id: t.id, accepted: false, error }, { taskId: t.id, agentId: t.agent_id });
            }
            if (["message.wake", "message.deliver", "message.notify"].includes(c.kind)) {
                const uncertainty = error?.code === "NATIVE_DELIVERY_UNCERTAIN";
                this.store.run("UPDATE deliveries SET status=?,last_error=?,updated_at=? WHERE message_id=? AND receiver_id=? AND status='saved'", uncertainty ? "uncertain" : "failed", JSON.stringify(error ?? { message: "Delivery failed" }), now(), p.message_id, p.receiver_id);
                this.settleWakeReservation(p.receiver_id, p.message_id);
            }
        }
        else if (c.kind === "agent.create" && data) {
            const p = parseJson(c.payload, {});
            const actual = data;
            this.store.run("UPDATE agents SET session_id=?,workspace_id=COALESCE(?,workspace_id),session_url=?,model_effective=?,runtime_generation=runtime_generation+1,status='idle',updated_at=? WHERE id=? AND archived=0", actual.session_id, actual.workspace_id ?? null, actual.session_url ?? null, actual.model_effective ?? null, now(), p.agent_id);
            this.emit(this.agent(p.agent_id)?.team_id, "agent.started", { agent_id: p.agent_id, session_id: actual.session_id, session_url: actual.session_url }, { agentId: p.agent_id });
        }
        else if (c.kind === "task.cancel" && data) {
            const p = parseJson(c.payload, {});
            const teamId = this.agent(p.agent_id)?.team_id;
            if (teamId)
                this.emit(teamId, "task.native_cancel_result", { task_id: p.task_id, ...(data ?? {}) }, { taskId: p.task_id, agentId: p.agent_id });
            const t = this.store.get("SELECT * FROM tasks WHERE id=? AND attempt=? AND finished_at IS NULL AND cancel_requested=1", p.task_id, p.attempt);
            if (t && data.native_confirmed === true)
                this.finalizeStop(t);
        }
        else if (c.kind === "task.start" && data) {
            const p = parseJson(c.payload, {});
            if (data.accepted === true)
                this.store.run("UPDATE tasks SET phase='awaiting_native_claim' WHERE id=? AND attempt=? AND status='starting' AND cancel_requested=0", p.task_id, p.attempt);
        }
        else if (["message.wake", "message.deliver", "message.notify"].includes(c.kind) && data) {
            const p = parseJson(c.payload, {});
            if (data.accepted === true && data.native_id === p.native_id && p.native_id) {
                const state = c.kind === "message.notify" ? "notified" : "delivered";
                this.store.run("UPDATE deliveries SET status=CASE WHEN status='saved' THEN ? ELSE status END,native_id=?,attempts=attempts+1,last_error=NULL,updated_at=? WHERE message_id=? AND receiver_id=? AND status<>'revoked'", state, p.native_id, now(), p.message_id, p.receiver_id);
            }
            else
                this.store.run("UPDATE deliveries SET status='failed',last_error=?,updated_at=? WHERE message_id=? AND receiver_id=? AND status='saved'", "Native delivery did not return a matching receipt", now(), p.message_id, p.receiver_id);
        }
        else if (["agent.close", "agent.archive"].includes(c.kind) && data?.native_confirmed === true) {
            const payload = parseJson(c.payload, {});
            for (const t of this.store.all("SELECT * FROM tasks WHERE agent_id=? AND cancel_requested=1 AND finished_at IS NULL", payload.agent_id))
                this.finalizeStop(t);
        }
        this.changed();
    }
    /** Attach a newly created native root. Only the host's authenticated installation can claim it. */
    attachDshAgent(p, agentId, sessionId, actual = {}) {
        if (p.kind !== "dsh")
            throw new BridgeError("UNAUTHORIZED", "DSH installation identity required", false, undefined, 401);
        const a = this.agent(agentId);
        if (!a || a.archived || a.instance_id !== p.installationId || a.session_id)
            throw new BridgeError("UNAUTHORIZED", "Agent is not awaiting attachment on this installation", false, undefined, 403);
        this.store.run("UPDATE agents SET session_id=?,session_url=?,workspace_id=COALESCE(?,workspace_id),model_effective=?,updated_at=? WHERE id=?", sessionId, actual.session_url ?? null, actual.workspace_id ?? null, actual.model_effective ?? null, now(), agentId);
        return this.agentView(this.agent(agentId));
    }
    nativeObservation(teamId, agentId, taskId, kind, payload, nativeSeq = null) {
        const a = this.agent(agentId);
        if (!a)
            return false;
        return Number(this.store.run(`INSERT INTO observations(installation_id,team_id,agent_id,session_id,task_id,native_seq,kind,payload,timestamp)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, a.instance_id, teamId, agentId, a.session_id, taskId, nativeSeq, kind, JSON.stringify(payload), now()).changes) === 1;
    }
    async onObservation(p, o) {
        const a = this.store.get("SELECT * FROM agents WHERE id=? AND team_id=? AND session_id=?", o.agentId, o.teamId, o.sessionId);
        if (!a || p.kind !== "dsh" || a.instance_id !== p.installationId || o.isSubagent)
            return;
        if (["subagent.start", "subagent.end"].includes(o.kind)) {
            const data = o.data ?? {};
            if (a.archived || !validId(data.run_id) || !validId(data.child_id))
                return;
            if (this.store.get("SELECT 1 FROM observations WHERE agent_id=? AND kind=? AND json_extract(payload,'$.run_id')=?", a.id, o.kind, data.run_id))
                return;
            const { child_id, run_id, parent_session_id, provider, local, stop_reason } = data;
            this.nativeObservation(a.team_id, a.id, null, o.kind, { child_id, run_id, parent_session_id, provider, local, stop_reason });
            return;
        }
        if (!Number.isSafeInteger(o.seq) || o.seq < 0)
            return;
        const turn = o.data?.turn;
        this.store.tx(() => {
            const task = o.taskId && a.current_task_id === o.taskId && Number.isSafeInteger(o.attempt) ?
                this.store.get("SELECT * FROM tasks WHERE id=? AND agent_id=? AND attempt=? AND finished_at IS NULL", o.taskId, a.id, o.attempt) : null;
            const dispatch = task && this.store.get("SELECT * FROM task_dispatches WHERE task_id=? AND attempt=?", task.id, task.attempt);
            const correlated = !!dispatch && dispatch.session_id === a.session_id && o.seq > dispatch.baseline_seq && Number.isSafeInteger(turn) && turn > 0;
            if (!this.nativeObservation(o.teamId, o.agentId, correlated ? task.id : null, o.kind, { ...o.data, ...(correlated ? { bridge_attempt: task.attempt } : {}) }, o.seq))
                return;
            if (!correlated) {
                if (o.kind === "turn.end" && !a.current_task_id) {
                    const nativeTurn = this.store.get("SELECT MAX(native_seq) AS seq FROM observations WHERE agent_id=? AND kind='turn.start'", a.id)?.seq;
                    if (nativeTurn == null || nativeTurn < o.seq) {
                        this.store.run("UPDATE agents SET wake_message_id=NULL,status=CASE WHEN archived=1 THEN 'archived' ELSE 'idle' END WHERE id=?", a.id);
                    }
                }
                return;
            }
            if (o.kind === "turn.start" && (task.native_turn === null ? o.data.native_id === dispatch.native_id :
                (task.status === "waiting_codex" && turn > task.native_turn && !!this.findTurnEnd(task) && !!a.wake_message_id && o.data.native_id === a.wake_message_id))) {
                this.store.run("UPDATE tasks SET status='running',phase='running',native_turn=?,started_at=COALESCE(started_at,?),wake_deadline_at=NULL,report_deadline_at=NULL WHERE id=?", turn, now(), task.id);
                this.store.run("UPDATE agents SET status='running',wake_message_id=NULL WHERE id=? AND archived=0", a.id);
                this.emitProgress(task, "native_turn_started", { turn, session_id: o.sessionId });
            }
            else if (task.native_turn === turn) {
                if (o.kind === "turn.end")
                    this.emitProgress(task, "native_turn_end", { turn, reason: o.data?.reason?.kind, session_id: o.sessionId });
                else if (o.kind === "step.start")
                    this.emitProgress(task, "native_step_started", { turn, step: o.data?.step });
                else if (o.kind === "tool.call" || o.kind === "tool.result")
                    this.emitProgress(task, o.kind.replace(".", "_"), { tool: o.data?.name, call_id: o.data?.callId, is_error: !!o.data?.isError });
                else if (o.kind === "permission.wait")
                    this.emitProgress(task, "waiting_user", { session_id: o.sessionId });
            }
            if (o.kind === "usage" || o.kind === "turn.start" || o.kind === "turn.end")
                this.updateNativeUsage(task.id, task.attempt);
        });
        this.changed();
    }
    async send(p, input) {
        const teamId = this.requireCodex(p);
        if (!nonEmpty(input.message))
            throw new BridgeError("EMPTY_MESSAGE", "message must not be empty");
        const a = this.ownedAgent(teamId, input.agent_id);
        if (a.archived)
            throw new BridgeError("AGENT_ARCHIVED", "Cannot message an archived/revoked agent");
        const mode = input.mode ?? "wake";
        if (!DELIVERY_MODES.includes(mode))
            throw new BridgeError("INVALID_DELIVERY_MODE", "mode must be silent, notify, wake or request");
        return this.routeMessage({ kind: "codex", teamId, senderId: "codex", senderSessionId: null, receiverId: a.id,
            content: input.message, mode, replyTo: input.reply_to ?? null, dedupKey: input.idempotency_key ? `codex:${input.idempotency_key}` : null,
            taskId: a.current_task_id ?? null, messageType: input.kind ?? (mode === "request" ? "request" : "instruction") });
    }
    effectiveTaskForControl(a) {
        const task = a.current_task_id ? this.store.get("SELECT * FROM tasks WHERE id=?", a.current_task_id) : null;
        return task && ["starting", "running", "waiting_agent", "waiting_dependency", "waiting_codex"].includes(task.status) ? task : null;
    }
    validateMessageTarget(sender, receiverId, mode, meta) {
        if (mode !== "request" && mode !== "wake" && mode !== "notify" && mode !== "silent")
            throw new BridgeError("INVALID_DELIVERY_MODE", "Unsupported delivery mode");
        const a = this.agent(sender.id);
        const target = this.agent(receiverId);
        if (!target || target.team_id !== a.team_id || target.archived)
            throw new BridgeError("TARGET_NOT_AVAILABLE", "Receiver is not an active member of this team", false, undefined, 404);
        if (meta?.subagent)
            throw new BridgeError("UNAUTHORIZED", "Native subagents cannot contact peers or Codex");
        if (a.team_id !== target.team_id)
            throw new BridgeError("UNAUTHORIZED", "Cross-team communication is forbidden");
        if (mode === "request" && meta?.allowRequest !== true) {
            // Ordinary members may request coordination; returning a statement-only request never starts a model turn.
            return target;
        }
        return target;
    }
    routeMessage(v) {
        if (v.dedupKey) {
            const old = this.store.get("SELECT * FROM messages WHERE team_id=? AND dedup_key=?", v.teamId, v.dedupKey);
            if (old)
                return { ...this.messageView(old), deduplicated: true };
        }
        const isCodex = v.receiverId === "codex" && v.kind === "dsh";
        const target = isCodex ? null : this.agent(v.receiverId);
        if (!isCodex && (!target || target.team_id !== v.teamId || target.archived || (v.kind === "dsh" && !target.collaboration)))
            throw new BridgeError("TARGET_NOT_AVAILABLE", "Receiver is unavailable", true, undefined, 404);
        if (v.replyTo) {
            const parent = this.ownedMessage(v.teamId, v.replyTo);
            if (parent.receiver_id !== v.senderId || parent.sender_id !== v.receiverId)
                throw new BridgeError("INVALID_REPLY_TO", "Reply must return to the sender of a received message", false, undefined, 403);
        }
        const id = `msg-${randomUUID()}`;
        const at = now();
        this.store.tx(() => {
            this.enforceRate(v.teamId, v.senderId, v.kind === "dsh", v.mode);
            this.store.run(`INSERT INTO messages(id,team_id,sender_kind,sender_id,sender_session_id,task_id,receiver_id,reply_to,
        message_type,mode,content,timestamp,state,dedup_key,meta) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, v.teamId, v.kind, v.senderId, v.senderSessionId, v.taskId, v.receiverId, v.replyTo, v.messageType, v.mode, v.content, at, "saved", v.dedupKey, JSON.stringify({}));
            this.store.run("INSERT INTO deliveries(message_id,receiver_id,status,updated_at) VALUES(?,?,?,?)", id, v.receiverId, "saved", at);
        });
        this.emit(v.teamId, "message.saved", { message_id: id, sender_id: v.senderId, receiver_id: v.receiverId, mode: v.mode, message_type: v.messageType }, { taskId: v.taskId ?? undefined, agentId: target?.id });
        if (target)
            this.wakeIfNeeded(this.store.get("SELECT * FROM messages WHERE id=?", id));
        this.changed();
        return this.messageView(this.store.get("SELECT * FROM messages WHERE id=?", id));
    }
    enforceRate(teamId, senderId, isDsh, mode) {
        const limits = this.effectiveLimits(teamId);
        const hour = now() - 3_600_000;
        if (isDsh) {
            const sent = this.store.get("SELECT COUNT(*) AS n FROM messages WHERE team_id=? AND sender_kind='dsh' AND sender_id=? AND timestamp>?", teamId, senderId, hour)?.n ?? 0;
            if (sent >= limits.max_messages_per_hour)
                throw new BridgeError("MESSAGE_RATE_LIMIT", "Sender hourly message budget exhausted", true);
            if (mode === "request") {
                // Requests cannot form unbounded chains: count the total of this request family in one hour.
                const req = this.store.get("SELECT COUNT(*) AS n FROM messages WHERE team_id=? AND sender_kind='dsh' AND mode='request' AND timestamp>?", teamId, hour)?.n ?? 0;
                if (req >= limits.max_wakes_per_hour)
                    throw new BridgeError("REQUEST_RATE_LIMIT", "Team hourly request budget exhausted", true);
            }
        }
    }
    messageView(m) {
        const deliveries = this.store.all("SELECT receiver_id,status,native_id,attempts,updated_at,read_at,processed_at FROM deliveries WHERE message_id=?", m.id);
        return { message_id: m.id, team_id: m.team_id, sender_id: m.sender_id, receiver_id: m.receiver_id, task_id: m.task_id,
            message_type: m.message_type, mode: m.mode, content: m.content, timestamp: m.timestamp, reply_to: m.reply_to,
            delivery_status: deliveries[0]?.status ?? m.state, deliveries, delivery_statuses: deliveries.map((d) => d.status) };
    }
    wakeIfNeeded(m) {
        if (!m || m.mode === "silent")
            return;
        const a = this.agent(m.receiver_id);
        if (!a || a.archived || !a.session_id || a.status === "disconnected")
            return;
        const existing = this.store.get("SELECT id FROM commands WHERE state IN ('pending','dispatched') AND kind IN ('message.wake','message.deliver','message.notify') AND json_extract(payload,'$.message_id')=? AND json_extract(payload,'$.receiver_id')=?", m.id, a.id);
        if (existing)
            return;
        const d = this.store.get("SELECT status FROM deliveries WHERE message_id=? AND receiver_id=?", m.id, a.id);
        if (d?.status !== "saved")
            return;
        const nativeId = m.id;
        if (m.mode === "notify") {
            this.enqueueCommand(a.instance_id, "message.notify", { message_id: m.id, receiver_id: a.id, mode: m.mode, native_id: nativeId, wake_allowed: false });
            return;
        }
        const active = this.effectiveTaskForControl(a);
        const ended = active && this.findTurnEnd(active);
        const parent = m.reply_to && m.sender_kind === "codex" ? this.store.get("SELECT * FROM messages WHERE id=?", m.reply_to) : null;
        const resuming = active?.status === "waiting_codex" && parent?.receiver_id === "codex" && parent?.mode === "request" && parent?.task_id === active?.id;
        if (active && (active.status === "starting" || active.cancel_requested || (active.status === "waiting_codex" && (!resuming || !ended)) || (ended && !resuming)))
            return;
        if (a.wake_message_id)
            return;
        if (!active && this.store.get("SELECT 1 FROM tasks WHERE agent_id=? AND status='queued'", a.id))
            return;
        const wake = !active || !!ended;
        this.store.tx(() => {
            if (wake) {
                const limits = this.effectiveLimits(a.team_id);
                const hour = now() - 3_600_000;
                const hourly = this.store.get("SELECT COUNT(*) AS n FROM events WHERE team_id=? AND type='agent.wake_requested' AND timestamp>?", a.team_id, hour)?.n ?? 0;
                if (a.auto_wakes_total >= limits.max_wakes || hourly >= limits.max_wakes_per_hour) {
                    this.store.run("UPDATE deliveries SET status='suppressed',last_error=?,updated_at=? WHERE message_id=? AND receiver_id=?", "Wake budget exhausted; message remains readable", now(), m.id, a.id);
                    this.emit(a.team_id, "message.wake_suppressed", { message_id: m.id, receiver_id: a.id, reason: "wake_budget" }, { agentId: a.id, importance: "high" });
                    return;
                }
                this.store.run("UPDATE agents SET auto_wakes_total=auto_wakes_total+1,wake_message_id=?,updated_at=? WHERE id=?", m.id, now(), a.id);
                this.emit(a.team_id, "agent.wake_requested", { message_id: m.id, agent_id: a.id, mode: m.mode }, { agentId: a.id, importance: "high" });
            }
            this.enqueueCommand(a.instance_id, "message.wake", { message_id: m.id, receiver_id: a.id, mode: m.mode, native_id: nativeId, wake_allowed: wake,
                ...(resuming ? { task_id: active.id, attempt: active.attempt } : {}) });
        });
    }
    settleWakeReservation(agentId, messageId) {
        this.store.run("UPDATE agents SET wake_message_id=NULL WHERE id=? AND wake_message_id=?", agentId, messageId);
    }
    retryWake(p, input) {
        const m = this.ownedMessage(this.requireCodex(p), input.message_id);
        if (!["request", "wake"].includes(m.mode) || m.receiver_id === "codex")
            throw new BridgeError("INVALID_DELIVERY_MODE", "This message does not wake a native root");
        const a = this.ownedAgent(m.team_id, m.receiver_id);
        if (a.archived || a.wake_message_id)
            throw new BridgeError("NOT_RETRYABLE", "Receiver is revoked or already has a wake pending");
        const d = this.store.get("SELECT status,native_id FROM deliveries WHERE message_id=? AND receiver_id=?", m.id, a.id);
        if (!d || d.native_id || !["failed", "suppressed"].includes(d.status))
            throw new BridgeError("NOT_RETRYABLE", "Only confirmed failed or suppressed delivery can be retried");
        if (input.reset_budget === true) {
            this.store.run("UPDATE agents SET auto_wakes_total=0 WHERE id=?", a.id);
            this.emit(a.team_id, "agent.wake_budget_reset", { agent_id: a.id, scope: "lifetime" }, { agentId: a.id, importance: "high" });
        }
        this.store.run("UPDATE deliveries SET status='saved',last_error=NULL,updated_at=? WHERE message_id=? AND receiver_id=?", now(), m.id, a.id);
        this.wakeIfNeeded(m);
        this.changed();
        return this.messageView(m);
    }
    recordRecoveryReport(installationId, rows, telemetry) {
        if (installationId !== "desktop" || !Array.isArray(rows) || rows.length > 200)
            throw new BridgeError("INVALID_RECOVERY_REPORT", "Recovery evidence must be a bounded Host report");
        const states = ["recovering", "cooldown", "settled_without_ready_handle", "ready", "attaching"];
        const codes = ["NEEDS_ATTACH", "NATIVE_RECOVERY_TIMEOUT", "NATIVE_RECOVERY_FAILED", "NATIVE_PROVENANCE_MISMATCH", "NATIVE_RECOVERY_ABORTED", "SESSION_UNAVAILABLE", "NATIVE_AGENT_NOT_OWNED", "NATIVE_ID_COLLISION", "READY", "ATTACHING"];
        const at = now();
        let count = 0;
        this.store.tx(() => {
            // Store no native error text. A report from this installation replaces
            // its previous bounded projection, including clearing recovered entries.
            this.store.run("DELETE FROM recovery_status WHERE installation_id=?", installationId);
            const reported = new Set();
            for (const row of rows) {
                if (typeof row?.agent_id !== "string" || reported.has(row.agent_id))
                    continue;
                const a = this.store.get("SELECT id FROM agents WHERE id=? AND instance_id=? AND archived=0 AND session_id IS NOT NULL", row.agent_id, installationId);
                if (!a || !states.includes(row.state) || !codes.includes(row.code) || !Number.isSafeInteger(row.failures) || row.failures < 0 || row.failures > 1000 ||
                    !Number.isSafeInteger(row.retry_in_ms) || row.retry_in_ms < 0 || row.retry_in_ms > 300_100 || typeof row.native_started !== "boolean" || typeof row.native_settled !== "boolean")
                    continue;
                reported.add(a.id);
                this.store.run("INSERT INTO recovery_status(installation_id,agent_id,seen_at,state,code,failures,retry_at,native_started,native_settled) VALUES(?,?,?,?,?,?,?,?,?)", installationId, a.id, at, row.state, row.code, row.failures, at + row.retry_in_ms, row.native_started ? 1 : 0, row.native_settled ? 1 : 0);
                count++;
            }
            if (telemetry && typeof telemetry === "object" && !Array.isArray(telemetry)) {
                const counters = ["maintain_calls", "discovery_started", "discovery_replied", "discovery_completed", "discovery_failed", "state_agents", "journal_roots", "eligible_rows", "recovery_entries", "registered_roots", "ready_roots", "report_attempts", "report_failed", "reported_at"];
                const clean = {};
                for (const k of counters)
                    if (Number.isSafeInteger(telemetry[k]) && telemetry[k] >= 0 && telemetry[k] < 1e12)
                        clean[k] = telemetry[k];
                const code = telemetry.last_code;
                if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,60}$/.test(code))
                    clean.last_code = code;
                const schedule = telemetry.schedule;
                if (Array.isArray(schedule) && schedule.length <= 40)
                    clean.schedule = schedule.filter((s) => s && typeof s === "object" && /^agent-[a-f0-9]{4,16}$/.test(s.agent_id || "") && typeof s.state === "string" && /^[a-z_]{1,40}$/.test(s.state) && /^[A-Z][A-Z0-9_]{0,60}$/.test(s.code || "") &&
                        Number.isSafeInteger(s.failures) && s.failures >= 0 && s.failures <= 1e6 && typeof s.native_started === "boolean" && typeof s.native_settled === "boolean").map((s) => ({ agent_id: s.agent_id, state: s.state, code: s.code, failures: s.failures, native_started: s.native_started, native_settled: s.native_settled }));
                const profile = telemetry.profile;
                if (["", "desktop", "same_as_recorded"].includes(profile))
                    clean.profile_state = profile || "empty";
                this.store.run("INSERT INTO host_diagnostics(installation_id,received_at,telemetry) VALUES(?,?,?) ON CONFLICT(installation_id) DO UPDATE SET received_at=excluded.received_at,telemetry=excluded.telemetry", installationId, at, JSON.stringify(clean));
            }
        });
        this.changed();
        return { accepted: count };
    }
    recoveryView(teamId) {
        return this.store.all(`SELECT a.id AS agent_id, a.name, a.lifecycle, r.state, r.code, r.seen_at, r.failures, r.retry_at, r.native_started, r.native_settled
      FROM agents a LEFT JOIN recovery_status r ON r.agent_id=a.id AND r.installation_id=a.instance_id WHERE a.team_id=? AND a.archived=0 AND a.session_id IS NOT NULL ORDER BY a.created_at,a.id`, teamId);
    }
    recoveryDiagnosticView() {
        const row = this.store.get("SELECT received_at,telemetry FROM host_diagnostics WHERE installation_id='desktop'");
        return row ? { received_at: row.received_at, telemetry: parseJson(row.telemetry, {}) } : null;
    }
    async reply(p, input) {
        this.requireCodex(p);
        const parent = input.reply_to ? this.ownedMessage(this.requireCodex(p), input.reply_to) : null;
        if (!parent)
            throw new BridgeError("INVALID_REPLY_TO", "reply_to is required");
        if (parent.sender_kind !== "dsh" || parent.receiver_id !== "codex")
            throw new BridgeError("INVALID_REPLY_TO", "Reply target was not sent to Codex");
        return this.send(p, { agent_id: parent.sender_id, message: input.message, mode: input.mode, reply_to: parent.id, idempotency_key: input.idempotency_key, kind: input.mode === "request" ? "request" : "instruction" });
    }
    ownedMessage(teamId, id) {
        const m = this.store.get("SELECT * FROM messages WHERE id=? AND team_id=?", id, teamId);
        if (!m)
            throw new BridgeError("MESSAGE_NOT_FOUND", "Message is not in this team", false, undefined, 404);
        return m;
    }
    async broadcast(p, input) {
        const teamId = this.requireCodex(p);
        if (!nonEmpty(input.message))
            throw new BridgeError("EMPTY_MESSAGE", "message must not be empty");
        const mode = input.mode ?? "notify";
        if (!DELIVERY_MODES.includes(mode) || mode === "request")
            throw new BridgeError("INVALID_BROADCAST_MODE", "Broadcast may be silent, notify or wake; use direct request for an actionable recipient");
        const key = input.idempotency_key ? `codex-broadcast:${input.idempotency_key}` : null;
        if (key) {
            const old = this.store.get("SELECT * FROM messages WHERE team_id=? AND dedup_key=?", teamId, key);
            if (old)
                return { broadcast: true, count: 1, delivered: [this.messageView(old)], deduplicated: true };
        }
        const members = this.store.all("SELECT id FROM agents WHERE team_id=? AND archived=0", teamId);
        const receipt = `bcast-${randomUUID()}`;
        return { broadcast: true, count: members.length, delivered: members.map((a) => this.routeMessage({ kind: "codex", teamId, senderId: "codex", senderSessionId: null, receiverId: a.id,
                content: input.message, mode, replyTo: null, taskId: null, messageType: "broadcast", dedupKey: key ? `${key}:${a.id}` : null })).map((m, i) => ({ ...m, broadcast_id: receipt })) };
    }
    teamMessages(p, filter = {}) {
        const teamId = this.requireCodex(p);
        const cursor = filter.cursor ?? filter.since_id;
        const at = Number(cursor ?? 0);
        if (!Number.isSafeInteger(at) || at < 0)
            throw new BridgeError("INVALID_CURSOR", "Message cursor is invalid");
        const limit = clampInt(filter.limit, 60, 1, 300);
        let where = "team_id=? AND rowid>?";
        const args = [teamId, at];
        if (filter.sender_id) {
            where += " AND sender_id=?";
            args.push(filter.sender_id);
        }
        if (filter.receiver_id) {
            where += " AND receiver_id=?";
            args.push(filter.receiver_id);
        }
        if (filter.mode) {
            where += " AND mode=?";
            args.push(filter.mode);
        }
        const rows = this.store.all(`SELECT rowid,* FROM messages WHERE ${where} ORDER BY rowid LIMIT ?`, ...args, limit + 1);
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        return { items: page.map((m) => this.messageView(m)), next_cursor: hasMore ? String(page.at(-1).rowid) : null };
    }
    async markDelivery(p, m, status, extra = {}) {
        if (p.kind === "dsh" && p.agentId !== m.receiver_id)
            throw new BridgeError("UNAUTHORIZED", "Only the receiver can confirm its delivery", false, undefined, 403);
        if (!["delivered", "read", "processed", "wake_sent", "failed", "notified"].includes(status))
            throw new BridgeError("INVALID_STATUS", "Invalid delivery status");
        this.store.run("UPDATE deliveries SET status=CASE WHEN status IN ('processed','revoked') THEN status ELSE ? END,updated_at=?,native_id=COALESCE(?,native_id),last_error=COALESCE(?,last_error),read_at=CASE WHEN ?='read' THEN ? ELSE read_at END,processed_at=CASE WHEN ?='processed' THEN ? ELSE processed_at END WHERE message_id=? AND receiver_id=?", status, now(), extra.native_id ?? null, extra.error ?? null, status, now(), status, now(), m.id, m.receiver_id);
        if (status === "delivered" && m.state === "saved")
            this.store.run("UPDATE messages SET state='delivered' WHERE id=?", m.id);
        if (status === "read" && m.state !== "processed")
            this.store.run("UPDATE messages SET state='read' WHERE id=?", m.id);
        if (status === "processed")
            this.store.run("UPDATE messages SET state='processed' WHERE id=?", m.id);
        this.changed();
    }
    async dshImplicitWakeDone(p, wakeAgentId, ids) {
        if (p.kind !== "dsh")
            throw new BridgeError("UNAUTHORIZED", "Installation required");
        const idsClause = ids?.length ? ` AND id IN (${ids.map(() => "?").join(",")})` : "";
        this.store.run(`UPDATE deliveries SET status=CASE WHEN status='delivered' THEN 'read' ELSE status END,read_at=COALESCE(read_at,?) WHERE receiver_id=? AND message_id IN (SELECT id FROM messages WHERE mode IN ('wake','request') AND state<>'processed'${idsClause})`, now(), wakeAgentId, ...(ids ?? []));
        this.store.run("UPDATE agents SET status='idle',updated_at=? WHERE id=? AND status='running' AND current_task_id IS NULL", now(), wakeAgentId);
        this.changed();
    }
    /** DSH report is an explicit tool call bound to the native agent; no team/session argument is trusted. */
    async codexReport(p, sessionId, input, execution) {
        const a = this.authorizeDsh(p, sessionId, { reportOnly: true });
        const type = input.type ?? "progress";
        if (!["progress", "completed", "failed", "blocked", "request"].includes(type))
            throw new BridgeError("INVALID_REPORT_TYPE", "Report type must be progress, completed, failed, blocked or request");
        if (!nonEmpty(input.summary))
            throw new BridgeError("INVALID_REPORT", "A non-empty summary is required");
        const t = execution && a.current_task_id === execution.task_id && (!input.task_id || input.task_id === execution.task_id) &&
            Number.isSafeInteger(execution.attempt) && Number.isSafeInteger(execution.native_turn) && execution.native_turn > 0 ?
            this.store.get("SELECT * FROM tasks WHERE id=? AND agent_id=? AND attempt=? AND finished_at IS NULL", execution.task_id, a.id, execution.attempt) : null;
        if (!t || !["starting", "running", "waiting_codex"].includes(t.status) || t.cancel_requested ||
            (t.native_turn !== null && t.native_turn !== execution.native_turn) ||
            !this.store.get("SELECT 1 FROM task_dispatches WHERE task_id=? AND attempt=? AND session_id=?", t.id, t.attempt, sessionId) ||
            (t.report_deadline_at && now() > t.report_deadline_at)) {
            throw new BridgeError("REPORT_ATTEMPT_MISMATCH", "Report must come from the current native execution attempt", false, undefined, 409);
        }
        if (type === "progress" || type === "blocked") {
            this.emit(a.team_id, "task.agent_" + type, { agent_id: a.id, task_id: t.id, summary: input.summary }, { agentId: a.id, taskId: t.id });
            this.changed();
            return { reported: type, task_id: t.id };
        }
        if (type === "request") {
            if (t.pending_report)
                throw new BridgeError("REPORT_ALREADY_STAGED", "The current attempt has already reported its outcome");
            if (t.status === "waiting_codex")
                throw new BridgeError("CODEX_REPLY_PENDING", "Only one Codex request can be outstanding for this attempt");
            const m = this.routeMessage({ kind: "dsh", teamId: a.team_id, senderId: a.id, senderSessionId: a.session_id, receiverId: "codex",
                content: input.summary, mode: "request", replyTo: null, dedupKey: input.idempotency_key ? `ask:${t.id}:${t.attempt}:${input.idempotency_key}` : null,
                taskId: t.id, messageType: "request" });
            this.store.run("UPDATE tasks SET status='waiting_codex',phase='waiting_codex' WHERE id=?", t.id);
            this.emit(a.team_id, "task.waiting_codex", { agent_id: a.id, task_id: t.id, message_id: m.message_id, summary: input.summary }, { agentId: a.id, taskId: t.id, importance: "high" });
            this.changed();
            return { reported: "waiting_codex", message_id: m.message_id };
        }
        const report = { ...(input.data ?? {}), summary: input.summary, evidence_scope: "agent_report_only" };
        const staged = { type, report, attempt: t.attempt, native_turn: execution.native_turn };
        if (t.pending_report && stableJson(parseJson(t.pending_report, {})) !== stableJson(staged))
            throw new BridgeError("REPORT_ALREADY_STAGED", "A different outcome is already staged for this attempt");
        this.store.run("UPDATE tasks SET pending_report=?,phase='awaiting_native_end' WHERE id=?", JSON.stringify(staged), t.id);
        this.changed();
        return { reported: true, task_id: t.id, status: "awaiting_native_end" };
    }
    async dshMessage(p, sessionId, input) {
        const a = this.authorizeDsh(p, sessionId, { subagent: input.subagent });
        if (input.subagent)
            throw new BridgeError("UNAUTHORIZED", "Native subagents cannot use bridging tools; report through your owning root", false, undefined, 403);
        if (!nonEmpty(input.message))
            throw new BridgeError("EMPTY_MESSAGE", "message must not be empty");
        const mode = input.mode ?? "notify";
        if (!DELIVERY_MODES.includes(mode))
            throw new BridgeError("INVALID_DELIVERY_MODE", "mode must be silent, notify, wake or request");
        if (input.broadcast) {
            if (mode === "request")
                throw new BridgeError("INVALID_BROADCAST_MODE", "Broadcast may be silent, notify or wake; request a specific peer instead");
            const members = this.store.all("SELECT id FROM agents WHERE team_id=? AND archived=0 AND id<>? AND collaboration=1", a.team_id, a.id);
            return { broadcast: true, count: members.length, messages: members.map((m) => this.routeMessage({ kind: "dsh", teamId: a.team_id, senderId: a.id, senderSessionId: sessionId, receiverId: m.id,
                    content: input.message, mode, replyTo: input.reply_to ?? null, taskId: a.current_task_id ?? null, messageType: "broadcast",
                    dedupKey: input.idempotency_key ? `${a.id}:${input.idempotency_key}:${m.id}` : null })) };
        }
        if (input.target === "codex") {
            if (mode === "wake" || mode === "request") {
                const d = input.mode === "request" ? { type: "request" } : { type: "progress" };
                return this.codexReport(p, sessionId, { ...d, summary: input.message, idempotency_key: input.idempotency_key });
            }
            this.routeMessage({ kind: "dsh", teamId: a.team_id, senderId: a.id, senderSessionId: sessionId, receiverId: "codex",
                content: input.message, mode, replyTo: input.reply_to ?? null, dedupKey: input.idempotency_key ? `${a.id}:${input.idempotency_key}` : null,
                taskId: a.current_task_id ?? null, messageType: mode === "silent" ? "note" : "report" });
            return { to: "codex", mode };
        }
        let target = input.target ? this.agent(input.target) : null;
        if (!target && input.target)
            target = this.store.get("SELECT * FROM agents WHERE team_id=? AND name=? AND archived=0", a.team_id, input.target);
        if (!target || target.archived || target.team_id !== a.team_id || target.id === a.id)
            throw new BridgeError("TARGET_NOT_AVAILABLE", "Target must be another active member of your Team", false, undefined, 404);
        return this.routeMessage({ kind: "dsh", teamId: a.team_id, senderId: a.id, senderSessionId: sessionId, receiverId: target.id,
            content: input.message, mode, replyTo: input.reply_to ?? null, dedupKey: input.idempotency_key ? `${a.id}:${input.idempotency_key}` : null,
            taskId: a.current_task_id ?? null, messageType: mode === "request" ? "request" : "note" });
    }
    async dshReply(p, sessionId, input) {
        const a = this.authorizeDsh(p, sessionId);
        const parent = this.ownedMessage(a.team_id, input.message_id);
        if (parent.receiver_id !== a.id)
            throw new BridgeError("UNAUTHORIZED", "Only the receiver can reply to that message", false, undefined, 403);
        if (!nonEmpty(input.message))
            throw new BridgeError("EMPTY_MESSAGE", "A reply cannot be empty");
        const m = input.mode ?? "notify";
        if (!DELIVERY_MODES.includes(m) || (m === "request" && parent.mode === "request"))
            throw new BridgeError("INVALID_DELIVERY_MODE", "A reply must not recursively request another reply");
        const reply = this.routeMessage({ kind: "dsh", teamId: a.team_id, senderId: a.id, senderSessionId: sessionId, receiverId: parent.sender_id,
            content: input.message, mode: m, replyTo: parent.id, taskId: parent.task_id, messageType: m === "request" ? "request" : "reply",
            dedupKey: `reply:${parent.id}:${a.id}:${input.idempotency_key ?? "default"}` });
        this.dshAck(p, sessionId, parent.id);
        return reply;
    }
    dshAgents(p, sessionId) {
        const a = this.authorizeDsh(p, sessionId);
        return this.store.all("SELECT * FROM agents WHERE team_id=? AND archived=0", a.team_id).map((x) => {
            const v = this.agentView(x);
            return { ...v, current_task: x.current_task_id ? this.taskView(this.ownedTask(a.team_id, x.current_task_id)) : null };
        });
    }
    dshInbox(p, sessionId, after, full = false) {
        const a = this.authorizeDsh(p, sessionId);
        const at = Number(after ?? 0);
        if (!Number.isSafeInteger(at) || at < 0)
            throw new BridgeError("INVALID_CURSOR", "Inbox cursor is invalid");
        const rows = this.store.all("SELECT m.rowid AS _row,m.*,d.status AS dstatus,d.read_at AS dread FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE d.receiver_id=? AND m.rowid>? ORDER BY m.rowid LIMIT 41", a.id, at);
        const items = rows.slice(0, 40).map((m) => ({ ...this.messageView(m), delivery_status: m.dstatus, read_at: m.dread }));
        if (!full)
            for (const m of items)
                if (m.content.length > 4000)
                    m.content = m.content.slice(0, 4000) + "\n…[use full=true or read by message_id]";
        return { items, next_cursor: rows.length > 40 ? String(rows[39]._row) : null };
    }
    dshAck(p, sessionId, messageId) {
        const a = this.authorizeDsh(p, sessionId);
        const m = this.ownedMessage(a.team_id, messageId);
        if (m.receiver_id !== a.id)
            throw new BridgeError("UNAUTHORIZED", "Cannot acknowledge another receiver's message", false, undefined, 403);
        this.store.run("UPDATE deliveries SET status='processed',read_at=COALESCE(read_at,?),processed_at=?,updated_at=? WHERE message_id=? AND receiver_id=?", now(), now(), now(), m.id, a.id);
        this.store.run("UPDATE messages SET state='processed' WHERE id=?", m.id);
        this.changed();
        return { message_id: m.id, status: "processed" };
    }
    dshStatus(p, sessionId, input) {
        const a = this.authorizeDsh(p, sessionId);
        const allowed = ["idle", "running", "waiting", "blocked", "review_ready", "failed"];
        if (!allowed.includes(input.status))
            throw new BridgeError("INVALID_STATUS", `status must be one of ${allowed.join(", ")}`);
        if (input.summary !== undefined && typeof input.summary !== "string")
            throw new BridgeError("INVALID_SUMMARY", "summary must be a string");
        if (input.task_id && input.task_id !== a.current_task_id)
            throw new BridgeError("UNAUTHORIZED", "Agents can only update their own task");
        this.store.run("UPDATE agents SET status=?,updated_at=? WHERE id=?", input.status, now(), a.id);
        this.emit(a.team_id, "agent.status_reported", { agent_id: a.id, status: input.status, summary: input.summary ?? "" }, { agentId: a.id });
        this.changed();
        return { agent_id: a.id, status: input.status };
    }
    normalizeKey(value) {
        if (!validId(value))
            throw new BridgeError("INVALID_BLACKBOARD_KEY", "key must be 1..120 letters, digits, dot, dash, underscore or colon");
        return value;
    }
    blackboardWrite(teamId, actor, input) {
        const key = this.normalizeKey(input.key);
        if (typeof input.value !== "string" || input.value.length > 256_000)
            throw new BridgeError("INVALID_BLACKBOARD_VALUE", "value must be a string up to 256000 characters");
        const category = input.category ?? "note";
        if (!["architecture", "interface", "plan", "decision", "blocker", "note"].includes(category))
            throw new BridgeError("INVALID_BLACKBOARD_CATEGORY", "category must be architecture, interface, plan, decision, blocker or note");
        const at = now();
        if (input.expected_version === 0) {
            if (this.store.get("SELECT key FROM blackboard WHERE team_id=? AND key=?", teamId, key))
                throw new BridgeError("BLACKBOARD_CONFLICT", `Key ${key} already exists; supply its current version`, true, { key }, 409);
        }
        return this.store.tx(() => {
            const current = this.store.get("SELECT * FROM blackboard WHERE team_id=? AND key=?", teamId, key);
            if (input.idempotency_key) {
                const snap = this.store.get("SELECT * FROM blackboard_history WHERE team_id=? AND key=? AND updated_at=?", teamId, key, at);
                if (snap)
                    return { ...this.blackboardView(snap), deduplicated: true };
            }
            const version = current ? current.version + 1 : 1;
            if (input.expected_version !== undefined && input.expected_version !== (current?.version ?? 0)) {
                throw new BridgeError("BLACKBOARD_CONFLICT", `Version mismatch for ${key}; current version is ${current?.version ?? 0}`, true, { key, current_version: current?.version ?? 0 }, 409);
            }
            const title = input.title ?? current?.title ?? key;
            const value = input.value;
            if (current && current.value === value && current.category === category && current.title === title && !current.archived)
                return { ...this.blackboardView(current), unchanged: true };
            this.store.run(`INSERT INTO blackboard(team_id,key,category,title,value,version,updated_by,updated_at,archived) VALUES(?,?,?,?,?,?,?,?,0)
        ON CONFLICT(team_id,key) DO UPDATE SET category=excluded.category,title=excluded.title,value=excluded.value,version=excluded.version,updated_by=excluded.updated_by,updated_at=excluded.updated_at,archived=0`, teamId, key, category, title, value, version, actor, at);
            this.store.run("INSERT INTO blackboard_history(team_id,key,version,category,title,value,updated_by,updated_at,archived) VALUES(?,?,?,?,?,?,?,?,0)", teamId, key, version, category, title, value, actor, at);
            this.emit(teamId, "blackboard.updated", { key, version, category, title, updated_by: actor }, { importance: category === "blocker" ? "high" : "normal" });
            return this.blackboardView(this.store.get("SELECT * FROM blackboard WHERE team_id=? AND key=?", teamId, key));
        });
    }
    blackboardView(r, includeValue = true) {
        return { key: r.key, category: r.category, title: r.title, ...(includeValue ? { value: r.value } : {}), version: r.version, updated_by: r.updated_by, updated_at: r.updated_at, archived: !!r.archived };
    }
    blackboardRead(teamId, key, version) {
        if (!validId(key))
            throw new BridgeError("INVALID_BLACKBOARD_KEY", "Invalid blackboard key");
        const r = version === undefined ? this.store.get("SELECT * FROM blackboard WHERE team_id=? AND key=?", teamId, key)
            : this.store.get("SELECT * FROM blackboard_history WHERE team_id=? AND key=? AND version=?", teamId, key, version);
        if (!r)
            throw new BridgeError("BLACKBOARD_NOT_FOUND", "No such blackboard entry/version", false, undefined, 404);
        return this.blackboardView(r);
    }
    blackboardList(teamId, opts = {}) {
        const at = Number(opts.cursor ?? 0);
        if (!Number.isSafeInteger(at) || at < 0)
            throw new BridgeError("INVALID_CURSOR", "Blackboard cursor is invalid");
        const limit = clampInt(opts.limit, 50, 1, 200);
        const rows = this.store.all(`SELECT rowid,* FROM blackboard WHERE team_id=? AND rowid>? ${opts.category ? "AND category=?" : ""} ${opts.include_archived ? "" : "AND archived=0"} ORDER BY rowid LIMIT ?`, teamId, at, ...(opts.category ? [opts.category] : []), limit + 1);
        return { items: rows.slice(0, limit).map((r) => this.blackboardView(r, !opts.meta_only)), next_cursor: rows.length > limit ? String(rows[limit - 1].rowid) : null };
    }
    blackboardHistory(teamId, key, limit = 20) {
        if (!validId(key))
            throw new BridgeError("INVALID_BLACKBOARD_KEY", "Invalid blackboard key");
        return this.store.all("SELECT * FROM blackboard_history WHERE team_id=? AND key=? ORDER BY version DESC LIMIT ?", teamId, key, clampInt(limit, 20, 1, 100)).map((r) => this.blackboardView(r));
    }
    blackboardArchive(teamId, actor, key, expectedVersion) {
        if (!validId(key))
            throw new BridgeError("INVALID_BLACKBOARD_KEY", "Invalid blackboard key");
        return this.store.tx(() => {
            const r = this.store.get("SELECT * FROM blackboard WHERE team_id=? AND key=?", teamId, key);
            if (!r)
                throw new BridgeError("BLACKBOARD_NOT_FOUND", "No such blackboard entry", false, undefined, 404);
            if (r.version !== expectedVersion)
                throw new BridgeError("BLACKBOARD_CONFLICT", `Current version is ${r.version}`, true, { key, current_version: r.version }, 409);
            const v = r.version + 1;
            this.store.run("UPDATE blackboard SET archived=1,version=?,updated_by=?,updated_at=? WHERE team_id=? AND key=?", v, actor, now(), teamId, key);
            this.store.run("INSERT INTO blackboard_history(team_id,key,version,category,title,value,updated_by,updated_at,archived) VALUES(?,?,?,?,?,?,?,?,1)", teamId, key, v, r.category, r.title, r.value, actor, now());
            this.emit(teamId, "blackboard.updated", { key, version: v, archived: true, updated_by: actor });
            return { ...this.blackboardView(this.store.get("SELECT * FROM blackboard WHERE team_id=? AND key=?", teamId, key)), unchanged: r.archived === 1 };
        });
    }
    async dshBlackboardGet(p, sessionId, input) {
        const a = this.authorizeDsh(p, sessionId);
        if (input.key) {
            if (input.history)
                return { key: input.key, versions: this.blackboardHistory(a.team_id, input.key, input.limit) };
            return this.blackboardRead(a.team_id, input.key, input.version);
        }
        // Omit large values for the index; an Agent reads full content only for the keys it needs.
        return this.blackboardList(a.team_id, { ...input, meta_only: true });
    }
    async dshBlackboardPut(p, sessionId, input) {
        const a = this.authorizeDsh(p, sessionId);
        const out = this.blackboardWrite(a.team_id, a.id, input);
        this.changed();
        return out;
    }
    listArtifacts(p, filter = {}) {
        const teamId = this.requireCodex(p);
        const at = Number(filter.cursor ?? filter.since_id ?? 0);
        if (!Number.isSafeInteger(at) || at < 0)
            throw new BridgeError("INVALID_CURSOR", "Artifact cursor is invalid");
        const limit = clampInt(filter.limit, 40, 1, 100);
        let where = "team_id=? AND rowid>?";
        const args = [teamId, at];
        for (const k of ["task_id", "agent_id", "kind"]) {
            const v = filter[k];
            if (v) {
                where += ` AND ${k}=?`;
                args.push(v);
            }
        }
        const rows = this.store.all(`SELECT rowid,* FROM artifacts WHERE ${where} ORDER BY rowid LIMIT ?`, ...args, limit + 1);
        const page = rows.slice(0, limit);
        return { items: page.map((r) => ({ id: r.id, team_id: r.team_id, task_id: r.task_id, agent_id: r.agent_id, kind: r.kind, title: r.title, path: r.path, media_type: r.media_type, sha256: r.sha256, bytes: r.bytes, content: r.content !== null ? jsonText(r.content, 32_000) : null, created_at: r.created_at })), next_cursor: rows.length > limit ? String(rows[limit - 1].rowid) : null };
    }
    async shareArtifact(p, teamId, actor, input) {
        if (!nonEmpty(input.title))
            throw new BridgeError("INVALID_ARTIFACT", "title is required");
        const kind = input.kind ?? (input.path ? "file" : "document");
        if (!["file", "document", "image", "interface", "test", "change_summary", "research", "other"].includes(kind))
            throw new BridgeError("INVALID_ARTIFACT_TYPE", "Unsupported artifact kind");
        const content = typeof input.content === "string" ? input.content : (input.content === undefined || input.content === null ? null : JSON.stringify(input.content));
        const id = `artifact-${randomUUID()}`;
        const sha = input.sha256 ? String(input.sha256) : digest(content ?? String(input.path ?? id));
        const taskId = input.task_id ?? null;
        if (taskId)
            this.ownedTask(teamId, taskId);
        this.store.run(`INSERT INTO artifacts(id,team_id,task_id,agent_id,kind,title,path,content,media_type,sha256,bytes,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, teamId, taskId, actor, kind, String(input.title).slice(0, 300), input.path ?? null, content, input.media_type ?? null, sha, Buffer.byteLength(content ?? ""), now());
        if (taskId)
            this.store.run("UPDATE tasks SET artifact_count=artifact_count+1 WHERE id=?", taskId);
        this.emit(teamId, "artifact.shared", { artifact_id: id, task_id: taskId, kind, title: input.title, path: input.path ?? null }, { taskId: taskId ?? undefined, agentId: actor === "codex" ? undefined : actor });
        this.changed();
        return { id, team_id: teamId, task_id: taskId, agent_id: actor, kind, title: input.title, path: input.path ?? null, sha256: sha, bytes: Buffer.byteLength(content ?? "") };
    }
    async dshShare(p, sessionId, input) {
        const a = this.authorizeDsh(p, sessionId);
        return this.shareArtifact(p, a.team_id, a.id, { ...input, task_id: input.task_id ?? a.current_task_id });
    }
    async observationBatch(p, batch) {
        let n = 0;
        for (const o of batch.slice(0, 500)) {
            if (!validId(o.teamId) || !validId(o.agentId) || !validId(o.kind))
                continue;
            await this.onObservation(p, o);
            n++;
        }
        return { accepted: n };
    }
    findTurnEnd(t) {
        if (t.native_turn === null || t.native_baseline_seq === null)
            return null;
        return this.store.get(`SELECT payload,timestamp FROM observations WHERE task_id=? AND agent_id=? AND kind='turn.end'
      AND native_seq>? AND json_extract(payload,'$.turn')=? AND json_extract(payload,'$.bridge_attempt')=? ORDER BY native_seq DESC LIMIT 1`, t.id, t.agent_id, t.native_baseline_seq, t.native_turn, t.attempt);
    }
    updateNativeUsage(taskId, attempt) {
        const counters = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
        const sum = {};
        let latest;
        for (const row of this.store.all("SELECT payload FROM observations WHERE task_id=? AND kind='usage' AND json_extract(payload,'$.bridge_attempt')=? ORDER BY native_seq", taskId, attempt)) {
            const data = parseJson(row.payload, {});
            if (!data.usage)
                continue;
            latest = data;
            for (const k of counters)
                if (Number.isSafeInteger(data.usage[k]) && data.usage[k] >= 0)
                    sum[k] = (sum[k] ?? 0) + data.usage[k];
        }
        if (latest)
            this.store.run("UPDATE tasks SET usage=? WHERE id=? AND attempt=?", JSON.stringify({ usage: sum, model: latest.model, provider: latest.provider }), taskId, attempt);
    }
    finalizeStop(t) {
        const timeout = t.cancel_kind === "timed_out";
        this.finishTask(t, timeout ? "timed_out" : "cancelled", timeout ? "timeout" : "cancelled", { code: timeout ? "TASK_TIMEOUT" : "TASK_CANCELLED", message: timeout ? "Native execution stopped after its time limit" : "Native execution cancelled" });
    }
    settleObservedTurn(t, at) {
        const end = this.findTurnEnd(t);
        if (!end)
            return false;
        if (t.cancel_requested) {
            this.finalizeStop(t);
            return true;
        }
        const reason = parseJson(end.payload, {}).reason;
        const kind = typeof reason === "string" ? reason : reason?.kind;
        if (kind !== "completed") {
            const interrupted = ["aborted", "interrupted", "forked"].includes(kind);
            const code = kind === "error" ? "MODEL_OR_STEP_ERROR" : `NATIVE_TURN_${String(kind ?? "UNKNOWN").toUpperCase().replace(/-/g, "_")}`;
            this.finishTask(t, interrupted ? "interrupted" : "failed", "native_turn_" + (kind ?? "unknown"), { code, message: reason?.detail?.message ?? `DSH ended the turn with ${kind ?? "unknown"}`, retryable: true });
            return true;
        }
        const pending = parseJson(t.pending_report, null);
        if (pending?.native_turn === t.native_turn && pending.attempt === t.attempt) {
            const failed = pending.type === "failed";
            if (this.store.tx(() => this.commitFinish(t, failed ? "failed" : "completed", failed ? "agent_reported_failure" : "completed_report", failed ? { code: "AGENT_REPORTED_FAILURE", message: pending.report.summary } : undefined, pending.report)))
                this.changed();
            return true;
        }
        if (t.status === "waiting_codex") {
            if (t.phase !== "awaiting_codex_reply") {
                this.store.run("UPDATE tasks SET phase='awaiting_codex_reply' WHERE id=?", t.id);
                this.store.run("UPDATE agents SET status='idle' WHERE id=? AND archived=0", t.agent_id);
            }
            return false;
        }
        const deadline = t.report_deadline_at ?? end.timestamp + 5000;
        if (at >= deadline) {
            this.finishTask(t, "failed", "missing_completion_report", { code: "REPORT_REQUIRED", message: "Native turn ended without a matching completion report", retryable: true });
            return true;
        }
        if (!t.report_deadline_at)
            this.store.run("UPDATE tasks SET report_deadline_at=?,phase='awaiting_result_report' WHERE id=?", deadline, t.id);
        return false;
    }
    /** Native session reconciliation result from the authenticated DSH plugin. */
    async dshReconcile(p, input) {
        if (p.kind !== "dsh")
            throw new BridgeError("UNAUTHORIZED", "Installation required");
        const liveSessions = new Set((input.sessions ?? []).map(String));
        for (const a of this.store.all("SELECT * FROM agents WHERE archived=0 AND session_id IS NOT NULL")) {
            if (!liveSessions.has(a.session_id))
                this.store.run("UPDATE agents SET status='disconnected' WHERE id=? AND status<>'running'", a.id);
            else
                this.store.run("UPDATE agents SET status='idle' WHERE id=? AND status='disconnected'", a.id);
        }
        for (const report of input.agents ?? []) {
            const a = this.agent(report.agent_id);
            if (!a || a.archived || a.session_id !== report.session_id)
                continue;
            for (const event of Array.isArray(report.turnEvents) ? report.turnEvents : []) {
                if (event?.type === "turn/end")
                    await this.onObservation(p, { teamId: a.team_id, agentId: a.id, sessionId: a.session_id, kind: "turn.end", data: event.data, seq: event.seq });
            }
            if (report.model && report.model !== a.model_effective)
                this.store.run("UPDATE agents SET model_effective=? WHERE id=?", report.model, a.id);
        }
        this.pump("desktop");
        this.changed();
        return { accepted: true };
    }
    async wait(p, input) {
        const teamId = this.requireCodex(p);
        const mode = input.mode ?? "any";
        if (!["any", "all"].includes(mode))
            throw new BridgeError("INVALID_WAIT_MODE", "mode must be any or all");
        const timeoutMs = clampInt(input.timeout_ms, 30_000, 0, 240_000);
        // The client cursor is an opaque task+event pair. Events are never consumed by a wait.
        const initialCursor = input.cursor ?? `${input.after_id ?? "0"}:`;
        const m = /^(\d+):([^:]*)$/.exec(initialCursor);
        if (!m)
            throw new BridgeError("INVALID_CURSOR", "wait cursor must be returned by dsh_wait");
        let lastEventId = Number(m[1]);
        const taskCursors = new Map(m[2] ? String(m[2]).split(",").filter(Boolean).map((s) => s.split("=")).map(([k, v]) => [k, Number(v) || 0]) : []);
        // A task cursor is the task's last processed event id; absent tasks compare against 0.
        if (input.after_id && !input.cursor) {
            lastEventId = Number(input.after_id);
        }
        const ids = input.task_ids ?? [];
        for (const id of ids)
            this.ownedTask(teamId, id);
        const eventTypes = input.events ?? ["completed", "failed", "cancelled", "timed_out", "waiting_codex", "waiting_user", "needs_attention", "agent.needs_attention", "conflict"];
        const taskEventMap = { completed: "task.completed", failed: "task.failed", cancelled: "task.cancelled", timed_out: "task.failed", waiting_codex: "task.waiting_codex", waiting_user: "task.waiting_user", needs_attention: "task.needs_attention", conflict: "task.conflict", rework_requested: "task.rework_requested", accepted: "task.acceptance" };
        const wanted = new Set(eventTypes.flatMap((e) => taskEventMap[e] ? [taskEventMap[e]] : [e]));
        const deadline = now() + timeoutMs;
        return new Promise((resolve) => {
            let done = false;
            let timer;
            let dispose = () => { };
            const finish = (value) => {
                if (done)
                    return;
                done = true;
                if (timer)
                    clearTimeout(timer);
                dispose();
                resolve(value);
            };
            const check = () => {
                if (done)
                    return;
                const tasks = ids.map((id) => this.ownedTask(teamId, id));
                // Task cursors are event id watermarks scoped by task. Snapshot changes by comparing each task's latest matching event id with that task's last returned id.
                const allEvents = this.store.all("SELECT id,type,task_id,agent_id,payload,timestamp FROM events WHERE team_id=? AND id>? ORDER BY id", teamId, lastEventId);
                const relevant = allEvents.filter((e) => wanted.has(e.type) && (!ids.length || (e.task_id && ids.includes(e.task_id)) || !e.task_id));
                const reduced = [];
                for (const e of relevant) {
                    const tv = taskCursors.get(e.task_id ?? "") ?? 0;
                    // events have global monotonic ids. Keep one event per task/state change, not per progress token.
                    if (e.id > tv)
                        reduced.push({ ...e, payload: parseJson(e.payload, {}) });
                }
                const doneEvents = (t) => {
                    const last = this.store.get("SELECT id FROM events WHERE team_id=? AND task_id=? AND type IN ('task.completed','task.failed','task.cancelled','task.acceptance') ORDER BY id DESC LIMIT 1", teamId, t.id);
                    return !!last && last.id > (taskCursors.get(t.id) ?? 0);
                };
                const changedTasks = tasks.filter(doneEvents);
                const terminal = (t) => {
                    const s = this.effectiveTaskStatus(t);
                    return ["completed", "failed", "cancelled", "timed_out", "interrupted"].includes(s);
                };
                const allDone = tasks.length > 0 && tasks.every(terminal);
                const anyChanged = changedTasks.length > 0 || reduced.some((e) => !ids.length || (e.task_id && ids.includes(e.task_id)));
                if ((mode === "any" && anyChanged) || (mode === "all" && allDone) || (input.events === undefined && mode === "all" && allDone)) {
                    const nextTaskCur = new Map(taskCursors);
                    for (const e of reduced)
                        if (e.task_id)
                            nextTaskCur.set(e.task_id, Math.max(nextTaskCur.get(e.task_id) ?? 0, e.id));
                    for (const t of tasks)
                        nextTaskCur.set(t.id, Math.max(nextTaskCur.get(t.id) ?? 0, this.store.get("SELECT COALESCE(MAX(id),0) AS m FROM events WHERE team_id=? AND task_id=?", teamId, t.id)?.m ?? 0));
                    const nextLast = Math.max(lastEventId, ...allEvents.map((e) => e.id), 0);
                    const nextCursor = `${nextLast}:${[...nextTaskCur.entries()].filter(([k]) => ids.includes(k)).map(([k, v]) => `${k}=${v}`).join(",")}`;
                    finish({ done: true, timed_out: false, tasks: tasks.map((t) => this.taskView(t)), events: reduced.slice(0, 50), cursor: nextCursor, next_cursor: nextCursor });
                }
            };
            dispose = this.onChange(check);
            timer = setTimeout(() => {
                const tasks = ids.map((id) => this.ownedTask(teamId, id));
                const nextCursor = `${lastEventId}:${[...taskCursors.entries()].filter(([k]) => ids.includes(k)).map(([k, v]) => `${k}=${v}`).join(",")}`;
                finish({ done: tasks.length > 0 && tasks.every((t) => ["completed", "failed", "cancelled", "timed_out"].includes(this.effectiveTaskStatus(t))), timed_out: true, tasks: tasks.map((t) => this.taskView(t)), events: [], cursor: nextCursor, next_cursor: nextCursor });
            }, timeoutMs);
            if (timeoutMs === 0) {
                timer.unref();
            }
            check();
        });
    }
    listEvents(p, filter = {}) {
        const teamId = this.requireCodex(p);
        const limit = clampInt(filter.limit, 80, 1, 300);
        let rows;
        if (filter.recent) {
            let where = "team_id=?";
            const args = [teamId];
            if (filter.task_id) {
                where += " AND task_id=?";
                args.push(filter.task_id);
            }
            if (filter.agent_id) {
                where += " AND agent_id=?";
                args.push(filter.agent_id);
            }
            rows = this.store.all(`SELECT * FROM events WHERE ${where} ORDER BY id DESC LIMIT ?`, ...args, limit).reverse();
            return { items: rows.map((e) => ({ ...e, payload: parseJson(e.payload, {}) })), next_cursor: rows.length ? String(rows.at(-1).id) : (filter.cursor ?? "0"), has_more: rows.length === limit };
        }
        const at = Number(filter.after_id ?? filter.cursor ?? 0);
        if (!Number.isSafeInteger(at) || at < 0)
            throw new BridgeError("INVALID_CURSOR", "Event cursor is invalid");
        let where = "team_id=? AND id>?";
        const args = [teamId, at];
        if (filter.task_id) {
            where += " AND task_id=?";
            args.push(filter.task_id);
        }
        if (filter.agent_id) {
            where += " AND agent_id=?";
            args.push(filter.agent_id);
        }
        if (filter.types?.length) {
            where += ` AND type IN (${filter.types.map(() => "?").join(",")})`;
            args.push(...filter.types);
        }
        rows = this.store.all(`SELECT * FROM events WHERE ${where} ORDER BY id LIMIT ?`, ...args, limit + 1);
        const page = rows.slice(0, limit);
        return { items: page.map((e) => ({ ...e, payload: parseJson(e.payload, {}) })), next_cursor: rows.length > limit ? String(rows[limit - 1].id) : (page.length ? String(page.at(-1).id) : String(at)), has_more: rows.length > limit };
    }
    teamStatus(p) {
        const teamId = this.requireCodex(p);
        const team = this.teamView(this.requireTeam(teamId));
        const agents = this.listAgents(p);
        const tasks = this.listTasks(p, { limit: 200, compact: true }).items;
        return { ...team, agents, tasks, dependencies: tasks.filter((t) => t.depends_on.length).map((t) => ({ task_id: t.task_id, depends_on: t.depends_on })),
            counts: { agents: agents.length, tasks: tasks.length, active: tasks.filter((t) => ["starting", "running"].includes(t.status)).length,
                awaiting_acceptance: tasks.filter((t) => t.status === "completed" && !t.accepted).length,
                waiting_codex: tasks.filter((t) => t.status === "waiting_codex").length, failed: tasks.filter((t) => t.status === "failed").length },
            blackboard: this.blackboardList(teamId, { meta_only: true, limit: 100 }).items };
    }
    runtimeEvidence = new Map();
    async probeRecord(p, key, value) { this.runtimeEvidence.set(key, value); }
    getProbe(key) { return this.runtimeEvidence.get(key); }
}
//# sourceMappingURL=core.js.map