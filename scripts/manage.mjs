import * as fs from 'node:fs';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  root, windows, bundle, manifestOwner, mcp, coordinator, wrapper, keys, directories, st, plain, plainParents, privatePath,
  readJson, writeJson, hash, pathEq, keyFile, prepareData, getCodex, getDsh, getNpm, invoke, requireTool,
  requireRun, readEndpoint, ownedProcess, stopOwned, launch, probe,
} from './runtime.mjs';

const skillName = 'dsh-orchestrator';
const legacySkillHash = '91fb33b138b58775c2cce0ca311ace6ab84ebafb0dc3a1ccfbd79460c7533746';
const ownership = 'codex-dsh-bridge-install.json';
const defaultName = process.env.DSH_PROFILE?.trim() || 'desktop';
const profiles = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const log = (msg) => console.log(`[bridge] ${msg}`);
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const { data, codexHome, dshHome } = directories();
const manifestPath = join(data, ownership);
const skillDir = join(codexHome, 'skills', skillName);
const skillFile = join(skillDir, 'SKILL.md');
const databaseFiles = ['bridge.sqlite', 'bridge.sqlite-wal', 'bridge.sqlite-shm', 'bridge.sqlite-journal'];

function argumentsFor([action, ...args]) {
  const switches = {
    install: ['skip-build', 'skip-codex', 'skip-plugin', 'skip-start', 'adopt-legacy-codex'],
    uninstall: ['purge-data', 'keep-codex-skill', 'desktop-removed'],
    doctor: ['skip-codex', 'skip-plugin'],
  };
  if (!Object.hasOwn(switches, action)) throw new Error('Use install, uninstall, or doctor.');
  const values = ['codex-path', 'dsh-path', 'dsh-profile', ...(action === 'install' ? ['plugin-tarball'] : [])];
  const out = { action };
  while (args.length) {
    const flag = args.shift().slice(2);
    if (switches[action].includes(flag)) out[flag] = true;
    else if (values.includes(flag) && args.length) out[flag] = args.shift();
    else throw new Error(`Unexpected or incomplete option: ${flag}`);
  }
  if (out['dsh-profile'] !== undefined && !profiles.test(out['dsh-profile'])) throw new Error('Invalid DSH profile name.');
  if (out['adopt-legacy-codex'] && out['skip-codex']) throw new Error('-AdoptLegacyCodex cannot be combined with -SkipCodex.');
  return out;
}
const opt = argumentsFor(process.argv.slice(2));
let state;

function readState() {
  if (!plain(manifestPath)) return;
  privatePath(manifestPath);
  const value = readJson(manifestPath);
  if (value?.schema !== 1 || value.owner !== manifestOwner || !pathEq(value.project, root) || !pathEq(value.data, data)) {
    throw new Error('The installation manifest belongs to another installation or is unsupported. No registrations were changed.');
  }
  return value;
}
function save() { writeJson(manifestPath, state); }
function insistRecordedLocations() {
  if (state.codex && !pathEq(state.codex.home, codexHome)) throw new Error('Select the recorded CODEX_HOME before managing this installation.');
  if (state.dsh && state.dsh.name !== 'desktop' && !pathEq(state.dsh.home, dshHome)) throw new Error('Select the recorded DSH_HOME before managing this installation.');
  if (opt['dsh-profile'] && state.dsh && opt['dsh-profile'].toLowerCase() !== state.dsh.name.toLowerCase()) {
    throw new Error('The selected DSH profile differs from the managed profile. Use another bridge data directory for a second profile.');
  }
}
function withLock(fn) {
  const lock = join(data, '.bridge-management.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx', 0o600); }
  catch (e) { if (e.code === 'EEXIST') throw new Error('Bridge management is locked. If interrupted, check that no installer is running before removing .bridge-management.lock.'); throw e; }
  return Promise.resolve().then(fn).finally(() => { fs.closeSync(fd); fs.unlinkSync(lock); });
}

