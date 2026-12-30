// Invoke the shipped, ASAR-aware DSH CLI using its installation-owned pnpm runtime.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  if (!process.versions.electron) throw new Error('DSH Desktop carrier requires its Electron runtime');
  const dir = process.env.BRIDGE_DSH_ANCHOR;
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pkg.name !== '@deepseek-ai/dsh' || pkg.bin?.dsh !== 'lib/bin.js') throw new Error('Unexpected DSH installation manifest');
  const cli = await import(pathToFileURL(path.join(dir, pkg.bin.dsh)).href);
  const pnpm = process.env.BRIDGE_PNPM_CLI;
  const options = pnpm ? {
    packageManager: { command: process.env.BRIDGE_PNPM_NODE, args: [pnpm], env: { ELECTRON_RUN_AS_NODE: '' } },
  } : {};
  await cli.runCli(options); // Intentionally never pass manageDesktopProfile.
}
main().catch(() => { process.stderr.write('Could not invoke the installed DSH CLI.\n'); process.exitCode = 1; });
