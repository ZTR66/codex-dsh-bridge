# 真实集成与测试报告

运行日期：2026-12-29。测试使用桥自己创建的隔离工作区与数据，未把普通会话当作测试夹具。**真实原生工作链、原生协调器重启恢复与本地协议验证已完成；真实 Codex 模型自主监督仍受上游 HTTP 400 阻断。原生子代理与范围控制也仅完成到所列边界。** 下列层级分别记录，不能相互替代。

## 已实测证据

| 检查 | 结果 | 证据/限制 |
|---|---|---|
| 主机 DSH 运行版本 | 通过 | Cordis `Runtime.getVersion` 返回 `0.4.0-rc.1`。 |
| 插件原生加载 | 通过 | 隔离 `codex-dsh-e2e` profile 启动后真实连接 coordinator，上报版本 `0.4.0-rc.1`、工作区与模型。桌面版热加载同一 bundle 后上报 9 个真实工作区、148 个模型路由。 |
| 工作区自动创建 | 通过 | `POST /v1/codex/workspaces/resolve` 在没有已有工作区时通过真实 `workspaceRegistry` 创建；原生 `storages/workspace.json` 新增对应路径与 workspace ID。 |
| 原生主会话创建 | 通过 | 经 coordinator 委派后，插件用 `ctx.agents.create` 创建真实 DSH 主会话，原生 session ID 与 URL 回填；测试日志给出 e.g. `20a66ecb-0889-40e1-96cc-7b5552abf7a0`。 |
| 真实模型工具调用 | 通过（调用发生） | `deepseek-account/deepseek-v4-pro` 的实际模型轮次观察到 `team_list`、`team_blackboard_list`、`team_artifacts`、`team_inbox` 等真实根作用域工具调用，并记录 usage（input/output/cache）。 |
| 真实原生任务报告与验收 | **通过（协议驱动）** | 由真实 Codex app-server 经已安装 MCP 委派，桌面真实 DSH 模型执行。单根任务 `task-8159ad4d-9` 读取黑板随机值、调用 `codex_report`、正常结束原生轮次后验收。真实三根并发复测 `team-8598e897-19f` 中轮次有重叠，全部结果独立比对并由 MCP 接受；首次失败样本保留。另有真实问答恢复、点对点通信及返工验收。 |
| MCP stdio 协议 | 通过 | 真实启动 `packages/mcp-server/dist/index.js`，完成 initialize、tools/list、tools/call；最终 `dsh_health` 返回 coordinator 与 connected=true，`dsh_capabilities` 返回 connected=true 与 9 个真实工作区。 |
| Codex MCP 注册 | 通过 | 本机 `codex mcp get codex_dsh_bridge` 显示 enabled、stdio、命令及数据目录；`codex mcp add` 保留用户其他 MCP。 |
| Codex Skill 安装 | 通过 | `%USERPROFILE%\.codex\skills\dsh-orchestrator\SKILL.md` 已写入。 |
| MCP 线程绑定 | **通过** | 真实 app-server 的两个线程分别映射到不同 Team，同线程并行调用保持同 Team，彼此的团队黑板不可见。Host 身份在调用前固定；并发注册不互相撤销令牌；凭据角色与旧版未验证绑定拒绝、丢失响应不重试写入均有隔离测试。原生 DSH 授权仍不把线程元数据当作认证。 |
| 原生插件面板 | 已实现并注册（未视觉验收） | 实际侧栏槽注册；独立审查修正团队切换、主题色、验收状态与错误反馈；接口认证和脚本语法验证通过。未在实时 DSH 窗口执行点击或视觉走查。 |
| 原生工作区 `dump-config` 打包检查 | 通过 | `npm pack` tarball 经真实 pnpm 安装到隔离 `e2e-pkg` profile 后可被 DSH 组合。 |
| 自动化测试 | 通过 | 最终完整套件 42 项：40 通过、0 失败、2 项需显式启用环境变量而跳过（单独启用后 8/8 通过）。真实 app-server `identity` 6 项通过；正式 doctor 15/15。 |
| 真实 Codex 模型自主监督 | **未通过** | `codex exec` 在模型请求阶段遭本地上游代理返回 HTTP 400，尚未进入桥调用，因此 Skill 已安装和读取，但没有模型自主完成“委派→验收”的证明。 |
| 桥重启后的持久恢复 | **通过** | 工作区非阻塞恢复修复经原生管理器部署后，同一真实 Codex App Server 线程保持打开；协调器 PID 从 25616 切到 23240，Host 重新连接约需 2 次轮询。原持久根 `agent-d1a2b888` 的原生 Session `149af20a-b1d1-4ead-8073-9ae9f221c283` 保持不变，先验收任务 `task-b0e97ac1-6`（第 1 轮），重启后新任务 `task-c01b0205-d` 在同一 Session 第 2 轮调用 `codex_report` 并返回准确结果，独立 MCP 验收成功。已只读核对数据库事件与原生轮次。 |
| 最终安装与就绪投影 | **通过** | 协调器 23240 → 15992（空闲时仅重启协调器）后，Host 持续把三个持久根报告为 `state=ready, code=READY, failures=0`；`dsh_health` 恢复摘要与真实 app-server 认证一致。正式 doctor 15/15 通过。Skill 更新时备份副本被误覆盖，旧版无法恢复，已如实记录（见实测记录）。 |
| 原生子代理真实执行 | **未通过** | 真实 DSH 根启动了 `subagent_codex` 原生子代理并产生 start/end 事件，但子代理在 turn 阶段 provider error 结束，没有返回工具可见性实例；桥正确把父根自报失败收束为 `AGENT_REPORTED_FAILURE`，不将失败冒认为隔离通过。合成 Host 测试覆盖作用域、观察与委托前限制。 |

