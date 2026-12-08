# Google 搜索与 Gemini AI 生图部署说明

## 安装范围

适用于已部署 QFlareBot 0.8.4、Agent 0.2.5-proactive.2 的现有机器人。无需重建基础设施。本次升级 LLM 接口到 `0.2.4-google.1`，并安装独立插件 `google-ai` 0.1.0。保留原有聊天模型、人格、共享会话、主动聊天参数与 LLM 配置。安装前导出当前插件清单及配置备份；不要卸载 LLM，以免删除配置。

在后台左侧上方「插件」管理升级/安装，使用本次审查提交的固定 SHA：

```
git:masterPD/QFlareBot@<本次提交SHA>#plugins/llm
git:masterPD/QFlareBot@<本次提交SHA>#plugins/google-ai
```

先升级现有 LLM 插件的来源，再安装 Google 插件；保持插件名称 `llm`，不要新建第二个同名实例。确认版本后按后台现有流程应用插件变更。不要直接合并或部署生产 main。若界面没有来源修改入口，提供现有插件详情截图，避免卸载重装。

## 1. 在 LLM 接口里新增生图模型

左侧下方「插件页面 → LLM 接口」：保留现有 Google 官方供应商及密钥。原有聊天模型 `gemini-4-hydrogen` 不变，另外增加一条模型映射：

| 项目 | 值 |
| --- | --- |
| 模型别名 | `image` |
| 供应商 | 当前 Google 官方供应商 |
| 实际模型 ID | `gemini-3.1-flash-lite-image`，或账号实际开放的 Gemini 生图模型 |

保存。Google 官方将该模型列为偏重速度和成本的生图选择，是否可用及计费取决于当前项目。普通聊天模型可用于联网搜索，但不能因此假定它也能输出图片。官方供应商地址必须属于 `https://generativelanguage.googleapis.com`；本实现不把密钥发往自定义中转站。

## 2. 配置 Google 插件

左侧上方「插件 → Google 搜索与 AI 生图」的标准配置表单：

- 开启「启用 Google 搜索与生图」。
- 「允许的群 group_openid」填原先主动聊天白名单使用的群 ID；不是 QQ 群号或成员 ID。
- 搜索模型别名填现有 `gemini-4-hydrogen`；若原有别名不同，填你自己的别名。
- 生图模型别名填 `image`；确认 Google 计费及模型权限后开启「启用 AI 生图」。
- 初次测试可将搜索每日总额/每群/每人都设为 3，生图三项都设为 1。

默认每日调用额度（Asia/Shanghai）：搜索总额100、每群50、每人10；生图总额20、每群10、每人3。每人额度在所有白名单群合计。同类能力全机器人同时最多一项请求，搜索和生图各自计数。调用失败、超时或结果未知也占本地额度，不自动退款或重试；这是控制不确定费用的保守策略。一项 Google 搜索调用可能产生多个搜索查询，本地计数不是 Google 的账单查询计数。

## 3. 先测试明确指令

在白名单群中从 QQ 成员列表真正选中 @ 机器人，然后发送：

```
@机器人 gsearch 搜索今天东京的天气，附来源
@机器人 gdraw 画一只在窗边晒太阳的橘猫，水彩风格
```

这里只是示意，不能把文本「@机器人」直接复制成真正的 @。指令可绕开 Agent 的工具选择，便于区分供应商、权限和工具选择问题。搜索成功须实际调用 Google Search 并返回来源；没有来源会报错，不冒充联网成功。图片以 QQ 图片附件发送。

## 4. 让猫猫按需使用

左侧下方「插件页面 → Agent → 工具」：开启工具调用，在可用工具中明确启用 `plugin.google-ai.search` 和 `plugin.google-ai.image`。如果人格设置了工具白名单，也加入这两个名称。避免同时启用旧的 `search.web` 搜索工具，以免猫猫选择需要 Tavily 密钥的旧搜索。无需开启全部 HTTP、管理或文件工具。

然后尝试「猫猫，联网查一下……，附来源」和「猫猫，帮我画一张……」。现有 @ 和猫猫前缀不变。主动聊天及连续跟进路径保持无工具，因此不会自行触发生图或联网费用。

## 限制与排查

- 未进行真实 Google API 调用及真实 QQ 发送验收；模型权限、项目配额、账单和 QQ 图片上传需要安装后各测试一次。不要在聊天中提供密钥。
- API 请求最多18秒，无后台轮询、无自动重试、`store:false`。用户发起消息的被动回复通道可用时才执行指令，不在权限不足时转为主动推送。
- 每次一张 1:1、1K 图片；只接受 PNG/JPEG/WebP 内联数据，图片约1.2MB以内、完整 API 响应2MB以内。复杂或较慢的模型可能超时；先尝试速度较快的模型。长任务队列、编辑参考图、多轮改图暂未实现。
- 搜索输出保留 Google 答案、来源及搜索建议链接；QQ 通过 Markdown 显示，不执行上游 HTML。Agent 工具返回相同数据并提示完整显示。Google 搜索建议的 HTML 小组件被转换为文字链接，尚未验证其满足全部官方显示要求；启用到正式群前核对当前 Google 展示要求及 QQ 实际显示效果，尤其避免 Agent 改写时丢失来源。
- 新插件仅申请 `net`、`db`；没有新增 Durable Object、R2 或 cron。额度只写现有插件隔离数据库，存储的是哈希计数和短期幂等键，不记录搜索正文或生成图片。日志不包含密钥、提示词或供应商原始错误。应用每日额度不能替代 Google 项目的账单及配额设置。
- 未启用/群范围提示：核对插件开关和 group_openid。`upgrade_llm`：LLM 仍是旧版。`unknown_model`：别名映射不存在。`unsupported`：供应商不是 Google 官方地址。`bad_response`：缺少搜索来源、模型未返回图片或图片过大。`timeout`：18秒内未完成，不自动重试。`quota_or_busy`：当日额度或同类请求并发限制。

## 回退

先关闭 Google 插件和 Agent 中两个工具，再将 LLM 来源恢复到安装前保存的 0.2.4 来源。不要删除原有 LLM 配置。Google 能力是新增可选服务方法，原有聊天合同版本仍为1；Agent及主动聊天配置无需回退。

## 开发验证与来源

本地完整回归：159个文件、2628项测试通过，包括原 LLM 配置页面、聊天和新功能测试；新增能力覆盖配额并发、跨日、重复调用、取消、错误脱敏、图片限制和真实搜索元数据。LLM源码、LLM页面、Google插件类型检查通过。三个插件联合投影和 Wrangler 离线 dry-run 通过；压缩包约277.48KiB，只有现有 Agent Durable Object。没有调用 Google 或部署生产。

LLM 上游0.2.4：`clown145/qflarebot-plugin-llm`，提交 `8b9311e19285baf58fead64dd932e7d527e52e8b`，保留MIT许可。Google适配使用官方 Interactions API，固定官方域名及 API 修订 `2026-05-20`。

官方资料：[Google Search grounding](https://aistudio.google.com/docs/google-search)、[Gemini 生图](https://aistudio.google.com/docs/image-generation)、[搜索相关使用及展示条款](https://aistudio.google.com/docs/terms#grounding-with-google-search)。
