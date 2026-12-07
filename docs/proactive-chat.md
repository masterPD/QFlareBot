# Agent 主动聊天：变更、部署与回退

改动通过 masterPD/QFlareBot 的独立审查分支交付，不直接修改生产 main。部署前请先完成审查和单群验收。

## 源码核对与实现选择

- QFlareBot：`934fc4e7b87d230bec8dbb8a1eb39cd430aef539`，核心/SDK 0.8.4，SDK 契约 6。
- Agent：`clown145/qflarebot-plugin-agent@a4edfd7029731a2903cbda999cea770f64145ec6`，0.2.5。源码和许可证收录于 `plugins/agent`，本地版本为 `0.2.5-proactive.1`。
- LLM：`clown145/qflarebot-plugin-llm@8b9311e19285baf58fead64dd932e7d527e52e8b`，0.2.4，未修改。继续使用现有模型别名，不预设或更换 Gemini 型号。

AgentService 只暴露提示词/旧工具注册，不能让独立插件调用聊天、读取人格或共享历史。因此选择复用 Agent 内部机制，避免跨插件私读数据库。保留插件名 `agent`、DO 类 `Agent`、导出名 `P_agent_Agent` 和 `group:<group_openid>` 会话键；升级不迁移、不清空现有人格和会话。`isolate_sessions=true` 时主动功能拒绝启用，以免误把个人会话合并。

新增实现集中在 `src/proactive/`；入口增加普通消息观察及权限事件处理，Agent DO 增加原子状态方法与清理 alarm，配置增加 `proactive` 对象。原 @、猫猫前缀、私聊、工具和队列代码继续保留。主动路径不执行工具、技能、图片下载或任务恢复，不新增公开 HTTP 路由和权限。普通唤醒仍使用原 Agent 流程。

## 行为和限额

| 项目 | 默认值/行为 |
| --- | --- |
| 功能开关 | 关闭；白名单为空时不收集、不调用模型 |
| 抽样 | 每条合格普通群消息 5%，每个消息 ID 只抽样一次 |
| 模型决定 | 一次模型服务调用内判断并生成短句；可返回沉默 |
| 冷却 | 发言完成后至少 60 秒；判断尝试之间也至少 60 秒 |
| 上下文 | 群共享历史与普通消息环合并去重，合计最近 30 条；每条至多 500 字符 |
| 发言上限 | 每群每天至多 100 次发送预占；失败/未知结果也计入，不退款、不重放 |
| 判断上限 | 每群每天 200 次；全机器人合计每天 200 次，可配置 |
| 日期 | Asia/Shanghai，可配置；不建议当天中途改时区 |
| 模型预算 | 6 秒，512 输出 token；无调用方重试、无模型循环 |
| 输出 | 严格 JSON 决策，最多 300 字符纯文本；拒绝工具调用、链接和 @ 标签 |

LLM 0.2.4 自身可能按其全局设置重试，源码硬上限为 2 次重试，即每天 200 次服务调用最坏约 600 次上游 HTTP 尝试。若要进一步限制费用，在 LLM 设置中将 `max_retries` 设为 0；这会同时影响原有被唤醒对话，本补丁不会替你修改它。

协调器复用 Agent DO，持久事务同时预占群额度、全局调用额度和租约，跨请求/重启生效。发送前再次核验租约。正常结束后按结束时间计算冷却；中断时保守预留 SDK 最长 20 秒发送预算加冷却。迟到结果、跨午夜结果及已撤销的租约不能发送。普通消息不进入待执行队列，cron 不补发主动聊天。

仅处理有合法原始时间戳、消息 ID、可回复状态的两分钟内消息。去重记录保留五分钟、每群最多 2048 个有效 ID；爆量时拒绝新事件，不淘汰仍有效的去重记录。忽略自身、平台标注的机器人和配置中的机器人用户 ID，也抑制最近自身输出的原文回流。QQ 未标注的其他机器人无法仅凭正文可靠识别，需将其 member_openid 加入 `botUsers`。

普通消息环只存最多 30 条截断文本，一小时后不再用于模型；alarm 在闲置时清除原文，物理清理通常在两小时内。成功发言进入原有共享历史，保留规则沿用 Agent；未成功发言不写共享历史。群白名单之外的消息不进入此环。上线前在白名单群告知群友：部分近期聊天会发送给现有模型供应商。

## QQ 权限边界

腾讯官方文档写明：独立主动推送能力自 2025-04-21 起不再提供；群被动回复有五分钟、每条最多五次的限制。本模块的“主动聊天”指机器人自主决定是否参与，发送仍携带当前群消息的 `msg_id`，使用 `session.reply` 及框架统一分配的 `msg_seq`，不调用 `session.send`，不会在失败后改为独立主动推送。

收到普通 webhook 不等于该普通消息一定具备回复权限，这一点必须在用户账号上验收。如果 QQ 拒绝普通消息 ID，模块会静默停止本次发言并对该群退避一小时，不循环尝试、不会建议重新部署或扩大账号权限。`GROUP_MSG_REJECT` 会阻止后续判断并使在途租约失效；`GROUP_MSG_RECEIVE` 可解除权限阻止，但不重置额度或冷却。

官方依据：[腾讯发送消息文档](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/send.md)。文档同时残留旧主动额度描述，本实现遵循顶部停止主动推送公告，不依赖旧额度。

## Cloudflare Free 与凭证

