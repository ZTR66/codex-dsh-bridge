import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/coordinator/dist/db.js';
import { CoordinatorCore } from '../packages/coordinator/dist/core.js';

// Domain fixtures alone: no native runtime, model, or desktop installation is used here.
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-settlement-'));
  const store = new Store(join(dir, 'bridge.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const core = new CoordinatorCore(store, (team, type, data, o = {}) => Number(store.run(
    'INSERT INTO events(team_id,type,task_id,agent_id,payload,timestamp) VALUES(?,?,?,?,?,?)', team, type, o.taskId ?? null, o.agentId ?? null, JSON.stringify(data), Date.now()).lastInsertRowid),
    async () => {}, async () => ({ id: 'ws' }));
  const teamId = core.ensureTeam('fixture-owner').team_id;
  const cx = { kind:'codex', clientId:'fixture-owner', installationId:'fixture', teamId };
  const take = kind => {
    const commands = core.takeCommands('desktop');
    assert.deepEqual(commands.map(c => c.kind), [kind]);
    return commands[0];
  };
  async function root(name, lifetime = 'persistent') {
    const agentId = (await core.createAgent(cx, { cwd:dir, name, lifetime })).agent_id;
    const sessionId = 'session-' + agentId;
    core.completeCommand('desktop', take('agent.create').id, true, {session_id:sessionId});
    return { agentId, sessionId, host: { kind:'dsh', teamId, agentId, installationId:'desktop' } };
  }
  async function start(options = {}) {
    const r = await root('main', options.lifetime);
    const task = await core.delegate(cx, { agent_id:r.agentId, task:'fixture', write_scope:['app/**'] });
    core.pump();
    const cmd = take('task.start');
    const input = { ...cmd.payload, command_id:cmd.id, session_id:r.sessionId, baseline_seq:3 };
    assert.equal(core.reserveTaskDispatch('desktop', input).dispatch, true);
    assert.equal(core.reserveTaskDispatch('desktop', input).dispatch, false);
    core.completeCommand('desktop', cmd.id, true, {accepted:true, native_id:cmd.payload.native_id});
    const id = task.task_id;
    const status = () => core.status(cx, id);
    const event = (seq,kind,data = {},attempt = 1) => core.onObservation(r.host, { teamId, agentId:r.agentId, sessionId:r.sessionId, taskId:id, attempt, seq, kind, data:{turn:1, ...data} });
    const report = (summary, type='completed', attempt=1, native_turn=1) => core.codexReport(r.host, r.sessionId, {type,summary}, {task_id:id, attempt,native_turn});
    await event(4,'turn.start',{native_id:cmd.payload.native_id});
    assert.equal(status().status, 'running');
    return {...r, id, event, report, status};
  }
  return {core, store, dir, cx, root, start, take};
}

test('existing DB migration is repeatable and preserves prior rows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-legacy-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const path = join(dir, 'old.sqlite');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE agents(id TEXT PRIMARY KEY,team_id TEXT,name TEXT,archived INTEGER); INSERT INTO agents VALUES('owned','team','root',0)");
  db.close();
  for (let i=0; i<2; i++) {
    const store = new Store(path);
    try { assert.equal(store.get("SELECT agent_time_used_ms FROM agents WHERE id='owned'").agent_time_used_ms,0); }
    finally { store.close(); }
  }
});

test('native end and matching attempt are mandatory; usage and completion are idempotent', async t => {
  const {core,store,cx,start} = setup(t);
  const s = await start({lifetime:'temporary'});
  await assert.rejects(s.report('wrong','completed',2), {code:'REPORT_ATTEMPT_MISMATCH'});
  await s.event(5,'usage',{usage:{inputTokens:12,outputTokens:3}});
  await s.event(5,'usage',{usage:{inputTokens:12,outputTokens:3}});
  await s.event(6,'usage',{usage:{inputTokens:9,outputTokens:2}});
  assert.equal((await s.report('done')).status,'awaiting_native_end');
  await s.event(7,'turn.end',{turn:9,reason:{kind:'completed'}});
  core.pump();
  assert.equal(s.status().status,'running');
  assert.equal(store.get('SELECT count(*) n FROM leases').n,1);
  await assert.rejects(core.accept(cx,s.id,'accepted'),{code:'TASK_NOT_COMPLETED'});
  const wait = core.wait(cx,{task_ids:[s.id],timeout_ms:1000});
  await s.event(8,'turn.end',{reason:{kind:'completed'}});
  core.pump();core.pump();
  assert.equal((await wait).timed_out,false);
  const out = await core.result(cx,s.id);
  assert.equal(out.summary,'done');assert.equal(out.accepted,false);
  assert.deepEqual(out.usage.usage,{inputTokens:21,outputTokens:5});
  assert.equal(store.get("SELECT count(*) n FROM events WHERE type='task.completed'").n,1);
  assert.equal(store.get('SELECT count(*) n FROM leases').n,0);
  await core.accept(cx,s.id,'accepted');
  assert.equal(core.agent(s.agentId).archived,1);
});