## 失败与限制（未宣称为通过）

- `dsh_pause` / `dsh_resume`：没有发现当前 DSH 的运行中暂停 API，接口明确返回 `CAPABILITY_UNSUPPORTED`。
- Token/费用硬限制：当前实现的团队并发、子代理上限、时长、唤醒/消息预算是 coordinator 侧可控限制；真正原生 token/cost enforcement 未发现可配置接口，响应中明确标记不可用。
- DSH 原生 shell/执行工具可能绕过文件写范围提示；当前文件租约只对声明范围做协调，不是操作系统沙箱。完整归属仍需更细的原生工具级接管，未定量宣称已完全覆盖。
- 原生子代理：已识别委派工具前在根级检查 `allow_subagents` 与并发上限；一次真实的子代理启动在原生 provider 阶段失败（详见实测记录）。实际子代理对桥工具的权限阻断结论、团队级/所有提供者强制容量控制仍没有成功端到端证明；未把合成单测或失败样本当成通过。
- 停止/超时收到 Host 明确确认后才释放写入租约；异常断电与模型正在写文件时 OS 不会中止写入，协调层的租约不是 OS 沙箱。
- 早期恢复失败、定位过程、最终通过证据与限制见 [实测记录](VERIFICATION_LOG.md)。原生 App Server 必须继续存活且有对应线程状态；重新创建无 rollout 的 Codex 线程不能靠手工指定旧 ID 恢复。桥恢复测试不覆盖 DSH 宿主自身进程重启。

## 插件内一键本机配置（MVP，2026-12-30 增量验证）

范围：Windows + DSH Desktop `0.4.0-rc.1`。插件 `codex-dsh-bridge` 通过 `prepack` 内置运行时载荷（coordinator/MCP server/shared/安装脚本/Skill/最小第三方依赖，约 2.3 MB 压缩），在面板中提供只读就绪检测与需 owner 显式确认的一键配置按钮。配置复用现有 `scripts/manage.mjs install --skip-build --skip-plugin`，不重写安装逻辑。

