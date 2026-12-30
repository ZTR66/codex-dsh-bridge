import http from "node:http";
import { secureStringEqual } from "@codex-dsh-bridge/shared";
import { Store } from "./db.js";
import { CoordinatorCore } from "./core.js";
export interface ServerOptions {
    dataDir?: string;
    port?: number;
    host?: string;
    /** Used only by an isolated test coordinator; never expose this over HTTP. */
    testMode?: boolean;
}
export declare function defaultDataDir(): string;
export declare function hashToken(token: string): string;
export declare const safeStringEqual: typeof secureStringEqual;
export declare class BridgeServer {
    readonly store: Store;
    readonly core: CoordinatorCore;
    readonly server: http.Server;
    readonly port: number;
    readonly dataDir: string;
    private routes;
    private closePromise?;
    private readonly bindingKey;
    private readonly hostKey;
    private lastHostContact;
    private readonly challenges;
    private readonly codexBearers;
    constructor(opts?: ServerOptions);
    private emit;
    listen(port?: number): Promise<number>;
    private persistEndpoint;
    private dashboardOverview;
    private registerRoutes;
    private capabilities;
    private get origin();
    private challengeCodex;
    private registerCodex;
    private registerDsh;
    private reportDshCapabilities;
    private dshTool;
    private claimDsh;
    private resolveDsh;
    private dshState;
    private reconcile;
    private useAgent;
    private createWorkspace;
    /** Enqueue a workspace.ensure command for the DSH host and poll until it reports a result. */
    private ensureWorkspace;
    private delegateBatch;
    private dshWait;
    private auth;
    private handle;
    private sendError;
    close(): Promise<void>;
}