test('error beats staged success, retry ignores old events and an early end can settle after report',async t=>{
  const {core,cx,start,take} = setup(t); const s=await start();
  await s.report('wrong'); await s.event(5,'turn.end',{reason:{kind:'error'}}); core.pump();
  assert.equal(s.status().status,'failed'); assert.equal((await core.result(cx,s.id)).summary,null);
  await core.retry(cx,s.id);core.pump(); const cmd=take('task.start');
  core.reserveTaskDispatch('desktop',{...cmd.payload,command_id:cmd.id,session_id:s.sessionId,baseline_seq:5});
  await s.event(6,'turn.start',{turn:2,native_id:cmd.payload.native_id},2);
  await s.event(7,'turn.end',{turn:2,reason:{kind:'error'}},1);core.pump();
  assert.equal(s.status().status,'running');
  await s.event(8,'turn.end',{turn:2,reason:{kind:'completed'}},2);core.pump();
  await s.report('verified','completed',2,2);core.pump();assert.equal(s.status().status,'completed');
});

test('cancel waits for native settlement before releasing lease; failure propagates to dependency',async t=>{
  const {core,store,cx,start,dir}=setup(t);const s=await start();
  const next=await core.delegate(cx,{task:'next',cwd:dir,name:'next',depends_on:[s.id]});
  await core.cancel(cx,s.id);core.pump();
  assert.equal(store.get('SELECT count(*) n FROM leases').n,1);
  await assert.rejects(s.report('late'),{code:'REPORT_ATTEMPT_MISMATCH'});
  await s.event(8,'turn.end',{reason:{kind:'aborted'}});core.pump();core.pump();
  assert.equal(s.status().status,'cancelled');assert.equal(store.get('SELECT count(*) n FROM leases').n,0);
  assert.equal(core.status(cx,next.task_id).status,'failed');
});

test('codex_ask wakes only the intended native continuation; a DSH reply returns to Codex',async t=>{
  const {core,cx,start,take}=setup(t); const s=await start();
  const question=await s.report('choice?','request');
  assert.equal(core.teamMessages(cx).items[0].receiver_id,'codex');
  const answer=await core.reply(cx,{message:'answer',reply_to:question.message_id,mode:'wake'});
  assert.equal(core.takeCommands('desktop').length,0);
  await s.event(5,'turn.end',{reason:{kind:'completed'}});core.pump();
  const cmd=take('message.wake');assert.equal(cmd.payload.task_id,s.id);assert.equal(cmd.payload.wake_allowed,true);
  core.completeCommand('desktop',cmd.id,true,{accepted:true,native_id:cmd.payload.native_id});
  await s.event(6,'turn.start',{turn:2,native_id:cmd.payload.native_id});
  assert.equal(s.status().native_turn,2);
  const ack = await core.dshReply(s.host,s.sessionId,{message_id:answer.message_id,message:'understood'});
  assert.equal(ack.receiver_id,'codex'); assert.equal(ack.sender_id,s.agentId);
  await s.report('solved','completed',1,2);await s.event(7,'turn.end',{turn:2,reason:{kind:'completed'}});core.pump();
  assert.equal(s.status().status,'completed');
});

test('silent persists, notify requires native receipt, failed wake is not pumped again; budget history remains',async t=>{
  const {core,store,cx,root,take}=setup(t);const r=await root('receiver');
  const send=(mode)=>core.send(cx,{agent_id:r.agentId,message:'one',mode});
  const silent=await send('silent');core.pump();assert.equal(core.takeCommands('desktop').length,0);
  assert.equal(silent.delivery_status,'saved');
  await send('notify');core.pump(); const note=take('message.notify');
  assert.equal(note.payload.wake_allowed,false);
  core.completeCommand('desktop',note.id,true,{native_id:note.payload.native_id,accepted:true});core.pump();
  assert.equal(core.teamMessages(cx).items[1].delivery_status,'notified');
  core.updateLimits(cx.teamId,{max_wakes:1,max_wakes_per_hour:1});
  await send('wake');core.pump();const wake=take('message.wake');
  core.completeCommand('desktop',wake.id,false,undefined,{code:'UNAVAILABLE'});core.pump();
  assert.equal(core.teamMessages(cx).items[2].delivery_status,'failed');
  const suppressed=await send('request');assert.equal(suppressed.delivery_status,'suppressed');
  core.retryWake(cx,{message_id:suppressed.message_id,reset_budget:true});core.pump();
  assert.equal(core.takeCommands('desktop').length,0);
  assert.equal(store.get("SELECT count(*) n FROM events WHERE type='agent.wake_requested'").n,1);
});