| 检查 | 结果 | 证据/限制 |
|---|---|---|
| 自动化测试套件 | 通过 | 最新全量 `npm test`：57 项，55 通过、0 失败、2 项需环境变量的原生安装用例跳过。新增 `tests/bootstrap.test.mjs` 8 项与 `tests/plugin.test.mjs` setup 路由 3 项全部通过。 |
| 内置运行时载荷完整性 | 通过 | `stageRuntime` 在独立临时目录解包出 `app/packages/coordinator/dist/cli.js`、`app/packages/mcp-server/dist/index.js`、`@codex-dsh-bridge/shared` 与 `@modelcontextprotocol/sdk`；同摘要二次调用返回 `staged:false`。 |
| 运行时目录权限 | 通过 | 解包目录经 PowerShell/.NET ACL 设为当前用户独占并校验 owner 与规则数；`icacls.exe` 在当前执行环境返回 -1 且无输出，故改用 .NET API（与安装器既有机制一致）。 |
| 一键配置端到端 | **通过（隔离环境）** | 真实 `runLocalConfigure()` 在临时数据目录与隔离 `CODEX_HOME` 中返回 `ok:true`；`endpoint.json` 记录的 PID 与 `/v1/health` 数据一致；隔离 `config.toml` 写入 `[mcp_servers.codex_dsh_bridge]`，Skill 文件存在；`localReadiness` 各项（含 MCP 标题与 Skill 哈希）为 true；二次配置复用同一 PID。 |
| 外部安装保护 | 通过 | 清单 `project` 不归属插件运行时目录时判定为 `external`，`canConfigure:false`；`runLocalConfigure` 返回 `EXISTING_INSTALLATION` 且不改动清单与密钥。本机既有手工安装经只读检测为 `external`、`ready:true`，不会出现一键配置按钮。 |
| 配置接口安全 | 通过 | owner-only（非 owner 403）；GET 只读；POST 要求 `application/json`、同源与 `confirm:true`（否则 400/403/415）；配置进行中再次 POST 返回 409；安装器失败返回 422；安装成功但就绪未全部通过时返回 `BRIDGE_SETUP_INCOMPLETE` 而非假成功。 |
| 输出脱敏 | 通过 | 安装器输出中的长 token、`Bearer` 与带标签的密钥被替换为 `[redacted]`。 |
| 真实本机配置写入 | **未触发** | 遵守"修改本机 Codex 配置必须由用户显式确认"：未在真实数据目录/真实 Codex 配置上调用配置接口，只用隔离地址验证。 |
| 真实 DSH 窗口视觉验收 | **未执行** | 面板引导卡由单元测试与客户端代码审查覆盖，未在实时窗口点击与像素级检查。 |
| 公开 npm 分发、跨平台、完整引导 UI、升级/卸载对称 | **部分完成 / 其余未实现** | 插件已作为 `@ztr66/codex-dsh-bridge@0.1.1` 发布到公开 npm registry（非 scoped 名称被他人占用，故采用 scoped 包名；DSH 原生管理器已通过真实 CLI 隔离安装测试验证支持该包名），源码公开于 GitHub `ZTR66/codex-dsh-bridge`。跨平台、完整引导 UI、升级/卸载对称仍属完整版范围。 |

## 0.1.1 权限预设修复（2026-12-30）

修复桥新建 DSH 根 Agent 后显示派生 `custom` 权限、写文件受沙箱限制的问题。DSH 内置预设只有 `workspace-write`（sandbox workspace-write + approval ask）和 `danger-full-access`（sandbox danger-full-access + approval never）；`custom` 是会话实际 `(sandbox, approval)` 组合不匹配任何预设时的派生显示值。0.1.0 的桥只调用 `approval.setPolicy(agent, 'never')`，与默认只读/工作区沙箱组合后变成 `custom`。0.1.1 改用 DSH 官方权限 API `permissionPresets.apply(session, 'danger-full-access', setApproval)`（与 `/permission danger-full-access` 同路径），同时设置沙箱与审批策略；只在新建桥根会话时应用，恢复/既有会话不改写历史权限。插件测试新增断言：新建根应用 `danger-full-access` 预设，恢复路径不调用预设/审批改写。回归：`tests/plugin.test.mjs` 18/18 通过。

