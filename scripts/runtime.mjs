import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const windows = process.platform === 'win32';
export const coordinator = join(root, 'packages/coordinator/dist/cli.js');
export const wrapper = join(root, 'scripts/mcp-wrapper.mjs');
export const keys = ['codex-binding-key', 'dsh-host-key'];
// Published DSH plugin package / bundle name (scoped on npm because the
// unscoped name is owned by another publisher). Data directories, ownership
// manifest, routes and MCP name remain unscoped for compatibility.
export const bundle = '@ztr66/codex-dsh-bridge';
export const dataName = 'codex-dsh-bridge';
export const manifestOwner = 'codex-dsh-bridge';
export const mcp = 'codex_dsh_bridge';

export const same = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
export const pathEq = (a, b) => !!a && !!b && same(resolve(a), resolve(b));
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function st(path) {
  try { return fs.lstatSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
export function plain(path, kind = 'file') {
  const stat = st(path);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !(kind === 'dir' ? stat.isDirectory() : stat.isFile()) ||
      (kind === 'file' && stat.nlink !== 1)) {
    throw new Error(`Expected a regular, unlinked ${kind}: ${path}`);
  }
  return true;
}
export function plainParents(path) {
  for (let p = path;; p = dirname(p)) {
    plain(p, 'dir');
    if (p === dirname(p)) break;
  }
}
export const cleanEnv = (extra) => {
  const env = { ...process.env, ...extra };
  const blocked = /^(?:NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|CODEX_DSH_BRIDGE_CLIENT_SECRET|CODEX_DSH_BRIDGE_CLIENT_ID|DSH_BRIDGE_TOKEN)$/i;
  for (const key of Object.keys(env)) if (env[key] === undefined || (blocked.test(key) && !Object.hasOwn(extra ?? {}, key))) delete env[key];
  return env;
};

export function run(command, args, { env, cwd = root, timeout = 120_000, binary = false } = {}) {
  const result = spawnSync(command, args, {
    env: cleanEnv(env), cwd, windowsHide: true, shell: false, timeout, maxBuffer: 24 * 1024 * 1024,
    ...(binary ? {} : { encoding: 'utf8' }),
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, error: result.error?.code };
}
export function requireRun(command, args, description, options) {
  const result = run(command, args, options);
  if (result.status !== 0) throw new Error(`${description} failed (${result.error ?? `exit ${result.status}`}). Native output was not echoed.`);
  return result.stdout;
}
const psPath = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
function ps(script, data) {
  const prefix = '$ErrorActionPreference="Stop"; [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); ' +
    '$p=$env:BRIDGE_INSPECT_INPUT | ConvertFrom-Json; ';
  const result = run(psPath, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prefix + script, 'utf16le').toString('base64')],
    { env: { BRIDGE_INSPECT_INPUT: JSON.stringify(data), PSModulePath: undefined }, timeout: 15_000 });
  if (result.status !== 0) {
    const code = result.stderr?.match(/FullyQualifiedErrorId\s*:\s*([\w.,-]+)/)?.[1].split('_x000D_')[0];
    throw new Error(`Local Windows ownership check failed (${result.error ?? code ?? `exit ${result.status}`}).`);
  }
  return result.stdout.trim();
}

// Set an owner-only inheritable DACL before a credential or manifest is written.
// Existing directories must already be private (unless completely empty); no broad ACL repair.
export function privatePath(path, kind = 'file', initialize = false) {
  if (!plain(path, kind)) throw new Error(`Private ${kind} is missing: ${basename(path)}`);
  if (windows) {
    const ok = ps(`
      $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
      if ($p.initialize) {
        $acl=New-Object Security.AccessControl.DirectorySecurity
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true,$false)
        $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
        [IO.Directory]::SetAccessControl($p.path,$acl)
      }
      $acl=if ($p.dir) { [IO.Directory]::GetAccessControl($p.path) } else { [IO.File]::GetAccessControl($p.path) }
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { 'unsafe'; exit }
      $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
      if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or
          $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { 'unsafe'; exit }
      if ($p.dir -and (-not $acl.AreAccessRulesProtected -or $rules[0].InheritanceFlags -ne 3 -or
          $rules[0].PropagationFlags -ne 0)) { 'unsafe'; exit }
      'private'`, { path, initialize, dir: kind === 'dir' });
    if (ok !== 'private') throw new Error(`Unsafe Windows owner/ACL on bridge ${kind}: ${basename(path)}`);
  } else {
    if (initialize) fs.chmodSync(path, 0o700);
    const stat = fs.statSync(path);
    if (stat.uid !== process.getuid() || stat.mode & 0o077 || (kind === 'dir' && (stat.mode & 0o700) !== 0o700)) {
      throw new Error(`Unsafe owner or mode on bridge ${kind}: ${basename(path)}`);
    }
  }
}

