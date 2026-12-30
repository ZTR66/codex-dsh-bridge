// One-click local-machine configuration for the bridge, invoked from the DSH
// plugin after the user explicitly confirms. It reuses the shipped installer
// (`runtime/app/scripts/manage.mjs`) but first materializes the bundled runtime
// beside the private bridge data directory, so it works even when the source
// checkout is gone (tarball-installed plugin in a fresh profile).
import {
  existsSync, mkdirSync, rmSync, cpSync, readFileSync, readdirSync, statSync,
  lstatSync, renameSync, chmodSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, '..');
const runtimeRoot = join(pluginRoot, 'runtime');
const isWindows = process.platform === 'win32';
const RUNTIME_NAME = 'codex-dsh-bridge-runtime';
const INSTALL_MANIFEST = 'codex-dsh-bridge-install.json';
const MCP_NAME = 'codex_dsh_bridge';
const SKILL_NAME = 'dsh-orchestrator';
// Runtime-only npm packages needed by the bundled MCP server. Hono/Express etc.
// are not imported on the stdio path and are intentionally not shipped.
const VENDORED = [
  '@modelcontextprotocol', 'zod', 'zod-to-json-schema', 'pkce-challenge', 'ajv', 'ajv-formats',
  'json-schema-typed', 'fast-uri', 'fast-deep-equal', 'json-schema-traverse', 'require-from-string',
];

const isFile = (path) => { try { return lstatSync(path).isFile(); } catch { return false; } };
const isDir = (path) => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
export function runtimeTargetDir(dataDir) { return join(dirname(resolve(dataDir)), RUNTIME_NAME); }
const samePath = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = resolve(a); const right = resolve(b);
  return isWindows ? left.toLowerCase() === right.toLowerCase() : left === right;
};
const sanitize = (text) => String(text || '').replace(/[A-Za-z0-9_-]{43,}/g, '[redacted]');

export function runtimeRootDir() { return runtimeRoot; }
export function runtimeAppDir() { return join(runtimeRoot, 'app'); }

/** Private data directory shared with the coordinator (same resolution as bridge-host). */
export function defaultBridgeDataDir(config = {}, env) {
  env = env || process.env;
  if (config?.dataDir) return resolve(String(config.dataDir));
  if (env.CODEX_DSH_BRIDGE_DATA) return resolve(env.CODEX_DSH_BRIDGE_DATA);
  const local = env.LOCALAPPDATA || (env.HOME ? join(env.HOME, '.local', 'share') : join(env.HOME || '.', 'AppData', 'Local'));
  return join(local, 'codex-dsh-bridge');
}

function codexHomeFor(config = {}, env) {
  env = env || process.env;
  if (config?.codexHome) return resolve(String(config.codexHome));
  if (env.CODEX_HOME) return resolve(env.CODEX_HOME);
  return join(env.USERPROFILE || env.HOME || '', '.codex');
}

/** Classify the installation manifest without modifying anything. Fail closed. */
function installationState(dataDir) {
  const file = join(dataDir, INSTALL_MANIFEST);
  if (!existsSync(file)) return { kind: 'none' };
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (manifest?.schema !== 1 || manifest.owner !== 'codex-dsh-bridge' || !samePath(manifest.data, dataDir)) {
      return { kind: 'invalid' };
    }
    // The installer records the app directory it actually ran from: the staged
    // sibling runtime when invoked by this plugin, or the packaged runtime/app
    // when invoked directly. Both belong to the plugin-managed installation.
    if (samePath(manifest.project, runtimeAppDir()) || samePath(manifest.project, join(runtimeTargetDir(dataDir), 'app'))) {
      return { kind: 'plugin', manifest };
    }
    return { kind: 'external', manifest };
  } catch {
    return { kind: 'invalid' };
  }
}