复用既有 KV、D1、SQLite Durable Object，不创建 Worker、数据库、队列或新 DO 类绑定。新热路径不往 KV/D1 写每条群消息；去重与消息环放在协调器 DO，只有取得模型判断机会时读取人格与现有 LLM 服务配置。无需为主动聊天开启 Agent 工具、HTTP 工具或新增云权限。

Workers Free 当前文档限制包括：10ms CPU/请求、100000 请求/天、50 子请求/次和 128MB 内存；webhook 已在框架的 `waitUntil` 后台窗口中运行，响应后最多约 30 秒。网络等待不等于 CPU 时间。代码限制消息长度、30 条上下文、群数量（最多 20）、调用频率和模型时间，避免工具循环、媒体下载和补偿队列；不能用本机单测证明线上 CPU 必然低于 10ms。先用一个群灰度，观察 CPU、1102、DO/数据库配额及模型消耗。被平台终止可能损失一次已预占额度，采用少发的保守行为。

官方依据：[Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)。这些额度与账号内其他应用共享；现有框架处理的全部 webhook 仍计入账号请求数。

不新增 Gemini key、QQ secret 或 Cloudflare token 配置；不读取裸 env。新代码不记录原始模型异常、上下文、群 ID 或提示词。管理面板管理员权限和既有部署令牌足够，不要求全账户令牌；不要把生产 `.dev.vars`、面板导出中的凭证或 token 放进 Git/PR。

## 应用补丁与部署

1. 在 fork 的干净工作副本创建审查分支：

   ```sh
   git switch -c feature/agent-proactive-chat
   git apply --check /path/to/qflarebot-proactive.patch
   git apply /path/to/qflarebot-proactive.patch
   ```

   补丁基于上述 QFlareBot 提交。若 main 已变更，先在该固定提交验证，再解决差异；不要强制覆盖生产配置。

2. 使用 Node 22.22.2+ 或受支持的 Node 24、pnpm 10.34.5：

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm --filter qflarebot-plugin-agent typecheck
   pnpm test
   ```

   `plugins/agent/manifest.json` 已随源码同步。以后改配置/事件时要重新构建，并复制 `dist/manifest.json` 到插件根目录后提交。`UPSTREAM.md` 记录来源，升级上游时先比较主动聊天差异，避免直接覆盖。

3. 审查后把分支提交到 fork，并取得完整 commit SHA。安装源为：

   ```text
   git:masterPD/QFlareBot@<完整提交SHA>#plugins/agent
   ```

   这是框架已经支持的 Git 子目录插件格式；不要只粘贴仓库根地址，否则根目录不是 Agent 插件。管理员可以通过现有面板安装/升级入口预检，或使用已登录的管理接口 `POST /admin/manifest/plugins`：先提交 `{"source":"上述源","dryRun":true}`，检查返回的 Agent 名称、权限、依赖、版本和 DO；确认后去掉 `dryRun` 提交。该操作会触发现有构建流程。不要卸载 Agent，不要使用 purge，不要另装第二个 Agent。核心、LLM 和其他插件清单仍由现有构建流程保留。

   按固定 SHA 安装独立于生产 main；以后不要点击未经审查的“更新到最新”，应继续固定到审查通过的提交。安装时使用审查分支中实际提交的完整 SHA，不要填写占位符。

4. 确认线上 Agent 显示 `0.2.5-proactive.1`。先保持功能关闭，验证 @、`猫猫你好`、现有人格和共享会话正常。

5. 在“插件 → Agent → 插件配置”新增的主动聊天对象中，只填入允许的真实 `group_openid`（不是 QQ 群号码），再开启 `enabled`。其余原有模型/人格/唤醒字段保持现值。建议初始配置：

   ```json
   {
     "enabled": true,
     "groups": ["替换为测试群的group_openid"],
     "botUsers": [],
     "probability": 0.05,
     "cooldownSeconds": 60,
     "contextLimit": 30,
     "dailyLimit": 100,
     "dailyCalls": 200,
     "globalDailyCalls": 200,
     "timezone": "Asia/Shanghai"
   }
   ```

   该对象只对应 `proactive` 字段，不能拿它覆盖整个 Agent 配置。配置有误、空白名单或用户会话隔离开启时主动路径不工作。独立 Agent 页面暂不管理这些新字段，请在插件配置表单中操作。

## 验收与回退

- 在一个白名单群正常聊天。5% 是取得判断机会的概率，模型还可沉默，因此几十条没有回复并不能证明故障；不要为测试去掉去重或把概率调到 100%。专项测试已用可控抽样验证触发。
- 日志只显示成功、静默跳过或发送失败的状态；出现 QQ 业务错误码时核对平台赋予普通消息的实际回复能力，不做主动发送回退。
- 群外不应新增模型调用；@/猫猫唤醒继续可用。检查新旧上下文是否连续，其他机器人是否已排除，CPU/调用量是否符合预期。
- 快速停止：把 `proactive.enabled` 改成 false，等待已开始的一次请求结束（通常几十秒以内）。配置快照不会取消已经发送或在途的网络请求。
- 代码回退：通过同一安装/升级入口重新固定到原 Agent 源 `git:clown145/qflarebot-plugin-agent@a4edfd7029731a2903cbda999cea770f64145ec6`。插件名与 DO 类不变，保留原数据，不删 DO、不 purge。协调器计数留在独立实例中，不影响旧版群共享历史。

尚未执行：生产 QQ 普通消息被动回复验收、真实 Gemini 调用、真实 Workers CPU/配额测量。无需重新部署基础设施；上线仅需现有插件构建与发布流程。