export function directories(env = process.env) {
  const local = env.LOCALAPPDATA || join(homedir(), 'AppData/Local');
  const expand = (p) => resolve(p.replace(/^~(?=[/\\]|$)/, homedir()));
  const data = expand(env.CODEX_DSH_BRIDGE_DATA?.trim() || join(local, dataName));
  const codexHome = expand(env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
  const dshHome = expand(env.DSH_HOME?.trim() || join(homedir(), '.dsh'));
  const contains = (a, b) => { const r = relative(a, b); return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  if ([root, homedir(), codexHome, dshHome].some((p) => contains(data, p)) ||
      [codexHome, dshHome].some((p) => contains(p, data))) {
    throw new Error('Use a dedicated bridge data directory separate from the project root and user/profile configuration.');
  }
  return { data, codexHome, dshHome };
}
export function readJson(path) { return JSON.parse(fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
export function writeJson(path, obj) {
  const temp = join(dirname(path), `.bridge-new-${randomBytes(12).toString('hex')}`);
  fs.writeFileSync(temp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try { plain(path); fs.renameSync(temp, path); } finally { if (st(temp)) fs.unlinkSync(temp); }
}
export function keyFile(data, name, create = false) {
  const path = join(data, name);
  if (!plain(path) && create) fs.writeFileSync(path, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  privatePath(path);
  const text = fs.readFileSync(path, 'latin1');
  const match = /^([A-Za-z0-9_-]{43})(?:\r?\n)?(?![\s\S])/.exec(text);
  if (!match || Buffer.from(match[1], 'base64url').toString('base64url') !== match[1]) {
    throw new Error(`Invalid private credential format: ${name}`);
  }
  return match[1];
}
export function prepareData(data) {
  plainParents(data);
  if (!plain(data, 'dir')) {
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    privatePath(data, 'dir', true);
  } else {
    try { privatePath(data, 'dir'); } catch (e) {
      if (fs.readdirSync(data).length !== 0) throw e;
      privatePath(data, 'dir', true);
    }
  }
}

function executable(path) {
  try { return fs.statSync(path).isFile(); } catch { return false; }
}
function findOnPath(name) {
  const suffixes = windows ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    if (!isAbsolute(dir)) continue;
    for (const ext of suffixes) {
      const path = join(dir, name + ext);
      if (executable(path)) return path;
    }
  }
}
const launcher = (path, npmPackage, jsEntry) => {
  if (!path || !executable(path)) return;
  if (/\.[cm]?js$/i.test(path)) return { command: process.execPath, args: [path] };
  if (!windows || /\.exe$/i.test(path)) return { command: path, args: [] };
  // Resolve the JS entry of the standard npm .cmd shim without shell concatenation.
  const js = join(dirname(path), 'node_modules', npmPackage, jsEntry);
  if (executable(js)) return { command: process.execPath, args: [js] };
};
export function getCodex(override) {
  const npm = ['@openai/codex', 'bin/codex.js'];
  if (override) {
    const chosen = launcher(resolve(override), ...npm);
    if (chosen) return chosen;
    throw new Error('The explicit -CodexPath is not a supported executable or npm CLI entry.');
  }
  const path = launcher(findOnPath('codex'), ...npm);
  if (path) return path;
  if (process.env.LOCALAPPDATA) {
    const dir = join(process.env.LOCALAPPDATA, 'OpenAI/Codex/bin');
    const candidates = [join(dir, 'codex.exe')];
    if (st(dir)?.isDirectory()) for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(join(dir, entry.name, 'codex.exe'));
    }
    const found = candidates.filter(executable).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (found) return launcher(found, ...npm);
  }
  throw new Error('Codex CLI not found. Install it or pass -CodexPath.');
}
export function getDsh(override) {
  const npm = ['@deepseek-ai/dsh', 'lib/bin.js'];
  if (override) {
    const chosen = launcher(resolve(override), ...npm);
    if (chosen) return chosen;
    throw new Error('The explicit -DshPath is not a supported executable or npm CLI entry.');
  }
  const anchor = process.env.DSH_INSTALL_DIR;
  const electron = process.env.DSH_NODE_EXECUTABLE;
  if (anchor && electron && /(?:^|[\\/])app\.asar(?:[\\/]|$)/i.test(anchor) && executable(electron)) {
    const bundled = join(dirname(electron), 'resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs');
    return { command: electron, args: [join(root, 'scripts/dsh-carrier.cjs')],
      env: { ELECTRON_RUN_AS_NODE: '1', BRIDGE_DSH_ANCHOR: anchor, BRIDGE_PNPM_NODE: process.execPath,
        BRIDGE_PNPM_CLI: executable(bundled) ? bundled : undefined } };
  }
  if (anchor) {
    const chosen = launcher(join(anchor, 'lib/bin.js'), ...npm);
    if (chosen) return chosen;
  }
  const path = launcher(findOnPath('dsh'), ...npm);
  if (path) return path;
  throw new Error('DSH CLI not found. Run from the installed Harness shell or pass -DshPath.');
}
export function getNpm() {
  const siblings = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const cli = siblings.find(executable);
  const path = cli ? { command: process.execPath, args: [cli] } : launcher(findOnPath('npm'), 'npm', 'bin/npm-cli.js');
  if (!path) throw new Error('npm CLI not found next to Node.js or on PATH.');
  return path;
}
export function invoke(tool, args, options) {
  return run(tool.command, [...tool.args, ...args], { ...options, env: { ...tool.env, ...options?.env } });
}
export function requireTool(tool, args, description, options) {
  return requireRun(tool.command, [...tool.args, ...args], description, { ...options, env: { ...tool.env, ...options?.env } });
}

export function readEndpoint(data) {
  const file = join(data, 'endpoint.json');
  if (!plain(file)) return;
  privatePath(file);
  const endpoint = readJson(file);
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(endpoint?.url || '')?.[1];
  if (!port || Number(port) > 65535 || endpoint.version !== 1 || !Number.isSafeInteger(endpoint.pid) || endpoint.pid <= 4) {
    throw new Error('Invalid coordinator endpoint metadata; no request or process action was made.');
  }
  return endpoint;
}

// Parse only the quoting used by argv for these paths. Reject unfamiliar quoting rather than guess.
function commandParts(line) {
  const parts = [];
  const re = /\s*(?:"([^"\r\n]*)"|([^"\s]+))(?=\s|$)/gy;
  let used = 0;
  for (let match; (match = re.exec(line));) { parts.push(match[1] ?? match[2]); used = re.lastIndex; }
  return line.slice(used).trim() ? [] : parts;
}
function processSnapshot(pid, compareAndStop) {
  if (windows) {
    const raw = ps(`
      $c=Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$p.pid)
      if (-not $c) { 'null'; exit }
      $snapshot=@{exe=$c.ExecutablePath; line=$c.CommandLine; created=$c.CreationDate.ToUniversalTime().Ticks.ToString()}
      if ($p.stop) {
        if ($snapshot.created -ne $p.stop.created -or $snapshot.exe -cne $p.stop.exe -or
            $snapshot.line -cne $p.stop.line) { throw 'Process identity changed' }
        $target=Get-Process -Id $p.pid
        $null=$target.Handle
        if ([Math]::Abs($target.StartTime.ToUniversalTime().Ticks - [long]$snapshot.created) -gt 100) { throw 'Process identity changed' }
        $target.Kill()
        if (-not $target.WaitForExit(5000)) { throw 'Bridge process did not exit' }
      }
      $snapshot | ConvertTo-Json -Compress`, { pid, stop: compareAndStop });
    return JSON.parse(raw);
  }
  if (process.platform === 'linux') {
    const prefix = `/proc/${pid}`;
    try {
      const exe = fs.readlinkSync(`${prefix}/exe`);
      const parts = fs.readFileSync(`${prefix}/cmdline`, 'utf8').split('\0').slice(0, -1);
      const created = fs.readFileSync(`${prefix}/stat`, 'utf8').split(') ').at(-1).split(' ')[19];
      return { exe, parts, created };
    } catch (e) { if (e.code === 'ENOENT' || e.code === 'ESRCH') return null; throw e; }
  }
  throw new Error('Safe coordinator process verification is unavailable on this platform.');
}
export function ownedProcess(data, endpoint) {
  const snapshot = processSnapshot(endpoint.pid);
  if (!snapshot) return { state: 'stale' };
  const args = windows ? commandParts(snapshot.line || '') : snapshot.parts;
  if (!snapshot.exe || !pathEq(snapshot.exe, process.execPath) || args.length !== 4 ||
      !(pathEq(args[0], process.execPath) || same(args[0], basename(process.execPath))) ||
      !isAbsolute(args[1]) || !pathEq(args[1], coordinator) || args[2] !== '--data-dir' ||
      !isAbsolute(args[3]) || !pathEq(args[3], data)) return { state: 'foreign' };
  return { state: 'owned', snapshot };
}
export function stopOwned(data, endpoint) {
  const { state, snapshot } = ownedProcess(data, endpoint);
  if (state !== 'owned') return state;
  if (!windows) throw new Error('Automatic PID-safe termination is supported on Windows only; stop the verified coordinator normally.');
  processSnapshot(endpoint.pid, snapshot);
  return 'stopped';
}
export function probe(endpoint, route = '/v1/health', opts = {}) {
  // The endpoint is syntactically loopback-only; a direct socket never uses a proxy or follows redirects.
  return new Promise((resolve) => {
    const req = request(endpoint.url, { path: route, method: opts.method ?? 'GET', agent: false,
      signal: AbortSignal.timeout(1500), headers: { ...opts.headers,
        ...(opts.body ? { 'content-length': Buffer.byteLength(opts.body) } : {}) } }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) res.destroy();
        else chunks.push(chunk);
      });
      res.on('error', () => resolve({ status: 0 }));
      res.on('close', () => resolve({ status: res.complete ? res.statusCode : 0 }));
      res.on('end', () => {
        let json;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', () => resolve({ status: 0 }));
    req.end(opts.body);
  });
}
export function launch(data) {
  const child = spawn(process.execPath, [coordinator, '--data-dir', data], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: root,
    env: cleanEnv({ CODEX_DSH_BRIDGE_DATA: data }),
  });
  child.on('error', () => {});
  child.unref();
  return child;
}
