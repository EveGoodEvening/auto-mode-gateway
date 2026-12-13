# 维护指南

[English](architecture.md) · [配置](config.md) · [威胁模型](threat-model.md) · [评估](../eval/README.md)

## 从一次工具调用看代码

1. [服务生命周期](../src/server/runtime.ts)管理网关和可选的人工审批端口。两个端口共用一个进程内审批队列。关闭服务时先结束待审批请求，再排空网关和审计队列。
2. [网关入口](../src/server/app.ts)负责鉴权、匹配路由、限制请求体大小。[请求规划](../src/server/plan.ts)决定透传、检查生成结果、转发到可信分类器或直接拒绝。解析结果用于提取元数据。除显式移除 safeguards 或准备分类器请求外，转发原始字节。
3. [上游传输](../src/server/upstream.ts)管理连接和每次读取的超时。预读一块数据，让首次读取超时还能返回 HTTP 504。[生成处理](../src/server/generation.ts)检查重定向和媒体类型，选取协议适配器。[传输边界](../src/server/transport.ts)负责把异步响应体错误转换为安全的固定错误。
4. 适配器提取完整的 [ToolCall](../src/domain/request.ts)。[归一化](../src/gate/normalize/index.ts)可以读取工具声明来识别能力。判定层只接收筛选后的上下文，模型提供商只接收脱敏后的[判定状态](../src/policy/state-builder.ts)。
5. [判定入口](../src/gate/decide.ts)返回 [Verdict](../src/domain/verdict.ts) 并排队写入审计记录。协议层控制客户端看到的内容和放行时机。

[架构测试](../test/architecture/dependencies.test.ts)检查文件和顶层目录的依赖环，包括类型引用和重新导出。领域契约只引用同层代码。策略层拥有[覆盖项校验](../src/policy/overrides.ts)和[生效策略](../src/policy/effective.ts)，配置层组合这些校验规则。服务层通过回调连接协议和判定。不同协议的适配器互相独立。

## 常见修改入口

| 需求 | 主要文件 | 需要保持的行为 |
| --- | --- | --- |
| 增加工具名或参数形式 | [gate/normalize](../src/gate/normalize/index.ts) | 保留原工具名、命名空间、审计输入、路径和所有可见能力 |
| 修改本地规则或阈值 | [gate/rules.ts](../src/gate/rules.ts)、[policy/constants.ts](../src/policy/constants.ts) | 规则优先级、结构异常时阻断、线上与评估共用判定逻辑 |
| 接入一审提供商 | [评分协议](../src/decision/scoring.ts)、[工厂和回退链](../src/decision/chain.ts)、[配置](../src/config/schema.ts) | 完整概率校验、有界重试、按顺序回退、未知用量保持未知 |
| 修改灰区或人工审批 | [gate/review.ts](../src/gate/review.ts)、[gate/human.ts](../src/gate/human.ts) | 区分二审无效、二审不可用、需要人工决定 |
| 修改协议 | 对应目录的 `stream.ts`、`nonstream.ts`、工具或输出项跟踪模块 | 放行前验证身份和完整性，并检查最终快照 |
| 增加协议 | [协议标识](../src/domain/request.ts)、[请求上下文](../src/protocols/request-context.ts)、[路由](../src/server/router.ts)、[适配器注册](../src/server/generation.ts)和归一化 | 覆盖 JSON、SSE、混合内容、取消和 shadow |
| 修改审批界面 | [静态页面](../src/approval/page.html)、[鉴权 API](../src/approval/web.ts)、[审批队列](../src/approval/broker.ts) | 模板只替换 CSP nonce，审批内容按文本渲染。[构建](../tsup.config.ts)将页面复制到 CLI 旁边 |
| 修改配置 | [Zod 校验](../src/config/schema.ts)、[init](../src/cli/init.ts)、[配置参考](config.md) | 校验、默认值、初始化示例和脱敏规则同步更新 |
| 调整评估流程 | [运行计划](../src/eval/plan.ts)、[执行器](../src/eval/runner.ts)、[覆盖校验](../src/eval/coverage.ts)、[指标](../src/eval/metrics.ts)、[指纹](../src/eval/fingerprints.ts) | 调用模型前验证所有变体，读取报告时重新计算指标，移动代码后确保指纹覆盖实际引擎 |

## 三种流式协议的区别

