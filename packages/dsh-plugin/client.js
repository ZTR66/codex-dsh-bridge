/* Native DSH collaboration panel client bundle. Plain browser JavaScript, no JSX build. */
(function () {
  if (!window.__ModuleLoader__) return;
  window.__ModuleLoader__.load({
    // Must equal the package name: DSH keys its client module table by this id
    // and wires `dsh.client` to the same package.
    id: '@ztr66/codex-dsh-bridge',
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const css = `
        .cdb-panel{height:100%;min-width:0;overflow:auto;overflow-wrap:anywhere;padding:clamp(12px,3vw,28px);box-sizing:border-box;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.5;container-type:inline-size}
        .cdb-head,.cdb-row-head,.cdb-team{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px}
        .cdb-head,.cdb-team,.cdb-grid,.cdb-tabs{margin-bottom:16px}
        .cdb-title{margin:0;font-size:22px;line-height:1.3;font-weight:600}
        .cdb-sub{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px}
        .cdb-panel [role=alert]{color:var(--dsw-alias-state-error-primary)}
        .cdb-btn,.cdb-team select{max-width:100%;min-height:36px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:inherit;border-radius:8px;padding:6px 12px;font:inherit;cursor:pointer}
        .cdb-team select{flex:1;min-width:0;text-overflow:ellipsis}
        .cdb-btn:hover,.cdb-tab:hover{background:var(--dsw-alias-bg-layer-2)}
        .cdb-star{display:inline-flex;align-items:center;gap:6px;text-decoration:none;white-space:nowrap}
        .cdb-star svg{width:16px;height:16px;flex:none}
        .cdb-btn:disabled{cursor:wait;color:var(--dsw-alias-label-secondary)}
        .cdb-panel :focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
        .cdb-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
        .cdb-stat,.cdb-row{padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
        .cdb-stat strong{display:block;font-size:22px;line-height:1.25}
        .cdb-stat span{color:var(--dsw-alias-label-secondary);font-size:12px}
        .cdb-tabs{display:flex;gap:4px 14px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1)}
        .cdb-tab{padding:8px 2px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit}
        .cdb-tab[aria-pressed=true]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
        .cdb-list{display:flex;flex-direction:column;gap:10px}
        .cdb-row-head{margin-bottom:4px}
        .cdb-name{font-weight:600}
        .cdb-pill{font-size:12px;border-radius:8px;padding:2px 8px;background:var(--dsw-alias-bg-layer-2)}
        .cdb-pre{white-space:pre-wrap;margin:6px 0 0;font:13px/1.55 ui-monospace,Consolas,monospace}
        .cdb-row .cdb-btn,.cdb-row details{margin-top:8px}
        .cdb-row summary{cursor:pointer}
        @container (max-width:620px){.cdb-grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}.cdb-stat{padding:8px}.cdb-team{display:grid;grid-template-columns:minmax(0,1fr);gap:4px}.cdb-btn,.cdb-tab,.cdb-team select{min-height:42px}}
        @container (max-width:320px){.cdb-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
      `;
      const translate = locale => locale.active.startsWith('zh') ? (zh, en) => zh : (zh, en) => en;
      function statusView(s, tr) {
        const labels = {
          idle: ['空闲','Idle'], queued: ['排队','Queued'], starting: ['启动中','Starting'], running: ['运行中','Running'],
          waiting: ['等待','Waiting'], waiting_codex: ['等待 Codex','Waiting for Codex'], waiting_user: ['等待用户','Waiting for user'],
          needs_attention: ['需要关注','Needs attention'], conflict: ['冲突','Conflict'], rework_requested: ['待返工','Rework requested'],
          blocked: ['阻塞','Blocked'], completed: ['已完成','Completed'], failed: ['失败','Failed'], cancelled: ['已取消','Cancelled'],
          timed_out: ['超时','Timed out'], disconnected: ['暂离线','Offline']
        };
        return Object.hasOwn(labels, s) ? tr(...labels[s]) : s || tr('未知','Unknown');
      }
      function teamLabel(team) {
        const folder = team.workspace_root?.split(/[\\/]/).filter(Boolean).pop();
        const agents = team.agents ?? null;
        return [team.name, folder, agents != null ? agents + ' agents' : null, team.id].filter(Boolean).join(' · ');
      }
      function Board({ ctx, subscribe, snapshot }) {
        const locale = React.useSyncExternalStore(subscribe, snapshot);
        const tr = translate(locale);
        const [data, setData] = React.useState(null);
        const [error, setError] = React.useState(null);
        const [sessionError, setSessionError] = React.useState(false);
        const [tab, setTab] = React.useState('agents');
        const [loading, setLoading] = React.useState(true);
        const [updated, setUpdated] = React.useState(null);
        const [setup, setSetup] = React.useState(null);
        const [configuring, setConfiguring] = React.useState(false);
        const [setupMessage, setSetupMessage] = React.useState(null);
        const selected = React.useRef('');
        const request = React.useRef(null);
        // A team switch supersedes the old request. Polls never interrupt a slow response.
        const load = React.useCallback(async function (team = selected.current, background = false) {
          if (background && request.current) return;
          request.current?.abort();
          const controller = new AbortController();
          selected.current = team;
          request.current = controller;
          if (!background) setLoading(true);
          try {
            const query = team ? '?team_id=' + encodeURIComponent(team) : '';
            const response = await fetch('/codex-dsh-bridge/ui/overview' + query, { cache: 'no-store', signal: controller.signal });
            if (!response.ok) throw new Error(String(response.status));
            const result = await response.json();
            if (!result.ok || !result.data) throw new Error('unavailable');
            if (controller.signal.aborted) return;
            selected.current = result.data.selected_team || '';
            setData(result.data);
            setUpdated(new Date());
            setError(team && team !== selected.current ? 'missing' : null);
          } catch (e) {
            if (!controller.signal.aborted) {
              const denied = e.message === '401' || e.message === '403';
              if (denied) { setData(null); setUpdated(null); }
              setError(denied ? 'denied' : 'unavailable');
            }
          } finally {
            if (request.current === controller) { request.current = null; setLoading(false); }
          }
        }, []);
        React.useEffect(function () {
          load();
          const loadSetup = function () {
            fetch('/codex-dsh-bridge/ui/setup', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
              if (j.ok && j.data) setSetup(j.data);
            }).catch(function () {});
          };
          loadSetup();
          const id = setInterval(function () { if (!document.hidden) load(selected.current, true); }, 4000);
          const setupId = setInterval(function () { if (!document.hidden) loadSetup(); }, 3000);
          return function () { clearInterval(id); clearInterval(setupId); request.current?.abort(); request.current = null; };
        }, [load]);
        async function configureMachine() {
          if (configuring) return;
          setConfiguring(true); setSetupMessage(null);
          try {
            const r = await fetch('/codex-dsh-bridge/ui/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
            const j = await r.json();
            if (j.data && j.data.readiness) setSetup(j.data.readiness);
            if (!j.ok) throw new Error(j.error?.message || '配置失败');
            setSetupMessage(j.data?.ok ? tr('本机配置完成，协调器已启动并登记到 Codex。请重开 Codex 会话后使用。','Machine configured: the coordinator is running and registered with Codex. Reopen Codex sessions to use the bridge.') : tr('安装器已结束，但检查尚未全部通过，请重试。','The installer finished, but some checks did not pass yet. Retry when ready.'));
            if (j.data?.ok) load();
          } catch (e) { setSetupMessage(tr('配置失败：','Configuration failed: ') + (e.message || String(e))); }
          finally { setConfiguring(false); }
        }
        async function openSession(sessionId) {
          setSessionError(false);
          try { await ctx.uiWorkspace.openSession(sessionId); }
          catch { setSessionError(true); }
        }
        const repoUrl = 'https://github.com/ZTR66/codex-dsh-bridge';
        const heading = h('div', { className: 'cdb-head' },
          h('div', null, h('h1', { className: 'cdb-title' }, tr('协作管理','Collaboration')),
            h('p', { className: 'cdb-sub' }, tr('Codex × DSH · 只读 · 每 4 秒同步','Codex × DSH · Read only · Refreshes every 4s'),
              updated && ' · ' + tr('上次同步 ','Last updated ') + updated.toLocaleTimeString(locale.active))),
          h('div', { className: 'cdb-actions', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
            h('a', { className: 'cdb-btn cdb-star', href: repoUrl, target: '_blank', rel: 'noopener noreferrer',
              'aria-label': tr('在 GitHub 上 Star 此仓库（新窗口打开）','Star this repository on GitHub (opens in a new window)'),
              title: tr('在 GitHub 上 Star 此仓库','Star this repository on GitHub') },
              h('svg', { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true, focusable: 'false' },
                h('path', { d: 'M12 2.5l2.9 6.1 6.6.9-4.8 4.6 1.2 6.6L12 17.5l-5.9 3.2 1.2-6.6L2.5 9.5l6.6-.9L12 2.5z' })),
              tr('Star 仓库','Star on GitHub')),
            h('button', { className: 'cdb-btn', type: 'button', disabled: loading, onClick: () => load() },
              loading ? tr('同步中…','Syncing…') : error ? tr('重试','Retry') : tr('刷新','Refresh'))));
        const setupChecks = setup ? setup.checks || {} : {};
        const missingChecks = [
          ['coordinatorEndpoint', '协调器端点', 'coordinator endpoint'],
          ['bindingKey', '密钥', 'private keys'],
          ['managedMcp', 'Codex MCP 注册', 'Codex MCP registration'],
          ['managedSkill', 'Codex Skill', 'Codex skill'],
        ].filter(function (pair) { return setupChecks[pair[0]] === false; });
        const setupNotice = setup && !setup.ready && h('div', { key: 'setup', className: 'cdb-row', role: 'status', style: { marginBottom: 12 } },
          h('div', { className: 'cdb-row-head' }, h('span', { className: 'cdb-name' }, tr('本机尚未完成配置','Local setup incomplete')),
            setup.canConfigure !== false && h('button', { className: 'cdb-btn', type: 'button', disabled: configuring, onClick: configureMachine },
              configuring ? tr('正在配置…','Configuring…') : tr('一键完成本机配置','Configure this machine'))),
          setup.canConfigure === false
            ? h('p', { className: 'cdb-sub' }, tr('检测到由原安装器或其他位置管理的既有桥安装，插件不会接管或覆盖已有配置。请继续用原安装器检查或修复。','An existing bridge installation is managed elsewhere; this plugin will not take it over. Continue using the original installer for inspection or repairs.'))
            : h(React.Fragment, null,
              h('p', { className: 'cdb-sub' }, tr('还需要：','Still missing: ') + (missingChecks.length ? missingChecks.map(function (pair) { return tr(pair[1], pair[2]); }).join(tr('、', ', ')) : tr('本机检查','local checks'))),
              h('p', { className: 'cdb-sub' }, tr('点击按钮后会复用内置安装器，在后台注册 Codex MCP、写入 Skill 并启动协调器；只管理 codex_dsh_bridge 这一项，不会改其他 Codex 设置。这是唯一会修改本机配置的步骤。','Clicking the button reuses the bundled installer to register the Codex MCP entry, write the supervision skill and start the coordinator. Only codex_dsh_bridge is managed; other Codex settings are untouched. Nothing changes until you click.'))),
          setupMessage && h('p', { className: 'cdb-sub', role: 'status' }, setupMessage));
        const notices = h(React.Fragment, null,
          setupNotice,
          error && h('p', { role: 'alert' }, error === 'denied' ? tr('请以 DSH 所有者身份登录后重试。','Sign in as the DSH owner and retry.') :
            error === 'missing' ? tr('所选团队不可用，已重新加载团队列表。','The selected team is unavailable. The team list was reloaded.') :
            data ? tr('同步失败，仍显示上次成功同步的团队和数据。','Sync failed. Showing the last successful team and data.') :
              tr('无法连接协作服务，请检查本地桥接服务。','Cannot load the overview. Check the local bridge service.')),
          sessionError && h('p', { role: 'alert' }, tr('无法打开会话，请确认会话仍然可用。','Could not open the session. Check that it is still available.')));
        const panel = (...children) => h('div', { className: 'cdb-panel' }, h('style', null, css), heading, notices, ...children);
        if (!data) return panel(loading && h('progress', { 'aria-label': tr('连接协作服务','Connecting to bridge') }));
        const { team = {}, teams = [], agents = [], tasks = [], messages = [], artifacts = [], files = [] } = data;
        const { counts = {}, dependencies = [], blackboard = [] } = team;
        if (!teams.length) return panel(h('p', null, tr('暂无团队。Codex 创建团队后，成员和任务会自动显示在这里。','No teams yet. Members and tasks will appear when Codex creates a team.')));
        const current = teams.find(tm => tm.id === data.selected_team);
        const picker = h('label', { className: 'cdb-team' }, tr('团队','Team'),
          h('select', { value: data.selected_team, title: current && teamLabel(current), onChange(e) {
            setSessionError(false); load(e.target.value);
          } }, teams.map(tm => h('option', { key: tm.id, value: tm.id }, teamLabel(tm)))));
        const stat = (label, n) => h('div', { className: 'cdb-stat' }, h('strong', null, String(n ?? 0)), h('span', null, label));
        const stats = h('div', { className: 'cdb-grid' }, stat(tr('协作成员','Members'), counts.agents), stat(tr('执行中','Active'), counts.active),
          stat(tr('待验收','Pending review'), counts.awaiting_acceptance), stat(tr('等待 Codex','Waiting for Codex'), counts.waiting_codex), stat(tr('失败','Failed'), counts.failed));
        const sub = text => h('div', { className: 'cdb-sub' }, text);
        const pre = text => text != null && text !== '' ? h('div', { className: 'cdb-pre' }, typeof text === 'object' ? JSON.stringify(text, null, 2) : String(text)) : null;
        const row = (key, title, badge, ...children) => h('div', { key, className: 'cdb-row' },
          h('div', { className: 'cdb-row-head' }, h('span', { className: 'cdb-name' }, title), badge && h('span', { className: 'cdb-pill' }, badge)), ...children);
        const agentName = id => agents.find(a => a.agent_id === id)?.name || id;
        const sections = {
          agents: [tr('团队成员','Members'), agents, tr('暂无协作成员','No members yet'), a => row(a.agent_id, a.name || a.agent_id, statusView(a.status, tr),
            sub([a.role || tr('未设置职责','No role'), a.lifecycle === 'persistent' ? tr('长期','Persistent') : tr('临时','Temporary'), a.model_effective || a.model || tr('DSH 默认模型','DSH default')].join(' · ')), pre(a.cwd),
            a.session_id && data.can_open_sessions ? h('button', { className: 'cdb-btn', type: 'button', onClick: () => openSession(a.session_id) }, tr('打开原生会话','Open DSH session')) : null)],
          tasks: [tr('任务状态','Tasks'), tasks, tr('暂无任务','No tasks yet'), x => row(x.task_id, agentName(x.agent_id) + ' · ' + x.task_id,
            x.status === 'completed' ? (x.accepted ? tr('已验收','Accepted') : tr('已完成 · 待验收','Completed · Pending review')) : statusView(x.status, tr),
            sub([x.execution_phase, tr('优先级 ','Priority ') + x.priority, tr('尝试 ','Attempt ') + x.attempt].filter(Boolean).join(' · ')), pre(x.summary),
            x.acceptance_criteria?.length ? h('details', null, h('summary', null, tr('验收标准','Acceptance criteria')), pre(x.acceptance_criteria.join('\n'))) : null)],
          messages: [tr('消息记录','Messages'), messages, tr('暂无消息','No messages yet'), m => row(m.message_id, agentName(m.sender_id) + ' → ' + agentName(m.receiver_id),
            m.mode + ' · ' + m.delivery_status, sub(new Date(m.timestamp).toLocaleString(locale.active) + (m.message_type ? ' · ' + m.message_type : '')), pre(m.content))],
          deps: [tr('依赖关系','Dependencies'), dependencies, tr('暂无任务依赖','No task dependencies'), d => row(d.task_id, d.task_id, null, sub(tr('前置任务：','Prerequisites: ') + d.depends_on.join(', ')))],
          files: [tr('文件变更','Files'), files, tr('尚未记录到工具级文件变更','No tool-level file changes recorded'), (f, i) => row(i, f.path || f.tool || tr('文件变更','File change'), agentName(f.agent_id), pre(f.detail || f.kind))],
          artifacts: [tr('共享成果','Artifacts'), artifacts, tr('暂无共享成果','No shared artifacts'), r => row(r.id, r.title, r.kind, pre(r.path), pre(r.content))],
          blackboard: [tr('共享黑板','Blackboard'), blackboard, tr('共享黑板为空','The blackboard is empty'), e => row(e.key, e.title + ' · ' + e.key, e.category + ' · v' + e.version, pre(e.value))]
        };
        const tabs = h('div', { className: 'cdb-tabs', role: 'group', 'aria-label': tr('查看团队数据','Team views') },
          Object.entries(sections).map(([key, [name, items]]) => h('button', { key, type: 'button', 'aria-pressed': tab === key, className: 'cdb-tab', onClick: () => setTab(key) }, name + ' ' + items.length)));
        const [name, items, empty, render] = sections[tab];
        return panel(picker, stats, tabs, h('section', { key: data.selected_team + ':' + tab, 'aria-label': name, className: 'cdb-list' }, items.length ? items.map(render) : sub(empty)));
      }
      return {
        inject: ['slots', 'layout', 'uiWorkspace', 'locale'],
        apply(ctx) {
          const subscribe = fn => ctx.locale.subscribe(fn);
          const snapshot = () => ctx.locale.getSnapshot();
          function Page() { return h(Board, { ctx, subscribe, snapshot }); }
          ctx.slots.inject('main', function () { return ctx.slots.register({ name: 'main', key: 'codex-dsh-bridge' }, Page); });
          ctx.slots.inject('sidebar.panellist', function () { return ctx.slots.register({ name: 'sidebar.panellist', id: 'codex-dsh-bridge', order: 31, label: () => translate(snapshot())('Codex 协作管理', 'Codex collaboration') }, function Icon() { return h('span', { 'aria-hidden': true, style: { fontSize: 16 } }, '⇄'); }); });
        }
      };
    }
  });
})();