/** Local readiness: read-only checks mirroring the important doctor gates. */
export function localReadiness(config = {}, env) {
  const dataDir = defaultBridgeDataDir(config, env);
  const home = codexHomeFor(config, env);
  const endpointFile = join(dataDir, 'endpoint.json');
  const configFile = join(home, 'config.toml');
  const skillFile = join(home, 'skills', SKILL_NAME, 'SKILL.md');
  const install = installationState(dataDir);
  const checks = {
    dataDir: isDir(dataDir),
    bindingKey: isFile(join(dataDir, 'codex-binding-key')),
    hostKey: isFile(join(dataDir, 'dsh-host-key')),
    coordinatorEndpoint: isFile(endpointFile),
    runtimePayload: isFile(join(runtimeRoot, 'app', 'scripts', 'manage.mjs')) && isFile(join(runtimeRoot, 'stamp.json')),
    codexHome: isFile(configFile),
    ownershipManifest: install.kind === 'plugin' || install.kind === 'external',
    managedMcp: false,
    managedSkill: false,
  };
  let coordinatorLive = false;
  try {
    const ep = JSON.parse(readFileSync(endpointFile, 'utf8'));
    if (Number.isSafeInteger(ep?.pid) && ep.pid > 4 && typeof ep?.url === 'string' &&
        /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(ep.url)) {
      process.kill(ep.pid, 0); // throws when absent or not ours
      coordinatorLive = true;
    }
  } catch {}
  checks.coordinatorProcess = coordinatorLive;
  try {
    const lines = readFileSync(configFile, 'utf8').replace(/\r/g, '').split('\n');
    checks.managedMcp = lines.some((line) => line.trim() === `[mcp_servers.${MCP_NAME}]`);
  } catch {}
  try {
    const savedHash = install.manifest?.codex?.skillHash;
    if (typeof savedHash === 'string' && /^[a-f0-9]{64}$/.test(savedHash) && isFile(skillFile)) {
      checks.managedSkill = createHash('sha256').update(readFileSync(skillFile)).digest('hex') === savedHash;
    }
  } catch {}
  const ready = Boolean(checks.bindingKey && checks.hostKey && checks.coordinatorEndpoint && checks.coordinatorProcess &&
    checks.runtimePayload && checks.codexHome && checks.ownershipManifest && checks.managedMcp && checks.managedSkill);
  return {
    dataDir,
    checks,
    installation: install.kind,
    canConfigure: install.kind === 'none' || install.kind === 'plugin',
    ready,
  };
}