function codexEndpoint(tool) {
  const output = requireTool(tool, ['mcp', 'list', '--json'], 'Codex MCP inventory', { env: { CODEX_HOME: codexHome } });
  const rows = JSON.parse(output);
  if (!Array.isArray(rows) || !rows.every((row) => typeof row?.name === 'string')) {
    throw new Error('Unexpected Codex MCP inventory format. No registration change was attempted.');
  }
  const selected = rows.filter((row) => row.name === mcp);
  if (selected.length > 1) throw new Error('Ambiguous Codex MCP registration; no changes made.');
  if (!selected.length) return;
  const info = JSON.parse(requireTool(tool, ['mcp', 'get', '--json', mcp], 'Codex MCP entry details', { env: { CODEX_HOME: codexHome } }));
  if (info?.name !== mcp) throw new Error('Unexpected Codex MCP entry format.');
  return info;
}
function registrationDefaults(reg) {
  const row = reg?.transport;
  return row?.type === 'stdio' && Array.isArray(row.args) && row.env && Object.keys(row.env).length === 1 &&
    pathEq(row.env.CODEX_DSH_BRIDGE_DATA, data) && !row.env_vars?.length && !row.cwd &&
    reg.enabled === true && reg.disabled_reason == null && reg.required == null && reg.startup_timeout_sec == null &&
    reg.tool_timeout_sec == null && reg.enabled_tools == null && reg.disabled_tools == null;
}
function bindingMatches(reg, saved) {
  const row = reg?.transport;
  return !!registrationDefaults(reg) && pathEq(row.command, saved?.command) &&
    row.args.length === 1 && pathEq(row.args[0], wrapper) && codexTomlShape(true);
}
function codexTomlShape(managed) {
  // Native get exposes tool allow/deny lists but not every policy flag (e.g. `required`).
  // Adopt only the original `codex mcp add` serialization; never edit TOML directly.
  const path = join(codexHome, 'config.toml');
  if (!plain(path)) return false;
  const rows = fs.readFileSync(path, 'utf8').split(/\r?\n/);
  let mode = '';
  const seen = new Set();
  for (const raw of rows) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line === `[mcp_servers.${mcp}]` || line === `[mcp_servers.${mcp}.env]`) {
      if (seen.has(line)) return false;
      seen.add(line);
      mode = line.endsWith('.env]') ? 'env' : 'server';
      continue;
    }
    if (line.startsWith('[')) mode = '';
    if (mode === 'server' || mode === 'env') {
      const key = (managed && mode === 'server' && /^args\s*=/.test(line)) ? 'args' :
        mode === 'server' ? 'command' : 'CODEX_DSH_BRIDGE_DATA';
      const grammar = key === 'args' ? /^args\s*=\s*\[.*\]$/ : new RegExp(`^${key}\\s*=\\s*(['"])(?!['"]{2}).*\\1$`);
      if (seen.has(key) || !grammar.test(line)) return false;
      seen.add(key);
    } else if (line.includes(mcp)) return false; // Dotted/quoted/inline declaration or unknown ownership.
  }
  return seen.size === (managed ? 5 : 4);
}
function legacyBindingMatches(reg) {
  const expected = join(data, 'mcp.cmd');
  if (!windows || !registrationDefaults(reg) || reg.transport.args.length || !pathEq(reg.transport.command, expected) || !plain(expected)) return false;
  const file = fs.readFileSync(expected, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  const bridge = join(root, 'packages/mcp-server/dist/index.js');
  const legacy = `@echo off\n"${process.execPath}" "${bridge}" %*`;
  return (file === legacy || file === legacy + '\n') && codexTomlShape(false);
}
const nativeCodex = (tool, args, description) => requireTool(tool, ['mcp', ...args], description, { env: { CODEX_HOME: codexHome } });
function planCodex(tool) {
  plainParents(skillDir);
  const old = state.codex;
  const reg = codexEndpoint(tool);
  const legacy = !old && !!opt['adopt-legacy-codex'] && legacyBindingMatches(reg);
  if (reg && !bindingMatches(reg, old?.mcp) && !legacy) throw new Error(`Codex MCP name ${mcp} already exists or was changed; it was not replaced.`);
  if (opt['adopt-legacy-codex'] && !old && !legacy) throw new Error('A matching legacy Codex registration was not found; nothing was adopted.');
  const bytes = fs.readFileSync(join(root, 'skills', skillName, 'SKILL.md'));
  const current = plain(skillFile) ? hash(fs.readFileSync(skillFile)) : undefined;
  // A legacy adoption may encounter either the previously shipped skill or one
  // already updated to the current delivered source; both are safe to manage.
  if (current && current !== old?.skillHash && !(legacy && (current === legacySkillHash || current === hash(bytes)))) throw new Error('Codex skill name already exists or was changed; it was not replaced.');
  if (current && current !== hash(bytes) && !legacy) throw new Error('Managed skill source changed. Uninstall the old copy before installing the new version.');
  return { old, reg, bytes, current, legacy };
}
function installCodex(tool, plan) {
  const { old, reg, bytes, current, legacy } = plan;
  const owned = { home: codexHome, mcp: { command: old?.mcp?.command ?? process.execPath }, skillHash: current ?? hash(bytes) };
  if (!reg) owned.mcp.command = process.execPath;
  state.codex = owned;
  save(); // Intent is persisted before native writes for interrupted-operation recovery.
  function rollback() {
    if (!current && plain(skillFile) && hash(fs.readFileSync(skillFile)) === owned.skillHash) {
      fs.unlinkSync(skillFile); removeIfEmpty(skillDir);
    }
    if (!reg || legacy) {
      const created = codexEndpoint(tool);
      if (bindingMatches(created, owned.mcp)) nativeCodex(tool, ['remove', mcp], 'Codex MCP rollback');
      else if (created && !(legacy && legacyBindingMatches(created))) throw new Error('Codex MCP registration changed during rollback; left untouched.');
      if (legacy && !codexEndpoint(tool)) {
        nativeCodex(tool, ['add', mcp, '--env', `CODEX_DSH_BRIDGE_DATA=${data}`, '--', join(data, 'mcp.cmd')], 'Legacy Codex MCP restore');
        if (!legacyBindingMatches(codexEndpoint(tool))) throw new Error('Legacy Codex MCP rollback could not be verified.');
      }
    }
    state.codex = old; save();
  }
  try {
    if (legacy) {
      if (!legacyBindingMatches(codexEndpoint(tool))) throw new Error('Legacy Codex MCP entry changed during installation; it was left untouched.');
      nativeCodex(tool, ['remove', mcp], 'Legacy Codex MCP remove');
    }
    if (!reg || legacy) {
      // Never remove blindly in order to add. Check for collisions immediately before using the native command.
      if (codexEndpoint(tool)) throw new Error('Codex MCP name appeared during installation; it was not replaced.');
      nativeCodex(tool, ['add', mcp, '--env', `CODEX_DSH_BRIDGE_DATA=${data}`, '--', process.execPath, wrapper], 'Codex MCP add');
      if (!bindingMatches(codexEndpoint(tool), owned.mcp)) throw new Error('Codex did not persist the expected MCP registration.');
    }
    if (!current) {
      plainParents(skillDir);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(skillFile, bytes, { flag: 'wx', mode: 0o600 });
    }
  } catch (err) {
    try { rollback(); } catch { throw new Error(`${err.message} Rollback needs manual review; ownership manifest was retained.`); }
    throw err;
  }
  log('Codex MCP and supervision skill verified; no other Codex settings were managed.');
  return rollback;
}
function removeIfEmpty(dir) {
  if (!plain(dir, 'dir')) return;
  try { fs.rmdirSync(dir); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
}
function planUninstallCodex() {
  const old = state.codex;
  if (!old) return;
  plainParents(skillDir);
  const tool = old.mcp ? getCodex(opt['codex-path']) : undefined;
  const row = tool ? codexEndpoint(tool) : undefined;
  if (row && !bindingMatches(row, old.mcp)) throw new Error('Codex MCP registration differs from the ownership manifest; it was left untouched.');
  if (old.skillHash && !opt['keep-codex-skill']) {
    if (!validHash(old.skillHash)) throw new Error('Invalid skill ownership digest.');
    if (plain(skillFile) && hash(fs.readFileSync(skillFile)) !== old.skillHash) {
      throw new Error('Codex skill was changed; it was left untouched.');
    }
  }
  return tool;
}
function uninstallCodex(tool) {
  const old = state.codex;
  if (!old) return;
  plainParents(skillDir);
  if (old.mcp) {
    const row = codexEndpoint(tool);
    if (row && !bindingMatches(row, old.mcp)) throw new Error('Codex MCP registration differs from the ownership manifest; it was left untouched.');
    if (row) {
      nativeCodex(tool, ['remove', mcp], 'Codex MCP remove');
      if (codexEndpoint(tool)) throw new Error('Codex MCP removal could not be verified.');
    }
    delete old.mcp; save();
  }
  if (old.skillHash && !opt['keep-codex-skill']) {
    if (!validHash(old.skillHash)) throw new Error('Invalid skill ownership digest.');
    if (plain(skillFile)) {
      if (hash(fs.readFileSync(skillFile)) !== old.skillHash) throw new Error('Codex skill was changed; it was left untouched.');
      fs.unlinkSync(skillFile);
      removeIfEmpty(skillDir); // Unrelated files in the same skill directory are never removed.
    }
    delete old.skillHash;
  }
  if (!old.mcp && !old.skillHash) delete state.codex;
  save();
}

function dshRegistration(profile) {
  const dir = join(dshHome, 'profiles', profile);
  plainParents(dir);
  const file = join(dir, 'package.json');
  if (!plain(file)) return {};
  const pkg = readJson(file);
  return { spec: pkg.dependencies?.[bundle] ?? pkg.devDependencies?.[bundle] ?? pkg.optionalDependencies?.[bundle],
    selected: Array.isArray(pkg.dsh?.profile?.bundles) && pkg.dsh.profile.bundles.includes(bundle), dir };
}
function matchesBundle(reg, saved) {
  if (!saved?.tarball || !reg.spec?.startsWith('file:') || !reg.dir) return false;
  return pathEq(resolve(reg.dir, reg.spec.slice(5)), saved.tarball);
}
const nativeDsh = (tool, profile, args, description) => requireTool(tool, ['plugin', '--profile', profile, ...args],
  description, { env: { DSH_HOME: dshHome, npm_config_ignore_scripts: 'true' } });
function selectProfile() {
  const profile = state?.dsh?.name ?? opt['dsh-profile'] ?? defaultName;
  if (!profiles.test(profile)) throw new Error('Invalid DSH profile name.');
  return profile.toLowerCase() === 'desktop' ? 'desktop' : profile;
}
function planDsh(profile, tool) {
  if (profile === 'desktop') return;
  const reg = dshRegistration(profile);
  if ((reg.spec || reg.selected) && !matchesBundle(reg, state.dsh)) {
    throw new Error('A bundle with this name already exists in the selected DSH profile; it was not replaced.');
  }
  if (!state.dsh && !reg.spec) requireTool(tool, ['--version'], 'DSH CLI discovery');
}
function tarManifest(tarball, verifyData = false) {
  if (!plain(tarball)) throw new Error('The local plugin archive was not found.');
  const tar = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32/tar.exe') : 'tar';
  const inspect = (path) => requireRun(tar, ['-xOf', tarball, path], 'Inspect plugin archive');
  const pkg = JSON.parse(inspect('package/package.json'));
  if (pkg.name !== bundle || typeof pkg.version !== 'string' || !pkg.dsh?.bundle?.patch) {
    throw new Error(`Expected the ${bundle} DSH bundle in the archive.`);
  }
  if (verifyData) {
    if (pkg.dsh.bundle.patch !== './cordis.patch.yml') throw new Error('Unrecognized patch path in the supplied bridge archive.');
    const patch = inspect('package/cordis.patch.yml');
    const setting = /^        dataDir:\s+(.+)\r?$/m.exec(patch)?.[1].trim();
    const configured = setting ? JSON.parse(setting) : directories({ ...process.env, CODEX_DSH_BRIDGE_DATA: undefined }).data;
    if (typeof configured !== 'string' || !pathEq(configured, data)) {
      throw new Error('The supplied plugin archive targets another bridge data directory; use the built-in staging path instead.');
    }
  }
}
function stagedInfo(tarball, desktopPath) {
  return { tarball, desktopPath, archiveHash: hash(fs.readFileSync(tarball)) };
}
function verifyStage(staged) {
  if (!validHash(staged?.archiveHash) || !plain(staged.tarball) || hash(fs.readFileSync(staged.tarball)) !== staged.archiveHash) {
    throw new Error('The staged DSH archive is missing or has changed; native registration was not changed.');
  }
}
function stageBundle() {
  const ownedStage = join(data, 'bundle-stage');
  plainParents(ownedStage);
  fs.mkdirSync(ownedStage, { recursive: true });
  const stage = fs.mkdtempSync(join(ownedStage, 'package-'));
  if (opt['plugin-tarball']) {
    const source = resolve(opt['plugin-tarball']);
    tarManifest(source, true);
    const tarball = join(stage, 'bridge.tgz');
    fs.copyFileSync(source, tarball, fs.constants.COPYFILE_EXCL);
    return stagedInfo(tarball, tarball);
  }
  const source = join(root, 'packages/dsh-plugin');
  const local = join(stage, 'bundle');
  fs.mkdirSync(local);
  for (const name of ['package.json', 'index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'lib', 'locale', 'docs']) {
    const from = join(source, name);
    if (!st(from)) continue;
    fs.cpSync(from, join(local, name), { recursive: true, force: false, errorOnExist: true,
      filter: (path) => {
        const stat = st(path);
        if (!stat || (!stat.isDirectory() && !plain(path))) throw new Error('Unexpected plugin source file.');
        return true;
      } });
  }
  // `npm pack` here must not emit the bundled runtime a second time: the
  // bootstrap flow installs the already-built package, and the generated
  // runtime/ directory is only needed in the published tarball.
  const keep = ['README.md', 'LICENSE'];
  for (const name of keep) {
    const from = join(source, name);
    if (st(from)) fs.copyFileSync(from, join(local, name));
  }
  // npm always includes a few conventional files even without `files`; the
  // package.json copied above keeps `files` pointing at runtime/** which is not
  // present in this small staging folder, so npm would otherwise include it.
  const patch = join(local, 'cordis.patch.yml');
  const original = fs.readFileSync(patch, 'utf8');
  if ((original.match(/^        dashboard: true\s*$/gm) ?? []).length !== 1 || /^\s+dataDir:/m.test(original)) {
    throw new Error('Unexpected bridge bundle patch shape; cannot configure its local data directory safely.');
  }
  fs.writeFileSync(patch, original.replace(/^        dashboard: true[^\S\r\n]*$/m,
    () => `        dashboard: true\n        dataDir: ${JSON.stringify(data)}`));
  // Never create the generated runtime/ payload during installer staging.
  const stagingManifest = join(local, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(stagingManifest, 'utf8'));
  manifest.files = (manifest.files ?? []).filter((entry) => entry !== 'runtime/**' && entry !== 'runtime');
  delete manifest.scripts?.prepack;
  fs.writeFileSync(stagingManifest, JSON.stringify(manifest, null, 2) + '\n');
  const output = requireTool(getNpm(), ['pack', local, '--ignore-scripts', '--json', '--pack-destination', stage], 'Pack DSH bridge bundle');
  const pack = JSON.parse(output);
  const name = pack[0]?.filename;
  if (!name || basename(name) !== name) throw new Error('Unexpected npm pack result.');
  const tarball = join(stage, name);
  tarManifest(tarball);
  // Both Desktop and the non-Desktop CLI consume the exact same verified archive.
  return stagedInfo(tarball, tarball);
}
function installDsh(profile, tool) {
  const old = state.dsh;
  if (profile === 'desktop') {
    if (!old) {
      const staged = stageBundle();
      state.dsh = { name: profile, kind: 'desktop-handoff', ...staged };
      save();
    }
    verifyStage(state.dsh);
    log(`Desktop not modified. In DSH Plugins > Add plugin, install this local bundle through the running manager: ${state.dsh.desktopPath}`);
    log('Desktop activation is not verified; check the native manager outcome (and restart only if it requests one).');
    return () => { state.dsh = old; save(); };
  }
  const prior = dshRegistration(profile);
  if (prior.spec || prior.selected) {
    if (!matchesBundle(prior, old) || !prior.selected) throw new Error('DSH bundle registration changed; it was not replaced.');
    log(`Native DSH bundle registration already verified for profile ${profile}.`);
    return () => {};
  }
  const staged = old ?? stageBundle();
  verifyStage(staged);
  const { tarball, archiveHash } = staged;
  state.dsh = { name: profile, kind: 'native-cli', home: dshHome, tarball, archiveHash };
  save();
  function rollback() {
    const reg = dshRegistration(profile);
    if (reg.spec || reg.selected) {
      if (!matchesBundle(reg, state.dsh)) throw new Error('The DSH bundle changed during rollback; it was left untouched.');
      nativeDsh(tool, profile, ['remove', bundle], 'DSH bundle rollback');
      const after = dshRegistration(profile);
      if (after.spec || after.selected) throw new Error('Native DSH rollback could not be verified.');
    }
    state.dsh = old; save();
  }
  try {
    const current = dshRegistration(profile);
    if (current.spec || current.selected) throw new Error('A DSH bundle appeared during installation; it was not replaced.');
    nativeDsh(tool, profile, ['add', `file:${tarball}`, '--ignore-scripts'], 'Native DSH bundle add');
    const after = dshRegistration(profile);
    if (!matchesBundle(after, state.dsh) || !after.selected) throw new Error('Native DSH add did not persist the expected bundle selection.');
  } catch (err) {
    try { rollback(); } catch { throw new Error(`${err.message} Rollback needs manual review; ownership manifest was retained.`); }
    throw err;
  }
  log(`Native DSH bundle registered for profile ${profile}; activation occurs through that profile's normal startup.`);
  return rollback;
}
function uninstallDsh() {
  const owned = state.dsh;
  if (!owned) return;
  if (owned.name === 'desktop') {
    if (!opt['desktop-removed']) {
      log('Desktop not modified. If installed, remove the bridge bundle with DSH Plugins; after verifying removal, rerun with -DesktopRemoved.');
      return;
    }
  } else {
    const reg = dshRegistration(owned.name);
    if (reg.spec || reg.selected) {
      if (!matchesBundle(reg, owned)) throw new Error('DSH bundle differs from the ownership manifest; it was left untouched.');
      const tool = getDsh(opt['dsh-path']);
      nativeDsh(tool, owned.name, ['remove', bundle], 'Native DSH bundle remove');
      const after = dshRegistration(owned.name);
      if (after.spec || after.selected) throw new Error('Native DSH bundle removal could not be verified.');
    }
  }
  delete state.dsh; save();
}

async function coordinatorIdentity(ep) {
  const client = randomBytes(32).toString('base64url');
  const response = await probe(ep, '/v1/codex/challenge', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_nonce: client }) });
  const { nonce, proof } = response.json?.data ?? {};
  const is32 = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s) &&
    Buffer.from(s, 'base64url').toString('base64url') === s;
  if (response.status !== 200 || response.json?.ok !== true || !is32(nonce) || !is32(proof)) return false;
  const wanted = createHmac('sha256', Buffer.from(keyFile(data, keys[0]), 'base64url'))
    .update(JSON.stringify(['codex-dsh-bridge-auth-v2', 'challenge', ep.url, client, nonce])).digest();
  return timingSafeEqual(wanted, Buffer.from(proof, 'base64url'));
}
async function startCoordinator() {
  const path = join(data, 'endpoint.json');
  for (const name of databaseFiles) {
    const file = join(data, name);
    if (plain(file)) privatePath(file);
  }
  const old = readEndpoint(data);
  if (old) {
    const proc = ownedProcess(data, old);
    if (proc.state === 'foreign') throw new Error('Endpoint refers to an unrelated PID; no signal was sent.');
    if (proc.state === 'owned') {
      if (await coordinatorIdentity(old)) return;
      throw new Error('The recorded coordinator is running but its installation proof could not be verified; it was left running.');
    }
    fs.unlinkSync(path);
  }
  const child = launch(data);
  try {
    for (let i = 0; i < 60; i++) {
      if (st(path)) {
        const ep = readEndpoint(data);
        if (ep?.pid === child.pid && await coordinatorIdentity(ep)) {
          log('Bridge coordinator started on a verified loopback endpoint.');
          return;
        }
      }
      if (child.exitCode !== null) break;
      await sleep(150);
    }
    throw new Error('Coordinator startup could not be verified.');
  } catch (err) {
    // This ChildProcess handle is owned by this invocation; do not signal a PID from metadata here.
    child.kill();
    throw err;
  }
}
function ensureBuild() {
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  if (!opt['skip-build']) {
    if (!plain(tsc)) throw new Error('Build dependencies not installed. Run npm ci in the bridge project.');
    for (const name of ['shared', 'coordinator', 'mcp-server']) {
      requireRun(process.execPath, [tsc, '-p', join(root, `packages/${name}/tsconfig.json`)], `Build ${name}`);
    }
  }
  if ((!opt['skip-start'] && !plain(coordinator)) || (!opt['skip-codex'] && !plain(join(root, 'packages/mcp-server/dist/index.js')))) {
    throw new Error('Bridge build artifacts are missing; run without -SkipBuild.');
  }
}
async function install() {
  ensureBuild();
  prepareData(data);
  return withLock(async () => {
    state = readState() ?? { schema: 1, owner: manifestOwner, project: root, data, id: randomUUID() };
    insistRecordedLocations();
    const profile = selectProfile();
    const codex = opt['skip-codex'] ? undefined : getCodex(opt['codex-path']);
    const codexPlan = codex ? planCodex(codex) : undefined;
    const dsh = opt['skip-plugin'] || profile === 'desktop' ? undefined : getDsh(opt['dsh-path']);
    if (!opt['skip-plugin']) planDsh(profile, dsh);
    // Existing key material is validated before creating any missing sibling key.
    for (const name of keys) if (plain(join(data, name))) keyFile(data, name);
    for (const name of keys) if (!plain(join(data, name))) keyFile(data, name, true);
    save();
    const undo = [];
    try {
      if (codex) undo.push(installCodex(codex, codexPlan));
      if (!opt['skip-plugin']) undo.push(installDsh(profile, dsh));
      if (!opt['skip-start']) await startCoordinator();
    } catch (err) {
      let failed = false;
      for (const rollback of undo.reverse()) try { rollback(); } catch { failed = true; }
      if (failed) throw new Error(`${err.message} Some rollback steps need manual review; ownership manifest retained.`);
      throw err;
    }
    log(state.dsh?.kind === 'desktop-handoff' ? 'Local installation finished; Desktop still requires the native manager handoff.' : 'Local installation finished.');
  });
}

