---
description: "面向 agent（智能体）开发者与维护者、经工作区授权且面向模型的会话历史工具，用于选择、配置或排查既往会话搜索、追踪与事件读取。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-session-query

[English](README.md) | 中文

## 概述

使用实验性的 `dsh-tool-session-query` 工具可让模型搜索既往会话、检查事件匹配、追踪会话或事件关系，并读取精确事件数据。它的五个只读工具返回无游标文本；只有目标会话的 `cwd` 与调用方完全匹配时才允许跨会话访问，没有 `cwd` 的调用方只能检查自己。搜索会排除调用方会话，并在达到部署结果上限时要求模型缩小查询。本包是 opt-in；启用后，每次模型请求都会增加固定指引与五个工具 schema。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当 agent 应该能搜索自己的既往会话并检查其关系与事件时挂载本包。常用路径是显式的：在 `ctx.sessionQuery`（由 `dsh-session-query-sqlite` 支撑）之上挂载插件，然后让模型调用这些工具。

### 何时选择

当部署需要模型驱动的既往工作检索时选择它——例如 coding agent（编程智能体）在开始任务前搜索更早会话中做过的事。只需要程序化检索时避免使用：`ctx.sessionQuery` 本身服务代码调用方，无需面向模型的 schema、提示词与授权层。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxSearchResults` | `100` | 一次搜索调用返回的最大已授权命中数 |
| `searchTimeoutMs` | `30000` | 附加到两个全文搜索工具的协作式截止时间 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-session-query)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 冷索引延迟预算

两个全文搜索工具都会向查询服务传入预热预算：`min(1500 ms, searchTimeoutMs / 2)`，由内部 `src/budget.ts` 拥有。声明的 `searchTimeoutMs` 是外层协作式护栏；真正阻止冷索引变成超时的是这个预算。

加了预算的答案只是未加预算**命中集合**的正确子集，绝不静默变短。当提供方无法在预算内预热本次请求可能命中的全部来源时，它用已提交的部分作答并在分页上设置 `partial`；渲染文本会说明索引仍在预热、可能漏掉命中——零命中的分页同样如此，否则它会被渲染成"未找到既往会话匹配"。每个答案末尾都有一行尾标，即使答案完整也会写出这两项事实——`partial: false | titles_read: 30 (truncated: true)`——因为缺失的标记与"完整"无法区分。`partial: true` 表示值得再搜一次；重复同一搜索会从已提交的进度继续，而不是从头重来。

为什么是 1.5 秒而不是更接近 30 秒截止时间的值：高于调用方延迟线的索引预算约束不了任何东西，而低于工作区所需的预算则是用完整性换延迟——把一个完整答案拆成多次调用、每次都少命中一些。完整性优先：1.5 秒预热加上调用自身的观察、分页与有界标题读取（30 条上限约 0.78 s），在参考语料上稳态调用的实测为每条 query p50 1.0–1.3 s、p95 1.2–1.7 s（各 60 个样本）。这是典型区间，不是硬上限；尾标会说明答案是否完整。

预热预算只约束预热，因此整次调用另由 `SEARCH_ANSWER_DEADLINE_MS`（= 8 秒）检查：这个期限是**检查点**，不是收尾时刻，检查点在预热结束后以及每一页之前，它约束的是**翻页环**，而不是单次 provider 往返。因此实际收尾时间 = 8 秒 + 当前在飞那一页的剩余时间——注入每页 2 秒的场景实测为 9.8 秒。残余暴露 ≈ 一个在飞页的时长：参考语料实测 p95 428 ms、max 536 ms（60 次完整答案的页调用；2.2 GB 已存日志、32 核 loadavg ≈ 11；冷启动首页约 1.9 s），因此实测中各配置都未触到 30 秒，但代码不保证任意单页时长。到检查点就停止翻页，用已经收集到的条目渲染答案，尾标写 `partial: true`，调用方因此知道再搜一次还能找到更多。预热预算会被夹进这个检查点的剩余时间里，两者不会互相打穿。

会话内搜索（`session_event_search`）无条件索引它唯一的那个目标、从不加预算，因为提前停下就没有可用于作答的代数；它也**不带**预热标记——它永远不可能 partial，不存在"要不要再搜一次"的判断需要报告。

### 有界标题读取

`session_search` 为每条命中渲染一个标题，而取标题是一次整份日志读取：折叠标题需要该会话的事件。这个代价随命中数增长，在出厂的 `maxSearchResults=100` 下，一个宽查询光是取标题就吃掉一半以上的墙钟时间。

因此该答案只按渲染顺序为前 `SEARCH_TITLE_READ_LIMIT`（= 30）条命中读取标题——排序把最强的命中放在最前，所以调用方最可能需要的标题正是被读到的那些——之后每条命中渲染 `（未取标题，见 <sessionId>）`，点明会话 id，让模型在需要时自行读取那一个标题。按实测每条约 26 ms 计，30 次读取约 0.78 s，可与索引预算一起放进交互式延迟线内。

渲染末尾一行说明实际情况：`partial: false | titles_read: 30 (truncated: true)`；若答案读取了全部命中标题则为 `… titles_read: 5 (truncated: false)`。`truncated` 由命中数推导，绝不写死，因此对"没有截断任何标题"的答案不可能为真。

`session_trace` 出于同一个理由、在另一个量级上共享同一上限：它按可见谱系每个节点各读一次标题——目标、由近及远的祖先链、然后按访问顺序的已授权后代——谱系深时等于每个节点读一次日志。前 `SEARCH_TITLE_READ_LIMIT` 个可见节点读到真标题，之后的节点渲染同一个 `（未取标题，见 <sessionId>）` 占位，答案末尾写 `titlesTruncated: true | titles_read: 30`（可见树在上限内时写 `titlesTruncated: false`）。`session_event_search` 与 `session_event_read` 各只读一个标题，无需上限。

### 不可读的来源

一条读不出来的已存日志，是那个来源的缺陷，不是整次搜索的缺陷：让整个请求失败，等于用一份损坏日志盖住所有可读的命中。这类来源会被跳过、计数并上报——会话搜索答案会多出一句 `1 source could not be read and was skipped; results are otherwise complete.`，分页上也带 `skippedUnreadable` 计数。这句话刻意独立成句：尾标那一行的固定形状对解析方保持逐字不变，而这个计数与尾标两个字段的含义都不同。当预热也不完整时，"results are otherwise complete" 会被去掉，因为部分答案另有变短的理由。跳过不等于删除：曾索引过、随后读不出的来源，仍会贡献它此前那次修订的命中，因此该来源的最新内容不保证出现在答案里。作用域内全是可读来源的查询完全不带 `skippedUnreadable`，因此该字段永远不会变成常量。

边界是"单个来源"而不是"目标会话"：会话内搜索若它自己的目标读不出来，仍然显式失败，而不会对一个从未读过的日志回答"无匹配"。

### 模型可以做什么

| 工具 | 模型得到什么 |
|---|---|
| `session_search` | 匹配字面查询的会话，经排序，带标题与最佳匹配摘录；始终省略调用方会话 |
| `session_event_search` | 一个已授权会话内匹配字面查询的事件；针对当前会话时，在调用它的步骤之前停止 |
| `session_trace` | 一个会话的已授权祖先链与后代树；未授权边界以不含隐藏 id 的标记出现 |
| `session_event_trace` | 一个事件的位置替换与被引用源事件关系 |
| `session_event_read` | 一个完整未删节事件（JSON），以及可选的相邻事件摘要 |

工作区授权是保守的：跨会话访问要求目标与调用方会话的 `cwd` 严格相等，没有 `cwd` 的调用方只能检查自己。请求的父 id 会在搜索前去重并按权限检查；缺失与跨工作区猜测行为完全相同。搜索结果无游标：结果达到上限时请模型缩小查询，绝不暴露提供方游标、偏移、分页大小或模型可控上限。工具边界的时间戳是带时区限定的 ISO 8601，并转换为包含端点的 epoch 毫秒过滤器。

### 失败与恢复

每个可信查询服务调用都经过一个错误净化器：调用方取消被精确保留，语料库与提供方诊断进入内部日志，不安全或不可打印的失败回退到固定 `SESSION_QUERY_TOOL_FAILED` 代码与消息。本地参数校验与授权错误保留精确的工具自有消息（目标在调用方工作区之外时为 `SESSION_QUERY_TOOL_UNAUTHORIZED`）。本包不执行字节或字符截断，也不导入 spill 后端；需要限制内联输出的部署应挂载 `@deepseek-ai/dsh-spill-policy`，它可以在保留完整结果的同时替换过大的已渲染文本。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释工具背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

本消费方建立在一个分离与三项承诺之上：

- **窄而只读的工具。** 五个带扁平 snake-case schema 的工具，每个都引导一个后续步骤；游标、偏移、分页大小或模型可控上限永远不会到达模型。
- **授权来自调用方，绝不由模型提供。** 调用方身份来自 `ToolExecution.exec.agent`；工作区是字符串精确 `cwd` 相等，并对照每次结果观察到的 header 重新校验。
- **一个模型边界净化器。** 每个可信 `ctx.sessionQuery` 调用都经过服务边界，它保留取消，并将诊断与分类失败限制在边界内。
- **不引入第二种截断格式。** 结果保持完整；通用 spill 策略负责有界内联输出。

设计历史记录在[面向模型的会话查询工具笔记](../../../.agents/notes/archived/feature/2026-07-24-model-facing-session-query-tools.md)与 [session-search-not-shipped-default 笔记](../../../.agents/notes/archived/feature/2026-08-02-session-search-not-shipped-default.md)中。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置、提示词章节、五个工具注册 |
| [`src/input.ts`](src/input.ts) | 模型 schema、参数规范化、过滤器构造 |
| [`src/workspace-access.ts`](src/workspace-access.ts) | 调用方身份、工作区授权、标题访问、血缘投影 |
| [`src/service-boundary.ts`](src/service-boundary.ts) | 可信调用与模型安全错误转换 |
| [`src/operations.ts`](src/operations.ts) | 五个操作工作流 |
| [`src/presentation.ts`](src/presentation.ts) | 文本结果渲染与工具调用卡片 |

### 操作流程

每个执行器先派生调用方，把模型的参数规范化为服务过滤器，对照调用方工作区授权目标（或请求的父 id），然后通过服务边界收集结果。两个搜索工具在观察世代仍有效时内部翻页消费提供方游标，停在 `maxSearchResults`；由于一次搜索会消费与世代绑定的提供方游标，两个搜索工具与同级工具调用排他执行，而三个精确追踪/读取工具选择并行执行。血缘输出用不含隐藏会话 id 的标记替换未授权祖先与后代边界。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从工具表面逐步进入底层服务、schema 目录与设计证据。

- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-session-query)——模型看到的五个工具 schema。
- [dsh-session-query](../../session-query/session-query/README.zh.md)——这些工具调用的服务。
- [dsh-session-query-sqlite](../../session-query/session-query-sqlite/README.zh.md)——两个搜索工具背后的全文后端。
- [会话查询子系统参考](../../../docs/subsystems/session-query.zh.md)——工具之下的类型级约定。
- [面向模型的会话查询工具](../../../.agents/notes/archived/feature/2026-07-24-model-facing-session-query-tools.md)——工作区授权、无游标结果与 spill 决策。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到什么

模型会收到一个固定的既往历史指引章节。

##### 既往历史指引

```markdown
Use session_search to find relevant work from prior sessions, or session_event_search to search earlier events in one session. Search results are cursor-free and workspace-scoped. Follow a useful hit with session_trace, session_event_trace, or session_event_read when you need lineage, relationships, or exact data.
```

#### Token 影响

插件挂载期间，每次请求都存在一个固定精简章节。

#### KV Cache 影响

插件与指引文本不变时，前缀稳定。

### 工具 schema

#### 模型看到什么

模型会看到生成的 [`session_search`、`session_event_search`、`session_trace`、`session_event_trace` 与 `session_event_read` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-session-query)。搜索过滤器会增加固定 schema token，而游标、工作区路径、输出分页与模型可控结果上限仍不存在。

#### Token 影响

可见期间，每次请求都会发送五个固定只读 schema。

#### KV Cache 影响

工具可见性与定义不变时，前缀稳定。

### 工具结果

#### 模型看到什么

每次成功调用都会发出一个纯文本块。搜索结果包含标题与最佳匹配摘录；追踪包含全部已授权关系；事件读取包含未经删节的目标 JSON。通用 spill 策略可以用其预览、不透明定位信息与取回指引替换过大的内联文本。往这段输出上追加内容，对所有"对全文做匹配"的消费者都是破坏性变更：给渲染结果加尾标、前缀或新段之前，先搜一遍是否存在对全文等值匹配或把摘要锚定在块尾的消费者。已知的一例是客户端详情模型（`packages/client/ui-tool/src/client/tool/models/inspection-details-model.ts`），它因为用 `text === 'No prior session matches found.'` 判断，在答案尾标引入后丢掉了"0 匹配"卡片；同一改动里必须一并扩展这类解析器，并优先"剥掉尾标 + 把固定文案当作正文子串匹配"。

#### Token 影响

结果取决于数据，并保留在已记录工具历史中直到压缩（compaction）；`maxSearchResults` 限制搜索命中数。

#### KV Cache 影响

仅追加的结果文本位于可重用请求前缀之后，不会使较早的缓存条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明本包何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是任务积压。

- **搜索有上限且无延续**——搜索最多返回部署上限，匹配更多时会请模型缩小查询；不提供延续 token。
- **保守的工作区身份**——工作区身份是字符串精确 `cwd` 相等，因此符号链接等价的路径不共享权限。
- **无 spill 策略时内联载荷**——未挂载通用 spill 策略的自定义组合会以内联方式接收完整追踪与事件载荷。
- **大工作区的首次冷搜索是部分结果**——大工作区的冷派生索引无法在一次调用内完成预热。首个答案的尾标会写 `partial: true`，并通过重复调用收敛；只有持久化索引路径才能彻底消除预热，而本包不会替部署选择该路径。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：开放设计问题与尚未决定的探索方向。它明确不具权威性——已交付的行为、限制与既定理由以上文、包代码和相关 Agent Note 为准。

#### 未来：更宽泛的工作区语义

字符串精确 `cwd` 相等是刻意保守的选择；符号链接感知或规范路径的工作区身份会改变哪些会话共享权限，尚未决定。

</details>
