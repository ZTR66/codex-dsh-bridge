import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultBridgeDataDir, findNodeExecutable, localReadiness, runLocalConfigure,
  runtimeRootDir, sanitizeOutput, stageRuntime,
} from '../packages/dsh-plugin/lib/bootstrap.js';

const tmp = (t, prefix = 'bridge-bootstrap-test-') => {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }));
  return dir;
};

test('bundled runtime ships an intact coordinator, MCP server, shared and SDK', () => {
  assert.ok(fs.existsSync(join(runtimeRootDir(), 'stamp.json')));
  for (const relative of [
    'app/packages/coordinator/dist/cli.js',
    'app/packages/mcp-server/dist/index.js',
    'app/scripts/manage.mjs',
    'app/skills/dsh-orchestrator/SKILL.md',
    'vendor/@codex-dsh-bridge/shared/dist/index.js',
    'vendor/@modelcontextprotocol/sdk/dist/esm/server/stdio.js',
    'vendor/zod/package.json',
  ]) assert.ok(fs.existsSync(join(runtimeRootDir(), relative)), relative);
});

test('default data directory honors config, environment and LOCALAPPDATA', () => {
  assert.equal(defaultBridgeDataDir({ dataDir: 'D:\\custom\\data' }, {}), 'D:\\custom\\data');
  assert.equal(defaultBridgeDataDir({}, { CODEX_DSH_BRIDGE_DATA: 'E:\\env\\data' }), 'E:\\env\\data');
  assert.equal(defaultBridgeDataDir({}, { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), 'C:\\Users\\x\\AppData\\Local\\codex-dsh-bridge');
  // Omitting env (or passing a non-object) falls back to the process environment
  // rather than producing a relative AppData path.
  if (process.env.LOCALAPPDATA) {
    assert.equal(defaultBridgeDataDir({}, {}).startsWith(process.env.LOCALAPPDATA), false, 'an explicit empty env is respected');
    assert.equal(defaultBridgeDataDir({}), join(process.env.LOCALAPPDATA, 'codex-dsh-bridge'));
    assert.equal(localReadiness({}).dataDir, join(process.env.LOCALAPPDATA, 'codex-dsh-bridge'));
  }
});

test('startup runtime discovery prefers the DSH Node bundle when run inside Electron', (t) => {
  const base = tmp(t, 'bridge-node-test-');
  const resources = join(base, 'resources');
  const bundled = join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
  fs.mkdirSync(join(bundled, '..'), { recursive: true });
  fs.writeFileSync(bundled, 'stub');
  assert.equal(findNodeExecutable({ env: {}, execPath: 'D:\\dsh\\DeepSeek Harness.exe', isElectron: true, resourcesPath: resources }), bundled);
  assert.equal(findNodeExecutable({ env: {}, execPath: '/usr/bin/node', isElectron: false }), '/usr/bin/node');
  // A normal Node process ignores Electron heuristics.
  assert.equal(findNodeExecutable({ env: { CODEX_DSH_BRIDGE_NODE: bundled }, execPath: '/usr/bin/node', isElectron: false }), '/usr/bin/node');
});

test('readiness reports missing pieces and never adopts an installation owned by another project', (t) => {
  const base = tmp(t);
  const dataDir = join(base, 'data');
  const codexHome = join(base, 'codex-home');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(join(codexHome, 'config.toml'), '# empty\n');
  const empty = localReadiness({ dataDir, codexHome }, {});
  assert.equal(empty.ready, false);
  assert.equal(empty.installation, 'none');
  assert.equal(empty.canConfigure, true);
  assert.equal(empty.checks.dataDir, false);
  assert.equal(empty.checks.managedMcp, false);
  assert.equal(empty.checks.coordinatorProcess, false);

  fs.mkdirSync(dataDir);
  fs.writeFileSync(join(dataDir, 'codex-binding-key'), randomBytes(32).toString('base64url') + '\n');
  fs.writeFileSync(join(dataDir, 'dsh-host-key'), randomBytes(32).toString('base64url') + '\n');
  fs.writeFileSync(join(dataDir, 'endpoint.json'), JSON.stringify({ version: 1, pid: process.pid, url: 'http://127.0.0.1:43999' }));
  fs.writeFileSync(join(dataDir, 'codex-dsh-bridge-install.json'), JSON.stringify({
    schema: 1, owner: 'codex-dsh-bridge', project: 'D:\\somewhere\\else', data: dataDir,
  }));
  const external = localReadiness({ dataDir, codexHome }, {});
  assert.equal(external.installation, 'external');
  assert.equal(external.canConfigure, false, 'a manifest created by another installer must not be taken over');
  assert.equal(external.checks.coordinatorProcess, true, 'a live recorded PID counts as running');
  assert.equal(external.ready, false, 'readiness still requires the managed MCP entry and skill');
});

test('stageRuntime materializes the bundled runtime outside the data dir and is idempotent', (t) => {
  const base = tmp(t, 'bridge-stage-test-');
  const dataDir = join(base, 'data');
  const first = stageRuntime(dataDir);
  assert.equal(first.staged, true);
  assert.equal(first.dir, join(base, 'codex-dsh-bridge-runtime'));
  assert.equal(fs.existsSync(join(first.dir, 'app', 'packages', 'coordinator', 'dist', 'cli.js')), true);
  assert.equal(fs.existsSync(join(first.dir, 'app', 'packages', 'mcp-server', 'dist', 'index.js')), true);
  assert.equal(fs.existsSync(join(first.dir, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'server', 'stdio.js')), true);
  assert.equal(fs.existsSync(join(first.dir, 'node_modules', '@codex-dsh-bridge', 'shared', 'dist', 'index.js')), true);
  const second = stageRuntime(dataDir);
  assert.equal(second.staged, false);
  assert.equal(second.dir, first.dir);
});

test('runLocalConfigure refuses an existing external installation without modifying it', async (t) => {
  const base = tmp(t, 'bridge-external-test-');
  const dataDir = join(base, 'data');
  fs.mkdirSync(dataDir);
  const manifest = { schema: 1, owner: 'codex-dsh-bridge', project: 'D:\\somewhere\\else', data: dataDir, sentinel: 'keep' };
  fs.writeFileSync(join(dataDir, 'codex-dsh-bridge-install.json'), JSON.stringify(manifest));
  const result = await runLocalConfigure({ dataDir, codexHome: join(base, 'codex-home') }, { codexPath: 'unused' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXISTING_INSTALLATION');
  assert.equal(result.status, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dataDir, 'codex-dsh-bridge-install.json'), 'utf8')), manifest);
  assert.equal(fs.existsSync(join(dataDir, 'codex-binding-key')), false);
});

