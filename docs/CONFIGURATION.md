# 配置说明

- `coordinatorUrl`：可选；插件和 coordinator 通信的本机地址（回环）。未配置时从数据目录 `endpoint.json` 发现。默认偏好端口 `17891`；被占用时 coordinator 回退到可用回环端口并写入权威 `endpoint.json`。
- `dataDir`：coordinator SQLite、凭据、日志、备份所在目录。插件也可用 `CODEX_DSH_BRIDGE_DATA` 环境变量；MCP 用同名环境变量。
- `dashboard`：默认 true；为 false 时不向 DSH 原生 web 注册只读面板路由。
- `CODEX_DSH_BRIDGE_DEFAULT_CWD`：可选但需谨慎；默认不应设置，使用调用时显式 cwd/受信客户端工作区。MCP 不接受 MCP server 的启动 cwd。
- `CODEX_DSH_BRIDGE_CLIENT_ID` / `CODEX_DSH_BRIDGE_CLIENT_SECRET`：高级/测试部署可显式固定本进程身份；不向模型暴露。默认按进程/线程生成受限临时绑定。
- 资源上限通过 `dsh_set_limits` 按 Team 调整。并发/子代理负责外部调度计数，会话级 `allow_subagents=false` 由原生工具拦截；任务/Agent 时长以墙钟 ms 计；唤醒/消息预算按次数及小时窗口执行。
- 敏感文件：数据库存 token 摘要；本机凭据只写数据目录的受 ACL/模式保护的 `dsh-credential.json`。不要把这些文件加入提示词、共享 artifact 或提交到版本库。
