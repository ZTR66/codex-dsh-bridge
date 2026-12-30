# 实测记录与复现方式（2026-12-29）

本记录只保存实际工具结果、非敏感标识和已发现的缺口。测试对象均为桥创建的独立工作区或隔离数据目录，未把普通会话当作测试夹具，也未提交或编造模型结果。

## 已通过的实测

| 测试 | 实际路径 | 观察结果 |
|---|---|---|
| 自动化回归 | `npm run build`；JS syntax；`npm test` | 最近一次完整运行 38 项、36 通过、2 个需显式环境变量的原生安装用例跳过；这两项之后在 installer 的启用回归 8/8 中通过。另修的返工保留约束和原生策略测试 23/23。 |
| 最终收尾回归 | 构建后：核心 8/8、结算 7/7、Host 12/12、边界 7/7 全部通过；真实 app-server `identity` 6 项通过（需要显式 `CODEX_EXE`）；doctor 15/15 | 收尾批中漏掉 `CODEX_EXE` 的 identity 调用和无变量的安装测试失败均为测试环境缺变量，补齐后重跑通过。 |
| 安装器最终回归 | 启用 `BRIDGE_NATIVE_INSTALL_TEST=1`/`BRIDGE_AUTH_INSTALL_TEST=1` 后 `tests/install.test.mjs` 8/8 通过 | 修过两处：插件 patch 源码曾含固化 `dataDir`（由早前桌面交接写入），恢复为安装器注入形状；legacy 采纳的 Skill 哈希曾硬编码旧版本，现同时接受与当前交付源码逐字节一致的 Skill。真实 Codex CLI、Electron/ASAR 载体与隔离 profile 均参与验证，未触碰真实配置。 |
| 真实单根 | [runner](../tests/codex-app-server.mjs) `smoke`，桌面 `0.4.0-rc.1`，模型路由 `buddy/deepseek-v4.1-flash` | App Server 经实际已安装 MCP 委派；Team `team-a71601f2-d3d`，task `task-8159ad4d-9`，原生 Session `8c3f10c2-87b1-4eb7-843e-613e371d4c44`。真实工具结果 `team_blackboard_get`、`codex_report` 均 `isError=false`，原生 `turn.end=completed`；独立核对的随机值接受。 |
| 真实三根并发 | 同 runner `parallel`，未强制修改结果 | 首轮 team `team-0e5a9c35-64a` 三个真实根同时有重叠工具和模型轮次，返回结果中 `beta` 多了一个空格，严格比对失败，未全批验收；保留失败样本。复测 team `team-8598e897-19f`，三个任务 `task-7d1cefcf-4`、`task-888deb90-c`、`task-ca38f563-c`；原生 Session `b8b86044-02ee-466d-871a-739ceb0548de`、`a6dc4fc5-8efe-4d1d-b78c-89ba1f3ee3ad`、`77fe4c9d-56e4-41dc-a0df-5c33b9d68a07`。轮次开始 1798547233805/3966/4076，结束 1798547238103/1013/42852；三组随机值分别匹配，整批核验后均由真实 MCP `dsh_accept` 接受。工作区保持空。 |
| 真实 `codex_ask` | 同 runner `ask`，Team `team-8adf7508-585` | 原生 task `task-3c0f255d-4` 调用 `codex_ask` 后记录 waiting_codex；Codex app-server 通过 MCP 回复随机问答，由桥唤醒同一持久根，原生第 2 轮返回准确随机值；独立核对后 accepted。提问/答复 ID 可在桥数据库定位，非模拟回调。 |
| 真实 peer 请求和防循环 | 同 runner `peer`，Team `team-b20dc399-481` | 两个持久原生根，各一次真实模型轮次；sender 发 `request`、receiver 用 `team_reply(silent)` 点对点返回随机值；请求状态 `processed`，无循环。另发 `silent`/`notify`，等待窗口内无新增自动唤醒；预算为 1 时 receiver 实际只自动唤醒一次（native turn 2），后续 `wake` 标记 `suppressed`。这些都是模型看任务文本后自行选择工具，非硬注入合成结果。 |
| 真实返工 | runner `rework`，Team `team-e3f56ddd-151` | task `task-44f65b46-b` 原生轮次 1，草稿 `DRAFT_V1`；Codex 请求 rework 后同一个 Session 的 task `task-7c0241d0-8` 原生轮次 2 返回修正值 `FINAL_b2519da2-d`。原任务验收状态保持 true，返工任务保持待验收，直到独立确认。第一次断言错误地比较了被返工任务替换后的旧 task 当前轮次，已查原生事件证实为编号读取问题并修正测试。 |
| 真实安装与诊断 | 原机插件管理器、受管 Codex 注册、隔离 CLI 测试 | 旧版 Codex 条目仅在精确匹配时经由 `codex mcp remove/add` 接管；旧 SQLite 和配置已备份。桌面插件管理器返回 `application: applied`，最终加载 tarball 独立安装副本。认证 MCP 与桌面 Host 连接诊断已验证（15 项）；多个独立原生线程映射到不同 Team，团队黑板互不可见。 |
| 真实桥重启后的持久恢复 | 真实 Codex App Server 同线程，Team `team-689e388d-cc6`；Host 原 PID 34904；桥进程 PID 25616 → 23240；只重启已核实的桥 | 持久根 `agent-d1a2b888`，原 Session `149af20a-b1d1-4ead-8073-9ae9f221c283`。重启前 `task-b0e97ac1-6` 原生轮次 1 报告 `9a3fd5db-b` 并验收。独立线程断线后重连约 2 次轮询看到已恢复 Agent；delegate 绑定原根并保留原 Session，重启后 `task-c01b0205-d` 原生轮次 2，`codex_report` 成功，返回 `RESUME_OK`，独立 MCP accepted。旧 bearer 在重启后先返回 `CODEX_BEARER_INVALID`，同一线程随后重绑定到原 Team。期间实际 Host 诊断曾显示 `registered_roots: 3, ready_roots: 3`，旧的两个 `lifecycle` 根也重新就绪。 |
| 最终部署后的持续就绪投影 | 协调器 PID 23240 → 15992（空闲时仅重启协调器）；Host PID 34904 连续运行；DSH Web 端口由 15905 变为 29852，未重启宿主进程本身 | 安装最终 Host 投影后，`recovery_status` 表由真实 Host 持续报告三个持久根 `state=ready, code=READY, failures=0`（`agent-47d3c1ca`、`agent-6359a83d`、`agent-d1a2b888`）；`dsh_health` 经真实 app-server 认证返回 connected=true 与恢复摘要。正式 doctor 15/15 通过（含受管 Skill 哈希、MCP 注册、桌面 Host 认证连接）。未断电、未重启 DSH 宿主进程；宿主重启恢复不在该结果覆盖范围内。 |
| 受管 Skill 哈希更新 | 安装器清单、备份目录与正式 doctor | 为记录恢复语义更新 Skill 后，重新受管安装。操作中备份副本被误覆盖为更新后内容（文件 8166 字节、`skill-update-backup/91fb…md`），旧版 Skill 无原始副本可恢复；已将不可用副本重命名标记为 `unusable-91fb-backup-contained-updated-skill.md`，更新前清单保留在 `codex-dsh-bridge-install.before-skill-update.json`，随后按交付源码核对并登记新哈希 `4cf9521a…`，doctor 恢复 15/15。卸载将移除当前版本 Skill；旧版无法由本桥恢复，需从版本控制取回。 |
| 真实原生子代理失败样本 | `subagent` runner；Team `team-604fe05f-169`，主根 Session `327be8a0-b1af-424f-9f58-d57ec03c3fe5`，task `task-159a2fed-a` | 设置从父根启动一个真实子进程（`subagent.start` event，provider=codex、local=false、child `d0cc36f2-edb7-4ca6-9523-11c36bab6bf2`、run `1898e02d-6e3b-4b25-8a0b-f5d8f510e0cb`）；该子代理在 turn 阶段因原生 product-error 失败，`subagent.end` `stop_reason=error`，没有返回工具可见性答案。父根如实报告失败，桥记为 `AGENT_REPORTED_FAILURE`；不计为隔离通过。先前使用 `bridge:only-collaboration-tools` 探针约束的尝试被根级策略正确阻止启动（REPORT_REQUIRED，因为模型只报告 blocked 而未提交最终结果）。 |
| 原生面板 | 独立审查、源码和实时槽位 | `sidebar.panellist` 中曾真实注册 `codex-dsh-bridge`；独立审查修复了团队刷新、主题色、状态展示、错误反馈和窄屏布局。未在真实 GUI 中点击、截图或做视觉验收；安装后的最终运行外观点未经人工验证。 |

