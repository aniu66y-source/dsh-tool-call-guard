# Tool Call Guard（DSH Host 插件）

面向 DeepSeek Harness（DSH）`0.3.0-rc.2` 的纯 Host 插件第一版。它在流式模型响应提交为正式 assistant 消息之前，拦截 `tool-call` 块的 `id` 或 `name` 为空/纯空白的批次；被拦截的批次不会执行工具，畸形内容只保留在可诊断的 `assistant/attempt` 中。随后按 `session + agent + turn + step` 隔离，使用 `500 ms`、`1500 ms` 两档等待做有限恢复；失败时以明确的错误结束当前回合，不注入提示词、不伪造工具结果、不修改会话历史中的存量数据。

## 边界与非目标

- **只占两个 Host 扩展点**：`llm/stream` 负责流式检查与阻断，`agent/request-error` 负责识别 `EMPTY_TOOL_CALL` 并执行有限重试。
- **只处理 Agent loop 请求**：使用 DSH 原生导出的 `isAgentLoopRequest(options)` 判断；直接调用 `ctx.llm.stream()` 的手工请求不被拦截。
- **不改变合法调用语义**：合法无参调用 `{}`、未知工具名、工具参数 JSON 校验失败等都由原生管线继续处理。本插件只检查 `tool-call` 的 `id` 与 `name`。
- **不实现 UI、存储迁移、模型切换、提示词注入、工具结果伪造或历史存量修复**。
- **不是安全沙箱**：它防护的是“畸形的空工具标识导致回合悬挂”这一类协议问题，不提供工具权限或参数安全审查。

## 工作方式

### 1. 流式透传、最终聚合与阻断

在 `llm/stream` 上，插件只为原生 Agent loop 请求包装异步迭代器：

1. `text-delta`、`reasoning-delta`、`tool-call-delta`、`block-start`、`block-end`、`usage` 等非终止块到达即 `yield`，不等待模型结束，不攒整段文本。
2. 终止 `finish` 块先扣住，同时把块送入运行中 DSH 实际导出的 `BlockAssembler`；检查的是 `block-end` 具有权威性的最终聚合块，而不是可能缺失的增量字段。
3. 流自然结束但没有 `finish` 时，按原生缺省 `stop` 语义执行同一套最终校验；校验通过时不补发 `finish`，违规时发出合成错误。
4. `max-tokens` 交给原生 `BlockAssembler` 语义：被截断的 `tool-call` 不会被当成本批畸形调用，原 `finish` 原样放行，回合以 `max-tokens` 结束，不会执行不完整工具。
5. 适配器已给出的 `finish { kind: 'error' | 'aborted' }` 原样透传，由原有错误/取消与重试机制处理，不覆盖成 `EMPTY_TOOL_CALL`。
6. 对最终提交批次中**任一** `tool-call`，只要 `id` 或 `name` 缺失、非字符串、空字符串或 `trim()` 后为空，即整批拒绝：合法兄弟块也不会提交或执行。
7. 拒绝时扣住的成功 `finish` 不放行，改为合成：

   ```js
   {
     type: 'finish',
     reason: {
       kind: 'error',
       failure: { code: 'EMPTY_TOOL_CALL', message: '…' }
     }
   }
   ```

   第一次错误只走合成错误，不在流层直接抛出。

### 2. 有限重试与四维隔离

`agent/request-error` 监听器使用 `{ prepend: true }` 挂在最外层，只认领 `failure.code === 'EMPTY_TOOL_CALL'`；其他错误码直接 `next()` 交还给原生策略。认领后不调用 `next()`，因此不计数、也不受内置 `llm-retry` 的 `normal` / `always` 策略支配。

- 计数键由实际 `sessionId`、`agent` 对象身份（`WeakMap` 分配）、`turn`、`step` 组成；主/子 Agent 不串扰。
- 默认最多重试 2 次，依次等待 `500 ms`、`1500 ms`；配置可缩短或降低，但硬上限仍是 2。
- 重试只让 Agent loop 重跑同一 step，不写入模型可见消息，不改写请求语义。
- 等待使用可中止计时器；轮次取消、插件卸载或状态被清理会立即唤醒等待并返回 `undefined`，不留下有效重试。
- 成功、`turn/start`/`turn/end`、`step/start`/`step/end`、`agent/error`、`agent/disposed`、插件卸载都会清理状态；成功前的其他错误不清零本计数，避免用其他错误重置专属预算。
- 日志前缀 `tool-call-guard:`，只记录 session/turn/step、重试序号与畸形字段摘要，不记录提示词、工具参数或工具结果。

### 3. 耗尽路径与内置 `always` 模式

