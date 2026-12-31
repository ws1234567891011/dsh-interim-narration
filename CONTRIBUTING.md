# 贡献指南 / Contributing

感谢你愿意改进 `dsh-interim-narration`。插件包含提示词、工具进度和应用内配置页，没有额外的第三方运行时依赖，也没有构建步骤。

## 开发环境

- Node.js ≥ 20（仅用于跑测试；插件本身由 DSH 宿主加载）
- 打包测试使用系统 `tar`（GNU tar 或 Windows 自带的 bsdtar）。
- 常规测试不需要 DSH。端到端测试需要能启动 headless 的 DSH，版本范围见 `package.json` 的 `engines.dsh`。

```bash
git clone https://github.com/ws1234567891011/dsh-interim-narration.git
cd dsh-interim-narration
npm ci
node test/entry-smoke.mjs  # 入口 lib/index.js + Config schema
node test/smoke.mjs        # 宿主逻辑及事件回归
node test/client-smoke.mjs # 客户端 bundle：注册与渲染断言
node test/pack-smoke.mjs   # 真打包，在临时目录按包名加载宿主和客户端
npm run test:release       # 在临时目录里验证发布检查和说明生成，不会发布
# 或
npm test
```

新增或删除随包文件时，同步更新 `test/pack-smoke.mjs` 的文件清单。要验证已有的本项目安装包，运行 `node test/pack-smoke.mjs <包路径.tgz>`，不会再次打包。验证会逐文件比对当前源码，再在隔离目录检查导出与入口。不需要安装到 DSH，也不会发布。

宿主测试还会按全部 720 种顺序回放同一批 6 个工具的结果。共检查 1,957 个返回前缀，包括还没收到任何结果的起点。每一步都从测试样本独立计算未返回数量，并核对断点恢复、重复回报、报错、取消和结束清空。断言里的 `cda` 表示前三个结果依次来自调用 `c`、`d`、`a`。

## 本地回环测试

`npm run test:e2e`、`npm run test:e2e:subagent` 和 `npm run test:e2e:prefix` 通过真实 DSH 启动器访问本机模拟端点。可用 `DSH_CLI` 指定启动器；设置 `DSH_E2E_REQUIRED=1` 可避免因找不到 DSH 而跳过。三项均使用临时配置和模拟密钥，不需要真实模型额度。

子代理测试先检查父子会话是否互相影响。`default-quiet-child` 不写 `subagents`，父会话有说明、子会话静默，只有子会话会被提醒。`inherit-speaking-child` 把两者对调。`skip-quiet-child` 则验证跳过子代理时，子会话连基础提示也不会收到。三组都让子代理真的调用一次 `list_agents`，在模拟端点核对首次请求和工具返回后的下一次请求。

`mixed-quiet` 和 `mixed-narrated` 把 `subagent` 和 `list_agents` 放在同一批。后者带开场说明并启用 `longWaitProgress`。探针按结果的调用 ID 核对进度：`pendingCounts` 与 `categories` 顺序一致，从 `[1, 1]` 变成 `[0, 1]` 或 `[1, 0]`，最后是 `[0, 0]`；最终回答会清空进度。调用 ID 不出现在客户端视图中。`short-quiet` 则把两个工具放在相邻批次，检查上批摘要不夹带当前批的待返回计数。30 秒的显示边界由客户端测试用可控时钟验证。

`waiting-only` 和 `update-after-wait` 区分只说「稍等」和等待语后跟具体说明的批次。`formatted-wait` 和 `literal-status` 区分强调的等待语与代码中的返回值。更新短句识别规则时，在 `test/wait-notes.mjs` 同时添加等待语和容易混淆的实质回复。软换行可以拆开短语，空行、列表项、引用和工具调用不能拼接。宿主投影、独立评测和新旧两种客户端流都用这些例子；客户端还逐字检查拆块位置，确保进度行不闪退。投影计算规则改变时要递增 `stateVersion`，避免沿用旧判定。

