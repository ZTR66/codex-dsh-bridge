import { DatabaseSync } from "node:sqlite";
/** One SQLite connection guarded by the single Node event loop. Multi-step mutations use tx(). */
export declare class Store {
    readonly path: string;
    readonly db: DatabaseSync;
    private statements;
    constructor(path: string);
    /** Additive, idempotent migrations for databases created by earlier bridge builds. */
    private migrate;
    q(sql: string): import("node:sqlite").StatementSync;
    run(sql: string, ...params: any[]): ReturnType<ReturnType<DatabaseSync["prepare"]>["run"]>;
    get<T = any>(sql: string, ...params: any[]): T | undefined;
    all<T = any>(sql: string, ...params: any[]): T[];
    tx<T>(fn: () => T): T;
    close(): void;
}
export declare function parseJson(text: unknown, fallback?: unknown): any;
