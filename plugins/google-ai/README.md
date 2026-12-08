# Google 搜索与 AI 生图

独立插件，依赖本仓库 `plugins/llm` 的 `0.2.4-google.1` 或兼容后续版本。通过 LLM 服务内部复用 Google 官方供应商的密钥，不向本插件或 Agent 返回密钥。配置及安装步骤见 [部署说明](../../docs/google-ai.md)。

提供 `gsearch`、`gdraw` 命令和 `plugin.google-ai.search`、`plugin.google-ai.image` 工具。默认关闭、群白名单、每日额度、原子并发限制与幂等保护；不自动重试收费请求。现有 Agent 主动/连续对话路径不执行工具。

许可证：MIT。本插件的配额与 Google 适配代码为本地新增；LLM 来源与许可证见 `../llm/UPSTREAM.md`。
