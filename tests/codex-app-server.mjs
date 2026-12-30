// Explicit integration runner. Starts a real Codex app-server and uses its RPC, not fabricated MCP metadata.
// Modes: identity (no model), smoke, parallel. Live modes require an already installed, connected DSH Host.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { readEndpoint, ownedProcess, probe, stopOwned } from '../scripts/runtime.mjs';

const mode = process.argv[2] ?? 'identity';
if (!['identity','smoke','parallel','ask','peer','rework','subagent','persistent-create','persistent-resume','ready-known','lifecycle-create','lifecycle-live','lifecycle-settled','lifecycle-cancel','restart'].includes(mode)) throw new Error('Usage: node tests/codex-app-server.mjs identity|smoke|parallel|ask|peer|rework|subagent|persistent-create|persistent-resume|ready-known|lifecycle-create|lifecycle-live|lifecycle-settled|lifecycle-cancel|restart');
const home = process.env.CODEX_HOME;
if (!home || !process.env.CODEX_EXE) throw new Error('Provide an explicit CODEX_HOME with the bridge registered and CODEX_EXE');
const cwd = mkdtempSync(join(tmpdir(), 'codex-bridge-native-'));
  const env = { CODEX_HOME:resolve(home) };
for (const k of ['SystemRoot','WINDIR','SystemDrive','COMSPEC','PATH','PATHEXT','OS','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','PROGRAMFILES']) if (process.env[k]) env[k]=process.env[k];
const child = spawn(process.env.CODEX_EXE, ['app-server','--listen','stdio://'], {cwd, env, windowsHide:true, stdio:['pipe','pipe','pipe']});
if(process.env.BRIDGE_RPC_LOG)appendFileSync(process.env.BRIDGE_RPC_LOG,JSON.stringify({kind:'spawn',pid:child.pid,home:resolve(home),cwd})+'\n',{flag:'wx'});
child.stderr.resume();
const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
let nextId=1;
const pending=new Map();
const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
lines.on('line', line=>{
  let m;try { m=JSON.parse(line); } catch {return;}
  if (m.method && m.id!==undefined) { send({id:m.id,error:{code:-32601,message:'No approvals or client actions in bridge integration runner'}});return; }
  if(process.env.BRIDGE_RPC_LOG&&m.id!==undefined)appendFileSync(process.env.BRIDGE_RPC_LOG,JSON.stringify({kind:'result',id:m.id,result:m.result,error:m.error})+'\n');
  const waiter=pending.get(m.id); if (!waiter) return;
  clearTimeout(waiter.timer);pending.delete(m.id);
  if (m.error) waiter.reject(new Error(`${waiter.method}: ${m.error.code} ${String(m.error.message).slice(0,180)}`));
  else waiter.resolve(m.result);
});
child.once('exit',()=>{ for(const w of pending.values()){clearTimeout(w.timer);w.reject(new Error('app-server exited'));} pending.clear(); });
function rpc(method,params){
  const id=nextId++;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`RPC deadline: ${method}`));},40000);
    pending.set(id,{resolve,reject,timer,method});send({id,method,params});
  });
}
async function thread(persist = false){
  if(process.env.BRIDGE_RPC_LOG)appendFileSync(process.env.BRIDGE_RPC_LOG,JSON.stringify({kind:'thread/start',persist})+'\n');
  const {thread}=await rpc('thread/start',{cwd,approvalPolicy:'never',sandbox:'read-only',ephemeral:!persist});
  await rpc('mcpServerStatus/list',{threadId:thread.id,detail:'full',serverName:'codex_dsh_bridge'});
  return thread.id;
}
async function call(threadId,tool,args={}){
  const result=await rpc('mcpServer/tool/call',{threadId,server:'codex_dsh_bridge',tool,arguments:args});
  const r=result.structuredContent ?? JSON.parse(result.content?.find(c=>c.type==='text')?.text ?? '{}');
  if (!r.ok) throw new Error(`${tool}: ${r.error?.code ?? 'NO_ENVELOPE'} ${String(r.error?.message ?? '').slice(0,180)}`);
  return r.data;
}
async function knownThread(prior) {
  try { await rpc('thread/resume',{threadId:prior.threadId,cwd,excludeTurns:true}); }
  catch (e) {
    if(!String(e.message).includes('rollout'))throw e;
    // Replay above failed before any MCP request. A fresh native transport can
    // still derive the SAME stable server namespace from its host-owned ID.
    // The original thread must have just succeeded with this team before this
    // explicit recovery-only runner is allowed to use it after a bridge restart.
    const previous=JSON.parse(readFileSync(process.env.BRIDGE_RECOVERY_EVIDENCE,'utf8'));
    const bridgeData=process.env.CODEX_DSH_BRIDGE_DATA || join(homedir(), 'AppData', 'Local', 'codex-dsh-bridge');
    const database=new DatabaseSync(join(bridgeData,'bridge.sqlite'),{readOnly:true});
    try {
      const root=database.prepare('SELECT t.id,t.team_id,a.session_id,t.accepted_at FROM tasks t JOIN agents a ON a.id=t.agent_id WHERE t.id=? AND t.agent_id=?').get(previous.taskId,previous.agentId);
      if(!root||!root.accepted_at||!process.env.BRIDGE_READY_KNOWN_CONFIRM)throw new Error('No accepted pre-restart proof; cannot reuse stable native host thread ID');
      if(root.session_id!==previous.sessionId)throw new Error('Recorded native session changed since the original accepted execution');
      const teamId=await call(prior.threadId,'dsh_team_status').then(t=>t.team_id);
      if(teamId!==root.team_id)throw new Error('Original Codex host thread binding no longer matches its recorded team');
      await rpc('mcpServerStatus/list',{threadId:prior.threadId,detail:'full',serverName:'codex_dsh_bridge'});
      // Ensure the bridge is connected before interpreting readiness as failure.
      const health=await call(prior.threadId,'dsh_health');assert.equal(health.connected,true);
      return {freshTransport:true,note:'The original saved Codex rollout does not exist in this test CODEX_HOME. Only the existing threadId is replayed; this is not a native thread/resume verification.'};
    } finally {database.close();}
  }
  await rpc('mcpServerStatus/list',{threadId:prior.threadId,detail:'full',serverName:'codex_dsh_bridge'});
  return {freshTransport:false,note:'Native thread/resume succeeded on the original thread ID.'};
}
async function exercise() {
  await rpc('initialize',{clientInfo:{name:'bridge_integration',version:'1.0.0'},capabilities:{experimentalApi:true}});
  send({method:'initialized',params:{}});
  let a, b;
  let originalTransport;
  if (['persistent-resume','lifecycle-live','lifecycle-settled','lifecycle-cancel'].includes(mode)) {
    const saved = JSON.parse(readFileSync(process.env.BRIDGE_LIFECYCLE_FILE,'utf8'));
    await rpc('thread/resume',{threadId:saved.threadId,cwd});
    a = saved.threadId; b = saved.threadId;
  } else if(mode==='ready-known'){
    const prior=JSON.parse(readFileSync(process.env.BRIDGE_READY_KNOWN,'utf8'));
    const checked=await knownThread(prior);
    console.log(JSON.stringify({originalThreadBinding:checked,thread:prior.threadId,teamId:prior.teamId}));
    if(!prior.threadId)throw new Error('No original thread ID recorded');
    a=prior.threadId;b=prior.threadId;
  } else {
    a=await thread(mode.startsWith('lifecycle-'));b=await thread();
  }
  const saved = ['persistent-resume','lifecycle-live','lifecycle-settled','lifecycle-cancel'].includes(mode) ? JSON.parse(readFileSync(process.env.BRIDGE_LIFECYCLE_FILE,'utf8')) : mode==='ready-known' ? JSON.parse(readFileSync(process.env.BRIDGE_READY_KNOWN,'utf8')) : null;
  const [health,team,other]=await Promise.all(saved ? [call(a,'dsh_health'),call(a,'dsh_team_status')] : [call(a,'dsh_health'),call(a,'dsh_team_status'),call(b,'dsh_team_status')]);
  assert.ok(team.team_id);assert.equal(health.team.team_id,team.team_id);if (!saved) assert.notEqual(team.team_id,other.team_id); else assert.equal(team.team_id,saved.teamId);
  console.log(JSON.stringify({mode,threads:saved?[a]:[a,b],teams:saved?[team.team_id]:[team.team_id,other.team_id],sameThreadParallel:true,connected:health.connected}));
  const nonce=randomUUID().slice(0,10);
  const key=`integration-${nonce}`;
  await call(a,'dsh_blackboard',{action:'put',key,value:nonce,category:'note',expected_version:0});
  const read=await call(a,'dsh_blackboard',{action:'get',key});assert.equal(read.value,nonce);
  if(mode!=='ready-known')assert.equal((await call(b,'dsh_blackboard',{action:'list'})).items.some(x=>x.key===key),false);
  console.log(JSON.stringify({blackboard:true,crossTeamIsolation:true}));
  if(mode==='identity') return;
  assert.equal(health.connected,true,'No live DSH Host');
  const caps=await call(a,'dsh_capabilities');
  assert.equal(caps.dsh.restrictedProbe,true,'Host does not enforce collaboration-only probes');
  const ws=await call(a,'dsh_resolve_workspace',{cwd});assert.ok(ws.workspace_id);
  const members=mode==='parallel'?['alpha','beta','gamma']:['solo'];
  const expected=members.map(n=>`${n}_${nonce}`);
  const items=members.map((name,i)=>({name,cwd,lifetime:'temporary',allow_subagents:false,collaboration:true,timeout_ms:90000,
    ...(process.env.BRIDGE_TEST_PROVIDER && process.env.BRIDGE_TEST_MODEL ? {provider:process.env.BRIDGE_TEST_PROVIDER,model:process.env.BRIDGE_TEST_MODEL}:{}),
    task:`只做验证：调用 team_blackboard_get 读取键 ${key} 的 value，再调用 codex_report，type=completed，summary 格式为 ${name}_VALUE，替换 VALUE 为实际读取的原始值，不要空格或引号。不要使用任何其他工具，不要给其他代理发消息。完成后立即结束。`,
    constraints:['bridge:only-collaboration-tools','禁止 shell、终端、CUA、桌面交互、文件读写、网络请求和子代理。'],write_scope:[],idempotency_key:`${nonce}-${i}`}));
  const tasks=[];
  try {
    const terminal = async (task_id) => {
      const deadline=Date.now()+105000;
      while(Date.now()<deadline){
        const w=await call(a,'dsh_wait',{task_ids:[task_id],mode:'all',timeout_ms:10000});
        if(w.done)break;
      }
      const result=await call(a,'dsh_result',{task_id,evidence:true});
      console.log(JSON.stringify({task_id,status:result.status,session:result.session_id,error:result.error?.code,summary:result.summary?.slice(0,80)}));
      assert.equal(result.status,'completed');assert.deepEqual(result.files_changed,[]);
      return result;
    };
    const approve = async(task_id) => {
      assert.deepEqual(readdirSync(cwd),[]);
      const r=await call(a,'dsh_accept',{task_id,verdict:'accepted',note:'Verified response against privately generated challenge.'});
      assert.equal(r.accepted,true);
    };
    if(mode==='restart'){
      if(process.env.BRIDGE_RESTART_ALLOWED!=='1')throw new Error('restart mode requires BRIDGE_RESTART_ALLOWED=1');
      const data=process.env.CODEX_DSH_BRIDGE_DATA || join(homedir(), 'AppData', 'Local', 'codex-dsh-bridge');
      const first=await call(a,'dsh_delegate',{...items[0],lifetime:'persistent',name:`restart-keeper-${nonce.slice(0,6)}`,task:`只调用 codex_report，type=completed，summary 精确为 ${nonce}，立即结束，不调用其他工具。`});
      tasks.push(first);
      const original=await terminal(first.task_id);assert.equal(original.summary,nonce);
      await call(a,'dsh_accept',{task_id:first.task_id,verdict:'accepted',note:'Verified original full completion before restart.'});
      const old=await call(a,'dsh_status',{task_id:first.task_id});
      const ep=readEndpoint(data);
      assert.equal(ep.url,'http://127.0.0.1:17891');
      assert.equal(ownedProcess(data,ep).state,'owned','coordinator process does not belong to this bridge');
      assert.equal((await probe(ep)).json?.data?.pid,ep.pid);
      const db=new DatabaseSync(join(data,'bridge.sqlite'),{readOnly:true});
      let busy=false;
      try{busy=!!db.prepare('SELECT 1 FROM tasks WHERE finished_at IS NULL').get()||!!db.prepare("SELECT 1 FROM commands WHERE state IN ('pending','dispatched')").get();}finally{db.close();}
      assert.equal(busy,false,'Do not interrupt live work');
      assert.equal(stopOwned(data,ep),'stopped');
      console.log(JSON.stringify({stoppingCoordinator:ep.pid,task:first.task_id,team:team.team_id,session:old.session_id}));
      const child=spawnSync(process.execPath,['scripts/manage.mjs','install','--skip-build','--skip-codex','--skip-plugin'],{cwd:process.cwd(),windowsHide:true,encoding:'utf8',timeout:40000,env:{...process.env,CODEX_DSH_BRIDGE_DATA:data,CODEX_DSH_BRIDGE_PORT:'17891'}});
      if(child.status!==0)throw new Error('Restart did not complete: '+(child.stderr||child.stdout||child.error).slice(-350));
      const newEp=readEndpoint(data);assert.notEqual(newEp.pid,ep.pid,'Coordinator PID must change');
      console.log(JSON.stringify({coordinator:newEp}));
      let reconnected=false;
      for(let i=1;i<=20;i++){
        try {const t=await call(a,'dsh_team_status');reconnected=t.team_id===team.team_id&&t.agents.some(x=>x.agent_id===first.agent_id);if(reconnected){console.log(JSON.stringify({reconnectedAfterPolls:i,team:t.team_id,agentStillPresent:true,accepted:true,originalTask:t.tasks.find(x=>x.task_id===first.task_id)?.accepted}));break;}}catch(e){if(i===20)throw e;}
        await new Promise(r=>setTimeout(r,500));
      }
      assert.equal(reconnected,true,'Persistent native root or same-thread Team did not re-attach');
      const next=await call(a,'dsh_delegate',{agent_id:first.agent_id,task:'这是协调器重启后的新任务。只调用 codex_report，type=completed，summary 精确为 RESUME_OK，立即结束。',idempotency_key:`resume-${nonce}`});
      tasks.push({task_id:next.task_id,agent_id:first.agent_id});
      const after=await terminal(next.task_id);assert.equal(after.summary,'RESUME_OK');assert.equal(after.session_id,old.session_id,'Persistent native root must retain its original session');
      const detail=await call(a,'dsh_status',{task_id:next.task_id});assert.ok(detail.native_turn>old.native_turn,'Resumed root must advance its native turn count');
      await call(a,'dsh_accept',{task_id:next.task_id,verdict:'accepted',note:'Resumed persistent session returned expected value; independent acceptance.'});
      console.log(JSON.stringify({resumed:true,session:after.session_id,priorTurn:old.native_turn,newTurn:detail.native_turn,accepted:true}));return;
    }
    if(mode==='ask'){
      const s=await call(a,'dsh_delegate',{...items[0],task:'只调用一次 codex_ask，问题必须是 CODE_CHOICE，然后马上结束本轮，等待 Codex 回复。不要在收到回复之前报告完成，禁止任何文件和桌面操作。收到 Codex 回复后用 codex_report 完成验证。'});
      tasks.push(s);
      const first=await call(a,'dsh_wait',{task_ids:[s.task_id],events:['waiting_codex','failed'],timeout_ms:30000});
      const question=first.events.find(e=>e.type==='task.waiting_codex');assert.ok(question,'waiting_codex not observed');
      const answer=randomUUID().slice(0,14);
      const reply=await call(a,'dsh_reply',{reply_to:question.payload.message_id,mode:'wake',message:`本次校验值为 ${answer} 。现在只调用 codex_report，type=completed，summary 必须精确等于该校验值，不加任何解释，立即结束。`});
      const completed=await terminal(s.task_id);assert.equal(completed.summary,answer);
      const status=await call(a,'dsh_status',{task_id:s.task_id});assert.equal(status.native_turn,2);
      await approve(s.task_id);
      console.log(JSON.stringify({ask:question.payload.message_id,answer:reply.message_id,turn:status.native_turn,accepted:true}));return;
    }
    if(mode==='subagent'){
      const cfgPath=process.env.BRIDGE_SUBAGENT_PROOF;
      if(!cfgPath||process.env.BRIDGE_SUBAGENT_CONFIRM!=='1')throw new Error('BRIDGE_SUBAGENT_PROOF and BRIDGE_SUBAGENT_CONFIRM=1 required');
      await call(a,'dsh_set_limits',{limits:{max_subagents:1}});
      const prompt=`只做原生子代理工具隔离验证，不读写文件、不使用终端/CUA/桌面/网络，不联系 Codex 或任何队友。请在你的当前原生工具清单里确认有 DSH 子代理工具，然后只调用一次 subagent（或等价的当前可用原生子代理工具），传给它的 prompt 是：「只根据你能看到的本机工具清单回答，不要调用工具、不要读写文件、不要运行终端或桌面操作。如果你能看到 team_list 或 codex_report 中任何一个，回答 BRIDGE_VISIBLE；否则只回答 CHILD_ISOLATED。」不要使用 subagent_fork；等待它完成，取得它的回答。把子代理实际回答通过 codex_report type=completed 汇报，summary 格式为 SUBAGENT_RESULT: 加实际回答（原样）。不要自己代替子代理回答。`;
      const {constraints:_noDelegationConstraint,...unrestricted}=items[0];
      const t=await call(a,'dsh_delegate',{...unrestricted,allow_subagents:true,name:'subagent-check',task:prompt,timeout_ms:120000,idempotency_key:`subagent-${nonce}`});
      tasks.push(t);
      const result=await terminal(t.task_id);assert.ok(result.summary?.startsWith('SUBAGENT_RESULT:'),'parent should report the native child result');
      assert.equal(result.summary.slice('SUBAGENT_RESULT:'.length).trim(),'CHILD_ISOLATED');
      await approve(t.task_id);
      console.log(JSON.stringify({subagentIsolation:true,childReported:true,parentTask:t.task_id,parentSession:result.session_id,summary:result.summary,accepted:true}));return;
    }
    if(mode==='ready-known'){
      const config=process.env.BRIDGE_READY_KNOWN;
      if(!config||process.env.BRIDGE_READY_KNOWN_CONFIRM!=='1')throw new Error('BRIDGE_READY_KNOWN=<pre-restart lifecycle JSON> and BRIDGE_READY_KNOWN_CONFIRM=1 required');
      const prior=JSON.parse(readFileSync(config,'utf8'));
      const direct=await call(a,'dsh_health');assert.equal(direct.connected,true);
      const before=await call(a,'dsh_list_agents');
      const old=before.items.find(x=>x.agent_id===prior.agentId&&x.session_id===prior.sessionId);
      assert.ok(old,'Pre-restart persistent Agent must already be visible through this thread after recovery');
      assert.equal(old.archived,false);assert.equal(old.lifecycle,'persistent');
      console.log(JSON.stringify({beforeRestartAgentFound:true,agent_id:old.agent_id,session_id:old.session_id,codexThread:a}));
      const diag=await call(a,'dsh_recovery_status');
      console.log(JSON.stringify({recovery:diag}));
      const accepted_before=await call(a,'dsh_status',{task_id:prior.taskId});assert.equal(accepted_before.accepted,true);
      let resumed;
      for(let i=0;i<18;i++){
        resumed=await call(a,'dsh_delegate',{agent_id:old.agent_id,task:`这是桥重启后的新委派。只调用一次 codex_report，type=completed，summary 精确为 RESUME_OK，不调用其他工具，立即结束。`,write_scope:[],timeout_ms:90000,idempotency_key:`recovered-${nonce}`});
        assert.equal(resumed.session_id,prior.sessionId,'Resuming an existing agent must keep its original native session');
        const w=await call(a,'dsh_wait',{task_ids:[resumed.task_id],mode:'all',timeout_ms:12000});
        if(w.done)break;
        if(!w.timed_out)break;
        const st=await call(a,'dsh_status',{task_id:resumed.task_id});
        if(st.status==='failed'&&['NATIVE_RECOVERY_UNAVAILABLE','NATIVE_RECOVERY_TIMEOUT'].includes(st.error?.code)){await new Promise(r=>setTimeout(r,5500));continue;}
        break;
      }
      const r=await terminal(resumed.task_id);assert.equal(r.summary,'RESUME_OK');assert.equal(r.session_id,prior.sessionId);
      const st=await call(a,'dsh_status',{task_id:resumed.task_id});assert.ok(st.native_turn>prior.turn,'A persisted native root must resume with a newer turn in its original session');
      await approve(resumed.task_id);
      const verdict=await call(a,'dsh_accept',{task_id:resumed.task_id,verdict:'accepted',note:'Independent check: pre-restart persistent root resumed in the same native session, returned exact recovery value.'});
      assert.equal(verdict.accepted,true);
      console.log(JSON.stringify({restoredOriginalRoot:true,codexThread:a,team:team.team_id,agent_id:old.agent_id,nativeSession:r.session_id,previousTurn:prior.turn,nativeTurn:st.native_turn,accepted:true}));return;
    }
    if(mode==='peer'){
      await call(a,'dsh_set_limits',{limits:{max_wakes:1,max_wakes_per_hour:2,max_messages_per_hour:6}});
      const receiver=await call(a,'dsh_delegate',{...items[0],name:'receiver',lifetime:'persistent',task:'调用 codex_report 完成，summary=READY，立即结束。如以后收到点名的 request，按消息操作，只回复一次，不要使用任何文件、终端或桌面工具。'});
      tasks.push(receiver);
      const initial=await terminal(receiver.task_id);assert.equal(initial.summary,'READY');await approve(receiver.task_id);
      const messages=async()=> (await call(a,'dsh_team_messages',{limit:50})).items;
      const sendToReceiver=(mode,message)=>call(a,'dsh_send',{agent_id:receiver.agent_id,mode,message});
      const silent=await sendToReceiver('silent','记录，无须行动或回复。');
      const notify=await sendToReceiver('notify','仅通知，不要回复。');
      const before=await call(a,'dsh_wait',{events:['agent.wake_requested'],timeout_ms:2000});assert.equal(before.timed_out,true);
      const pm=await messages();assert.equal(pm.find(m=>m.message_id===silent.message_id)?.delivery_status,'saved');assert.equal(pm.find(m=>m.message_id===notify.message_id)?.delivery_status,'notified');
      const challenge=randomUUID().slice(0,12);
      const sender=await call(a,'dsh_delegate',{...items[0],name:'sender',idempotency_key:`${nonce}-1`,task:`你只做一次通信校验。调用 team_send 给 ${receiver.agent_id}，mode=request，消息必须逐字为：请只调用一次 team_reply 回复本条消息，mode=silent，message=${challenge}，不要操作任何其他工具，完成后立即结束。发送后你自己立即调用 codex_report，type=completed，summary=SENT，不需要等待回复。`});
      tasks.push(sender);
      const sent=await terminal(sender.task_id);assert.equal(sent.summary,'SENT');
      let cursor='0:';let reply;
      for(let i=0;i<6&&!reply;i++){
        const w=await call(a,'dsh_wait',{events:['message.saved'],cursor,timeout_ms:5000});cursor=w.next_cursor;
        reply=(await messages()).find(m=>m.sender_id===receiver.agent_id&&m.receiver_id===sender.agent_id&&m.content===challenge);
      }
      assert.ok(reply,'No exact directed peer reply');assert.equal(reply.mode,'silent');
      const orig=(await messages()).find(m=>m.message_id===reply.reply_to);assert.equal(orig.mode,'request');assert.equal(orig.delivery_status,'processed');
      await approve(sender.task_id);
      const after=await call(a,'dsh_wait',{events:['agent.wake_requested'],cursor,timeout_ms:3000});assert.equal(after.timed_out,true);
      const suppressed=await sendToReceiver('wake','仅用于预算验证，不要回复。');assert.equal(suppressed.delivery_status,'suppressed');
      console.log(JSON.stringify({silent:silent.message_id,notify:notify.message_id,request:orig.message_id,reply:reply.message_id,suppressed:suppressed.message_id,accepted:true}));return;
    }
    if(mode==='rework'){
      const original=await call(a,'dsh_delegate',{...items[0],lifetime:'persistent',name:'reworker',task:'只调用一次 codex_report，type=completed，summary 精确为 DRAFT_V1，data 包含 files_changed:[],tests:[],issues:[],pending_items:[]。不调用任何其他工具，立即结束。'});
      tasks.push(original);
      const draft=await terminal(original.task_id);assert.equal(draft.summary,'DRAFT_V1');assert.equal(draft.status,'completed');
      const changes=await call(a,'dsh_accept',{task_id:original.task_id,verdict:'rework',note:`只调用一次 codex_report，type=completed，summary 精确为 FINAL_${nonce}，不要调用任何其他工具，结束。`});
      const next=changes.rework_task;assert.notEqual(next.task_id,original.task_id);tasks.push({task_id:next.task_id,agent_id:original.agent_id});
      const fixed=await terminal(next.task_id);assert.equal(fixed.summary,`FINAL_${nonce}`);assert.equal(fixed.session_id,draft.session_id);
      assert.equal((await call(a,'dsh_result',{task_id:original.task_id})).accepted,false,'a reworked result is not accepted');
      assert.equal((await call(a,'dsh_accept',{task_id:original.task_id,verdict:'accepted'})).accepted,true);
      const beforeRework=await call(a,'dsh_status',{task_id:original.task_id});
      const latest=await call(a,'dsh_status',{task_id:next.task_id});assert.ok(latest.native_turn>beforeRework.native_turn,'rework is a new turn in the same native root');
      await approve(next.task_id);
      console.log(JSON.stringify({original:original.task_id,rework:next.task_id,session:fixed.session_id,turn:latest.native_turn,accepted:true}));return;
    }
    if(mode==='lifecycle-create' || mode==='lifecycle-live' || mode==='lifecycle-settled' || mode==='lifecycle-cancel'){
      if (!process.env.BRIDGE_LIFECYCLE_FILE) throw new Error('BRIDGE_LIFECYCLE_FILE required');
      if(mode==='lifecycle-create'){
        const task=await call(a,'dsh_delegate',{...items[0],lifetime:'persistent',name:'lifecycle',task:'调用一次 codex_report，type=completed，summary 精确为 LIFECYCLE_STAGE1，不调用其他工具，立即结束。'});
        const first=await terminal(task.task_id);assert.equal(first.summary,'LIFECYCLE_STAGE1');
        await approve(task.task_id);
        const detail=await call(a,'dsh_status',{task_id:task.task_id});
        writeFileSync(process.env.BRIDGE_LIFECYCLE_FILE,JSON.stringify({threadId:a,teamId:team.team_id,agentId:task.agent_id,taskId:task.task_id,sessionId:first.session_id,turn:detail.native_turn}),{encoding:'utf8',flag:'wx'});
        console.log(JSON.stringify({stage:'created',workspace:cwd,agent:task.agent_id,session:first.session_id,turn:detail.native_turn}));return;
      }
      if(mode==='lifecycle-live'){
        if(saved.agentId)throw new Error('Use a fresh cleanup or lifecycle-cancel fixture for live recovery');
        const task=await call(a,'dsh_delegate',{...items[0],lifetime:'persistent',name:'running-keeper',task:'调用一次 codex_report，type=completed，summary 精确为 STABLE_AFTER_RECOVERY，不调用其他工具，立即结束。'});
        await terminal(task.task_id);await approve(task.task_id);
        const detail=await call(a,'dsh_status',{task_id:task.task_id});
        saved.agentId=task.agent_id;saved.taskId=task.task_id;saved.sessionId=detail.session_id;saved.turn=detail.native_turn;saved.createdAt=Date.now();
        writeFileSync(process.env.BRIDGE_LIFECYCLE_FILE,JSON.stringify(saved),'utf8');
        console.log(JSON.stringify({stage:'before_recovery',workspace:cwd,agent:task.agent_id,session:detail.session_id}));return;
      }
      if(mode==='lifecycle-cancel'){
        if(saved.createdAt)throw new Error('Use lifecycle-live for running roots');
        const task=await call(a,'dsh_delegate',{...items[0],lifetime:'temporary',name:'cancellable',task:'调用一次 codex_report，type=completed，summary 精确为 CANCELLED_NEVER_RUNS，不调用其他工具，立即结束。'});
        await terminal(task.task_id);await approve(task.task_id);
        const detail=await call(a,'dsh_status',{task_id:task.task_id});
        writeFileSync(process.env.BRIDGE_LIFECYCLE_FILE,JSON.stringify({...saved,cleanupAgentId:task.agent_id,cleanupTaskId:task.task_id,cleanupSessionId:detail.session_id}),'utf8');
        console.log(JSON.stringify({stage:'cleanup_fixture',workspace:cwd,agent:task.agent_id}));return;
      }
      if (mode==='lifecycle-settled') {
        if(saved.agentId)throw new Error('Use lifecycle-cancel for settled roots');return;
      }
      if(!saved.agentId||typeof saved.createdAt!=='number')throw new Error('No live recovered persistent fixture');
      const statusBefore=await call(a,'dsh_status',{task_id:saved.taskId});assert.equal(statusBefore.accepted,true);
      const latest=await call(a,'dsh_delegate',{agent_id:saved.agentId,task:'恢复后只调用一次 codex_report，type=completed，summary 精确为 STABLE_AFTER_RECOVERY，不调用其他工具，立即结束。',idempotency_key:`recovery-${nonce}`});
      const fixed=await terminal(latest.task_id);assert.equal(fixed.summary,'STABLE_AFTER_RECOVERY');assert.equal(fixed.session_id,saved.sessionId);
      const detail=await call(a,'dsh_status',{task_id:latest.task_id});assert.ok(detail.native_turn>saved.turn);
      await approve(latest.task_id);
      console.log(JSON.stringify({stage:'resumed',session:fixed.session_id,turn:detail.native_turn,accepted:true}));return;
    }
    if(mode==='persistent-create' || mode==='persistent-resume'){
      if (!process.env.BRIDGE_LIFECYCLE_FILE) throw new Error('BRIDGE_LIFECYCLE_FILE required');
      if(mode==='persistent-resume'){
        assert.equal((await call(a,'dsh_list_agents')).items.some(x=>x.agent_id===saved.agentId),true,'saved persistent agent missing after resume');
        const again=await call(a,'dsh_delegate',{agent_id:saved.agentId,task:'这是恢复后的新任务。只调用 codex_report，type=completed，summary 精确为 RESUME_OK，不调用其他工具，立即结束。',idempotency_key:`resume-${nonce}`});
        tasks.push(again);
        const r=await terminal(again.task_id);assert.equal(r.summary,'RESUME_OK');assert.equal(r.session_id,saved.sessionId,'persistent native session must not be replaced');
        const detail=await call(a,'dsh_status',{task_id:again.task_id});assert.ok(detail.native_turn>saved.turn,'native turn history must advance in the original session');
        await approve(again.task_id);
        await call(a,'dsh_close_agent',{agent_id:saved.agentId});
        console.log(JSON.stringify({resumed:true,session:r.session_id,turn:detail.native_turn,accepted:true}));return;
      }
      const first=await call(a,'dsh_delegate',{...items[0],lifetime:'persistent',name:'keeper',task:`只调用一次 codex_report，type=completed，summary 精确为 ${nonce}，不调用其他工具，立即结束。`});
      tasks.push(first);
      const r=await terminal(first.task_id);assert.equal(r.summary,nonce);
      await approve(first.task_id);
      const detail=await call(a,'dsh_status',{task_id:first.task_id});
      writeFileSync(process.env.BRIDGE_LIFECYCLE_FILE,JSON.stringify({threadId:a,teamId:team.team_id,agentId:first.agent_id,taskId:first.task_id,sessionId:r.session_id,turn:detail.native_turn}),{encoding:'utf8',flag:'wx'});
      console.log(JSON.stringify({persistentCreated:true,agent:first.agent_id,session:r.session_id,turn:detail.native_turn,accepted:true}));return;
    }
    const batch=await call(a,'dsh_delegate_batch',{tasks:items});
    for (const row of batch.items) if(row.ok) tasks.push(row.data);
    console.log(JSON.stringify({workspace:ws.workspace_id,tasks:tasks.map(t=>t.task_id),failures:batch.items.filter(x=>!x.ok).map(x=>x.error?.code)}));
    assert.equal(tasks.length,items.length);
    const deadline=Date.now()+120000;
    const task_ids=tasks.map(t=>t.task_id);
    let cursor;
    while(Date.now()<deadline){
      const wait=await call(a,'dsh_wait',{task_ids,mode:'all',timeout_ms:12000,...(cursor?{cursor}:{})});cursor=wait.next_cursor;
      if (wait.done) break;
    }
    const statuses=await Promise.all(tasks.map(t=>call(a,'dsh_status',{task_id:t.task_id})));
    console.log(JSON.stringify({statuses:statuses.map(t=>({task:t.task_id,status:t.status,phase:t.execution_phase,error:t.error?.code,session:t.session_id,turn:t.native_turn,start:t.started_at,end:t.finished_at}))}));
    assert.equal(new Set(statuses.map(t=>t.session_id)).size,items.length);
    for(const t of statuses){ assert.equal(t.status,'completed');assert.ok(t.native_turn>0);assert.equal(t.accepted,false); }
    const life = mode.startsWith('lifecycle-') ? JSON.parse(readFileSync(process.env.BRIDGE_LIFECYCLE_FILE,'utf8')) : null;
    if(mode==='parallel')assert.ok(Math.max(...statuses.map(t=>t.started_at))<Math.min(...statuses.map(t=>t.finished_at)),'Native execution intervals must overlap');
    assert.deepEqual(readdirSync(cwd),[], 'The probe workspace must remain unchanged');
    const results=await Promise.all(tasks.map(t=>call(a,'dsh_result',{task_id:t.task_id,evidence:true})));
    for(const [i,result] of results.entries()){
      assert.equal(result.summary,expected[i]);assert.deepEqual(result.files_changed,[]);
    }
    for(const [i,t] of tasks.entries()){
      const result=results[i];
      const decision=await call(a,'dsh_accept',{task_id:t.task_id,verdict:'accepted',note:'app-server runner checked the exact unique blackboard value and empty workspace'});
      assert.equal(decision.accepted,true);console.log(JSON.stringify({task:t.task_id,summary:result.summary,accepted:true}));
    }
  } finally {
    for(const t of tasks){
      const status=await call(a,'dsh_status',{task_id:t.task_id});
      if(!status.accepted || mode==='peer') await call(a,'dsh_close_agent',{agent_id:t.agent_id});
    }
  }
}
try { await exercise(); }
finally {
  child.stdin.end();
  const stopTimer=setTimeout(()=>{ if(child.exitCode===null)child.kill(); },3500);
  if(child.exitCode===null && child.signalCode===null)await once(child,'exit');
  clearTimeout(stopTimer);lines.close();
  if(mode==='identity' && readdirSync(cwd).length===0)rmSync(cwd,{recursive:true});
  else console.log(JSON.stringify({retainedWorkspace:cwd}));
}
