import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, linkSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BridgeServer, hashToken } from '../packages/coordinator/dist/server.js';
import { bridgeProof } from '../packages/shared/dist/index.js';

const fresh = () => randomBytes(32).toString('base64url');
const entry = fileURLToPath(new URL('../packages/mcp-server/dist/index.js', import.meta.url));

function restrictFixtureDirectory(dir) {
  if (process.platform !== 'win32') { chmodSync(dir, 0o700); return; }
  const cmd = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = New-Object Security.AccessControl.DirectorySecurity',
    '$acl.SetOwner($sid)',
    '$acl.SetAccessRuleProtection($true, $false)',
    "$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')",
    '$acl.SetAccessRule($rule)',
    '[IO.Directory]::SetAccessControl($env:BRIDGE_TEST_DIRECTORY, $acl)',
  ].join('\n');
  execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'], timeout: 10_000, env: { ...process.env, BRIDGE_TEST_DIRECTORY: dir } });
}

function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-dsh-boundary-'));
  const servers = [];
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const server of servers) await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  restrictFixtureDirectory(dir);
  const key = fresh();
  const hostKey = fresh();
  const bindingPath = join(dir, 'codex-binding-key');
  const hostPath = join(dir, 'dsh-host-key');
  writeFileSync(bindingPath, key + '\n', { mode: 0o600 });
  writeFileSync(hostPath, hostKey + '\r\n', { mode: 0o600 });
  const workspace = join(dir, 'project');
  mkdirSync(workspace);
  async function start(port) {
    const server = new BridgeServer({ dataDir: dir });
    servers.push(server);
    await server.listen(port);
    const url = `http://127.0.0.1:${server.port}`;
    assert.equal((await post(url, '/v1/dsh/capabilities', {
      capabilities: { workspaces: [{ id: 'boundary-fixture-workspace', path: workspace }] },
    }, `dsh.${hostKey}`)).status, 200);
    return { server, url };
  }
  async function stdio(extraEnv = {}) {
    const client = new Client({ name: 'isolated-bridge-test', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: workspace, stderr: 'ignore', env: {
      CODEX_DSH_BRIDGE_DATA: dir, CODEX_DSH_BRIDGE_DEFAULT_CWD: '', CODEX_DSH_BRIDGE_ROOTS: '',
      PWD: workspace, CODEX_CWD: workspace, ...extraEnv,
    } });
    clients.push(client);
    await client.connect(transport);
    return client;
  }
  return { dir, key, hostKey, bindingPath, hostPath, workspace, start, stdio };
}

