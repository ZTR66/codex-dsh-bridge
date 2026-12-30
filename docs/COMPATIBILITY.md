# 兼容性与升级说明

当前基于并实测 DSH `0.4.0-rc.1`、Codex CLI `0.180.0-alpha.5.1`、Node `24.14.1`（本机 DSH 运行时可用 `node:sqlite`）、MCP SDK `1.26.x`。

- 插件声明 `engines.dsh: ^0.4.0-rc.1`，不依赖修改 DSH 核心文件；使用公开 Cordis Host 服务（agents、tools、workspaceRegistry、session events、model directory）。
- `_meta.threadId` 是 Codex 0.180 实测提供的工具调用身份；它不是加密认证。桥在以每进程本地 coordinator token 为凭据的 MCP 连接上，再用它区分 Team。若连接复用/线程切换规则变化，MCP 会拒绝不匹配并需要重新建立受限绑定，不会按 cwd 合并 Team。
- 升级 DSH/Codex 前先备份 `package.json`、`cordis.patch.yml`、`config.toml`；保留数据目录。检查 `cordis_inspect` 的 Host 服务签名、`agents.create`、`tools.register`、session 事件是否改变。运行 `scripts/doctor.ps1`，并用隔离 profile 验证插件打包、面板和工具列表。
- 升级 MCP SDK 时保持 stdio 协议和工具 JSON Schema 向后兼容，工具名称不随版本静默改变。数据库升级使用编号迁移；卸载默认保留 SQLite 与备份。
- 如果未来 DSH 提供原生 pause/resume、token/cost 上限、更严格文件沙箱或持久事件订阅，实现者应替换 `CAPABILITY_UNSUPPORTED` 分支并通过真实测试后再把能力报告为支持，不要仅凭 API 文档宣称可用。