test('first delegation to an unknown directory triggers workspace ensure and completes', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bridge-ensure-data-'));
  const dir = mkdtempSync(join(tmpdir(), 'bridge-ensure-proj-'));
  const store = new Store(join(dataDir, 'bridge.sqlite'));
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  let ensureCalls = 0;
  let ensureResponds = true;
  const ensured = new Map();
  const core = new CoordinatorCore(store, () => 0, async () => {},
    async (cwd) => ensured.has(cwd) ? { id: 'ws-new' } : {},
    async (cwd) => { ensureCalls++; if (ensureResponds) ensured.set(cwd, true); return ensureResponds ? { id: 'ws-new' } : {}; });
  const cx = { kind:'codex', clientId:'fixture-ensure', installationId:'fixture', teamId: core.ensureTeam('fixture-ensure').team_id };
  const task = await core.delegate(cx, { cwd:dir, task:'bootstrap', name:'worker' });
  assert.equal(ensureCalls, 1);
  assert.ok(task.agent_id);
  assert.equal(core.agent(task.agent_id).workspace_id, 'ws-new');
  assert.equal(task.status, 'queued');
  // An existing workspace is resolved from the cache without another ensure call.
  const again = await core.delegate(cx, { cwd:dir, task:'follow-up', name:'worker-2' });
  assert.equal(ensureCalls, 1);
  assert.equal(core.agent(again.agent_id).workspace_id, 'ws-new');
  // When DSH never confirms the ensure, delegation fails closed with the retryable error.
  const dir2 = mkdtempSync(join(tmpdir(), 'bridge-ensure-missing-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  ensureResponds = false;
  await assert.rejects(core.delegate(cx, { cwd:dir2, task:'no-host', name:'worker-3' }),
    (e) => e.code === 'WORKSPACE_UNAVAILABLE' && e.retryable === true && e.httpStatus === 503);
});

test('recovery diagnostics accept only bounded fixed states and never expose native error text',async t=>{
  const {core,store,cx,root,start}=setup(t);
  const s=await start();
  const second=await root('second');
  const rows=[
    {agent_id:s.agentId,state:'ready',code:'READY',failures:0,retry_in_ms:0,native_started:true,native_settled:true},
    {agent_id:second.agentId,state:'cooldown',code:'NATIVE_RECOVERY_TIMEOUT',failures:2,retry_in_ms:60000,native_started:true,native_settled:false},
  ];
  const report=core.recordRecoveryReport('desktop',rows,{maintain_calls:38,discovery_completed:2,last_code:'NATIVE_RECOVERY_TIMEOUT',
    profile:'C:\\Users\\unrelated',secret_token:'not persisted',schedule:[{agent_id:s.agentId,state:'ready',code:'READY',failures:0,native_started:true,native_settled:true}]});
  assert.equal(report.accepted,2);
  const values=core.recoveryView(cx.teamId);
  assert.ok(values.some(v=>v.state==='ready'));
  const diagnostic=core.recoveryDiagnosticView();
  assert.equal(diagnostic.telemetry.maintain_calls,38);
  assert.equal(diagnostic.telemetry.secret_token,undefined);
  assert.equal(diagnostic.telemetry.profile_state,undefined);
  assert.equal(JSON.stringify(diagnostic).includes('C:\\\\Users'),false);
  assert.equal(JSON.stringify(diagnostic).includes('not persisted'),false);
  assert.equal(diagnostic.telemetry.schedule.length,1);
  assert.equal(core.recordRecoveryReport('desktop',[rows[0],rows[0]]).accepted,1,'duplicate projection of one root must not break the report');
  assert.equal(core.recordRecoveryReport('desktop',[{...rows[0],code:'<script>'},{...rows[0],agent_id:'remote-agent'},{...rows[0],failures:1e8}],{discovery_completed:4}).accepted,0);
  assert.equal(core.recoveryView(cx.teamId).some(v=>v.state==='ready'),false);
  assert.equal(core.recoveryDiagnosticView().telemetry.discovery_completed,4);
  assert.throws(()=>core.recordRecoveryReport('other-installation',rows),{code:'INVALID_RECOVERY_REPORT'});
});
