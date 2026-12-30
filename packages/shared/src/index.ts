/** Versioned local wire protocol shared by the coordinator, MCP adapter and DSH plugin. */
export const PROTOCOL_VERSION = 1;
export const BRIDGE_DIR_NAME = "codex-dsh-bridge";

export type AgentLifecycle = "temporary" | "persistent";
export type DeliveryMode = "silent" | "notify" | "wake" | "request";
export type TaskStatus =
  | "queued" | "starting" | "running" | "waiting_dependency" | "waiting_agent"
  | "waiting_codex" | "waiting_user" | "paused" | "completed" | "failed"
  | "cancelled" | "interrupted" | "disconnected" | "timed_out";

export const DELIVERY_MODES: readonly DeliveryMode[] = ["silent", "notify", "wake", "request"];
export const TERMINAL_TASK_STATES: readonly TaskStatus[] = ["completed", "failed", "cancelled", "timed_out"];

export interface ErrorEnvelope {
  code: string;
  message: string;
  retryable?: boolean;
  details?: unknown;
}
export interface ToolEnvelope<T = unknown> {
  ok: boolean;
  data: T | null;
  error: ErrorEnvelope | null;
  next_cursor?: string | null;
}

export function ok<T>(data: T, next_cursor?: string | null): ToolEnvelope<T> {
  return next_cursor === undefined ? { ok: true, data, error: null } : { ok: true, data, error: null, next_cursor };
}
export function fail(code: string, message: string, retryable = false, details?: unknown): ToolEnvelope<never> {
  return { ok: false, data: null, error: { code, message, retryable, ...(details === undefined ? {} : { details }) } };
}

export class BridgeError extends Error {
  constructor(public readonly code: string, message: string, public readonly retryable = false,
    public readonly details?: unknown, public readonly httpStatus = 400) {
    super(message);
    this.name = "BridgeError";
  }
}

export { assertPrivateLocalPaths, bridgeProof, CODEX_BINDING_KEY_FILE, DSH_HOST_KEY_FILE, isRandomKey, readLocalKey, secureStringEqual } from "./credentials.js";

export interface DshCommand {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  created_at: number;
}
export interface DshReply {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: ErrorEnvelope;
}

export interface ResourceLimits {
  max_concurrent_tasks: number;
  max_subagents: number;
  max_task_ms: number;
  max_agent_ms: number;
  max_wakes: number;
  max_wakes_per_hour: number;
  max_messages_per_hour: number;
  max_tokens?: number;
}
export const DEFAULT_LIMITS: ResourceLimits = {
  max_concurrent_tasks: 4,
  max_subagents: 8,
  max_task_ms: 30 * 60_000,
  max_agent_ms: 60 * 60_000,
  max_wakes: 6,
  max_wakes_per_hour: 12,
  max_messages_per_hour: 120
};

export const DEFAULT_REASONING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Check a workspace declaration without consulting the network or filesystem. */
export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(value);
}
export function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
}
export function now(): number { return Date.now(); }
export function jsonText(value: unknown, cap = 8_000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > cap ? text.slice(0, cap) + `\n…[truncated ${text.length - cap} chars]` : text;
}

// Public discovery models. Downstream consumers can narrow to concrete DSH types.
export interface ModelChoice {
  provider: string;
  model: string;
  reasoning_effort?: string;
}

export interface DelegateInput {
  task: string;
  name?: string;
  role?: string;
  cwd?: string;
  agent_id?: string;
  model?: string;
  provider?: string;
  reasoning_effort?: string;
  context?: string;
  files?: string[];
  write_scope?: string[];
  constraints?: string[];
  acceptance_criteria?: string[];
  priority?: number;
  depends_on?: string[];
  timeout_ms?: number;
  allow_subagents?: boolean;
  collaboration?: boolean;
  idempotency_key?: string;
  lifetime?: AgentLifecycle;
  create_new?: boolean;
  dry_run?: boolean;
}

export function validateDelegate(input: DelegateInput): void {
  if (!nonEmpty(input.task) || input.task.length > 100_000) throw new BridgeError("INVALID_TASK", "task must be 1..100000 characters");
  if (input.cwd !== undefined && !nonEmpty(input.cwd)) throw new BridgeError("INVALID_CWD", "cwd must not be empty");
  if (input.name !== undefined && (!nonEmpty(input.name) || input.name.length > 80)) throw new BridgeError("INVALID_NAME", "name must be 1..80 characters");
  if (input.role !== undefined && input.role.length > 4000) throw new BridgeError("INVALID_ROLE", "role is too long");
  if (input.priority !== undefined && !Number.isFinite(input.priority)) throw new BridgeError("INVALID_PRIORITY", "priority must be finite");
  if (input.timeout_ms !== undefined && (!Number.isFinite(input.timeout_ms) || input.timeout_ms <= 0)) throw new BridgeError("INVALID_TIMEOUT", "timeout_ms must be positive");
  if (input.lifetime !== undefined && !["temporary", "persistent"].includes(input.lifetime)) throw new BridgeError("INVALID_LIFETIME", "lifetime must be temporary or persistent");
  if (input.agent_id && input.create_new) throw new BridgeError("CONFLICTING_INPUT", "agent_id and create_new are mutually exclusive");
  if (input.create_new && input.lifetime === "temporary") throw new BridgeError("CONFLICTING_INPUT", "create_new and temporary are mutually exclusive");
  for (const field of ["files", "write_scope", "constraints", "acceptance_criteria", "depends_on"] as const) {
    const value = input[field];
    if (value !== undefined && (!Array.isArray(value) || value.some((v) => !nonEmpty(v)))) throw new BridgeError("INVALID_LIST", `${field} must be a string array with non-empty entries`);
  }
  if (input.idempotency_key !== undefined && (!nonEmpty(input.idempotency_key) || input.idempotency_key.length > 180)) throw new BridgeError("INVALID_IDEMPOTENCY_KEY", "idempotency_key must be 1..180 characters");
}

/** Symmetric file-scope overlap. Scope patterns use forward slashes; '*' is one segment, '**' any depth. */
export function globToRegex(pattern: string, caseInsensitive = process.platform === "win32"): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  let source = "^";
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i]!;
    if (c === "*") {
      if (normalized[i + 1] === "*") {
        i++;
        if (normalized[i + 1] === "/") i++;
        source += ".*";
      } else source += "[^/]*";
    } else source += c.replace(/[\\^$+?.()|{}[\]]/g, "\\$&");
  }
  return new RegExp(source + "$", caseInsensitive ? "i" : "");
}
export function normalizeScope(pattern: string): string {
  let p = pattern.replace(/\\/g, "/").trim();
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/+/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.split("/").some((s) => s === "..")) {
    throw new BridgeError("INVALID_SCOPE", `write_scope must be a workspace-relative path or glob: ${pattern}`);
  }
  return p;
}
export function scopesMayOverlap(a: string[], b: string[]): boolean {
  for (const rawA of a) for (const rawB of b) {
    const x = normalizeScope(rawA), y = normalizeScope(rawB);
    const xr = globToRegex(x), yr = globToRegex(y);
    const samplesX = [x.replace(/\*\*/g, "probe/nested").replace(/\*/g, "probe"), `${x.replace(/\/\*\*$/, "")}/probe`];
    const samplesY = [y.replace(/\*\*/g, "probe/nested").replace(/\*/g, "probe"), `${y.replace(/\/\*\*$/, "")}/probe`];
    if (samplesX.some((s) => yr.test(s)) || samplesY.some((s) => xr.test(s))) return true;
  }
  return false;
}