[StreamSession](../src/protocols/stream-session.ts)负责按需读取、空闲与完成超时、保活、取消和资源释放。协议实现 `StreamTurn`，同步的 `accept` 处理单帧，异步的 `finish` 完成整轮校验并放行暂存的内容。在读取和校验之间多插入一次异步等待，可能让排队的模型调用先于缓冲区中已有的拒绝事件开始。

| 协议 | 立即发送 | 何时启动判定 | 暂存范围 |
| --- | --- | --- | --- |
| Anthropic Messages | 工具之前的内容、ping、错误 | 到达 EOF，终止事件和工具 ID 校验通过后 | 从第一个工具起保持原顺序，原位替换被拒工具或注入原生 safeguards |
| OpenAI Responses | 工具之前的内容、纯控制事件 | 每个执行项完成时，按顺序启动 | 从第一个工具到最终快照和 EOF，拒绝时同时改写增量事件与最终快照 |
| OpenAI Chat Completions | 安全文本和推理，包括混合块里的安全部分 | 收到合法结束原因时 | 工具、结束原因、实际用量和 `[DONE]`，直到 EOF |

- [SSE 解析器](../src/protocols/sse.ts)分开管理原始字节和临时字符串。传输块的分类只用来预留空间，单帧必须独立校验。需要延迟改写的事件应在释放解析结果前保留必要的头字段。
- [JSON 收集器](../src/protocols/collect-json.ts)逐块更新推理内容的占用，再执行合并、解码和解析。[JsonBody](../src/protocols/json-body.ts)管理原始字节与各阶段的临时表示。未改写的响应保留原始字节。
- [响应预算](../src/protocols/response-budget.ts)同时检查总量和推理子限额。先预留再分配，清除引用后再释放额度。借用的预算可能还有其他使用者。[Shadow 观察](../src/protocols/shadow.ts)使用有界队列，保留客户端收到的原始字节。

## 判定和审计

[DecisionRun](../src/gate/run.ts)管理单次模型判定的截止时间和各阶段记录。进入人工审批前结束模型计时，仍响应调用方取消。人工审批结果不进入[缓存](../src/gate/cache.ts)，缓存命中不重复计费。任一阶段的用量未知时，对应合计也保持未知。

| 判定路径 | 最终处理 | 写入缓存 |
| --- | --- | --- |
| 本地规则直接给出结论 | 采用该结论 | 否 |
| 一审达到放行或阻断阈值 | 采用该结论 | 是 |
| 一审处于灰区，未配置二审，也未启用人工审批 | 阻断 | 是 |
| 二审明确放行或阻断 | 采用二审结论 | 是 |
| 二审返回无效结果，或返回不确定且没有人工审批 | 阻断 | 否 |
| 模型调用不可用或超时 | 使用 `gate.on_provider_failure`。调用方取消始终阻断 | 否 |
| 灰区无二审或二审有效返回不确定，且启用了人工审批 | 等待人工决定。超时、取消或队列已满均阻断 | 否 |

Shadow 只记录假设判定并原样转发，不发起人工审批。调整这条链路时，参照[判定测试](../test/gate/decide.test.ts)、[人工审批测试](../test/gate/human-approval.test.ts)和[整轮超时测试](../test/protocols/decision-timeout.test.ts)。

模型输入、审批内容、日志和[审计](../src/audit/record.ts)都使用同一份[脱敏规则](../src/policy/redact.ts)。必须先对完整来源做脱敏，再截断。原始动作数据不得作为模型请求发送。

## 本地验证

使用 [package.json](../package.json) 指定的 Node 与 npm 版本。以下检查使用本地模拟和离线评估。

```sh
npm run typecheck
npm run lint
npm test -- --maxWorkers=1 --coverage
npm run build
npm run docs:check
npm run test:performance
npm run eval -- --rules-only
```

[协议生命周期测试](../test/protocols/lifecycle.test.ts)用同一组场景验证三种适配器的资源释放和取消行为。[增量解析测试](../test/protocols/json-retention.test.ts)覆盖多字节字符、重复键及分块位置。[集成测试](../test/integration/matrix.test.ts)覆盖网关到模拟上游的完整请求链路。

局部修改可用 `npm test -- --maxWorkers=1 test/architecture test/protocols test/integration`。移动流处理逻辑时，同步检查新文件的覆盖率门槛。打包后从仓库外验证页面和语料。纯规则安全检查、数值准确率和真实提供商验收分别记录，详见[验证说明](verification.md)。