async function uninstall() {
  plainParents(data);
  if (!plain(data, 'dir')) { log('No bridge data directory; no registrations or processes touched.'); return; }
  privatePath(data, 'dir');
  if (!readState()) { log('No owned installation manifest; no registrations or processes touched.'); return; }
  return withLock(async () => {
    state = readState();
    if (!state) return;
    insistRecordedLocations();
    const ep = readEndpoint(data);
    // Preflight refuses to shut down a foreign PID or purge with ambiguous endpoint metadata.
    if (ep && ownedProcess(data, ep).state === 'foreign') throw new Error('Endpoint refers to an unrelated PID; no process was stopped.');
    const codex = planUninstallCodex();
    uninstallDsh();
    if (state.codex) uninstallCodex(codex);
    if (ep && !state.dsh) {
      const result = stopOwned(data, ep);
      if (result === 'foreign') throw new Error('PID ownership changed; no process was stopped.');
      const current = readEndpoint(data);
      if (current && current.pid === ep.pid && current.url === ep.url) fs.unlinkSync(join(data, 'endpoint.json'));
      if (result === 'stopped') log('Verified bridge coordinator stopped.');
    } else if (ep && state.dsh?.name === 'desktop') {
      log('Coordinator left running because Desktop removal has not been confirmed.');
    }
    if (opt['purge-data']) {
      if (state.dsh || state.codex || st(join(data, 'endpoint.json'))) {
        throw new Error('Cannot purge while bridge registrations, a retained skill, or an endpoint remain.');
      }
      const known = [...keys, ...databaseFiles, 'coordinator.log', 'coordinator.err.log'];
      const files = known.map((name) => join(data, name)).filter((file) => plain(file));
      for (const file of files) fs.unlinkSync(file);
      log('Purged known coordinator files and private keys only; staged plugin artifacts and unrelated files were retained.');
    } else log('Bridge database and credentials retained.');
  });
}

