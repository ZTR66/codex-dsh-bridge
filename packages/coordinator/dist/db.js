import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
/** One SQLite connection guarded by the single Node event loop. Multi-step mutations use tx(). */
export class Store {
    path;
    db;
    statements = new Map();
    constructor(path) {
        this.path = path;
        if (path !== ":memory:")
            mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=8000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS installations (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, pid INTEGER, hostname TEXT, version TEXT,
        capabilities TEXT NOT NULL DEFAULT '{}', called_at INTEGER, heartbeat_at INTEGER,
        started_at INTEGER NOT NULL, stopped_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY, codex_client_id TEXT NOT NULL, name TEXT, workspace_root TEXT,
        limits TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), name TEXT NOT NULL, role TEXT NOT NULL,
        cwd TEXT, workspace_id TEXT, session_id TEXT, lifecycle TEXT NOT NULL DEFAULT 'temporary',
        provider TEXT, model TEXT, reasoning_effort TEXT, allow_subagents INTEGER NOT NULL DEFAULT 1,
        collaboration INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, session_url TEXT,
        instance_id TEXT, runtime_generation INTEGER NOT NULL DEFAULT 0,
        task_budget_used INTEGER NOT NULL DEFAULT 0, agent_time_used_ms INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'idle',
        current_task_id TEXT, model_effective TEXT, auto_wakes_total INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS agents_team ON agents(team_id, archived);
      CREATE UNIQUE INDEX IF NOT EXISTS agents_team_name ON agents(team_id, name) WHERE archived=0;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), agent_id TEXT NOT NULL REFERENCES agents(id),
        seq INTEGER NOT NULL, task TEXT NOT NULL, context TEXT, files TEXT NOT NULL DEFAULT '[]', write_scope TEXT NOT NULL DEFAULT '[]',
        constraints TEXT NOT NULL DEFAULT '[]', acceptance_criteria TEXT NOT NULL DEFAULT '[]', priority REAL NOT NULL DEFAULT 0,
        depends_on TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, phase TEXT, timeout_ms INTEGER NOT NULL,
        idempotency_key TEXT, create_new INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, started_at INTEGER,
        finished_at INTEGER, report_deadline_at INTEGER, report TEXT, result TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 1,
        native_turn INTEGER, native_baseline_seq INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0,
        wake_deadline_at INTEGER, accepted_at INTEGER, accepted_by TEXT, usage TEXT, artifact_count INTEGER NOT NULL DEFAULT 0,
        agent_time_used_ms INTEGER NOT NULL DEFAULT 0, instance_id TEXT, UNIQUE(team_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS tasks_team_status ON tasks(team_id, status);
      CREATE INDEX IF NOT EXISTS tasks_agent ON tasks(agent_id, status, priority);
      CREATE TABLE IF NOT EXISTS dependencies (
        task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL, PRIMARY KEY(task_id, depends_on)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), sender_kind TEXT NOT NULL, sender_id TEXT NOT NULL,
        sender_session_id TEXT, task_id TEXT, receiver_id TEXT NOT NULL, reply_to TEXT, message_type TEXT NOT NULL,
        mode TEXT NOT NULL, content TEXT NOT NULL, timestamp INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
        dedup_key TEXT, meta TEXT NOT NULL DEFAULT '{}', UNIQUE(team_id, dedup_key)
      );
      CREATE INDEX IF NOT EXISTS messages_team_time ON messages(team_id, timestamp);
      CREATE TABLE IF NOT EXISTS deliveries (
        message_id TEXT NOT NULL REFERENCES messages(id), receiver_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'saved',
        attempts INTEGER NOT NULL DEFAULT 0, native_id TEXT, last_error TEXT, updated_at INTEGER NOT NULL,
        read_at INTEGER, processed_at INTEGER, PRIMARY KEY(message_id, receiver_id)
      );
      CREATE INDEX IF NOT EXISTS deliveries_receiver ON deliveries(receiver_id, status);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, team_id TEXT NOT NULL, type TEXT NOT NULL, entity_id TEXT,
        task_id TEXT, agent_id TEXT, payload TEXT NOT NULL DEFAULT '{}', timestamp INTEGER NOT NULL, importance TEXT NOT NULL DEFAULT 'normal'
      );
      CREATE INDEX IF NOT EXISTS events_team_id ON events(team_id, id);
      CREATE INDEX IF NOT EXISTS events_task ON events(team_id, task_id, id);
      CREATE TABLE IF NOT EXISTS blackboard (
        team_id TEXT NOT NULL REFERENCES teams(id), key TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
        value TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(team_id, key)
      );
      CREATE TABLE IF NOT EXISTS blackboard_history (
        team_id TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
        value TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(team_id, key, version)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, task_id TEXT, agent_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        path TEXT, content TEXT, media_type TEXT, sha256 TEXT, bytes INTEGER, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_team ON artifacts(team_id, created_at);
      CREATE TABLE IF NOT EXISTS leases (
        task_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL, path TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY(task_id, path)
      );
      CREATE INDEX IF NOT EXISTS leases_team_path ON leases(team_id, path);
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY, installation_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', result TEXT, error TEXT, created_at INTEGER NOT NULL,
        sent_at INTEGER, completed_at INTEGER, lease_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS commands_pending ON commands(installation_id, state, created_at);
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, installation_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT,
        session_id TEXT, task_id TEXT, native_seq INTEGER, kind TEXT NOT NULL, payload TEXT NOT NULL, timestamp INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS observations_unique ON observations(installation_id, session_id, native_seq, kind) WHERE native_seq IS NOT NULL;
      CREATE TABLE IF NOT EXISTS task_dispatches (
        task_id TEXT NOT NULL REFERENCES tasks(id), attempt INTEGER NOT NULL,
        command_id TEXT NOT NULL UNIQUE REFERENCES commands(id), session_id TEXT NOT NULL,
        native_id TEXT NOT NULL UNIQUE, baseline_seq INTEGER NOT NULL, reserved_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, attempt)
      );
      CREATE TABLE IF NOT EXISTS recovery_status (
        installation_id TEXT NOT NULL, agent_id TEXT NOT NULL, seen_at INTEGER NOT NULL,
        state TEXT NOT NULL, code TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, native_started INTEGER NOT NULL DEFAULT 0, native_settled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (installation_id, agent_id)
      );
      CREATE TABLE IF NOT EXISTS host_diagnostics (
        installation_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, telemetry TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_bindings (
        client_key TEXT PRIMARY KEY, team_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, label TEXT
      );
    `);
        this.migrate();
    }
    /** Additive, idempotent migrations for databases created by earlier bridge builds. */
    migrate() {
        const addColumn = (table, column, definition) => {
            const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
            if (cols.length > 0 && !cols.some((c) => c.name === column)) {
                this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            }
        };
        addColumn("agents", "agent_time_used_ms", "INTEGER NOT NULL DEFAULT 0");
        addColumn("agents", "instance_id", "TEXT");
        addColumn("agents", "wake_message_id", "TEXT");
        addColumn("tasks", "report", "TEXT");
        addColumn("tasks", "result", "TEXT");
        addColumn("tasks", "error", "TEXT");
        addColumn("tasks", "native_turn", "INTEGER");
        addColumn("tasks", "native_baseline_seq", "INTEGER");
        addColumn("tasks", "cancel_requested", "INTEGER NOT NULL DEFAULT 0");
        addColumn("tasks", "wake_deadline_at", "INTEGER");
        addColumn("tasks", "accepted_at", "INTEGER");
        addColumn("tasks", "accepted_by", "TEXT");
        addColumn("tasks", "usage", "TEXT");
        addColumn("tasks", "artifact_count", "INTEGER NOT NULL DEFAULT 0");
        addColumn("tasks", "agent_time_used_ms", "INTEGER NOT NULL DEFAULT 0");
        addColumn("tasks", "instance_id", "TEXT");
        addColumn("tasks", "pending_report", "TEXT");
        addColumn("tasks", "cancel_kind", "TEXT");
    }
    q(sql) {
        let st = this.statements.get(sql);
        if (!st) {
            st = this.db.prepare(sql);
            this.statements.set(sql, st);
        }
        return st;
    }
    run(sql, ...params) {
        return this.q(sql).run(...params);
    }
    get(sql, ...params) {
        return this.q(sql).get(...params);
    }
    all(sql, ...params) {
        return this.q(sql).all(...params);
    }
    tx(fn) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const r = fn();
            this.db.exec("COMMIT");
            return r;
        }
        catch (e) {
            this.db.exec("ROLLBACK");
            throw e;
        }
    }
    close() { this.statements.clear(); this.db.close(); }
}
export function parseJson(text, fallback = null) {
    if (typeof text !== "string")
        return text ?? fallback;
    try {
        return JSON.parse(text);
    }
    catch {
        return fallback;
    }
}
//# sourceMappingURL=db.js.map