import { type DelegateInput, type DeliveryMode, type ResourceLimits, type TaskStatus } from "@codex-dsh-bridge/shared";
import { Store } from "./db.js";
export declare function pathKey(p: string): string;
export declare function validProjectDirectory(input: string, base?: string): string;
export declare function normalizeRelative(cwd: string, file: string): string;
export declare function stableJson(value: unknown): string;
export declare function digest(value: unknown): string;
export type AuthPrincipal = {
    kind: "codex";
    teamId: string;
    clientId: string;
    installationId: string;
} | {
    kind: "dsh";
    teamId?: string;
    agentId?: string;
    installationId: string;
} | {
    kind: "install";
    installationId: string;
};
type EmitFn = (teamId: string, type: string, data: Record<string, unknown>, opts?: {
    taskId?: string;
    agentId?: string;
    importance?: string;
}) => number;
/**
 * Domain owner for coordinator state. All methods take the authenticated principal, never a
 * model-supplied sender/team. A standalone DSH installation may only claim an already-created
 * agent through its dedicated authenticated attach operation, not through general tool calls.
 */
export declare class CoordinatorCore {
    readonly store: Store;
    readonly emit: EmitFn;
    private readonly validateModel;
    private readonly workspaceFor;
    private readonly ensureWorkspace;
    private watchers;
    constructor(store: Store, emit: EmitFn, validateModel: (provider: string, model: string, effort?: string) => Promise<void>, workspaceFor?: (path: string) => Promise<{
        id?: string;
    }>, ensureWorkspace?: (path: string) => Promise<{
        id?: string;
    }>);
    onChange(fn: () => void): () => boolean;
    changed(): void;
    ensureTeam(clientId: string, name?: string, limits?: Partial<ResourceLimits>): any;
    private teamView;
    private requireTeam;
    effectiveLimits(teamId: string): ResourceLimits;
    updateLimits(teamId: string, patch: Partial<ResourceLimits>): ResourceLimits;
    requireCodex(p: AuthPrincipal): string;
    /** The DSH plugin supplies session id in the route; core verifies the authorization every time. */
    authorizeDsh(p: AuthPrincipal, sessionId?: string, opts?: {
        reportOnly?: boolean;
        subagent?: boolean;
    }): any;
    agentView(a: any, forCodex?: boolean): any;
    private parseList;
    taskView(t: any, detail?: boolean): any;
    agent(id: string): any;
    ownedTask(teamId: string, taskId: string): any;
    ownedAgent(teamId: string, agentId: string): any;
    effectiveTaskStatus(t: any): string;
    listWorkspaces(_p: AuthPrincipal): Promise<any[]>;
    resolveWorkspace(p: AuthPrincipal, inputCwd: string): Promise<any>;
    listModels(_p: AuthPrincipal): Promise<any[]>;
    setTeamLimits(p: AuthPrincipal, limits: Partial<ResourceLimits>): Promise<ResourceLimits>;
    createAgent(p: AuthPrincipal, input: Partial<DelegateInput> & {
        name?: string;
        role?: string;
        lifetime?: "temporary" | "persistent";
    }): Promise<any>;
    insertAgent(teamId: string, v: {
        name: string;
        role: string;
        cwd: string;
        workspace_id: string | null;
        lifetime: "temporary" | "persistent";
        model?: string;
        provider?: string;
        reasoning_effort?: string;
        allow_subagents: boolean;
        collaboration: boolean;
    }): any;
    delegate(p: AuthPrincipal, input: DelegateInput): Promise<any>;
    /**
     * Resolve a workspace for a validated project directory. A cache miss triggers the DSH
     * workspace.ensure flow (bounded retries for capability-refresh lag) instead of failing
     * immediately; a directory that already has a workspace never triggers an ensure call.
     */
    private workspaceWithEnsure;
    private dependencyExists;
    private wouldCycle;
    resolveRoute(teamId: string, agentId?: string, provider?: string, model?: string, effort?: string): Promise<{
        provider: string;
        model: string;
        effort?: string;
    } | null>;
    listAgents(p: AuthPrincipal, includeArchived?: boolean): any[];
    getAgent(p: AuthPrincipal, agentId: string): any;
    closeAgent(p: AuthPrincipal, agentId: string, archiveOnly?: boolean): Promise<any>;
    listTasks(p: AuthPrincipal, filter?: {
        agent_id?: string;
        status?: string;
        cursor?: string;
        limit?: number;
        depends_on?: string;
        compact?: boolean;
    }): {
        items: any[];
        next_cursor: string | null;
    };
    status(p: AuthPrincipal, taskId: string): any;
    result(p: AuthPrincipal, taskId: string, wantDiff?: boolean, evidence?: boolean): Promise<any>;
    accept(p: AuthPrincipal, taskId: string, verdict: "accepted" | "rework", note?: string, followup?: Partial<DelegateInput>): Promise<any>;
    rework(p: AuthPrincipal, old: any, note: string, followup: Partial<DelegateInput>): Promise<any>;
    retry(p: AuthPrincipal, taskId: string, note?: string, context?: string): Promise<any>;
    cancel(p: AuthPrincipal, taskId: string, reason?: string): Promise<any>;
    private requestStop;
    private countQueuedDependencies;
    private drainDependencies;
    finishTask(t: any, status: TaskStatus, phase: string, error?: unknown): void;
    private commitFinish;
    private emitProgress;
    private hasActiveLeaseConflict;
    /** Called by the plugin pump and after state changes. It is intentionally idempotent. */
    pump(installationId?: string): void;
    private countQueuedDependenciesForAll;
    enqueueCommand(installationId: string, kind: string, payload: Record<string, unknown>): string;
    takeCommands(installationId: string, limit?: number): any[];
    /** Re-enqueue a dispatched command if the DSH plugin vanished before replying. */
    requeueExpired(installationId: string): void;
    reserveTaskDispatch(installationId: string, input: any): {
        dispatch: boolean;
        reason?: string;
    };
    completeCommand(installationId: string, commandId: string, ok: boolean, data?: unknown, error?: unknown, rawCommandId?: string): void;
    /** Attach a newly created native root. Only the host's authenticated installation can claim it. */
    attachDshAgent(p: AuthPrincipal, agentId: string, sessionId: string, actual?: {
        model_effective?: string;
        session_url?: string;
        workspace_id?: string;
    }): any;
    private nativeObservation;
    onObservation(p: AuthPrincipal, o: {
        teamId: string;
        agentId: string;
        sessionId: string;
        kind: string;
        data?: any;
        seq?: number;
        taskId?: string;
        attempt?: number;
        isSubagent?: boolean;
    }): Promise<void>;
    send(p: AuthPrincipal, input: {
        agent_id: string;
        message: string;
        mode?: DeliveryMode;
        reply_to?: string;
        idempotency_key?: string;
        kind?: string;
    }): Promise<any>;
    private effectiveTaskForControl;
    private validateMessageTarget;
    private routeMessage;
    private enforceRate;
    messageView(m: any): any;
    private wakeIfNeeded;
    private settleWakeReservation;
    retryWake(p: AuthPrincipal, input: any): any;
    recordRecoveryReport(installationId: string, rows: unknown, telemetry?: unknown): {
        accepted: number;
    };
    recoveryView(teamId: string): any[];
    recoveryDiagnosticView(): any;
    reply(p: AuthPrincipal, input: {
        message: string;
        mode?: DeliveryMode;
        reply_to?: string;
        idempotency_key?: string;
    }): Promise<any>;
    private ownedMessage;
    broadcast(p: AuthPrincipal, input: {
        message: string;
        mode?: DeliveryMode;
        idempotency_key?: string;
    }): Promise<any>;
    teamMessages(p: AuthPrincipal, filter?: {
        since_id?: string;
        cursor?: string;
        sender_id?: string;
        receiver_id?: string;
        mode?: string;
        limit?: number;
        full?: boolean;
    }): {
        items: any[];
        next_cursor: string | null;
    };
    markDelivery(p: AuthPrincipal, m: any, status: string, extra?: Record<string, unknown>): Promise<void>;
    dshImplicitWakeDone(p: AuthPrincipal, wakeAgentId: string, ids?: string[]): Promise<void>;
    /** DSH report is an explicit tool call bound to the native agent; no team/session argument is trusted. */
    codexReport(p: AuthPrincipal, sessionId: string, input: any, execution?: any): Promise<any>;
    dshMessage(p: AuthPrincipal, sessionId: string, input: {
        target?: string;
        message?: string;
        mode?: DeliveryMode;
        reply_to?: string;
        idempotency_key?: string;
        broadcast?: boolean;
        subagent?: boolean;
    }): Promise<any>;
    dshReply(p: AuthPrincipal, sessionId: string, input: {
        message_id: string;
        message: string;
        mode?: DeliveryMode;
        idempotency_key?: string;
    }): Promise<any>;
    dshAgents(p: AuthPrincipal, sessionId: string): any[];
    dshInbox(p: AuthPrincipal, sessionId: string, after?: number, full?: boolean): any;
    dshAck(p: AuthPrincipal, sessionId: string, messageId: string): any;
    dshStatus(p: AuthPrincipal, sessionId: string, input: any): any;
    private normalizeKey;
    blackboardWrite(teamId: string, actor: string, input: {
        key: string;
        category?: string;
        title?: string;
        value: string;
        expected_version?: number;
        idempotency_key?: string;
    }): any;
    private blackboardView;
    blackboardRead(teamId: string, key: string, version?: number): any;
    blackboardList(teamId: string, opts?: {
        cursor?: string;
        category?: string;
        include_archived?: boolean;
        limit?: number;
        meta_only?: boolean;
    }): {
        items: any[];
        next_cursor: string | null;
    };
    blackboardHistory(teamId: string, key: string, limit?: number): any[];
    blackboardArchive(teamId: string, actor: string, key: string, expectedVersion: number): any;
    dshBlackboardGet(p: AuthPrincipal, sessionId: string, input: {
        key?: string;
        version?: number;
        cursor?: string;
        category?: string;
        include_archived?: boolean;
        limit?: number;
        history?: boolean;
    }): Promise<any>;
    dshBlackboardPut(p: AuthPrincipal, sessionId: string, input: any): Promise<any>;
    listArtifacts(p: AuthPrincipal, filter?: {
        task_id?: string;
        agent_id?: string;
        kind?: string;
        cursor?: string;
        limit?: number;
        since_id?: string;
    }): {
        items: any[];
        next_cursor: string | null;
    };
    shareArtifact(p: AuthPrincipal, teamId: string, actor: string, input: any): Promise<any>;
    dshShare(p: AuthPrincipal, sessionId: string, input: any): Promise<any>;
    observationBatch(p: AuthPrincipal, batch: any[]): Promise<{
        accepted: number;
    }>;
    private findTurnEnd;
    private updateNativeUsage;
    private finalizeStop;
    private settleObservedTurn;
    /** Native session reconciliation result from the authenticated DSH plugin. */
    dshReconcile(p: AuthPrincipal, input: {
        agents?: any[];
        sessions?: string[];
    }): Promise<any>;
    wait(p: AuthPrincipal, input: {
        task_ids?: string[];
        events?: string[];
        mode?: "any" | "all";
        include_all?: boolean;
        cursor?: string;
        timeout_ms?: number;
        after_id?: string;
    }): Promise<any>;
    listEvents(p: AuthPrincipal, filter?: {
        cursor?: string;
        after_id?: string;
        task_id?: string;
        agent_id?: string;
        types?: string[];
        limit?: number;
        recent?: boolean;
    }): any;
    teamStatus(p: AuthPrincipal): any;
    private runtimeEvidence;
    probeRecord(p: AuthPrincipal, key: string, value: unknown): Promise<void>;
    getProbe(key: string): any;
}
export {};
