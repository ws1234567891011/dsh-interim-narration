# dsh-interim-narration

[![CI](https://github.com/ws1234567891011/dsh-interim-narration/actions/workflows/ci.yml/badge.svg)](https://github.com/ws1234567891011/dsh-interim-narration/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![npm](https://img.shields.io/npm/v/dsh-interim-narration.svg)](https://www.npmjs.com/package/dsh-interim-narration)

**简体中文** | [English](README.en.md)

装了这个插件，DeepSeek Harness 里的 agent 干活时会先说话：开头用一两句交代自己怎么理解你的消息、准备怎么做，之后每干完一批活再写一两句汇报，而不是闷头调工具、最后突然甩一个大答案。

效果大概是这样（配合聊天里的「工作步骤展示」设置）：

```
我先把这批文件按类型分组：PDF 走转换，Word 直接转，图片最后处理。
  [读取了 12 个文件] [运行了命令]
有 3 个是扫描件，转出来需要人工核对，先放一边；剩下 9 个可以直接转。
  [编辑了文件]
```

这些段落是给你看的工作说明，不是模型的原始思维链——原始思考仍然是单独的「思考」块。

## 界面预览

![插件配置页](docs/images/settings-page.png)

配置页有五个标签：基本、提示词、显示、插话、高级。「提示词」页可以模拟连续静默 0–5 步，看看什么时候会多出一行提醒。模拟只影响预览，不会保存到配置。自动语言在预览中按中文展示，宿主未提供的安装期覆盖项不会显示。

过程叙述在聊天里的样子（示意，配色跟随主题）：

![过程叙述示例](docs/images/narration-example.png)

「插件」页里的那一行：

![插件行](docs/images/plugin-row.png)

## 安装

```bash
# npm
dsh plugin --profile desktop add dsh-interim-narration
```

也可以装本地目录（`link:` 跟随源码改动，`file:` 是复制一份）：

```bash
dsh plugin --profile desktop add link:C:/path/to/dsh-interim-narration
```

装完刷新一下页面（Ctrl+R）。配置入口有三个，都是同一个页面：**设置 → 过程叙述**（推荐）、侧边栏「过程叙述」，或侧边栏「插件」里这一行的「配置」；如果没出现，重启一次 DSH。

## 调整

打开 **设置 → 过程叙述**（或「插件」→ `dsh-interim-narration` →「配置」），保存后下一轮对话生效，不用重启。

常改的几项：

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | 开 | 关掉后提示词段落变空，插件本身还挂着 |
| `style` | 标准 | 说话多少：简洁 2 句 / 标准 3 句 / 详细 5 句 |
| `contract` | 完整 | 改「精简」能省约 59% 的契约字符，规则不变、解释变少 |
| `maxSentences` | 0 | 0 表示跟着 `style` 的句数走，填 1–10 则固定 |
| `language` | 自动 | 自动跟随你最近一条消息的语言，也可以固定中/英 |
| `announcePlan` | 开 | 每轮开头先说理解和计划 |
| `enforce` | 开 | 某一步只调工具没说话，下一条提示会加压 |
| `escalateAfter` | 1 | 连续静默几步开始加压，1 最积极 |
| `subagents` | 继承 | 子代理会话是否也叙述；选「跳过」只让主代理叙述 |

`order`、`text`、`extra`、`logFile` 属于安装期参数，改它们要编辑 profile 里的 `cordis.patch.yml`。

「显示」页有两个预设，点击后立即生效：

- 「**推荐：回答结束后自动收起**」→ 设成「标准 + 回答结束后 + 仅最终回答」，回答完成时过程块自动折叠，时间线里只剩最终答案；
- 「**全程展开过程**」→ 设成「详细 + 下次有新消息时 + 全部回复」，适合想盯全程的时候。

其中「收起后显示的回复」是 DSH 0.2.2 新增的开关：选「全部回复」会把工具调用之间的过程叙述保留在时间线里，选「仅最终回答」才会在折叠后只留下答案。两个按钮都只在你点击时写入，不会偷偷改你的设置。

## 为什么有时候看不到它说话

1. **聊天折叠了**：默认的「简洁/标准」会把已完成的轮次收成「已完成，用时…… · N 次工具调用」。点开那一行，或直接用上面的一键按钮。
2. **它真的没说**：模型忙起来容易忘。插件会在系统提示末尾放一条短提醒，连续静默时提醒会变硬（`enforce`、`escalateAfter`）。
3. **省 token**：把 `contract` 改精简，或把 `style` 调低。

## 它到底改了什么

插件向宿主注册工作说明和结尾提醒，读取会话事件判断语言、统计静默步骤。失败的请求、被中断的输出、重复上报的工具步骤都不会额外触发提醒。它不会自己往会话里写消息，也不能强制模型一定叙述。

日常叙述不需要额外的模型请求。点击「检查 npm」会联网查询版本；可选的插话补丁会改动本机安装文件。配置草稿只提交你编辑过的字段；如果另一个窗口改了设置，需要先核对再保存。单项重置不会丢掉其他字段的草稿。

## 缓存影响

插件在内存中复用当前配置生成的提示词，不控制服务端缓存。

- 设置和语言不变时，主契约保持一致。是否命中缓存由模型服务决定。
- 结尾提醒是动态的：某一步静默后会多出一句。0.7.0 起这句在整轮内保持不变，只在触发和恢复时各变一次，不会每步都让缓存失效。
- `language: auto` 按本轮第一条能判断语言的用户消息锁定。宿主先组装提示词再记录新消息时，首个请求可能沿用上轮语言；没有历史时默认中文。
- 宿主自己写进来的运行时快照（全英文，`source.kind = runtime-context`）不算「你说的话」，1.2.1 起会跳过它，短消息（`ok`、`go`）之后不会再被它带偏。
- 在 DSH 0.3.0-rc.4 的本地测试里，动态提醒是追加在历史末尾的更新，不会改写初始系统提示。其他模型接口也可能重新拼接整个系统提示，实际命中情况取决于接口和服务商。

想尽量多命中缓存：把语言固定成中文或英文，不需要兜底时关掉 `enforce`，尽量别在对话中途改配置。

## 轮次内插话后也折叠（本机开关）

DSH 本身有个行为：一轮回答进行中你插一句话，这一轮的过程组会整轮保持展开，回答结束后也折叠不了——`ui-chat` 把「有插话」当成了常开条件。插件在 1.0.0 之后加了一个本机开关，入口在「设置 → 过程叙述 → 轮次内插话」（插件页的配置里也是同一页）：

- 状态会显示「已启用补丁 / 原版未打补丁 / 混合」，并给出当前 `app.asar` 的路径和字节数；
- 点「启用补丁」会修改安装目录里的 `resources/app.asar`（三处等长字节替换），并自动备份成 `app.asar.bak-interleaved`；
- 点「还原」从备份恢复。

改完需要完全退出 DSH 再打开才生效。DSH 升级会覆盖 `app.asar`，状态会回到「原版」，再点一次「启用补丁」即可。这个开关只动本机文件，不写 profile 配置，也不随 npm 版本发布。

从 1.1.0 起，打补丁时会在 `app.asar` 旁写一份 `.interleaved.json` 元数据；DSH 更新后如果安装文件里已经没有补丁，页面会显示「之前打过补丁，但当前安装文件里没有补丁（多半是 DSH 更新过）」，而不是误报成从未打过。

## 设置页：侧边栏入口与横向分区（1.0.1+）

- 除了「设置 → 过程叙述」，页面现在也会出现在侧边栏，显示为一行「过程叙述」，点开即整页配置；宿主没有侧边栏插槽时自动跳过。
- 页面顶部改成横向标签：基本 / 提示词 / 显示 / 插话 / 高级，下方只显示当前标签的内容，不再是一长列。
- 未激活的面板仍然保持挂载，提示词预览和补丁状态会在后台继续刷新。

从 1.0.1 起，这两项随 npm 包和 GitHub Release 一起发布；每个标签页底部还有「本页恢复默认」，页面左上角是「全部恢复默认」。

## 1.1.0 新增

- **配置坏了不打断对话**：profile patch 改坏导致校验失败时，插件沿用上一份有效配置，并写一条 `config-invalid` 调试日志，不再让整轮请求报错。
- **设置页显示版本与升级入口**：页面底部显示「当前安装版本」，旁边有「检查 npm」按钮；结果会提示 profile 里的拷贝安装可能落后，建议用 link 安装。
- **补丁生命周期**：插话补丁会记录元数据，DSH 更新覆盖后能识别「补丁丢了」，提示重新启用。
- **子代理端到端测试**：`npm run test:e2e:subagent` 会让主代理真的调用 `subagent` 工具，验证「跳过子代理」时子代理请求不带过程叙述段、主代理仍带两段。

从 1.1.0 起，这些能力随 npm 包和 GitHub Release 一起发布；从 1.0.2 升级不需要改配置。


## 版本与发布

从 1.0.0 起按语义化版本（SemVer）发布：1.x 内不删除已有配置项、不改变设置页与 `/narration` 命令的用法，新增能力只加默认值。每个版本都会在 [CHANGELOG.md](CHANGELOG.md) 和 GitHub Release 里写明改了什么、升级要不要动作；发布工作流会在发 npm 之前跑 `node test/release-check.mjs`，版本声明缺失就直接失败。完整规则见 [VERSIONING.md](VERSIONING.md)。

## 兼容性

- 宿主范围：`>=0.2.1-rc.0 <0.3.0 || ^0.3.0-rc.2`。本版在 DSH 0.3.0-rc.4 上做了主、子代理端到端测试，安装时以插件管理器的版本检查为准。
- 需要宿主的 `systemPrompt` 服务；配置页需要设置服务（`configForms` + `plugins.row.config`）；`/narration` 快捷命令需要 `commandUi`，没有就自动跳过。
- 没有 `session/event` 事件时，静默加压和语言自动跟随会退化成静态行为，其余功能不受影响。

## 开发

```bash
npm ci                      # 安装测试依赖，运行时由 DSH 提供 schemastery
npm test                    # 入口 + 宿主逻辑 + 客户端 bundle + 打包清单
npm run test:e2e    # 真跑一次 headless DSH + 本地 mock 模型，约 6 秒
npm run test:e2e:subagent  # 主代理调用 subagent，验证子代理不再叙述
```

本机找不到 DSH 时默认跳过端到端测试。CI 单独安装固定版本并设置 `DSH_E2E_REQUIRED=1`，缺少宿主会失败，不能以跳过代替通过。更多说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。

发布由 `.github/workflows/release.yml` 完成（打 tag 即发布 npm + GitHub Release）。目前仍用仓库 secret `NPM_TOKEN`；迁移到 npm Trusted Publishing 需要账号先开启 2FA，workflow 里留了 TODO。

## 卸载

```bash
dsh plugin --profile desktop remove dsh-interim-narration
```

## License

[MIT](LICENSE) © 2026 ws1234567891011
