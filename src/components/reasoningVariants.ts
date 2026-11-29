/**
 * 思考强度档位的兜底表（纯函数，node 里能直接单测）。
 *
 * 背景：档位原本来自 `GET /api/model` 返回的 `variants`，而 `variants` 又来自
 * `opencode.json` 里每个模型的 `variants` 声明。结果是**配置里没写就一个档位都没有**，
 * 换一台电脑 / 云端把配置重写一遍，下拉就退回「默认」，看起来像模型不支持。
 * 实测（2026-11-29）：后端会硬校验——模型没声明 max 时传 `#max` 直接 400
 * `Variant unavailable for workbuddy/hy3: max`。所以界面能不能选、后端肯不肯收
 * 是两件事，兜底表只解决前者，后者仍以配置为准（用户已确认：选到不支持的档位照常报错）。
 *
 * 规则：
 *   1. 模型自己声明了 variants，就用它（配置优先，允许单独给某个模型开非标准档位）；
 *   2. 没声明就按家族名给一套默认，不再出现「空档位」的按钮；
 *   3. 家族名认不出来，给最常见的三档 low/high/max —— 宁可多给，选到不支持的会报错，
 *      但先让人有点东西可选，比整个下拉点不开强。
 */

/** 一条档位（形状与 /api/model 的 variants 对齐）。 */
export type ReasoningVariant = {
  id: string
  name?: string
  settings?: Record<string, unknown>
}

/** 判定需要的最小形状（不依赖 ModelInfo，方便单测）。 */
export type VariantSource = {
  id: string
  name?: string
  variants?: ReasoningVariant[]
}

/** 三档：低 / 高 / 最高。DeepSeek、Kimi、GLM、MiniMax 这类都按这个来。 */
const LHV: string[] = ['low', 'high', 'max']

/** 五档：低 / 中 / 高 / 极高 / 最高。GPT、Claude、Gemini 这类。 */
const LMHHX: string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * 家族识别：按模型 id / 名字里的关键词。
 *
 * 匹配用 `includes` 之类的宽松写法，所以 providerID 前缀、版本号后缀都不影响。
 */
function familyOf(text: string): string[] | null {
  const t = text.toLowerCase()

  // 五档家族：GPT / Claude / o 系列 / Gemini
  if (/(gpt|claude|gemini)/.test(t)) return LMHHX
  if (/(^|[^a-z])o[1-9]/.test(t)) return LMHHX

  // 三档家族：DeepSeek / GLM / Kimi / MiniMax / Qwen / Hunyuan / Hy
  if (/(deepseek|glm|kimi|minimax|qwen|hunyuan)/.test(t)) return LHV
  if (/(^|[^a-z])hy[0-9]/.test(t)) return LHV

  return null
}

/**
 * 这个模型该显示哪些档位。
 *
 * @param model 当前模型（`variants` 可能为空）
 * @returns 模型没给时返回空数组（调用方据此判断"还没选模型"）；
 *          选了模型但没声明档位，至少返回一条，不再让按钮点不开
 */
export function reasoningVariants(model: VariantSource | null | undefined): ReasoningVariant[] {
  if (!model) return []
  // 配置里声明过就完全听配置的：用户可以给某个模型单独定制档位
  if (model.variants && model.variants.length > 0) return model.variants

  const text = `${model.id} ${model.name ?? ''}`
  const ids = familyOf(text) ?? LHV
  return ids.map((id) => ({ id }))
}

/**
 * 这个档位 id 是否在列表里。
 *
 * 用途：会话里记着的档位可能来自另一台机器的配置（那边给 glm 开了 max），
 * 本机兜底表里没有它时，界面不该把它渲染成一个能选中却不存在的档位。
 */
export function hasVariant(list: ReasoningVariant[], id: string): boolean {
  if (!id) return false
  return list.some((item) => item.id === id)
}