当插件已经排满 2 次重试，下一次请求仍产出畸形批次时：

1. 流层先清理该四维计数，再抛出 `LlmError.fromFailure(...)`，错误码仍为 `EMPTY_TOOL_CALL`，消息说明已拦截畸形工具调用且自动重试 2 次未恢复。
2. 该异常发生在读取流期间，**不经过 `agent/request-error`**，所以内置 `llm-retry` 的 `always` 模式也没有机会再次调度，硬上限生效。
3. 按已核对的 DSH 0.3.0-rc.2 `dsh-agent-loop` 源码，流抛错会落 `assistant/attempt`，不会写入正式 `assistant/message` 或执行工具；外层将该错误记为回合失败（`turn/end` error）并回到可继续交互的状态。

## 配置

`package.json` 的 `Config` 由 `@deepseek-ai/schemastery` 定义，`src/policy.js` 还会在安装时做防御性校验。

| 字段 | 默认值 | 约束 | 说明 |
| --- | --- | --- | --- |
| `maxRetries` | `2` | 整数 `0..2` | 每个 `session + agent + turn + step` 最多自动重试次数；不能超过硬上限 2 |
| `retryDelaysMs` | `[500, 1500]` | 长度 `1..2` 的正整数数组，且长度不少于 `maxRetries` | 按次使用的重试等待毫秒数 |

默认配置就是方案第一版行为。若需在 profile patch 中覆盖已插入行 `tool-call-guard`，需重述配置字段：

```yaml
- id: tool-call-guard
  config:
    maxRetries: 2
    retryDelaysMs: [500, 1500]
```

`maxRetries: 0` 时不自动重试，首次畸形仍以合成 `EMPTY_TOOL_CALL` 错误结束；流层仍不在首次直接抛错。

## 安装与使用

本仓库是可直接作为本地 bundle 使用的包，`cordis.patch.yml` 插入一个纯 Host 行 `tool-call-guard`。

1. 在 DSH 的 Plugins / 插件管理界面通过 **Add plugin** 选择本目录（本地目录安装由 DSH 链接 checkout）。
2. 或在允许修改 profile 的会话中，由具备权限的调用方对插件包绝对路径执行 `plugin_manager install_bundle`。
3. 在**新会话**中验证拦截、恢复与耗尽提示；已有运行中进程是否需要重启取决于该 profile 的 HMR 设置。

插件包声明的外部运行时导入只有 DSH 安装自带的 `@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`；未额外安装 npm 依赖，不修改 DSH 本体。

发布到 npm 后，也可通过 npm 包名 `@aniu66y/dsh-tool-call-guard` 安装（等价于上面的本地目录安装）。

## 兼容性依据

在已安装的 DSH `0.3.0-rc.2` 上实际核对：

- `@deepseek-ai/dsh-llm` 导出 `BlockAssembler`、`isAgentLoopRequest`、`markAgentLoopRequest`、`LlmError`；其中 `BlockAssembler.blocks()` 在 `max-tokens` 时过滤 `tool-call`，`block-end` 先关闭者生效。
- `dsh-agent-loop` 的 `step()` 消费 `llm.stream()`，遇到 `finish.kind === 'error' | 'aborted'` 时派发 `agent/request-error`，返回 `{ kind: 'retry' }` 时在同一 step 内重跑；流读取期间抛出的错误直接走失败结算。
- Cordis `ctx.on(..., { prepend: true })` 将监听器放到该事件瀑布链最外层；`waterfall` 中不调用 `next()` 即短路后续监听器。内置 `dsh-llm-retry` 用默认追加方式注册，`always` 模式也会先委派下游再决定重试。
- `package.json` 的 `engines.dsh` 为 `^0.3.0-rc.2`，与运行版本一致。

## 测试与验收对照

需要 Node.js；DSH 集成测试还需当前 profile 环境中的 `DSH_INSTALL_DIR` / `DSH_NODE_EXECUTABLE`（脚本默认定位本机 Desktop 安装，可用环境变量覆盖）。GitHub CI 只运行 `npm test` 单元测试（无 DSH 运行时，环境差异见「npm 发布」一节）。

```powershell
npm test          # 纯策略单元测试，不依赖 DSH 运行时
npm run test:dsh  # 集成测试：通过测试专用解析钩子加载已安装 DSH 的真实 Cordis / dsh-llm
npm run test:all  # 依次运行以上两组
```

集成测试不安装插件进 profile，不改运行中会话；它用真实 Cordis `Context` 挂载本插件包（含 `Config` 校验），并使用真实的 `BlockAssembler`、`isAgentLoopRequest`、`markAgentLoopRequest`、`LlmError`，在一个与 `dsh-agent-loop` 关键分支一致的测试驱动中执行：流 → 合成/原始 finish → `agent/request-error` → 重试或终态错误；另用无上限 `always` 型下游监听器验证注册顺序和短路。

