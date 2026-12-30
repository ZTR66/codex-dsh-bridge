/** Versioned local wire protocol shared by the coordinator, MCP adapter and DSH plugin. */
export declare const PROTOCOL_VERSION = 1;
export declare const BRIDGE_DIR_NAME = "codex-dsh-bridge";
export type AgentLifecycle = "temporary" | "persistent";
export type DeliveryMode = "silent" | "notify" | "wake" | "request";
export type TaskStatus = "queued" | "starting" | "running" | "waiting_dependency" | "waiting_agent" | "waiting_codex" | "waiting_user" | "paused" | "completed" | "failed" | "cancelled" | "interrupted" | "disconnected" | "timed_out";
export declare const DELIVERY_MODES: readonly DeliveryMode[];
export declare const TERMINAL_TASK_STATES: readonly TaskStatus[];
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
export declare function ok<T>(data: T, next_cursor?: string | null): ToolEnvelope<T>;
export declare function fail(code: string, message: string, retryable?: boolean, details?: unknown): ToolEnvelope<never>;
export declare class BridgeError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    readonly details?: unknown | undefined;
    readonly httpStatus: number;
    constructor(code: string, message: string, retryable?: boolean, details?: unknown | undefined, httpStatus?: number);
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
export declare const DEFAULT_LIMITS: ResourceLimits;
export declare const DEFAULT_REASONING: string[];
/** Check a workspace declaration without consulting the network or filesystem. */
export declare function validId(value: unknown): value is string;
export declare function nonEmpty(value: unknown): value is string;
export declare function clampInt(value: unknown, fallback: number, min: number, max: number): number;
export declare function now(): number;
export declare function jsonText(value: unknown, cap?: number): string;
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
export declare function validateDelegate(input: DelegateInput): void;
/** Symmetric file-scope overlap. Scope patterns use forward slashes; '*' is one segment, '**' any depth. */
export declare function globToRegex(pattern: string, caseInsensitive?: boolean): RegExp;
export declare function normalizeScope(pattern: string): string;
export declare function scopesMayOverlap(a: string[], b: string[]): boolean;
