#!/usr/bin/env node
import { BridgeServer, defaultDataDir } from "./server.js";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
async function main() {
    const dataDir = process.argv.includes("--data-dir") ? process.argv[process.argv.indexOf("--data-dir") + 1] : defaultDataDir();
    const ep = join(dataDir, "endpoint.json");
    if (existsSync(ep)) {
        // Only the owner running this exact CLI for this exact data directory
        // may suppress a start. A stale endpoint can have a reused unrelated PID.
        const lock = join(dataDir, ".bridge-start.lock");
        let fd;
        try {
            fd = openSync(lock, "wx", 0o600);
        }
        catch (e) {
            if (e.code === "EEXIST")
                throw new Error("Another bridge startup or shutdown is in progress; retry after it completes");
            throw e;
        }
        try {
            const e = JSON.parse(readFileSync(ep, "utf8"));
            if (!Number.isSafeInteger(e.pid) || e.pid <= 0 || typeof e.url !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(e.url))
                throw new Error("Invalid local endpoint metadata");
            const runtimeModule = "../../../scripts/runtime.mjs";
            const { probe, ownedProcess } = await import(runtimeModule);
            const owner = ownedProcess(dataDir, e);
            const h = owner.state === "owned" ? await probe(e) : undefined;
            if (owner.state === "owned" && h?.status === 200 && h.json?.data?.pid === e.pid) {
                console.log(`Coordinator already running at ${e.url} (pid ${e.pid})`);
                return;
            }
            if (owner.state === "foreign")
                throw new Error("Endpoint PID is not this coordinator; it was not signalled or removed");
        }
        finally {
            closeSync(fd);
            try {
                unlinkSync(lock);
            }
            catch { }
        }
    }
    async function start() {
        const s = new BridgeServer({ dataDir });
        const preferredPort = Number(process.env.CODEX_DSH_BRIDGE_PORT || 17891);
        const port = await s.listen(Number.isFinite(preferredPort) ? preferredPort : 17891);
        // BridgeServer wrote the actual bound port atomically before listen resolved.
        console.log(`codex-dsh-bridge coordinator http://127.0.0.1:${port} pid=${process.pid}`);
        for (const sig of ["SIGINT", "SIGTERM"])
            process.once(sig, async () => { await s.close(); process.exit(0); });
        const tick = setInterval(() => { try {
            s.core.pump();
        }
        catch (e) {
            console.error("[bridge pump]", e);
        } }, 1500);
        tick.unref();
        process.on("uncaughtException", (e) => console.error("[bridge uncaught]", e));
        process.on("unhandledRejection", (e) => console.error("[bridge rejection]", e));
    }
    await start();
}
main().catch((e) => { console.error(e); process.exit(1); });
//# sourceMappingURL=cli.js.map