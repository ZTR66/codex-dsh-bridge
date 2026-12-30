# 常见问题与故障排查

## DSH UI 未显示协作面板或插件未连接
1. 运行 `scripts/doctor.ps1`。
2. 检查插件是否已装入 DSH profile、`dsh.profile.bundles` 是否包含 `@ztr66/codex-dsh-bridge`、配置中 `coordinatorUrl` 是否指向正在运行的 coordinator。
3. DSH 桌面版由 Electron 独占 profile，外部 CLI 不允许并发改写；本安装器的桌面路径使用已通过原生打包安装验证的 bundle 并保留备份。若运行时不热加载，保存工作后重启 DSH。
4. 确认 coordinator 只监听本机 `127.0.0.1`，并检查其日志 `%LOCALAPPDATA%\codex-dsh-bridge\coordinator.err.log`。

## MCP 工具在 Codex 中未出现
运行 `codex mcp get codex_dsh_bridge`，确认 `enabled: true`。调用 `dsh_health` 检查 coordinator；用 Codex 重新打开会话或重载 MCP 连接。若报 `CWD_REQUIRED`，调用 `dsh_delegate` 时显式传 `cwd` 或 `dsh_resolve_workspace`；不会使用服务器启动目录代替项目目录。

## 模型调用失败、余额不足或无 API key
这是 DSH 原生模型路由错误，不是 bridge 成功。查看 `dsh_result(task_id, evidence=true)` 与 `dsh_events`。修复 DSH 模型凭据/额度后对该失败尝试使用 `dsh_retry`；已经失败的任务不会被悄悄重跑。

## 子代理能否联系 Codex？
不能。授权只在 Codex 创建的**精确根会话**作用域注册；子代理是不同原生 Agent 作用域且 coordinator 拒绝没有当前有效根绑定的 DSH 工具调用。不要依靠模型提示或记忆判断权限，实际路由会检查。

## 为什么“已完成”还要验收？
`completed` 只说明 DSH 报告了执行结果；模型可能误判测试通过。Codex 应自行检查文件、运行合适测试后用 `dsh_accept` 记录 accept 或 rework。未验收的 predecessor 不会解锁依赖任务。

## 为什么 Codex 结束当前轮次后不自动继续？
MCP 标准通知/资源变化不能启动新的 Codex 模型推理。任务继续在 DSH 运行，结果保存在 SQLite；Codex 下一次调用 `dsh_wait`/`dsh_events` 可读回。默认 Skill 要求 Codex 委派后在同一轮持续监督直至验收完成，除非用户明确要求后台执行。

## 文件冲突或未提交修改
任务声明的 write_scope 在 coordinator 中产生租约；重叠范围可能排队或返回 `FILE_LEASE_CONFLICT`。写范围不是 OS 沙箱，不能假设任意 shell 命令都被拦住；不要自动 reset/clean 项目。复杂并行任务可使用独立 Git worktree 后由 Codex 整合。

## 桌面 profile 修改失败
DSH 桌面进程在运行时独占 profile。不要用外部 pnpm 强改；使用安装器，备份位于数据目录的 `backup-*` 或 `final-preinstall-*`。卸载只移除 bridge 条目，保留用户会话和项目。