前缀测试覆盖 `openai-completions`、`openai-responses` 和 `anthropic-messages`。每种接口分别开关加压，跑四种场景，共 24 组。每批调用一次 `list_agents`。

- 短任务分支共用相同的开头：首批有正文、第二批静默。`finish-at-limit` 直接回答，`cross-limit` 在第三批前给出新进展，随后回答。两组分别有 3、4 次主请求，都应从初始提示词收到下一批的规则，不能因刚好达到上限而追加提醒。
- 正文应在工具**调用**之前，不能只看它是否早于工具**结果**。Responses 检查 `output_text` 和 `function_call` 的顺序；恢复场景第 5 批带 `phase: commentary`，第 9 批省略 `phase`、分两次发送正文。Messages 按内容块检查。Completions 第 5 批在同一帧传正文和调用，不能从回放对象的字段顺序推断实时顺序。
- `test/stream-probe.mjs` 只装进临时测试环境。它对照主会话的实时流、提交的消息和结束帧序号，只写标记：`T` 是非空白正文，`E` 表示直到块结束才收到正文，`C` 是工具调用的开始。`TC/TC` 表示实时、提交时都先有文字；`TC/C` 表示实时有文字，提交时却没有；`CT/CT` 表示文字晚于调用。等待语也属于文字，是否算有效进展另测。`reasoning-only` 和 `reasoning-and-text` 用合成标记验证思考不计作正文。回环不能证明真实模型的遵循率或浏览器绘制时机。
- 两种长任务各跑 13 批再回答。关闭加压：14 次请求都没有新提醒。开启加压：持续静默、恢复后再次静默都在第 1、4 批后追加提醒。只有 Messages 模拟接口声明 `supportsMidConvoSystemMessages: true`，且只在恢复场景的第 8 批后多一次。第 6–8 批只有中英文等待语，不能算有效进展，第 9 批恢复后不再追加。
- 比较指令、工具定义和每条已发送消息的摘要。Messages 仅允许上次尾消息最后一个块移除 `ephemeral` 缓存标记；不能忽略工具结果里的同名字段。原生追加的提醒必须来自 `system` 角色，不从工具参数或结果提取正文。日志不输出请求原文。测试验证的是请求序列，不是服务端命中率。

设置页预览假设每批一次调用。用 `buildReminderText` 或 `buildPreview` 模拟连续静默的并行批次时，除 `silentSteps` 和累计 `toolCalls` 外，还可传 `callsBeforeLastThree`，表示最后三批之前的累计调用数；省略时按最后三批各一次计算。运行时直接按事件计数，无需推算。

## 可选：比较真实模型的叙述效果

这项实验**会消耗模型额度**，不在 `npm test`、CI 或插件运行时执行。准备一份可信的、只配置模型路由的 DSH overlay，通过 `apiKeyEnv` 引用本机环境变量，不要把密钥、桌面 profile 或私人对话提交到仓库。建议使用已验证的 DSH 0.4.0-rc.2 headless 启动器（可用 `DSH_CLI` 指定可执行文件）。

```bash
npm run eval:ab -- --live /path/to/model-only.yml all
```

`paired`（默认）跑关闭与完整两组，`compact` 只跑精简，`all` 轮换三组顺序。每组 4 个独立会话：直接计算、单次查询、核对付款和库存追溯。每题限时 90 秒，超过 6 步中止。临时 profile 只开放查询虚构记录的工具；评测输出只含计数，不含对话或工具内容。DSH 会在临时目录写会话，脚本退出时清理。

每次主会话请求都会在 `llm/stream` 入口检查两段具名提示，按之前成功提交的批次独立推算该有哪一级提醒。关闭组不能出现本插件指令。缺少可核验的来源、完整预设排除了插件、模型设置或工具声明不同、提醒错误、请求与提交对不上时，脚本不生成整组比较结果。核验发生在接口转换前，不能证明上游完整转发或页面已显示文字。每题每组只跑一次，不能从这几个样本推断某一模型的普遍表现，也不能把差异归因于某一句提示词。

