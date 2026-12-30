import { readEndpoint, stopOwned } from '../scripts/runtime.mjs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
// Resolve the data directory from the environment or the user's home; never
// hardcode a particular machine or username.
const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const d = process.env.CODEX_DSH_BRIDGE_DATA || join(local, 'codex-dsh-bridge');
const db = new DatabaseSync(d + '/bridge.sqlite', { readOnly: true });
const busy = db.prepare('SELECT count(*) n FROM tasks WHERE finished_at IS NULL').get().n + db.prepare("SELECT count(*) n FROM commands WHERE state IN ('pending','dispatched')").get().n;
db.close();
if (busy) throw Error('Work in progress');
const ep = readEndpoint(d);
if (ep.url !== 'http://127.0.0.1:17891' || stopOwned(d, ep) !== 'stopped') throw Error('identity mismatch');
console.log('stopped verified bridge', ep.pid);