test('installer output redaction removes long tokens and labelled secrets', () => {
  const secret = randomBytes(32).toString('base64url');
  const out = sanitizeOutput(`[bridge] token=${secret} Authorization: Bearer ${secret}\npassword: hunter2`);
  assert.equal(out.includes(secret), false);
  assert.equal(out.includes('hunter2'), false);
});

test('a fresh isolated machine is fully configured by one explicit call', { timeout: 150_000 }, async (t) => {
  const base = tmp(t, 'bridge-once-test-');
  const dataDir = join(base, 'data');
  const codexHome = join(base, 'codex-home');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(join(codexHome, 'config.toml'), '# isolated bridge test\n');
  const env = { CODEX_HOME: codexHome, CODEX_DSH_BRIDGE_DATA: dataDir, CODEX_DSH_BRIDGE_PORT: '0' };
  let result;
  try {
    result = await runLocalConfigure({ dataDir, codexHome }, { env });
    if (!result.ok && result.code === 'SPAWN_FAILED') {
      // No Codex CLI on a contributor machine: still prove the bundled
      // runtime stages and the coordinator starts without the source checkout.
      t.diagnostic(`Codex CLI unavailable (${result.message}); verifying bundled runtime with skipCodex`);
      const staged = stageRuntime(dataDir);
      assert.equal(staged.staged, true);
      const extra = await runLocalConfigure({ dataDir, codexHome }, { env, skipCodex: true });
      assert.equal(extra.ok, true, extra.message);
      const endpoint = JSON.parse(fs.readFileSync(join(dataDir, 'endpoint.json'), 'utf8'));
      const health = await fetch(endpoint.url + '/v1/health').then((r) => r.json());
      assert.equal(health.data.pid, endpoint.pid);
      return;
    }
    assert.equal(result.ok, true, result.message);
    const endpoint = JSON.parse(fs.readFileSync(join(dataDir, 'endpoint.json'), 'utf8'));
    assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const health = await fetch(endpoint.url + '/v1/health').then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.data.pid, endpoint.pid, 'health belongs to the recorded coordinator');
    const config = fs.readFileSync(join(codexHome, 'config.toml'), 'utf8');
    assert.match(config, /\[mcp_servers\.codex_dsh_bridge\]/);
    assert.ok(fs.existsSync(join(codexHome, 'skills', 'dsh-orchestrator', 'SKILL.md')));
    const readiness = localReadiness({ dataDir, codexHome }, {});
    assert.equal(readiness.ready, true, JSON.stringify(readiness.checks));
    assert.equal(readiness.installation, 'plugin');
    assert.equal(readiness.canConfigure, true);
    assert.equal(result.output.includes(fs.readFileSync(join(dataDir, 'dsh-host-key'), 'utf8').trim()), false, 'output never leaks key material');

    // A second call is safe and idempotent: same coordinator, same credentials.
    const again = await runLocalConfigure({ dataDir, codexHome }, { env });
    assert.equal(again.ok, true, again.message);
    const endpoint2 = JSON.parse(fs.readFileSync(join(dataDir, 'endpoint.json'), 'utf8'));
    assert.equal(endpoint2.pid, endpoint.pid, 'second configure reuses the running coordinator');
  } finally {
    if (fs.existsSync(join(dataDir, 'endpoint.json'))) {
      const manage = join(base, 'codex-dsh-bridge-runtime', 'app', 'scripts', 'manage.mjs');
      const cleanup = spawnSync(process.execPath, [manage, 'uninstall', '--desktop-removed'], {
        env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000, windowsHide: true,
      });
      assert.equal(cleanup.status, 0, cleanup.stderr?.slice(-500));
    }
  }
});
