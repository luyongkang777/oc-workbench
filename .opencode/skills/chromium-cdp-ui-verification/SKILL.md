---
name: chromium-cdp-ui-verification
description: 用本机 Edge/Chrome 的无头模式和 CDP 验收 React/WebView 前端，不依赖 Playwright。当需要验证任务完成弹窗、选择提醒、SSE 去重、跨项目跳转、标签已满、手机截图裁切，或出现 innerWidth 大于屏幕、CDP 对象引用链过长时使用。覆盖隔离 mock 服务、真实鼠标点击、移动断点等待、请求乱序与产物截图。
agent_created: true
---

## 何时使用

- 要验证事件推送驱动的弹窗，单元测试无法证明它可见或可点击。
- 页面截图只有左半边、手机视口仍显示桌面三栏。
- 会话跳转或表单提交后，提醒偶尔消失、残留或重新出现。
- 没有安装 Playwright，但有 Node 和系统 Chromium 浏览器。

## 前提

- Node 支持原生 `fetch`、`WebSocket`；本轮使用 Node 26 验证。
- 有 Edge/Chrome。macOS Edge 路径为 `/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`，脚本可通过环境变量指定其它路径。
- 先读项目构建入口、认证判断、项目存储键和 API 类型。
- mock 只能使用虚构项目与会话。不要连接真实模型、读用户凭据或落盘用户配置。

## 步骤

1. 编译前端，再用 Node `createServer` 同时提供构建产物与模拟 API。监听 `127.0.0.1` 的动态端口，避免占用开发服务。
2. 为浏览器使用 `mkdtempSync` 创建专用目录，启动参数：

   ```js
   const args = [
     '--headless=new', '--remote-debugging-port=0',
     `--user-data-dir=${profile}`, '--no-first-run',
     '--no-default-browser-check', '--window-size=1280,900', 'about:blank',
   ]
   ```

3. 有上限地等专用目录出现 `DevToolsActivePort`，读第一行取得端口；请求 `/json/list` 选 `type === 'page'` 的 `webSocketDebuggerUrl`。
4. 用 `WebSocket` 发 CDP 请求，以递增 id 对应响应；每个请求设置超时并在成功时清理。订阅 `Runtime.exceptionThrown`，失败时保存正文、尺寸和截图。
5. 用 `Page.addScriptToEvaluateOnNewDocument` 注入虚构的 localStorage，再 `Page.navigate` 到 mock 服务。只序列化一次字符串；复杂存储对象先转 JSON 字符串，再转为 JS 字符串字面量。
6. mock SSE 设置 `text/event-stream`，立即写入 `: ready\n\n`，连接保持打开；通过 `data: ${JSON.stringify(event)}\n\n` 推送事件。
7. 用 `Input.dispatchMouseEvent` 的 `mousePressed`、`mouseReleased` 点击元素中心。先确认目标存在、在视口内，并在之后等待用户可见的结果。
8. 手机模式调用 `Emulation.setDeviceMetricsOverride`，同时等待应用的手机状态与真实布局宽度；再等待两帧布局稳定后调用 `Page.captureScreenshot`。断言页面与弹窗均未横向溢出。
9. `finally` 中关闭浏览器、SSE 与 HTTP 连接。只清理本次创建的临时目录，不删固定的未知浏览器资料目录。

## 坑

- **CDP 报 `Object reference chain is too long`** → `Runtime.evaluate` 返回了 DOM 元素，`returnByValue` 无法序列化 → 等待条件统一写为 `Boolean(expression)`，尺寸用普通对象返回。
- **390px 手机截图仍然是桌面布局，弹窗在屏外** → 内容溢出把 `innerWidth` 撑到 940px，按 `innerWidth` 判断形成错误循环 → 布局判断优先用 `document.documentElement.clientWidth`，缺失时再用 `innerWidth`。验收不能只比较弹窗与错误的 `innerWidth`，必须同时断言预期设备宽度和页面 `scrollWidth`。
- **截图偶尔在断点切换前拍下** → CDP 返回不代表 React 已完成状态更新 → 等 `data-mobile` 改变并等待两帧，再截图；不要只靠固定延迟。
- **第二个选择提醒偶尔被清掉** → 旧表单请求在新建事件之后才返回，空列表覆盖新提醒 → 每个会话串行对账，记录事件到达的单调时间和请求开始时间，拒绝早于新事件的旧响应；收到提交/取消时记录已处理 id，防止旧列表重新弹出。
- **标签已满时点击通知没有反应** → 原逻辑达到上限直接返回 → 明确目标会话的打开策略，并验证 Chat 真正显示目标内容。改变槽位指向时需确认是否应重挂载组件，否则内部 `useState(initialSessionID)` 不会跟随 props。
- **mock 页面白屏但没有 HTTP 错误** → 返回通用空对象不符合组件直接读取的结构 → 对规则等必需状态模拟准确最小对象，并记录运行时异常。
- **截图凭空出现大量子智能体** → mock 忽略 `parentID` 查询 → mock 应按查询参数区分顶层列表和子会话列表。

## 验证

- 构建和类型检查通过；去重与乱序判定用针对性单元测试。
- 浏览器必须覆盖历史加载不补弹、完成只弹一次、失败提示、手动中断不报成功、选择提交/取消收起、跨项目导航、标签上限、手机尺寸与实际点击。
- 一步模型调用结束不等于整个任务完成；按服务端执行结局事件验证，不能在每次工具步骤结束都弹完成。
- 所有等待有上限，所有浏览器运行时异常都视为验收失败。只有截图检查不足以证明跳转成功。
- 新增 `.ts` 状态模块与 `.tsx` 组件不要仅靠大小写区分名字，避免 TypeScript 跨平台路径冲突。

## 不适用

- 这里验证应用内弹窗；不能据此声称系统通知、锁屏提醒或已安装桌面外壳验收通过。
- 只给构建产物跑了 mock 验收，不能声称真实模型已跑通或应用已更新安装。
- 不为简单文案修改搭建大规模测试框架；优先复用项目已有脚本。
