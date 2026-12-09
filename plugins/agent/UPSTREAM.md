Source: https://github.com/clown145/qflarebot-plugin-agent
Commit: a4edfd7029731a2903cbda999cea770f64145ec6 (v0.2.5)
License: MIT, retained in LICENSE.

Local changes: src/proactive/*, src/config/index.ts, src/index.ts, src/do/agent-object.ts, src/types.ts, src/agent/queue.test.ts and workspace manifest test paths.
Local version proactive.2 adds opt-in bounded same-sender followup windows and safe decision logs.
Package paths adjusted for workspace. No LLM code or credentials vendored.

Local version proactive.3 adds a bounded ingress snapshot of same-whitelisted-group chatter to normal wake/ask context, retaining bot filters, session isolation, persona, history and tool actor permissions.

Local version proactive.4 permits configurable 0-20% sampling, adds an optional fast model alias for implicit chatter, and permits more natural participation while retaining all admission and quota guards.