- `requests` 包含重试，`retries` 统计未提交为回复的尝试。`escalatedRequests` 是带加强提醒的请求次数，`escalatedCommits` 只统计这类请求中已提交的助手消息，两者都不是新增提醒的次数。
- `afterReminder`：带加强提醒的已提交工具批次中，工具前有有效正文的批次数 / 这类批次总数。重试失败、单独的最终回答不计。`[0, 0]` 表示没有可观察的机会，不代表提醒失效。
- `liveTextBeforeTools`、`savedTextBeforeTools` 分别统计宿主实时流和已保存消息中，首个工具前有非空白正文的批次占比。这里包含「稍等」等应答，不能当作有效进度，也不证明浏览器已经绘制。`closeOnlyBefore` 表示调用前的文字只在内容块关闭时出现，没有非空文字增量。
- `lostBefore` 表示实时有前置正文，保存后工具前却没有；`gainedBefore` 则相反。这只比较位置与有无，不比较原文。探针不保存文字，失败尝试不计分；帧缺失、顺序异常或成功回复缺少结束标记时拒绝该样本。
- `openings`：3 个预设工具任务中，首批工具前有非空、非常见应答正文的任务数。`consecutiveSilence`：2 个预设长任务中，至少连续两个工具批次没有这类正文的任务数。先查 `callMismatches`、`batchMismatches` 和 `insufficientBatches`。查询依赖上一条记录的编号；即使总调用次数正确，把几次查询合并到一批也会减少汇报机会。
- `beforeTools`：首个调用前有有效正文的批次数 / 实际批次数；`betweenBatches` 在分子和分母里都扣除每个会话的首批。没有适用批次时为 `[0, 0]`，不代表成功或失败。
- `silentBatches` 分成互斥的三类：`noPublicText`（无非空正文）、`fillerOnly`（只有应答、等待语或符号）、`lateOnly`（第一次调用后才有有效文字）。同一批有多次调用时，不能把跨调用的文字拼成开场。
- `repeats`：同题内忽略标点、空白、大小写后重复的进度段数 / 全部有效进度段数。分母为零时不可计算。它不评判语义和有用程度。单独的最终答案不算进度。
- `answerMatches` 严格匹配指定格式的最终值，和调用数单独统计。`totalTokens` 只汇总宿主报出的步骤总量，缺失记 `null`，不重复累加缓存读取量。总量差异不是账单差额。

## 目录结构

```
lib/core.js   纯逻辑 + 挂载（只 import Node 内置模块，可独立测试）
lib/progress.js  会话投影和正文判定；不要把工具参数、结果或消息原文传给进度条
lib/index.js  schemastery Config（volatile 可编辑字段）与公共导出
lib/client.js 手写 Web bundle（window.__ModuleLoader__.load）注册配置页和临时进度条
test/         host / client 测试，以及 mock LLM 端到端脚本
```

修改行为时请同步：

1. `lib/core.js` 的提示词契约（中文 `zhText` 与英文 `enText` 要保持语义一致）；
2. `test/smoke.mjs` 增加或更新断言；
3. `README.md` 的「配置」表与 `CHANGELOG.md`。

## 提交约定

- 一个提交只做一件事；消息用祈使句（`add …`、`fix …`、`docs …`），必要时用中文也可；
- 不引入构建步骤或第三方运行时依赖（`@deepseek-ai/schemastery` 是宿主提供的 optional peer）；
- 不悄悄改动用户的显示设置（如 `ui-chat.transcriptView`），只通过文档建议。

## Pull Request

- 先开 issue 描述动机（除非是明显的 typo/文档修正）；
- CI 在 Linux 的 Node 20/22/24 和 Windows 的 Node 22 上验证发布声明并运行 `npm test` 覆盖的测试，另用 Node 24.22.3 分别启动 DSH 0.3.0-rc.4、0.4.0-rc.1 和 0.4.0-rc.2，核对实际版本后运行三套端到端测试。全部通过后再请求 review；
- 请在 PR 描述里附上验证方式（本地测试输出、或在 DSH 里观察到的效果）。
