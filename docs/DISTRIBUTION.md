# 分发指南：把 Codex × DSH 桥给别人安装

本指南面向想把协作桥部署到另一台机器（或给另一个用户安装）的人。阅读对象是安装者而非最终用户。

## 前置条件（目标机器）

| 依赖 | 要求 |
|---|---|
| DeepSeek Harness (DSH) | `0.4.0-rc.1`，桌面版已运行（或 CLI profile 可用） |
| Node.js | 24+（DSH 自带 runtime 也可） |
| Codex CLI | 已安装并登录（`codex --version` 可用） |
| 操作系统 | Windows 10/11（macOS/Linux 理论可用但未测试） |

## 需要打包的内容

整个项目目录 `codex-dsh-bridge/`（不含 `node_modules/`）。目标机器会执行 `npm ci` 重新安装依赖。两种分发方式：

### 方式 A：源码目录（推荐，可审计）

把整个项目复制为 zip / git bundle / git push：

```powershell
# 在源机器
git archive --format=zip -o codex-dsh-bridge.zip HEAD
# 或直接打包目录（排除 node_modules）
```

### 方式 B：npm 公开发布（插件 + 内置运行时，免源码）

插件已发布到公开 npm registry，包名为 **`@ztr66/codex-dsh-bridge`**（非 scoped 名称 `codex-dsh-bridge` 已被其他维护者占用，不能使用）：

```
https://www.npmjs.com/package/@ztr66/codex-dsh-bridge
```

在 DSH 的插件界面选择从 npm 安装（或输入包名 `@ztr66/codex-dsh-bridge`），DSH 原生插件管理器会用内置 pnpm 下载并加载它。也可以把 `npm pack @ztr66/codex-dsh-bridge` 产出的 `.tgz` 通过本地安装。这个 tarball 已包含插件、coordinator、MCP server、共享库、安装脚本、Skill 和最小第三方运行时（约 2.3 MB 压缩、14 MB 解包），可脱离源码目录独立工作。`packages/dsh-plugin/package.json` 的 `prepack` 每次打包前用 `scripts/prepare-plugin-runtime.mjs` 刷新内置载荷（`runtime/` 为生成物，不提交到版本库）。