## 尚未通过或未完全闭环

1. **真实 Codex 模型自主监督**：`codex exec` 使用本机已有授权启动，在模型请求阶段遇到 CC Switch 本地代理返回上游 HTTP 400；没有模型完成标准输出、没有 `dsh_accept` 调用。真实 app-server 的 JSON-RPC 驱动已验证 MCP 到 DSH 全链，但不能把它算作真实 Codex 模型自主执行 Skill。未读取或输出任何账号密钥，也未绕过上游拒绝。
2. **已解决：桥重启后的持久恢复**。早期实际重启后旧 Host 心跳与轮询停滞；根因是 inline `runtime.sync → recover` 等待原生 `resume` 阻塞整个循环。非阻塞恢复补丁经原生插件管理器装载后，同线程真实重启测试通过，见上表。修复为独立认证轮询、状态恢复/回放和命令通道；单个 Agent 恢复生产默认 10 秒超时，同一尚未真正退出的底层恢复不重复开写句柄，迟到句柄释放，退避 60 秒倍增最高 300 秒。没有完成原生 `resume` 期间没有伪造就绪或重复提交。未验证 DSH 宿主进程自身重启/断电；也不声称无 rollout 的 Codex 线程能跨 App Server 进程恢复。
3. **真实子代理隔离与容量**：已观察到真实子代理启动、原生命令观察与 provider 失败；没有成功的真实子代理回答或通过权限隔离断言。保留 scope 隔离、原生 `subagent/start/end` 观察、已识别委派工具在 dispatch 前按根预留的夹具测试；团队级/所有自定义工具提供者强制仍未实现，不能宣传已全面强制。
4. **写入范围**：仅协调层租约，shell 等可绕过，非 OS 沙箱；文件级自动归属依赖原生事件。
5. **原生能力边界**：DSH 暂停/恢复接口不可用；没有原生 token/费用硬上限。Host 恢复覆盖协调器进程重启；DSH 宿主自身重启、断电与所有故障时序未完整实测。Web 端口迁移后的 Host 连接持续健康，但没有宿主进程重启证据。