async function http(url, path, { method = 'GET', authorization, body } = {}) {
  const r = await fetch(url + path, { method, redirect: 'error', headers: {
    ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, ...(await r.json()) };
}
const post = (url, path, body, authorization) => http(url, path, { method: 'POST', authorization, body });

async function registration(url, key, thread, cwd = null) {
  const clientNonce = fresh();
  const challenge = await post(url, '/v1/codex/challenge', { client_nonce: clientNonce });
  assert.equal(challenge.status, 200);
  const { nonce, proof } = challenge.data;
  assert.ok(proof === bridgeProof(key, 'challenge', url, clientNonce, nonce), 'coordinator challenge must prove possession of the install key');
  return { clientNonce, payload: { thread_id: thread, cwd, nonce, proof: bridgeProof(key, 'register', url, clientNonce, nonce, thread, cwd) } };
}

async function bind(url, key, thread, cwd) {
  const { clientNonce, payload } = await registration(url, key, thread, cwd);
  const reply = await post(url, '/v1/codex/register', payload);
  assert.equal(reply.status, 200);
  const { token, team_id, proof } = reply.data;
  assert.ok(proof === bridgeProof(key, 'bound', url, clientNonce, payload.nonce, thread, token, team_id), 'coordinator must authenticate the binding response');
  return { authorization: `cx.${token}`, teamId: team_id };
}

async function tool(client, name, thread, args = {}) {
  const result = await client.callTool({ name, arguments: args, ...(thread === undefined ? {} : { _meta: { threadId: thread } }) });
  return result.structuredContent;
}

test('private data path and canonical independently generated keys are required', async (t) => {
  const f = isolated(t);
  writeFileSync(f.hostPath, 'invalid\n');
  assert.throws(() => new BridgeServer({ dataDir: f.dir }), { code: 'BRIDGE_KEY_INVALID' });
  writeFileSync(f.hostPath, f.key + '\n');
  assert.throws(() => new BridgeServer({ dataDir: f.dir }), { code: 'BRIDGE_KEYS_NOT_SEPARATE' });
  unlinkSync(f.hostPath);
  linkSync(f.bindingPath, f.hostPath);
  assert.throws(() => new BridgeServer({ dataDir: f.dir }), { code: 'BRIDGE_PRIVATE_DATA_REQUIRED' });
  unlinkSync(f.hostPath);
  writeFileSync(f.hostPath, f.hostKey + '\n', { mode: 0o600 });
  if (process.platform === 'win32') {
    // Grant Everyone read on the key via .NET ACL rather than icacls.exe (which
    // is unavailable in some restricted execution environments).
    const grant = '$ErrorActionPreference="Stop"; $acl=[IO.File]::GetAccessControl($env:BRIDGE_ACL_TARGET); ' +
      '$rule=[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new("S-1-1-0"),"Read","Allow"); ' +
      '$acl.AddAccessRule($rule); [IO.File]::SetAccessControl($env:BRIDGE_ACL_TARGET,$acl); ' +
      '$check=[IO.File]::GetAccessControl($env:BRIDGE_ACL_TARGET); if (-not (@($check.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) | Where-Object { $_.IdentityReference.Value -eq "S-1-1-0" })) { exit 3 }';
    const data = Buffer.from(grant, 'utf16le').toString('base64');
    const result = spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', data],
      { windowsHide: true, stdio: 'ignore', timeout: 10_000, env: { ...process.env, BRIDGE_ACL_TARGET: f.hostPath } });
    assert.equal(result.status, 0, 'fixture could not grant Everyone read access to the key');
  } else chmodSync(f.hostPath, 0o644);
  assert.throws(() => new BridgeServer({ dataDir: f.dir }), { code: 'BRIDGE_PRIVATE_DATA_REQUIRED' });
});

test('HTTP registration proof, one-time challenge, role separation, and legacy row isolation', async (t) => {
  const f = isolated(t);
  const { server, url } = await f.start();
  const legacy = fresh();
  const oldTeam = server.core.ensureTeam('old-unproven');
  server.store.run('INSERT INTO local_bindings(client_key,team_id,created_at,last_seen_at) VALUES(?,?,0,0)', 'same-thread', oldTeam.team_id);
  server.store.run('INSERT INTO installations(id,token_hash,started_at) VALUES(?,?,0)', 'mcp:same-thread', hashToken(legacy));
  const health = await http(url, '/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.data_dir, undefined);
  assert.equal((await post(url, '/v1/codex/register', { client_id: 'same-thread', secret: 'not-proof' })).status, 401);
  assert.equal((await post(url, '/v1/dsh/register', { pair: true })).status, 401);
  assert.equal((await http(url, '/codex-dsh-bridge/ui/overview')).status, 401);
  const { payload } = await registration(url, f.key, 'same-thread', f.workspace);
  assert.equal((await post(url, '/v1/codex/register', { ...payload, thread_id: 'wrong-thread' })).status, 401);
  assert.equal((await post(url, '/v1/codex/register', { ...payload, cwd: null })).status, 401);
  assert.equal((await post(url, '/v1/codex/register', payload)).status, 200);
  assert.equal((await post(url, '/v1/codex/register', payload)).status, 401);
  const a = await bind(url, f.key, 'same-thread', f.workspace);
  const anotherConnection = await bind(url, f.key, 'same-thread', f.workspace);
  const b = await bind(url, f.key, 'other-thread', f.workspace);
  assert.ok(a.authorization !== anotherConnection.authorization, 'each connection receives an independent bearer');
  assert.equal(a.teamId, anotherConnection.teamId);
  assert.notEqual(a.teamId, b.teamId);
  assert.notEqual(a.teamId, oldTeam.team_id);
  for (const conn of [a, anotherConnection, b]) {
    const team = await http(url, '/v1/codex/team', conn);
    assert.equal(team.status, 200);
    assert.equal(team.data.team_id, conn.teamId);
  }
  const dsh = `dsh.${f.hostKey}`;
  const caps = { capabilities: { dashboard: true, version: 'boundary-fixture' } };
  for (const invalid of [undefined, `cx.${legacy}`, `mcp.${legacy}`, `bridge.${f.hostKey}`, `dsh.${f.key}`, a.authorization, a.authorization.replace(/^cx\./, 'dsh.')]) {
    assert.equal((await post(url, '/v1/dsh/register', caps, invalid)).status, 401);
    assert.equal((await http(url, '/v1/dsh/state', { authorization: invalid })).status, 401);
    assert.equal((await http(url, '/codex-dsh-bridge/ui/overview', { authorization: invalid })).status, 401);
  }
  for (const invalid of [`cx.${legacy}`, `cx.${f.hostKey}`, `cx.${f.key}`, dsh]) {
    assert.equal((await http(url, '/v1/codex/team', { authorization: invalid })).status, 401);
  }
  const native = await post(url, '/v1/dsh/register', caps, dsh);
  assert.equal(native.status, 200);
  assert.deepEqual(native.data, { accepted: true });
  assert.equal((await post(url, '/v1/dsh/register', { pair: true }, dsh)).status, 410);
  assert.equal((await http(url, '/v1/dsh/state', { authorization: dsh })).status, 200);
  const dashboard = await http(url, '/codex-dsh-bridge/ui/overview', { authorization: dsh });
  assert.equal(dashboard.status, 200);
  assert.ok(dashboard.data.teams.some((x) => x.id === a.teamId));
});

test('host task detail remains exact-owner and complete; Codex cannot cross teams', async (t) => {
  const f = isolated(t);
  const { url } = await f.start();
  const host = `dsh.${f.hostKey}`;
  const a = await bind(url, f.key, 'owner-thread', f.workspace);
  const b = await bind(url, f.key, 'another-team', f.workspace);
  const taskBody = {
    task: 'Complete confidential instructions for the owning DSH agent.', context: 'Context deliberately not a short summary.',
    files: ['src/private.ts'], write_scope: ['src/private.ts'], constraints: ['No network'], acceptance_criteria: ['Output is verified'],
  };
  const first = await post(url, '/v1/codex/tasks', { ...taskBody, name: 'owner-agent', collaboration: false }, a.authorization);
  const peer = await post(url, '/v1/codex/tasks', { task: 'Do not read the other task', name: 'peer-agent' }, a.authorization);
  const external = await post(url, '/v1/codex/tasks', { task: 'Other team', name: 'external-agent' }, b.authorization);
  for (const [delegated, session] of [[first, 'owner-session'], [peer, 'peer-session'], [external, 'external-session']]) {
    assert.equal(delegated.status, 200);
    assert.equal((await post(url, '/v1/dsh/claim', { agent_id: delegated.data.agent_id, session_id: session }, host)).status, 200);
  }
  const path = `/v1/dsh/tasks/${first.data.task_id}`;
  const owner = await http(url, path + '?session_id=owner-session', { authorization: host });
  assert.equal(owner.status, 200);
  for (const [key, value] of Object.entries(taskBody)) assert.deepEqual(owner.data[key], value);
  assert.equal((await http(url, path + '?session_id=peer-session', { authorization: host })).status, 403);
  assert.equal((await http(url, path + '?session_id=external-session', { authorization: host })).status, 404);
  assert.equal((await http(url, path, { authorization: host })).status, 403);
  assert.equal((await http(url, path + '?session_id=owner-session', a)).status, 401);
  assert.equal((await http(url, `/v1/codex/tasks/${first.data.task_id}`, b)).status, 404);
});

test('stdio parallel first calls claim synchronously, bind once, and keep transports independent', { timeout: 35_000 }, async (t) => {
  const f = isolated(t);
  const { server } = await f.start();
  const hits = [];
  server.server.prependListener('request', (req) => hits.push(req.url));
  const a = await f.stdio({ CODEX_DSH_BRIDGE_CLIENT_ID: 'ignored-client', CODEX_DSH_BRIDGE_CLIENT_SECRET: 'ignored-secret' });
  assert.equal((await a.listTools()).tools.some((x) => x.name === 'dsh_health'), true);
  assert.equal((await tool(a, 'dsh_team_status', undefined, { threadId: 'model-argument-not-host-metadata' })).error.code, 'MCP_THREAD_REQUIRED');
  await assert.rejects(a.readResource({ uri: 'codex-dsh://team/status' }));
  assert.equal(hits.length, 0);
  const [first, foreign, second, third] = await Promise.all([
    tool(a, 'dsh_team_status', 'same-thread'), tool(a, 'dsh_team_status', 'other-thread'),
    tool(a, 'dsh_team_status', 'same-thread'), tool(a, 'dsh_team_status', 'same-thread'),
  ]);
  assert.ok(first.ok && second.ok && third.ok);
  assert.equal(foreign.error.code, 'MCP_THREAD_MISMATCH');
  assert.equal(first.data.team_id, second.data.team_id);
  assert.equal(first.data.team_id, third.data.team_id);
  assert.equal(hits.filter((x) => x === '/v1/codex/challenge').length, 1);
  assert.equal(hits.filter((x) => x === '/v1/codex/register').length, 1);
  assert.equal((await tool(a, 'dsh_team_status')).error.code, 'MCP_THREAD_REQUIRED');
  await assert.rejects(a.readResource({ uri: 'codex-dsh://team/status', _meta: { threadId: 'same-thread' } }));
  const same = await f.stdio();
  const other = await f.stdio();
  const [s, o] = await Promise.all([tool(same, 'dsh_team_status', 'same-thread'), tool(other, 'dsh_team_status', 'other-thread')]);
  assert.equal(s.data.team_id, first.data.team_id);
  assert.notEqual(o.data.team_id, first.data.team_id);
  assert.equal((await tool(a, 'dsh_team_status', 'same-thread')).data.team_id, first.data.team_id);
  assert.equal((await tool(a, 'dsh_resolve_workspace', 'same-thread')).error.code, 'CWD_REQUIRED');
  assert.equal((await tool(a, 'dsh_delegate', 'same-thread', { task: 'No PWD fallback' })).error.code, 'CWD_REQUIRED');
});

test('stdio does not replay a committed write when its response is lost; next call rebinds', { timeout: 35_000 }, async (t) => {
  const f = isolated(t);
  const { server } = await f.start();
  const mcp = await f.stdio();
  const before = await tool(mcp, 'dsh_team_status', 'uncertain-thread');
  assert.ok(before.ok);
  let writes = 0;
  server.server.prependListener('request', (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/codex/tasks') {
      writes++;
      // The handler runs exactly as usual; drop only its response after SQLite commits the task.
      if (writes === 1) res.end = () => { res.destroy(); return res; };
    }
  });
  const result = await tool(mcp, 'dsh_delegate', 'uncertain-thread', { task: 'Do not duplicate', cwd: f.workspace, name: 'uncertain-agent' });
  assert.equal(result.error.code, 'BRIDGE_WRITE_UNCERTAIN');
  assert.equal(result.error.retryable, false);
  assert.equal(writes, 1);
  const listed = await tool(mcp, 'dsh_list_tasks', 'uncertain-thread');
  assert.ok(listed.ok);
  assert.equal(listed.data.items.length, 1);
  assert.equal(writes, 1);
});

test('stdio sends no registration to a loopback endpoint that cannot prove its identity', { timeout: 20_000 }, async (t) => {
  const f = isolated(t);
  const seen = [];
  const wrong = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    seen.push({ path: req.url, names: Object.keys(body), authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { nonce: fresh(), proof: fresh() }, error: null }));
  });
  await new Promise((resolve, reject) => wrong.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => wrong.close(resolve)));
  writeFileSync(join(f.dir, 'endpoint.json'), JSON.stringify({ url: `http://127.0.0.1:${wrong.address().port}`, pid: process.pid, version: 1 }), { mode: 0o600 });
  const client = await f.stdio();
  const result = await tool(client, 'dsh_team_status', 'thread-not-shared-before-proof');
  assert.equal(result.error.code, 'BRIDGE_COORDINATOR_UNVERIFIED');
  assert.deepEqual(seen, [{ path: '/v1/codex/challenge', names: ['client_nonce'], authorization: undefined }]);
});

test('a coordinator restart preserves verified Team and tasks but invalidates old connection bearers', { timeout: 35_000 }, async (t) => {
  const f = isolated(t);
  const old = await f.start();
  const prev = await bind(old.url, f.key, 'persistent-thread', f.workspace);
  assert.equal((await post(old.url, '/v1/codex/tasks', { task: 'Durable task' }, prev.authorization)).status, 200);
  const mcp = await f.stdio();
  assert.equal((await tool(mcp, 'dsh_team_status', 'persistent-thread')).data.team_id, prev.teamId);
  await old.server.close();
  const next = await f.start(old.server.port);
  assert.equal((await http(next.url, '/v1/codex/team', prev)).status, 401);
  const first = await tool(mcp, 'dsh_team_status', 'persistent-thread');
  assert.ok(['CODEX_BEARER_INVALID', 'BRIDGE_UNAVAILABLE'].includes(first.error.code));
  const listed = await tool(mcp, 'dsh_list_tasks', 'persistent-thread');
  assert.ok(listed.ok);
  assert.equal(listed.data.items.length, 1);
  assert.equal((await tool(mcp, 'dsh_team_status', 'persistent-thread')).data.team_id, prev.teamId);
});