async function doctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });
  try { plainParents(data); privatePath(data, 'dir'); state = readState(); add('private bridge directory', true); }
  catch (e) { add('private bridge directory', false, e.message); }
  add('bridge ownership manifest', !!state);
  if (state) {
    try { insistRecordedLocations(); add('managed homes match', true); } catch (e) { add('managed homes match', false, e.message); }
  }
  add('coordinator build', !!st(coordinator));
  if (!opt['skip-codex']) add('MCP build', !!st(join(root, 'packages/mcp-server/dist/index.js')));
  const privateDirectory = checks[0].ok;
  if (privateDirectory) for (const key of keys) {
    try { keyFile(data, key); add(`private ${key}`, true); } catch (e) { add(`private ${key}`, false, e.message); }
  }
  let verifiedEndpoint;
  if (privateDirectory) try {
    const ep = readEndpoint(data);
    const owned = ep && ownedProcess(data, ep).state === 'owned';
    add('coordinator process ownership', !!owned);
    if (owned) {
      const health = await probe(ep);
      add('coordinator loopback health', health.status === 200 && health.json?.ok === true && health.json.data?.pid === ep.pid);
      const proof = await coordinatorIdentity(ep);
      add('coordinator installation proof', proof);
      if (proof) verifiedEndpoint = ep;
      for (const [name, route, method] of [
        ['protected Codex capability route', '/v1/codex/capabilities', 'GET'],
        ['protected DSH registration route', '/v1/dsh/register', 'POST'],
      ]) {
        const response = await probe(ep, route, { method });
        add(name, response.status === 401, `HTTP ${response.status || 'unavailable'}`);
      }
    }
  } catch (e) { add('coordinator process ownership', false, e.message); }
  if (!opt['skip-codex']) {
    try {
      const lic = getCodex(opt['codex-path']);
      const row = codexEndpoint(lic);
      add('managed Codex MCP entry', bindingMatches(row, state?.codex?.mcp) === true);
      plainParents(skillDir);
      add('managed Codex skill', !!state?.codex?.skillHash && plain(skillFile) && hash(fs.readFileSync(skillFile)) === state.codex.skillHash);
    } catch (e) { add('Codex registration check', false, e.message); }
  }
  if (!opt['skip-plugin']) try {
    const selected = selectProfile();
    if (selected === 'desktop') {
      if (!verifiedEndpoint) {
        add('DSH Desktop Host connection', false, 'Coordinator ownership proof was not verified; no Host credential was sent. Verify in DSH Plugins.');
      } else {
        const auth = await probe(verifiedEndpoint, '/v1/dsh/live', {
          headers: { authorization: `Bearer dsh.${keyFile(data, keys[1])}` },
        });
        const status = auth.json?.data;
        const valid = auth.status === 200 && auth.json?.ok === true && typeof status?.connected === 'boolean';
        const connected = valid && status.connected && status.runtime === 'desktop';
        add('DSH Desktop Host connection', !!connected, connected
          ? 'Authenticated bridge Host connection only; the desktop interface was not inspected.'
          : valid ? 'The coordinator has not verified a live Desktop Host; check DSH Plugins.'
            : 'Authenticated Host status could not be checked; verify in DSH Plugins.');
      }
    } else {
      const dsh = getDsh(opt['dsh-path']);
      add('DSH CLI available', invoke(dsh, ['--version']).status === 0);
      const reg = dshRegistration(selected);
      add('native DSH bundle registration', matchesBundle(reg, state?.dsh) && reg.selected);
    }
  } catch (e) { add('DSH registration check', false, e.message); }
  const ok = checks.every((check) => check.ok === true);
  console.log(JSON.stringify({ ok, checks }, null, 2));
  if (!ok) process.exitCode = 1;
}

try {
  await { install, uninstall, doctor }[opt.action]();
} catch (e) {
  // Never echo native stdout/stderr, configuration contents, key bytes or HTTP data.
  if (e instanceof SyntaxError) console.error('[bridge] A native inventory or local bridge manifest was not valid JSON.');
  else console.error(`[bridge] ${e.message}`);
  process.exitCode = 1;
}