| 编号 | 验收点 | 自动化覆盖 |
| --- | --- | --- |
| A1 | 正常纯文本，增量实时透传 | 单元策略；集成门控流验证首个 delta 在 finish 前到达 |
| A2 | 正常并行多工具 | 集成：三条并行合法调用全部提交 |
| A3 | 文本/工具混合流，finish 扣检后放行 | 集成：透传与 finish 顺序一致、合法工具流完整；非 finish 块即到即传 |
| A4 | 单工具 id/name 为空 | 集成：空 id、空 name 分别触发 3 次尝试、无正式消息、友好终态错误 |
| A5 | 混合批次含畸形块 | 集成：合法首尾块与畸形中间块整批不提交 |
| A6 | 纯空白 id/name | 单元策略；集成：`\t`/`\n`/空格组合 |
| A7 | 合法无参 `{}` | 集成：空参数合法调用原样提交 |
| A8 | 未知工具名 / 参数 JSON 错误 | 集成：未知名称与坏 JSON 参数由原生语义保留，不由插件改写 |
| A9 | 第 1 / 第 2 次重试后恢复 | 集成：两次恢复用例；另用默认配置实测总等待约 500+1500 ms |
| A10 | 重试耗尽 | 集成：第 3 次流层抛 `LlmError`、`EMPTY_TOOL_CALL`、友好中文提示、0 条正式消息、2 条合成失败诊断 |
| A11 | 重试等待中取消 | 集成：200 ms 等待中取消立即唤醒、状态清理、下一轮重新获得完整 2 次预算 |
| A12 | 主/子 Agent 并发隔离 | 集成：主 Agent 耗尽与子 Agent 首次重试恢复并发互不影响；另测同一 sessionId 下不同 agent/turn/step 键隔离 |
| A13 | `always` 模式连续畸形 | 集成：`always` 型下游监听器在插件前/后挂载两种顺序均不被调用，3 次后流层抛错；非 `EMPTY_TOOL_CALL` 错误仍委派 |
| A14 | 耗尽后继续及状态清理 | 集成：成功、`turn/end` 后再次畸形重新获得完整 2 次重试；卸载后监听器移除 |
| A15 | `max-tokens` 截断丢失工具块 | 集成：不完整工具块 + `max-tokens` 原样透传，不替换为 `EMPTY_TOOL_CALL` |
| A16 | 流结束未收到 finish | 集成：合法开放工具块保持无 finish 透传；畸形无 finish 补合成错误 |

额外覆盖：仅 Agent loop 请求被拦截（手工 `ctx.llm.stream` 透传）、配置边界与不可变、插件卸载中止尚未完成的等待并移除两个钩子、状态机不修改块内容、异常/边界配置拒绝。

### 未在本次自动化中验证的事项

- 未在运行中的 Desktop Profile 执行真实安装与重启/HMR 同步，也未在真实 Web UI 中点击 Add plugin；因此插件在 Plugin Manager 的图标/元数据渲染、真实会话中的用户可见错误样式与进程重启均未由本交付实测。
- 未连接真实模型或真实 `dsh-agent-loop` 实例做端到端多轮会话；集成测试使用真实 DSH 值类型/Cordis 事件/块聚合与忠实镜像关键分支的驱动。`turn/end → idle` 与正式消息不提交的结论来自对已安装 0.3.0-rc.2 源码的核对及该驱动验证。
- 不处理历史会话里已经存在的畸形记录。
- 未验证与其他第三方 `llm/stream`、`agent/request-error` 监听器的全部组合；若有其他监听器也以 `prepend` 在插件之后挂载，其行为由该监听器自身负责。

## 仓库结构

- `index.js`：DSH Host 插件入口、`Config` schema、`apply`。
- `src/policy.js`：无 DSH 运行时依赖的策略、错误构造、配置校验。
- `src/engine.js`：流包装、四维重试状态机、取消/清理/日志。
- `cordis.patch.yml`：插入 `tool-call-guard` Host 行。
- `locale/en.json`、`locale/zh.json`、`icon.svg`：插件管理展示元数据与原创图标。
- `test/policy.test.mjs`、`test/integration.test.mjs`、`scripts/run-dsh-tests.mjs`、`test/dsh-resolve-hook.mjs`：单元与运行时集成测试。
- `.github/workflows/ci.yml`、`.github/workflows/publish.yml`：日常安全 CI（测试 + 打包内容检查）与标签触发的 OIDC trusted publishing。
- 许可证：MIT。