/** Restrict executable runtime code to the current OS user. */
function protectDirectory(dir) {
  if (!isWindows) { chmodSync(dir, 0o700); return; }
  // Same owner-only DACL mechanism the installer uses for the bridge data
  // directory: replace inherited rules with one inherited FullControl rule for
  // the current user, then verify no other principal retains access.
  // Read the path from a plain variable and verify before changing anything.
  const script = '$ErrorActionPreference="Stop"; try { ' +
    '$targetPath=$env:BRIDGE_PROTECT_DIR; ' +
    'if ([string]::IsNullOrWhiteSpace($targetPath) -or -not [IO.Directory]::Exists($targetPath)) { throw "staging directory unavailable" }; ' +
    '$p=[IO.DirectoryInfo]::new($targetPath); ' +
    '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; ' +
    '$acl=New-Object Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false); ' +
    '$rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,"FullControl","ContainerInherit,ObjectInherit","None","Allow"); ' +
    '$acl.AddAccessRule($rule); [IO.Directory]::SetAccessControl($p.FullName,$acl); ' +
    '$check=[IO.Directory]::GetAccessControl($p.FullName); ' +
    'if (-not $check.AreAccessRulesProtected) { throw "rules are still inherited" }; ' +
    '$rules=@($check.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])); ' +
    '$owner=$check.GetOwner([Security.Principal.SecurityIdentifier]); ' +
    'if ($owner.Value -ne $sid.Value) { throw "owner mismatch" }; ' +
    'if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value) { throw "unexpected access rules" }; exit 0 ' +
    '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 7 }';
  const psPath = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(psPath, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, PSModulePath: undefined, BRIDGE_PROTECT_DIR: dir },
  });
  if (result.status !== 0) {
    let detail = '';
    try { detail = String(result.stderr || result.stdout || '').replace(/#< CLIXML[\s\S]*/s, '').trim().slice(-500); } catch {}
    if (detail) throw new Error(`无法将内置运行时目录限制为仅当前用户可访问（退出码 ${result.status}：${detail}）。`);
    throw new Error(`无法将内置运行时目录限制为仅当前用户可访问（${result.status ?? result.error?.code ?? 'failed'}），已放弃配置。`);
  }
}

/**
 * Materialize the bundled runtime next to the data directory. The installer
 * refuses a data directory that contains its project root, so app/ lives in a
 * sibling directory. Idempotent per payload digest and owner-only on Windows.
 */
export function stageRuntime(dataDir) {
  const target = runtimeTargetDir(dataDir);
  const sourceStamp = join(runtimeRoot, 'stamp.json');
  if (!isFile(sourceStamp) || !isFile(join(runtimeRoot, 'app', 'scripts', 'manage.mjs'))) {
    throw new Error('插件内置运行时载荷不完整，请重新安装插件后再试。');
  }
  let digest;
  try { digest = JSON.parse(readFileSync(sourceStamp, 'utf8')).digest; } catch {}
  if (typeof digest !== 'string' || !digest) throw new Error('插件内置运行时载荷的版本信息无法读取，请重新安装插件。');
  const usable = () => {
    try {
      const stamp = JSON.parse(readFileSync(join(target, 'stamp.json'), 'utf8'));
      return stamp.digest === digest &&
        isFile(join(target, 'app', 'scripts', 'manage.mjs')) &&
        isFile(join(target, 'app', 'packages', 'coordinator', 'dist', 'cli.js')) &&
        isFile(join(target, 'app', 'packages', 'mcp-server', 'dist', 'index.js')) &&
        isFile(join(target, 'node_modules', '@codex-dsh-bridge', 'shared', 'dist', 'index.js')) &&
        isFile(join(target, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'server', 'stdio.js'));
    } catch { return false; }
  };
  if (usable()) return { staged: false, dir: target };
  mkdirSync(dirname(dataDir), { recursive: true });
  const staging = join(dirname(dataDir), `.${RUNTIME_NAME}-staging-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    cpSync(join(runtimeRoot, 'app'), join(staging, 'app'), { recursive: true });
    const nm = join(staging, 'node_modules');
    mkdirSync(join(nm, '@codex-dsh-bridge'), { recursive: true });
    cpSync(join(runtimeRoot, 'vendor', '@codex-dsh-bridge', 'shared'), join(nm, '@codex-dsh-bridge', 'shared'), { recursive: true });
    for (const name of VENDORED) {
      const from = join(runtimeRoot, 'vendor', name);
      if (!isDir(from)) throw new Error(`插件内置运行时缺少依赖：${name}，请重新安装插件。`);
      cpSync(from, join(nm, name), { recursive: true });
    }
    cpSync(sourceStamp, join(staging, 'stamp.json'));
    protectDirectory(staging);
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return { staged: true, dir: target };
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

const isExecutableFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };

/** Prefer the real Node bundled with DSH Desktop; Electron's execPath is not a coordinator runtime. */
export function findNodeExecutable({
  env = process.env, execPath = process.execPath,
  isElectron = !!process.versions.electron, resourcesPath = process.resourcesPath,
} = {}) {
  if (!isElectron) return execPath;
  const exeName = isWindows ? 'node.exe' : 'node';
  const candidates = [];
  if (env.CODEX_DSH_BRIDGE_NODE) candidates.push(env.CODEX_DSH_BRIDGE_NODE);
  if (typeof resourcesPath === 'string' && resourcesPath) {
    candidates.push(join(resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', exeName));
  }
  if (env.DSH_NODE_EXECUTABLE) {
    candidates.push(join(dirname(env.DSH_NODE_EXECUTABLE), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', exeName));
  }
  if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, 'nodejs', exeName));
  const pathValue = env.PATH || env.Path || env.path || '';
  for (const dir of pathValue.split(delimiter).filter(Boolean)) candidates.push(join(dir, exeName));
  const found = candidates.find(isExecutableFile);
  if (!found) {
    throw new Error('未找到可用的 Node.js 24 运行时。请安装 Node.js 24+，或设置环境变量 CODEX_DSH_BRIDGE_NODE 后重试。');
  }
  return found;
}

function codexExecutable() {
  if (process.env.CODEX_EXE && existsSync(process.env.CODEX_EXE)) return process.env.CODEX_EXE;
  // Codex updates install versioned directories; prefer the newest codex.exe.
  const local = process.env.LOCALAPPDATA || '';
  if (local) {
    const candidates = [];
    const base = join(local, 'OpenAI', 'Codex', 'bin');
    try {
      for (const ent of readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory()) candidates.push(join(base, ent.name, 'codex.exe'));
      }
    } catch {}
    candidates.push(join(base, 'codex.exe'));
    const existing = candidates.filter(existsSync);
    if (existing.length) {
      existing.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
      return existing[0];
    }
  }
  return 'codex'; // resolved on PATH by the installer
}

const failure = (code, message, extra = {}) => ({ ok: false, status: null, code, message, staged: false, output: '', ...extra });

/**
 * Perform local-machine configuration after explicit user consent: register
 * Codex MCP + supervision skill, create any missing keys, and start the
 * coordinator. Never takes over a manifest owned by another installation.
 * Asynchronous: the installer runs in a child process and does not block DSH.
 */
export function runLocalConfigure(config = {}, options = {}) {
  const dataDir = defaultBridgeDataDir(config);
  const install = installationState(dataDir);
  if (install.kind === 'external' || install.kind === 'invalid') {
    return Promise.resolve(failure('EXISTING_INSTALLATION',
      install.kind === 'external'
        ? '检测到由原安装器或其他位置管理的既有桥安装；为避免破坏已有配置，插件不会接管。请继续使用原安装器完成检查或修复。'
        : '检测到无法识别的已有安装清单；为避免破坏已有配置，插件没有修改本机。请使用原安装器检查该数据目录。'));
  }
  let staged;
  try { staged = stageRuntime(dataDir); }
  catch (error) { return Promise.resolve(failure('RUNTIME_STAGING_FAILED', String(error?.message || error).slice(0, 300))); }
  let node;
  try { node = options.nodeExecutable || findNodeExecutable(); }
  catch (error) { return Promise.resolve(failure('NODE_RUNTIME_UNAVAILABLE', String(error?.message || error).slice(0, 300), { dir: staged.dir })); }

  const manage = join(staged.dir, 'app', 'scripts', 'manage.mjs');
  // --skip-plugin: DSH itself installed this bundle. --skip-build: dist is shipped.
  // Do NOT pass --skip-start: the coordinator must be started and verified.
  const args = [manage, 'install', '--skip-build', '--skip-plugin'];
  if (options.skipCodex) args.push('--skip-codex');
  if (options.adoptLegacy) args.push('--adopt-legacy-codex');
  if (!options.skipCodex) {
    const codex = options.codexPath || codexExecutable();
    if (codex && codex !== 'codex') args.push('--codex-path', codex);
  }
  const env = { ...process.env, ...(options.env || {}), CODEX_DSH_BRIDGE_DATA: dataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  if (config?.codexHome && !options.env?.CODEX_HOME) env.CODEX_HOME = resolve(String(config.codexHome));
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 120000;

  return new Promise((resolveResult) => {
    let output = '';
    let settled = false;
    let timedOut = false;
    const child = spawn(node, args, { cwd: join(staged.dir, 'app'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (chunk) => { output += chunk.toString('utf8'); if (output.length > 32000) output = output.slice(-32000); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const finish = (code, status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const clean = redact(output).trim();
      const tail = clean.slice(-2000);
      const ok = code === 0 && !timedOut;
      let message = '本机配置已完成，协调器已启动并登记到 Codex。';
      if (!ok) {
        const lastLine = clean.split('\n').map((line) => line.trim()).filter((line) => line && !/^\(node:\d+\)/.test(line) && !/^\(Use `node --trace-warnings/.test(line)).at(-1) || '';
        message = timedOut ? '本机配置超时，已停止等待；请检查本机安装状态后重试。'
          : (lastLine ? lastLine.slice(0, 600) : `本机配置失败（退出码 ${status ?? signal ?? 'unknown'}）。`);
      }
      resolveResult({ ok, status: status ?? null, code, message, staged: staged.staged, dir: staged.dir, output: tail });
    };
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeoutMs);
    child.on('error', (error) => finish('SPAWN_FAILED', null, error?.code || 'error'));
    child.on('close', (code, signal) => finish(code === 0 ? 0 : (code ?? 'EXIT_FAILED'), code, signal));
  });
}

const SECRET_PATTERNS = [
  /[A-Za-z0-9_-]{43,}/g,
  /Bearer\s+[A-Za-z0-9._~-]+/gi,
  /(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi,
];
const redact = (text) => {
  let out = String(text || '');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
};
export function sanitizeOutput(text) { return redact(text); }

export default {
  runtimeRootDir, runtimeAppDir, defaultBridgeDataDir, localReadiness, stageRuntime,
  findNodeExecutable, runLocalConfigure, sanitizeOutput,
};
