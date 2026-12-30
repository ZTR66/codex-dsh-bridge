import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { root, getCodex, getDsh, privatePath, probe, windows } from '../scripts/runtime.mjs';

const manager = join(root, 'scripts/manage.mjs');
const keyNames = ['codex-binding-key', 'dsh-host-key'];
const manifest = 'codex-dsh-bridge-install.json';
const exe = process.execPath;

function fixture(t) {
  const base = fs.mkdtempSync(join(tmpdir(), 'codex-dsh-installer '));
  const data = join(base, 'private data');
  const codex = join(base, 'codex home');
  const dsh = join(base, 'dsh home');
  const env = { ...process.env, DSH_HOME: dsh, DSH_PROFILE: 'desktop', CODEX_HOME: codex,
    CODEX_DSH_BRIDGE_DATA: data, CODEX_DSH_BRIDGE_PORT: '0' };
  delete env.DSH_PROFILE_DIR;
  fs.mkdirSync(codex);
  fs.mkdirSync(dsh);
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }));
  return { base, data, codex, dsh, env };
}
function run(executable, args, env) {
  const r = spawnSync(executable, args, { env, cwd: root, encoding: 'utf8', windowsHide: true, timeout: 110_000 });
  assert.equal(r.error, undefined);
  return r;
}
function cmd(f, action, ...args) { return run(exe, [manager, action, ...args], f.env); }
function ok(r) { assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`); return r; }
function noSecrets(f, r) {
  for (const name of keyNames) assert.notEqual((r.stdout + r.stderr).includes(fs.readFileSync(join(f.data, name), 'utf8').trim()), true);
}

test('PowerShell bootstrap preserves private keys and uninstall retains data', { timeout: 65_000 }, (t) => {
  const f = fixture(t);
  const install = () => windows ? run(join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/install.ps1'),
      '-SkipBuild', '-SkipCodex', '-SkipPlugin', '-SkipStart'], f.env) :
    cmd(f, 'install', '--skip-build', '--skip-codex', '--skip-plugin', '--skip-start');
  noSecrets(f, ok(install()));
  privatePath(f.data, 'dir');
  const readKeys = () => keyNames.map((name) => {
    const path = join(f.data, name);
    privatePath(path);
    const text = fs.readFileSync(path, 'latin1');
    assert.match(text, /^[A-Za-z0-9_-]{43}\n$/);
    assert.equal(Buffer.from(text.trim(), 'base64url').length, 32);
    return text;
  });
  const existing = readKeys();
  assert.notEqual(existing[0], existing[1]);
  noSecrets(f, ok(install()));
  assert.deepEqual(readKeys(), existing);
  const doctor = cmd(f, 'doctor', '--skip-codex', '--skip-plugin');
  assert.notEqual(doctor.status, 0); // No coordinator was requested in this fixture.
  assert.equal(JSON.parse(doctor.stdout).checks.find((row) => row.name === 'private dsh-host-key').ok, true);
  noSecrets(f, doctor);
  const unrelated = join(f.data, 'unrelated-data.txt');
  fs.writeFileSync(unrelated, 'keep this file');
  ok(cmd(f, 'uninstall'));
  assert.deepEqual(readKeys(), existing);
  ok(cmd(f, 'uninstall', '--purge-data'));
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep this file');
  for (const name of keyNames) assert.equal(fs.existsSync(join(f.data, name)), false);
});

test('credentials are never created in a nonempty data directory with unsafe permissions', { timeout: 30_000 }, (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.data, { mode: 0o755 });
  if (!windows) fs.chmodSync(f.data, 0o755);
  const sentinel = join(f.data, 'existing-user-file');
  fs.writeFileSync(sentinel, 'do not adopt this directory');
  const rejected = cmd(f, 'install', '--skip-build', '--skip-codex', '--skip-plugin', '--skip-start');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /unsafe/i);
  assert.deepEqual(fs.readdirSync(f.data), ['existing-user-file']);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do not adopt this directory');
});

test('uninstall never signals a stale endpoint pointing to a foreign process', {
  timeout: 40_000, skip: !windows && process.platform !== 'linux',
}, async (t) => {
  const f = fixture(t);
  ok(cmd(f, 'install', '--skip-build', '--skip-codex', '--skip-plugin', '--skip-start'));
  const foreign = spawn(exe, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { foreign.once('spawn', resolve); foreign.once('error', reject); });
  t.after(() => foreign.kill()); // Child handle owned by this test; unrelated to the bridge.
  const endpoint = join(f.data, 'endpoint.json');
  fs.writeFileSync(endpoint, JSON.stringify({ version: 1, pid: foreign.pid, url: 'http://127.0.0.1:1' }));
  const refused = cmd(f, 'uninstall', '--purge-data');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /unrelated PID/);
  process.kill(foreign.pid, 0);
  assert.equal(fs.existsSync(endpoint), true);
  assert.equal(fs.existsSync(join(f.data, keyNames[0])), true);
});

test('real Codex MCP installer never overwrites or removes unfamiliar registrations and skills', { timeout: 125_000 }, (t) => {
  let cli;
  try { cli = getCodex(); } catch { t.skip('Codex CLI is not installed'); return; }
  const f = fixture(t);
  const build = join(root, 'packages/mcp-server/dist/index.js');
  if (!fs.existsSync(build)) { t.skip('MCP build is unavailable'); return; }
  const codex = (...args) => run(cli.command, [...cli.args, 'mcp', ...args], f.env);
  const direct = cli.args.length ? cli.args.at(-1) : cli.command;
  const add = (...args) => ok(codex('add', ...args));
  const installed = () => JSON.parse(ok(codex('list', '--json')).stdout);
  const install = (...args) => cmd(f, 'install', '--skip-build', '--skip-plugin', '--skip-start', '--codex-path', direct, ...args);
  const uninstall = (...args) => cmd(f, 'uninstall', '--codex-path', direct, ...args);
  const name = 'codex_dsh_bridge';
  add('unrelated-fixture', '--', exe, '--version');
  add(name, '--', exe, '--help');
  assert.match(install().stderr, /already exists or was changed/);
  assert.equal(installed().find((row) => row.name === name).transport.args[0], '--help');
  ok(codex('remove', name));
  const skillDir = join(f.codex, 'skills/dsh-orchestrator');
  fs.mkdirSync(skillDir, { recursive: true });
  const skill = join(skillDir, 'SKILL.md');
  fs.writeFileSync(skill, 'unowned fixture');
  assert.match(install().stderr, /skill name already exists/);
  fs.unlinkSync(skill);
  noSecrets(f, ok(install()));
  const row = installed().find((row) => row.name === name);
  assert.equal(row.transport.args[0], join(root, 'scripts/mcp-wrapper.mjs'));
  assert.deepEqual(row.transport.env, { CODEX_DSH_BRIDGE_DATA: f.data });
  noSecrets(f, ok(install()));
  fs.writeFileSync(join(skillDir, 'unrelated-adjacent-file'), 'retain');
  ok(codex('remove', name));
  add(name, '--', exe, '--version');
  assert.match(uninstall().stderr, /differs from the ownership manifest/);
  assert.equal(installed().find((r) => r.name === name).transport.args[0], '--version');
  ok(codex('remove', name));
  ok(uninstall());
  assert.deepEqual(installed().map((r) => r.name), ['unrelated-fixture']);
  assert.equal(fs.existsSync(skill), false);
  assert.equal(fs.readFileSync(join(skillDir, 'unrelated-adjacent-file'), 'utf8'), 'retain');

  const unavailableDsh = join(f.base, 'dsh unavailable.mjs');
  fs.writeFileSync(unavailableDsh, 'process.exitCode = process.argv[2] === "--version" ? 0 : 42;');
  const rolledBack = cmd(f, 'install', '--skip-build', '--skip-start', '--dsh-profile', 'isolated',
    '--codex-path', direct, '--dsh-path', unavailableDsh);
  assert.match(rolledBack.stderr, /Native DSH bundle add failed/);
  assert.deepEqual(installed().map((r) => r.name), ['unrelated-fixture']);
  assert.equal(fs.existsSync(skill), false);
  assert.equal(fs.readFileSync(join(skillDir, 'unrelated-adjacent-file'), 'utf8'), 'retain');
});

test('Desktop handoff leaves the profile byte-for-byte intact and blocks premature purge', { timeout: 70_000 }, (t) => {
  const f = fixture(t);
  const desktop = join(f.dsh, 'profiles/desktop');
  fs.mkdirSync(desktop, { recursive: true });
  const sentinel = join(desktop, 'package.json');
  fs.writeFileSync(sentinel, '{"name":"untouched-test-sentinel"}');
  const original = fs.readFileSync(sentinel);
  const installed = ok(cmd(f, 'install', '--skip-build', '--skip-codex', '--skip-start', '--dsh-profile', 'DESKTOP'));
  assert.match(installed.stdout, /Desktop not modified/);
  const meta = JSON.parse(fs.readFileSync(join(f.data, manifest), 'utf8'));
  assert.equal(meta.dsh.kind, 'desktop-handoff');
  assert.equal(fs.existsSync(meta.dsh.desktopPath), true);
  assert.deepEqual(fs.readdirSync(desktop), ['package.json']);
  assert.deepEqual(fs.readFileSync(sentinel), original);
  assert.match(cmd(f, 'uninstall', '--purge-data').stderr, /Cannot purge/);
  ok(cmd(f, 'uninstall', '--desktop-removed'));
  assert.deepEqual(fs.readdirSync(desktop), ['package.json']);
  assert.deepEqual(fs.readFileSync(sentinel), original);
});

test('explicit legacy adoption validates old Codex files, rolls back natively, and manages only the migrated registration', {
  timeout: 130_000, skip: !windows,
}, (t) => {
  let cli;
  try { cli = getCodex(); } catch { t.skip('Codex CLI is not installed'); return; }
  const f = fixture(t);
  if (!fs.existsSync(join(root, 'packages/mcp-server/dist/index.js'))) { t.skip('MCP build is unavailable'); return; }
  const direct = cli.args.length ? cli.args.at(-1) : cli.command;
  const codex = (...args) => run(cli.command, [...cli.args, 'mcp', ...args], f.env);
  const get = () => JSON.parse(ok(codex('get', '--json', 'codex_dsh_bridge')).stdout);
  const install = (...args) => cmd(f, 'install', '--skip-build', '--skip-start', '--codex-path', direct, ...args);
  ok(cmd(f, 'install', '--skip-build', '--skip-start', '--skip-codex', '--skip-plugin'));
  const legacy = join(f.data, 'mcp.cmd');
  const oldBytes = `@echo off\r\n"${exe}" "${join(root, 'packages/mcp-server/dist/index.js')}" %*\r\n`;
  fs.writeFileSync(legacy, oldBytes);
  ok(codex('add', 'unrelated-fixture', '--', exe, '--version'));
  ok(codex('add', 'codex_dsh_bridge', '--env', `CODEX_DSH_BRIDGE_DATA=${f.data}`, '--', legacy));
  const config = join(f.codex, 'config.toml');
  const withoutPolicy = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, withoutPolicy.replace('[mcp_servers.codex_dsh_bridge]', '[mcp_servers.codex_dsh_bridge]\nrequired = true'));
  assert.match(install('--skip-plugin', '--adopt-legacy-codex').stderr, /already exists/);
  fs.writeFileSync(config, withoutPolicy);
  const skill = join(f.codex, 'skills/dsh-orchestrator/SKILL.md');
  fs.mkdirSync(join(f.codex, 'skills/dsh-orchestrator'), { recursive: true });
  fs.writeFileSync(skill, 'different skill');
  assert.match(install('--skip-plugin', '--adopt-legacy-codex').stderr, /skill name already exists/);
  const validatedSkill = fs.readFileSync(join(root, 'skills/dsh-orchestrator/SKILL.md'));
  fs.writeFileSync(skill, validatedSkill);
  assert.match(install('--skip-plugin').stderr, /already exists/);
  assert.equal(get().transport.command, legacy);
  const fault = join(f.base, 'DSH fails on add.mjs');
  fs.writeFileSync(fault, 'process.exitCode = process.argv[2] === "--version" ? 0 : 42;');
  const rolledBack = install('--adopt-legacy-codex', '--dsh-profile', 'isolated', '--dsh-path', fault);
  assert.match(rolledBack.stderr, /Native DSH bundle add failed/);
  assert.doesNotMatch(rolledBack.stderr, /Rollback needs manual review/);
  assert.equal(get().transport.command, legacy);
  assert.deepEqual(fs.readFileSync(skill), validatedSkill);
  ok(install('--skip-plugin', '--adopt-legacy-codex'));
  assert.equal(get().transport.args[0], join(root, 'scripts/mcp-wrapper.mjs'));
  assert.deepEqual(fs.readFileSync(skill), validatedSkill);
  ok(cmd(f, 'uninstall', '--codex-path', direct));
  assert.equal(fs.existsSync(skill), false);
  assert.equal(fs.readFileSync(legacy, 'utf8'), oldBytes);
  assert.deepEqual(JSON.parse(ok(codex('list', '--json')).stdout).map((row) => row.name), ['unrelated-fixture']);
});

test('embedded DSH CLI installs and removes the bundle only in the isolated non-Desktop profile', {
  timeout: 145_000, skip: process.env.BRIDGE_NATIVE_INSTALL_TEST !== '1',
}, (t) => {
  try { getDsh(); } catch { t.skip('DSH CLI is not available'); return; }
  const f = fixture(t);
  const profile = 'web';
  const pkg = join(f.dsh, `profiles/${profile}/package.json`);
  ok(cmd(f, 'install', '--skip-build', '--skip-codex', '--skip-start', '--dsh-profile', profile));
  const config = () => JSON.parse(fs.readFileSync(pkg, 'utf8'));
  assert.ok(config().dependencies['@ztr66/codex-dsh-bridge'].startsWith('file:'));
  assert.ok(config().dsh.profile.bundles.includes('@ztr66/codex-dsh-bridge'));
  assert.equal(fs.existsSync(join(f.dsh, 'profiles/desktop')), false);
  ok(cmd(f, 'uninstall', '--dsh-profile', profile));
  assert.equal(config().dependencies?.['@ztr66/codex-dsh-bridge'], undefined);
  assert.equal(config().dsh.profile.bundles.includes('@ztr66/codex-dsh-bridge'), false);
});

test('managed stdio wrapper completes authenticated bind and uninstall stops its coordinator', {
  timeout: 160_000, skip: !windows || process.env.BRIDGE_AUTH_INSTALL_TEST !== '1',
}, async (t) => {
  let cli;
  try { cli = getCodex(); } catch { t.skip('Codex CLI is not installed'); return; }
  const f = fixture(t);
  const direct = cli.args.length ? cli.args.at(-1) : cli.command;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  let client;
  try {
    noSecrets(f, ok(cmd(f, 'install', '--skip-build', '--skip-plugin', '--codex-path', direct)));
    const check = ok(cmd(f, 'doctor', '--skip-plugin', '--codex-path', direct));
    assert.equal(JSON.parse(check.stdout).ok, true);
    noSecrets(f, check);
    const ep = JSON.parse(fs.readFileSync(join(f.data, 'endpoint.json'), 'utf8'));
    const desktopDoctor = () => cmd(f, 'doctor', '--dsh-profile', 'desktop', '--codex-path', direct);
    const hostCheck = (r) => JSON.parse(r.stdout).checks.find((row) => row.name === 'DSH Desktop Host connection');
    const disconnected = desktopDoctor();
    assert.notEqual(disconnected.status, 0);
    assert.equal(hostCheck(disconnected).ok, false);
    assert.equal((await probe(ep, '/v1/dsh/live')).status, 401);
    const hostKey = fs.readFileSync(join(f.data, 'dsh-host-key'), 'ascii').trim();
    const hostRegistration = await probe(ep, '/v1/dsh/register', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer dsh.${hostKey}` },
      body: JSON.stringify({ capabilities: { runtime: 'desktop', version: 'isolated-fixture' } }) });
    assert.equal(hostRegistration.status, 200);
    const connected = ok(desktopDoctor());
    assert.equal(hostCheck(connected).ok, true);
    assert.match(hostCheck(connected).detail, /interface was not inspected/);
    noSecrets(f, connected);
    const bindPath = join(f.data, 'codex-binding-key');
    const original = fs.readFileSync(bindPath);
    try {
      fs.writeFileSync(bindPath, randomBytes(32).toString('base64url') + '\n');
      const proofMismatch = desktopDoctor();
      assert.notEqual(proofMismatch.status, 0);
      assert.match(hostCheck(proofMismatch).detail, /no Host credential was sent/);
      noSecrets(f, proofMismatch);
    } finally { fs.writeFileSync(bindPath, original); }
    const rows = JSON.parse(ok(run(cli.command, [...cli.args, 'mcp', 'list', '--json'], f.env)).stdout);
    const { transport: { command, args, env } } = rows.find((row) => row.name === 'codex_dsh_bridge');
    client = new Client({ name: 'isolated-installer-test', version: '1' });
    await client.connect(new StdioClientTransport({ command, args, env, stderr: 'ignore' }));
    assert.ok((await client.listTools()).tools.find((tool) => tool.name === 'dsh_health'));
    const call = async (params) => {
      const res = await client.callTool({ name: 'dsh_health', arguments: {}, ...params });
      return JSON.parse(res.content[0].text);
    };
    assert.equal((await call({})).error.code, 'MCP_THREAD_REQUIRED');
    const authenticated = await call({ _meta: { threadId: 'isolated-installer-thread' } });
    assert.equal(authenticated.ok, true, authenticated.error?.code);
    assert.equal((await call({ _meta: { threadId: 'isolated-other-thread' } })).error.code, 'MCP_THREAD_MISMATCH');
  } finally {
    try { await client?.close(); } finally {
      ok(cmd(f, 'uninstall', '--codex-path', direct));
    }
  }
  assert.equal(fs.existsSync(join(f.data, 'endpoint.json')), false);
  assert.equal(fs.existsSync(join(f.data, 'bridge.sqlite')), true);
  assert.equal(fs.existsSync(join(f.data, 'codex-binding-key')), true);
});
