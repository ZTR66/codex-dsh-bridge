#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultDataDir } from "./server.js";
const dataDir = defaultDataDir();
const ep = join(dataDir, "endpoint.json");
let out: any = { ok: false, dataDir, checks: [] as any[] };
const add = (name: string, ok: boolean, detail?: unknown) => out.checks.push({ name, ok, detail });
try {
  const e = JSON.parse(readFileSync(ep, "utf8"));
  const h: any = await (await fetch(e.url + "/v1/health")).json();
  add("coordinator", h.ok === true, { pid: h.data?.pid, url: e.url });
  const c = await (await fetch(e.url + "/v1/codex/capabilities")).json();
  add("dshConnected", !!c.data?.dsh_connected, c.data?.dsh ?? null);
} catch (e: any) { add("coordinator", false, e.message); }
try {
  const codex = process.env.CODEX_HOME || join(homedir(), ".codex");
  const p = join(codex, "config.toml");
  const has = existsSync(p) && /\[mcp_servers\.codex_dsh_bridge\]/.test(readFileSync(p, "utf8"));
  add("codexMcpRegistered", has, p);
  add("codexSkillPresent", existsSync(join(codex, "skills", "dsh-orchestrator", "SKILL.md")));
} catch (e: any) { add("codexConfig", false, e.message); }
out.ok = out.checks.every((c: any) => c.ok);
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.ok ? 0 : 1;