> 仓库源码位于 [ZTR66/codex-dsh-bridge](https://github.com/ZTR66/codex-dsh-bridge)（不在仓库中提交 `runtime/`、`node_modules/` 与任何本机数据/密钥）。数据目录、安装清单、路由与 MCP 名保持 `codex-dsh-bridge` / `codex_dsh_bridge` 不变，仅发布的 DSH bundle 包名为 `@ztr66/codex-dsh-bridge`。

## 插件内一键本机配置（MVP，Windows + DSH 0.4.0-rc.1）

DSH 原生插件管理器只安装插件本身，不会启动常驻 coordinator、注册 Codex MCP 或写 Skill。为此插件内置本机引导（`packages/dsh-plugin/lib/bootstrap.js`），复用现有 `scripts/manage.mjs install`：

1. 在 DSH 插件页安装并启用 `@ztr66/codex-dsh-bridge` 插件包（原生管理器、npm 或 tarball）。
2. 打开侧栏「Codex 协作管理」。插件激活时只做只读检测（`GET /codex-dsh-bridge/ui/setup`），不会静默改配置。
3. 若缺少 coordinator 端点/密钥/Codex MCP 注册/Skill，面板顶部显示「本机尚未完成配置」、缺失项和 **一键完成本机配置** 按钮。
4. 用户点击后，面板向同源 `POST /codex-dsh-bridge/ui/setup` 发送 `{ "confirm": true }`；插件在后台执行 `runtime/app/scripts/manage.mjs install --skip-build --skip-plugin`，自动定位最新 `codex.exe`，注册 `codex_dsh_bridge` MCP、写 `dsh-orchestrator` Skill、生成缺失密钥并启动协调器。不修改其他 Codex 配置，也不会自动接管外部安装。
5. 完成后面板通过 `/v1/health` 与就绪检查自动消失提示；Codex 需新开会话以加载 MCP 与 Skill。

具体约束（MVP）：

- 仅支持 Windows + DSH Desktop `0.4.0-rc.1`；需要真实 Node.js 24+。插件代码运行在 DSH 的 Electron 进程里，配置器会优先使用 DSH 自带的独立 Node（`resources/runtime/primary-runtime/dependencies/node/bin/node.exe`），也可用 `CODEX_DSH_BRIDGE_NODE` 指定，避免用 Electron 去启动协调器。
- 内置运行时解包到数据目录同级 `%LOCALAPPDATA%\codex-dsh-bridge-runtime`，目录仅当前用户可访问（Windows ACL 校验）；按 `stamp.json` 摘要幂等，不重复拷贝。
- 由既有手工安装清单（`project` 指向其它安装根）管理的机器，插件检测为外部安装并**拒绝接管**（面板提示不接管、`canConfigure=false`），应继续用原安装器。已有且就绪的安装只需在 DSH 安装新插件，不会看到配置按钮。
- HTTP 接口是 owner-only 原生路由（`auth: 'required'`，非 owner 返回 403）；POST 要求 `application/json`、同源、`confirm: true`，并有单实例互斥（并发返回 409）。完整引导 UI、进度条、重试/回滚、跨平台与对称卸载属于后续完整版，不在 MVP。
- 该流程复用真实安装器并已在隔离 `CODEX_HOME`/数据目录完成端到端验证（启动协调器、health PID 一致、MCP/Skill 写入、幂等重入、卸载停进程）；尚未在真实 DSH 窗口做视觉点击验收，也未在真实 Codex 配置上触发过写入。

## 目标机器安装步骤

```powershell
# 1. 克隆公开仓库到任意目录，例如
git clone https://github.com/ZTR66/codex-dsh-bridge.git
cd codex-dsh-bridge

# 2. 安装依赖并构建
npm ci
npm run build

# 3. 一键安装（会自动启动协调器、注册 Codex MCP、写 Skill）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1

# 4. 验证
.\scripts\doctor.ps1
```

### install.ps1 会做什么

1. `npm ci` + `tsc` 构建（可用 `-SkipBuild` 跳过）。
2. 在 `%LOCALAPPDATA%\codex-dsh-bridge` 创建私有数据目录，生成两把密钥（`codex-binding-key`、`dsh-host-key`），Windows 下设置 owner-only ACL。
3. 启动协调器（`127.0.0.1:17891`，端口占用时自动降级到随机端口），写入 `endpoint.json`。
4. 用 `codex mcp add codex_dsh_bridge` 注册 MCP stdio 包装器（受管，不碰其他 Codex 配置）。
5. 把持续监督 Skill 复制到 `%USERPROFILE%\.codex\skills\dsh-orchestrator\`。
6. **DSH 插件**：
   - 非 Desktop profile（`-DshProfile e2e-pkg` 等）：通过 `dsh plugin --profile <name> add file:...` 原生 CLI 安装。
   - **Desktop（默认）**：只在数据目录暂存 tarball，**不直接改桌面 profile**。输出一行提示，需要用户在 DSH 桌面 **Plugins > Add plugin** 手动安装：
     ```
     [bridge] Desktop not modified. In DSH Plugins > Add plugin, install this local bundle through the running manager:
       C:\Users\<user>\AppData\Local\codex-dsh-bridge\bundle-stage\package-XXXX\codex-dsh-bridge-0.1.0.tgz
     ```

### 桌面插件手动安装（唯一需要 UI 操作的步骤）

1. 打开 DSH 桌面应用。
2. 侧栏 **Plugins** > **Add plugin**。
3. 选择上面输出的 `.tgz` 路径（或 `bundle-stage` 目录）。
4. 安装完成后插件自动加载，桥面板出现在侧栏。
5. 回到 PowerShell 重跑 `.\scripts\doctor.ps1`，确认 "DSH Desktop Host connection" 为 true。

## 安装后验证

```powershell
# 诊断（15 项，应全部 ok:true）
.\scripts\doctor.ps1

# 或跳过 UI 部分
node scripts/manage.mjs doctor --dsh-profile desktop
```

在 Codex 中验证：

```
> 使用 dsh_health 检查桥连接
```

应返回 `{ ok: true, data: { connected: true, team: {...}, recovery: {...} } }`。

若通过插件内一键配置完成，可只读访问同源接口核对状态（需以 DSH owner 身份登录）：

```powershell
# 在 DSH Web 中以 owner 会话访问；只读，不会改本机配置
Invoke-RestMethod http://127.0.0.1:29852/codex-dsh-bridge/ui/setup
```

## 数据目录与密钥安全

- `%LOCALAPPDATA%\codex-dsh-bridge\` 包含：SQLite 数据库、两把私钥、endpoint.json、插件暂存包、备份。
- 私钥文件设置了 owner-only ACL；`doctor` 会校验。
- 不要把数据目录复制给别人（包含每个机器独立的密钥）；每台机器安装时自动生成新密钥。
- 卸载 `.\scripts\uninstall.ps1` 默认保留数据库，`-PurgeData` 只清理已知协调器文件。

## 常见安装问题

| 症状 | 处理 |
|---|---|
| doctor 报 "DSH Desktop Host connection" false | 插件尚未通过原生管理器安装或未加载。按上面步骤 4 在 DSH UI 添加插件。 |
| doctor 报 "managed Codex skill" false | `%USERPROFILE%\.codex\skills\dsh-orchestrator\SKILL.md` 与交付源码不一致。如果之前装过旧版桥，用 `--AdoptLegacyCodex` 迁移或删除旧 Skill 后重装。 |
| `codex mcp add` 失败 | Codex CLI 未登录或 PATH 找不到。先 `codex --version` 确认。 |
| 端口 17891 被占 | 协调器自动换端口并写入 endpoint.json，MCP 通过 endpoint.json 发现，无需干预。 |
| 面板不显示团队 | DSH 插件安装后需要新委派过任务才会出现团队；面板默认显示最近活跃团队。 |

## 版本与升级

- 版本号在 `packages/dsh-plugin/package.json` 的 `version` 字段（当前 `0.1.0`）。
- 插件包内置运行时载荷由 `npm pack` 前的 `prepack`（`scripts/prepare-plugin-runtime.mjs`）刷新；发布/安装前请确认归档包含 `package/lib/bootstrap.js` 与 `package/runtime/stamp.json`。
- 重新打包：`npm pack ./packages/dsh-plugin --pack-destination <目录>`（发布前 `npm publish ./packages/dsh-plugin --access public --registry https://registry.npmjs.org/`）。
- 升级到新版本：重跑 `install.ps1`（相同版本会替换暂存包并在桌面 UI 重新安装；不同版本走原生管理器 remove + install）。
- 数据库 schema 用增量迁移（`Store.migrate()`），旧数据库自动补列，无需手动干预。

## 给最终用户的最小说明

安装完成后，最终用户只需要知道：

1. Codex 侧对话里说"用 DSH 执行 X"或直接用 `dsh_delegate` 等工具；持续监督 Skill `dsh-orchestrator` 会被自动读取。
2. DSH 侧栏会出现协作管理面板（侧栏 ⇄ 图标），显示 Codex 创建的 Agent、任务、消息和共享黑板。
3. 新建的 DSH 会话出现在对应工作区分组下，权限为全自动，无需逐次手动确认。
4. 多 Agent 之间用 `team_send`/`team_wait`/`team_blackboard_put` 协作；Codex 用 `dsh_wait`/`dsh_result`/`dsh_accept` 监督。
