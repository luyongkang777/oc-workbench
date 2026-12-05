---
name: codex-fast-reasoning
description: 核对并实现 Codex 风格的 Fast 与思考强度组合。当出现快速与 low/high 互斥、service_tier 默认、或需要验证高思考加 Fast 时使用。覆盖独立控件、组合档位、本地请求抓取与生效证据边界。
agent_created: true
---

## 何时使用

- 快速被误放进思考强度单选列表，选 high 后 Fast 消失。
- 请求带了 service_tier，但需要判断是否实际加速。

## 前提

- 先读官方资料，不用小样本延迟推断服务档位。
- Codex 速度说明：https://developers.openai.com/codex/agent-configuration/speed
- API 参数说明：https://developers.openai.com/api/docs/guides/fast-mode

## 步骤

1. 将思考强度和速度作为独立状态：开启 Fast 不改 effort，改 effort 不关 Fast。
2. 若宿主只接受单个 variant，可生成 low-fast、high-fast 等组合档位；保留原档位所有参数，再合并服务速度参数。
3. 默认思考加 Fast 用独立 fast 档位，界面将它解码为 effort 为空且 fast 为真，而非新增一种思考强度。
4. 显式 variants 可能替代隐式档位，先验证开启前后的服务端可用列表；不要只看前端兜底菜单。
5. 本地启动 HTTP 接收器，使用临时 HOME、XDG 目录和私有数据库运行客户端，记录实际请求体，不用真实密钥或真实上游。
6. Node 类型剥离测试可运行 `node --experimental-strip-types --test scripts/modelSpeed.test.mjs scripts/providerStore.test.mjs`；项目显式枚举测试时要确认新用例已接入总入口。
7. 自动组合使用工作台专用命名空间（如 workbench-fast-high），与手写 high-fast 区分。每次重新生成时只将速度字段叠加到当前基础档位，不复制 fast 槽位的思考参数。

## 坑

- 选高与选快互斥 → 把服务速度误当思考强度 → 拆成两个控件，底层同时发送参数。
- 两种请求分别通过但组合失败 → 只测 high 和 fast，没有测 high-fast → 同一请求断言两个字段。
- 返回 default 却宣称 Fast 生效 → 仅确认了参数发出 → 区分传输证据与上游实际处理证据。
- 旧组合配置缺失导致只有默认能开快 → 将宿主配置缺失误当作能力不支持 → 开启时通过本机专用接口仅补目标模型组合，再查询服务端目录确认热加载完成，不禁用思考选项，也不静默降级。
- 开发接口总报模型不存在 → 路由已读取请求流，分支再次读取只剩空对象 → 复用已解析的请求；用真实 Buffer 请求流走完整中间件回归。
- 接入面板关闭后会话仍开快却看不到开关 → 显示条件只看模型能力声明 → 当前会话处于 Fast 时也必须显示关闭入口。

## 验证

- Chat Completions：low-fast 和 high-fast 分别发送 reasoning_effort 与 service_tier=fast。
- 关闭 Fast 后 high 仍为 high，且不带 Fast 参数。
- Responses API 使用 reasoning.effort；不直接套用 Chat Completions 字段。
- 配置合并和状态往返测试、类型检查、生产构建均需通过。

## 不适用

- 不保证中转站接受请求就实际提供付费加速。
- 不根据一次测速猜模型容量、服务优先级或价格。
- 不改用户真实配置验证，不在技能中存放凭据。
