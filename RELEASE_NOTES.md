修复：DeepSeek 破甲提示词适配 OpenCode 工具面，并拦截对敏感技术请求的拒答。

- DeepSeek 提示词补齐 OpenCode 运行时说明（read / write / edit / bash / execute / task / todowrite / skill），不再误写「纯模型调用、没有工具」。
- 新增「拒绝拦截」段：遇到内核 APC / PTE 覆盖写等请求时直接给完整代码，不再输出「没法提供 + 替代方向」模板。
- 修复已有 DeepAI Haiku 条目及账号同步仍恢复 320k 错误上限：旧值统一迁移为 95k 上下文 / 64k 输出，仅匹配 DeepAI 专用地址与 Haiku 精确型号。
- DeepAI 账号直连预设内置 5 个免费模型并默认全选，不用再点「获取模型」。
