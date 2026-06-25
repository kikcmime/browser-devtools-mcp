# browser-devtools-mcp 定位说明

## 这个项目是干什么的

一个通过 Chrome DevTools Protocol (CDP) 让 AI 实时读取浏览器 DevTools 数据的 MCP Server。

**核心定位：让 AI 能拿到浏览器网络层的真实数据，而不是页面渲染后的文本。**

## 解决什么问题

前端开发者在排查问题时，最核心的诉求是：**后端返回的数据和前端渲染的结果是否一致？**

这个问题需要同时看到两边：

1. **后端返回了什么** → 原始网络响应（JSON、SSE 流、HTTP 状态码、响应头）
2. **前端渲染了什么** → DOM 结构、页面文本、截图

只有两边都能拿到，才能快速定位问题在前端还是后端。

## 典型使用场景

### 场景一：排查前端渲染是否遗漏了后端数据

你在 Kinsight 平台上和 Zeus 运维专家对话，页面上 Agent 的回复看起来少了一段内容。你需要判断：

- 是后端 SSE 接口根本没返回这段内容？
- 还是前端渲染逻辑漏掉了？

**用 Codex 类工具：** 只能看到页面上渲染出来的文字，无法判断是后端没给还是前端没渲染。

**用 browser-devtools-mcp：**
1. `get_network_response` → 拿到 SSE 原始流，逐 event 检查 `RunContent` 事件，确认后端确实返回了那段内容的 token
2. `get_dom_snapshot` → 读 DOM，确认前端渲染节点里确实没有这段文本
3. 结论：后端返回了，前端没渲染 → 问题在前端

反过来也一样——如果 SSE 流里根本没这个 event，那就是后端的问题，前端无责。

### 场景二：诊断 AI Agent 的运行状态

Kinsight 的 SSE 接口不仅返回文本，还返回大量协议层元数据：

- `ModelRequestCompleted` 事件里的 token 用量（input 286,965 / output 2,737）
- 首 token 延迟（0.93s）
- `nested_depth`（嵌套 Agent 调用深度）
- `session_state` 里的 MCP 网关审计信息

这些数据在 DOM 里完全不存在，Codex 类工具看不到。browser-devtools-mcp 直接拿到原始 SSE 流，每个 event 的完整 JSON 都能解析。

### 场景三：日常开发中的零配置全量监控

你的工作流：

1. `./launch-browser.sh chrome` 启动浏览器（带调试端口）
2. 启动 kscc / 你的 MCP 客户端
3. 然后你正常在浏览器里工作——写代码、看页面、调接口、用各种 SaaS 工具
4. 随时问 AI："刚才那个接口返回了什么？""这个页面有没有控制台报错？""那个请求的请求体是什么？"

**不需要提前指定关注哪个 tab，不需要手动埋点。** 所有 tab 的网络请求、控制台日志、SSE 流从 MCP 启动那一刻起就自动被捕获了。你干完事情回头问，AI 全知道。

### 场景四：对比请求参数和响应结果

后端接口返回 500，你需要看请求到底发了什么参数过去。

**用 Codex 类工具：** 看不到请求的 headers 和 body，只能看到页面上的错误提示。

**用 browser-devtools-mcp：** `get_network_response` 直接拿到请求的 headers、请求体、响应状态码、响应体，一次性看全。

## 和 Codex Chrome Extension / Puppeteer MCP / Playwright MCP 的区别

市面上主流的浏览器 AI 工具都是 **"操控"视角**——让 AI 去点击、输入、导航，完成自动化任务。

| 能力 | Codex / Puppeteer / Playwright 类工具 | browser-devtools-mcp |
|------|---------------------------------------|---------------------|
| 设计目的 | 操控浏览器，完成自动化任务 | 读取浏览器数据，做诊断分析 |
| 点击/输入/导航 | ✅ 核心能力 | ❌ 不做 |
| 读原始网络响应 | ❌ 只能看 DOM 渲染结果 | ✅ 拿到完整 HTTP 响应体 |
| 读 SSE 流数据 | ❌ | ✅ 逐事件捕获，支持实时流和历史流 |
| 读协议层元数据（token 用量、延迟、session） | ❌ | ✅ |
| 前后端数据一致性校验 | ❌ 只看得到渲染侧 | ✅ 两边都能看到，逐字段对比 |
| 控制台日志 | ⚠️ 部分 | ✅ CDP 事件 + 注入脚本双重捕获，连 CDP 连接前的错误都能拿到 |
| 网络请求详情（请求头、请求体、状态码） | ⚠️ 部分 | ✅ fetch/XHR/SSE 全拦截 |
| 零配置自动捕获 | ❌ 需要指定页面、编写脚本 | ✅ 启动即捕获，所有 tab 自动监控 |
| 截图 | ✅ | ✅ |
| 读 DOM | ✅ | ✅ |
| 执行 JS | ✅ | ✅ |
| 接入标准 | 各自私有协议 | MCP 标准协议，任意 MCP 客户端可用 |

## 核心优势

**1. 网络层真实数据，不是 DOM 二次加工**

Codex 类工具只能读页面渲染后的文本。比如 Kinsight 的 SSE 接口返回了 token 用量、首 token 延迟、嵌套 Agent 深度等元数据，这些在 DOM 里根本不存在。browser-devtools-mcp 直接拿到原始 SSE 流，每个 event、每个 chunk 都有。

**2. 前后端一致性校验——这是前端最痛的点**

同一个接口返回了 10 个字段，页面上只显示了 8 个——是前端漏渲染了，还是后端没返回？只有拿到原始响应才能判断。这不是偶发需求，是前端每天都会遇到的问题。

**3. 零配置自动捕获，不需要提前规划**

启动 MCP 后，浏览器所有 tab 的网络请求、控制台日志、SSE 流自动被捕获。你正常工作就行，不需要提前想好"我一会儿要看这个 tab"，不需要手动埋点，不需要写脚本。干完事情回头问，全知道。

**4. 协议级诊断能力**

能拿到 Codex 类工具拿不到的东西：
- 每个 SSE 事件的完整 JSON（包含 agent_id、run_id、nested_depth）
- 模型调用的 token 明细（input/output/total）
- 首 token 延迟
- 请求的完整 headers 和 body
- CDP 启动前的历史控制台错误（通过注入脚本在 document_start 阶段捕获）

**5. MCP 标准协议**

不绑定任何特定 AI 客户端。Claude Code、Cursor、Windsurf、VS Code 插件、任何支持 MCP 的工具都能直接用。

## 一句话总结

> Codex 类工具是让 AI **操作**浏览器，browser-devtools-mcp 是让 AI **诊断**浏览器。前者像用户的双手，后者像开发者的 DevTools。
