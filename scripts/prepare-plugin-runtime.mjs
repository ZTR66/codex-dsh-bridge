#!/usr/bin/env node
// Assemble the self-contained payload bundled into the DSH plugin package.
// `packages/dsh-plugin/runtime` is generated (not source): the plugin ships its
// own coordinator, MCP server, installer scripts and minimal npm runtime so a
// fresh DSH profile can configure the local machine without the source checkout.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pluginDir = path.join(root, 'packages/dsh-plugin');
const out = path.join(pluginDir, 'runtime');
const app = path.join(out, 'app');
const vendor = path.join(out, 'vendor');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
fs.mkdirSync(vendor, { recursive: true });

const copy = (from, to) => {
  if (!fs.existsSync(from)) throw new Error(`prepare-plugin-runtime: missing ${from}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, force: true });
};
const copyFile = (from, to) => copy(from, to);

// Installer/doctor entry points (invoked with plain Node; no PowerShell required on POSIX).
for (const name of ['manage.mjs', 'runtime.mjs', 'mcp-wrapper.mjs', 'dsh-carrier.cjs', 'common.ps1', 'uninstall.ps1', 'doctor.ps1', 'install.ps1']) {
  copyFile(path.join(root, 'scripts', name), path.join(app, 'scripts', name));
}
// Coordinator + MCP server + skill.
for (const name of ['coordinator', 'mcp-server']) {
  copy(path.join(root, 'packages', name, 'package.json'), path.join(app, 'packages', name, 'package.json'));
  copy(path.join(root, 'packages', name, 'dist'), path.join(app, 'packages', name, 'dist'));
}
copy(path.join(root, 'skills/dsh-orchestrator/SKILL.md'), path.join(app, 'skills/dsh-orchestrator/SKILL.md'));

// npm drops node_modules from published packages, so vendored runtime libraries
// live under runtime/vendor and are laid out as node_modules when staged.
const sharedPkg = path.join(root, 'packages/shared');
fs.mkdirSync(path.join(vendor, '@codex-dsh-bridge/shared'), { recursive: true });
copy(path.join(sharedPkg, 'package.json'), path.join(vendor, '@codex-dsh-bridge/shared/package.json'));
copy(path.join(sharedPkg, 'dist'), path.join(vendor, '@codex-dsh-bridge/shared/dist'));

const thirdParty = [
  '@modelcontextprotocol/sdk', 'zod', 'ajv', 'ajv-formats', 'zod-to-json-schema', 'pkce-challenge',
  'json-schema-typed', 'fast-uri', 'fast-deep-equal', 'json-schema-traverse', 'require-from-string',
];
for (const name of thirdParty) {
  const from = path.join(root, 'node_modules', name);
  if (!fs.existsSync(from)) throw new Error(`prepare-plugin-runtime: run npm ci first (missing ${name})`);
  copy(from, path.join(vendor, name));
}

const { createHash } = await import('node:crypto');
const digest = createHash('sha256');
const walk = (dir) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full);
    else digest.update(path.relative(out, full)).update('\0').update(fs.readFileSync(full));
  }
};
walk(out);
fs.writeFileSync(path.join(out, 'stamp.json'), JSON.stringify({ version: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, builtAt: new Date().toISOString(), digest: digest.digest('hex') }) + '\n');
const count = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
console.log(`prepared ${path.relative(root, out)}: ${count(out)} files`);
