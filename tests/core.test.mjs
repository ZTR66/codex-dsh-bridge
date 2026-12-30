import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/coordinator/dist/db.js';
import { CoordinatorCore, pathKey } from '../packages/coordinator/dist/core.js';
import { scopesMayOverlap } from '../packages/shared/dist/index.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-unit-'));
  const store = new Store(':memory:');
  let nextEvent = 1;
  const core = new CoordinatorCore(store, () => nextEvent++, async () => {}, async () => ({ id: 'ws-test' }));
  return { dir, store, core, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const codex = (teamId) => ({ kind: 'codex', teamId, clientId: 'test', installationId: 'test' });
const dsh = (teamId, agentId) => ({ kind: 'dsh', teamId, agentId, installationId: 'desktop' });

test('team creation is keyed by client id, workspace independent', () => {
  const { cleanup, core } = fixture();
  try {
    const a = core.ensureTeam('client-a');
    const b = core.ensureTeam('client-b');
    assert.notEqual(a.team_id, b.team_id);
    assert.equal(core.ensureTeam('client-a').team_id, a.team_id);
  } finally { cleanup(); }
});

test('delegate is async, returns task id, and idempotency returns one task', async () => {
  const { cleanup, core, dir } = fixture();
  try {
    mkdirSync(join(dir, 'proj'), { recursive: true });
    const team = core.ensureTeam('client'); const p = codex(team.team_id);
    const t = await core.delegate(p, { cwd: dir, task: 'hello', name: 'a', idempotency_key: 'idem-1' });
    const again = await core.delegate(p, { cwd: dir, task: 'hello', name: 'a', idempotency_key: 'idem-1' });
    assert.equal(t.task_id, again.task_id);
    assert.equal(again.deduplicated, true);
    assert.equal(core.listTasks(p).items.length, 1);
  } finally { cleanup(); }
});

test('different team cannot read task by id', async () => {
  const { cleanup, core, dir } = fixture();
  try {
    mkdirSync(join(dir, 'proj'), { recursive: true });
    const a = core.ensureTeam('a'), b = core.ensureTeam('b');
    const t = await core.delegate(codex(a.team_id), { cwd: dir, task: 'x' });
    assert.throws(() => core.status(codex(b.team_id), t.task_id), (e) => e.code === 'TASK_NOT_FOUND');
  } finally { cleanup(); }
});

test('blackboard optimistic concurrency and history', () => {
  const { cleanup, core } = fixture();
  try {
    const t = core.ensureTeam('bb');
    const v1 = core.blackboardWrite(t.team_id, 'codex', { key: 'architecture', category: 'architecture', title: 'Arch', value: 'v1', expected_version: 0 });
    assert.equal(v1.version, 1);
    assert.throws(() => core.blackboardWrite(t.team_id, 'codex', { key: 'architecture', title: 'Arch', value: 'stale', expected_version: 0 }), (e) => e.code === 'BLACKBOARD_CONFLICT');
    const v2 = core.blackboardWrite(t.team_id, 'codex', { key: 'architecture', title: 'Arch', value: 'v2', expected_version: 1 });
    assert.equal(v2.version, 2);
    assert.equal(core.blackboardRead(t.team_id, 'architecture').value, 'v2');
    assert.equal(core.blackboardHistory(t.team_id, 'architecture')[1].value, 'v1');
  } finally { cleanup(); }
});

test('revoked agent cannot be used by dsh send or report, and route ownership checks session', async () => {
  const { cleanup, core, dir } = fixture();
  try {
    mkdirSync(join(dir, 'proj'), { recursive: true });
    const t = core.ensureTeam('perm'); const p = codex(t.team_id);
    const task = await core.delegate(p, { cwd: dir, task: 'secret', name: 'root' });
    const a = core.agent(task.agent_id);
    core.completeCommand('desktop', core.takeCommands('desktop')[0].id, true, { session_id: 'sess-root', session_url: 'http://dsh/sessions/sess-root' });
    const rp = dsh(t.team_id, a.id);
    assert.throws(() => core.authorizeDsh(rp, 'other-session'), (e) => e.code === 'UNAUTHORIZED');
    await core.closeAgent(p, a.id);
    assert.throws(() => core.authorizeDsh(rp, 'sess-root'), (e) => e.code === 'UNAUTHORIZED');
  } finally { cleanup(); }
});

test('write scope conflict detection for active leases', async () => {
  const { cleanup, core, dir } = fixture();
  try {
    mkdirSync(join(dir, 'proj'), { recursive: true });
    const t = core.ensureTeam('scope'); const p = codex(t.team_id);
    const one = await core.delegate(p, { cwd: dir, task: 'one', name: 'one', write_scope: ['src/**'] });
    const two = await core.delegate(p, { cwd: dir, task: 'two', name: 'two', write_scope: ['src/api/**'] });
    const queued = core.takeCommands('desktop');
    assert.equal(queued.length, 2);
    for (const cmd of queued) core.completeCommand('desktop', cmd.id, true, { session_id: 's-' + cmd.payload.agent_id });
    core.pump('desktop');
    const queuedStart = core.takeCommands('desktop');
    assert.equal(queuedStart.length, 1);
    const cmd = queuedStart[0];
    const sessionId = 's-' + cmd.payload.agent_id;
    const reservation = { ...cmd.payload, command_id: cmd.id, session_id: sessionId, baseline_seq: 0 };
    assert.equal(core.reserveTaskDispatch('desktop', reservation).dispatch, true);
    core.completeCommand('desktop', cmd.id, true, { accepted: true, native_id: cmd.payload.native_id });
    assert.equal(core.status(p, cmd.payload.task_id).status, 'starting', 'a receipt is not proof of a running native turn');
    await core.onObservation(dsh(t.team_id, cmd.payload.agent_id), { teamId: t.team_id, agentId: cmd.payload.agent_id,
      sessionId, taskId: cmd.payload.task_id, attempt: cmd.payload.attempt, seq: 1, kind: 'turn.start', data: { turn: 1, native_id: cmd.payload.native_id } });
    const running = core.store.all("SELECT id,status FROM tasks");
    assert.equal(running.filter((x) => x.status === "running").length, 1);
    assert.equal(running.filter((x) => x.status === "queued").length, 1);
  } finally { cleanup(); }
});

test('dependency cycle rejected at submission; path key normalization is stable', async () => {
  const { cleanup, core, dir } = fixture();
  try {
    mkdirSync(join(dir, 'proj'), { recursive: true });
    const t = core.ensureTeam('dep'); const p = codex(t.team_id);
    await core.delegate(p, { cwd: dir, task: 'a', name: 'a', idempotency_key: 'a' });
    const b = await core.delegate(p, { cwd: dir, task: 'b', name: 'b', idempotency_key: 'b', depends_on: ['a'] });
    assert.equal(core.effectiveTaskStatus(core.ownedTask(t.team_id, b.task_id),), 'waiting_dependency');
    await assert.rejects(() => core.delegate(p, { cwd: dir, task: 'c', name: 'c', idempotency_key: 'c', depends_on: ['missing'] }), (e) => e.code === 'INVALID_DEPENDENCY');
    assert.equal(pathKey(dir), pathKey(dir + '/'));
  } finally { cleanup(); }
});

test('scopesMayOverlap matches glob directories and rejects disjoint', () => {
  assert.equal(scopesMayOverlap(['src/**'], ['src/api/**']), true);
  assert.equal(scopesMayOverlap(['src/server/**'], ['src/client/**']), false);
  assert.equal(scopesMayOverlap(['README.md'], ['docs/**']), false);
});