## 测试文件的边界

- `core.test.mjs`、`settlement.test.mjs`、`plugin.test.mjs`、`boundary.test.mjs`：分别覆盖领域状态、认证与任务详情、原生 Host 适配。它们是单元或带真实进程的协议测试，不是模型实测。
- `install.test.mjs`：在随机隔离 home/data 验证真实安装程序；原生 CLI 用例默认跳过，显式 `BRIDGE_NATIVE_INSTALL_TEST=1` / `BRIDGE_AUTH_INSTALL_TEST=1` 启用。桌面自动安装不在此测试中承诺，只做原生管理器交接，安装状态由真实当前 UI/宿主证明。
- `codex-app-server.mjs`：显式集成 runner，需要已连通、已安装的 `codex_dsh_bridge` MCP、`CODEX_EXE`、真实模型路由；`identity` 无需模型。`restart` 额外要求 `BRIDGE_RESTART_ALLOWED=1` 且当前桥空闲。失败时自测打印明确断言。

## 当前测试资源

已创建的临时工作区位于 `%TEMP%\codex-bridge-native-*`，桥拥有的测试根已通过原生撤销/归档并保留原生历史。第一次异常的三根保留在桥数据库 `team-da884e40-a95`，不是成功证据。需要复核者可在桥数据库只读检查 task / observations / deliveries / events；不要根据本记录直接手工篡改状态。