## 0.1.2 Agent 预设挂载修复（2026-12-30）

修复 Codex 新建的 DSH 桥根 Agent 看不到 `subagent`、`send_message`、`wait_agent`（及 `list_agents`）的问题。DSH Web/Desktop 在 `dsh-web-app/cordis.patch.yml` 中禁用了基础层的 `tool-subagent-control`、`tool-subagent`、`tool-subagent-fork`，改为由每个会话挂载的 Agent 预设（standard/ptc/cordis）提供这些工具；DSH 自己的会话控制器创建会话时会调用 `agentPresets.mount(agentCtx, resolvedId)`，而桥此前直接 `ctx.agents.create(...)` 没有挂载任何预设，会话投影显示 `agentPreset: null`。0.1.2 在创建桥根时解析部署默认 Agent 预设（`agentPresets.defaultId`，缺省回退 `standard`）并写入 `meta.agentPreset` 且在 `setup` 中 `await agentPresets.mount(agentCtx, presetId)`；恢复已有桥根时同样在 `agents.resume` 的 `setup` 中按会话记录的 `header.agentPreset` 重挂预设（无记录的旧会话回退默认预设），使预设层工具在恢复后可见。无 `agentPresets` 服务的旧 DSH 构建行为不变。回归：`tests/plugin.test.mjs` 19/19 通过（新增恢复重挂记录预设、旧会话回退默认预设、无服务不报错三个分支），全量 `npm test` 58 项：56 通过、2 跳过、0 失败。

本轮修复的两处真实缺陷（由测试发现并修复）：

- `runLocalConfigure` 原先带 `--skip-start`，不会启动协调器；已移除并通过健康检查 PID 校验。
- 安装清单归属判定原先只比对插件包内路径，未识别解包到数据目录同级的 `runtime/app`，会把插件自己完成的安装误判为外部安装；现同时接受两种项目路径。
- `localReadiness` 在未显式传 `env` 时会丢掉 `LOCALAPPDATA` 并拼出相对路径；现未传 `env` 时回退到 `process.env`，并加测试。

## 0.1.3 协作面板 GitHub Star 按钮（2026-12-30）

在协作面板标题区（`cdb-head`）新增 `Star 仓库` / `Star on GitHub` 外链按钮，点击跳转到公开仓库 `https://github.com/ZTR66/codex-dsh-bridge` 以便直接点 Star。按钮使用普通 `<a target="_blank" rel="noopener noreferrer">`：DSH Desktop 主窗口的 `setWindowOpenHandler` 会把 `http/https` 新窗口请求交给系统浏览器打开，浏览器端则新开标签页；带 `aria-label`/`title` 与 `aria-hidden` 的内联 SVG 星标，样式沿用 DSH 主题变量，窄屏（≤620px）时按钮区自动换行并保证 42px 触控高度。仅调用 `client.js` 的模块工厂做了结构测试（`tests/plugin.test.mjs` 20/20 通过），真实 DSH 桌面窗口的视觉与点击行为因界面自动化授权不可用未能实测，只验证了安装后的客户端产物包含该按钮。
## 后续复验命令

在没有改动正式用户数据的前提下，设置独立 `DSH_HOME`、`CODEX_HOME`、`CODEX_DSH_BRIDGE_DATA` 后运行测试 profile。提供一个可用的真实模型路由并给测试账号足够额度，再运行三 Agent 协作案例。最终报告必须把模型成功完成、独立验收和原生子代理权限阻断分别记录。
