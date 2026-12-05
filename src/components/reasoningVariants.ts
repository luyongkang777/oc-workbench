/**
 * 思考强度档位的兜底表（纯函数，node 里能直接单测）。
 *
 * 背景：档位原本来自 `GET /api/model` 返回的 `variants`，而 `variants` 又来自
 * `opencode.json` 里每个模型的 `variants` 声明。结果是**配置里没写就一个档位都没有**，
 * 换一台电脑 / 云端把配置重写一遍，下拉就退回「默认」或只给 low/medium/high，
 * 看起来像模型不支持最高档。
 *
 * 2026-11-29 第二版修正（重要）：上一版写成「配置有 variants 就完全听配置」，
 * 结果笔记本那份配置只声明了 low/medium/high，兜底表被整个跳过，界面照样没有 max。
 * 这不是用户要的「不跟 json 走」。现在改成**兜底表当家**，配置只用来补充额外档位。
 *
 * 后端仍会硬校验：模型没在配置里声明 max 时传 `#max` 会 400
 * `Variant unavailable for <provider>/<model>: max`。界面能选、后端肯收是两件事，
 * 用户已确认选到不支持的就照常报错，不做静默降级。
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

/**
 * 标准档位顺序。所有模型的档位都按这个顺序排，配置里多出来的档位插到对应位置，
 * 认不出的排最后——避免下拉顺序随配置乱跳。
 */
const ORDER: string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'fast', 'ultrafast']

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

  // 五档家族：GPT / Claude / Gemini
  if (/(gpt|claude|gemini)/.test(t)) return LMHHX
  // o1/o3/o4 这类推理模型
  if (/(^|[^a-z])o[1-9]/.test(t)) return LMHHX

  // 三档家族：DeepSeek / GLM / Kimi / MiniMax / Qwen / Hunyuan / Hy
  if (/(deepseek|glm|kimi|minimax|qwen|hunyuan)/.test(t)) return LHV
  if (/(^|[^a-z])hy[0-9]/.test(t)) return LHV

  return null
}

/** 按标准顺序排序；标准表里没有的排最后，并保持它们原来的相对顺序。 */
function sortByOrder(list: ReasoningVariant[]): ReasoningVariant[] {
  return list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ia = ORDER.indexOf(a.item.id)
      const ib = ORDER.indexOf(b.item.id)
      // 认不出的档位（-1）统一排最后，不用 -1 参与比较
      const ka = ia < 0 ? ORDER.length + a.index : ia
      const kb = ib < 0 ? ORDER.length + b.index : ib
      return ka - kb
    })
    .map(({ item }) => item)
}

/**
 * 这个模型该显示哪些档位。
 *
 * 顺序：**先按家族给默认档位**，再把配置里多出来的档位合并进来，最后按标准顺序排。
 * 这样无论本机配置写没写、写了几档，界面都稳定显示完整档位；
 * 同时保住「某个模型想额外开一档」的能力（比如配置里有 `none`、`minimal`）。
 *
 * @param model 当前模型（`variants` 可能为空）
 * @returns 模型没给时返回空数组（调用方据此判断"还没选模型"）
 */
export function reasoningVariants(model: VariantSource | null | undefined): ReasoningVariant[] {
  if (!model) return []

  const text = `${model.id} ${model.name ?? ''}`
  const ids = familyOf(text) ?? LHV

  // 家族默认档位：保证低/高/最高（或五档）一定在
  const merged: ReasoningVariant[] = ids.map((id) => ({ id }))
  const seen = new Set(ids)

  // 配置里的档位合并进来（重复的用家族那份，保留它的 settings）
  for (const item of model.variants ?? []) {
    if (!item || !item.id || seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }

  return sortByOrder(merged)
}

/**
 * 这个档位 id 是否在列表里。
 *
 * 用途：会话里记着的档位可能来自另一台机器的配置（那边给 glm 开了 xhigh），
 * 本机兜底表里没有它时，界面不该把它渲染成一个能选中却不存在的档位。
 */
export function hasVariant(list: ReasoningVariant[], id: string): boolean {
  if (!id) return false
  return list.some((item) => item.id === id)
}
