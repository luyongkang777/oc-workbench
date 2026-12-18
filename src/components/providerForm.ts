import {
  mergeModelIds,
  modelDisplayName,
  prettyModelName,
  validateDraft,
  type ModelOption,
  type ProviderDraft,
} from '../api/providerFormat.ts'
import { filterModels, type ModelFilter } from '../api/providerFree.ts'
import { migrateProviderLimits } from '../api/providerLimitMigration.ts'
import {
  PRESETS,
  presetById,
  presetForBaseURL,
  type ProviderPreset,
} from './providerPresetsData.ts'

/**
 * provider 表单的状态与判定（纯函数）。
 *
 * 2026-11-16 起每个模型带 `context` / `output` 两个上限：
 *   * 上游 `/models` 给了就用上游的（Command Code 的 `context_length`、
 *     zen 的 `limit.context`、DeepSeek 的 `context_window`）；
 *   * 用户可以改，改完保存会写进 `opencode.json` 的 `models.<id>.limit`；
  *   * 没给的用公开目录精确匹配；仍未知则留空，不伪造上限。
 *   * 部分中转站的 `/models` 完全不带上下文；由 API 层用公开目录精确匹配。
 *
 * 预设数据、地址反查在 `providerPresetsData.ts`（这里只保留表单逻辑，避免破 300 行墙）。
 */

// 预设相关全部从这里转出：界面与单测都只 import 这个文件，
// 拆分对调用方无感。
export {
  MAGPIE_BASE_URL,
  DEEPAI_BASE_URL,
  OPENCODE_FREE_BASE_URL,
  OPENCODE_FREE_KEY,
  OPENCODE_GO_BASE_URL,
  PRESETS,
  presetById,
  presetForBaseURL,
  MAXI_PRESET,
  WORKBUDDY_PRESET,
  GEMINI_WEB_PRESET,
  ANTIGRAVITY_PRESET,
  type ProviderPreset,
} from './providerPresetsData.ts'

export type FormState = {
  /** 正在编辑的 provider id；空字符串表示新增 */
  id: string
  name: string
  baseURL: string
  apiKey: string
  /** 界面上可见的模型（远端拉到的 ∪ 配置里已有的） */
  models: ModelOption[]
  /** 已勾选的模型 id */
  picked: string[]
  /** 拉模型后只留哪些（`'free'` = 只留免费对话模型；空串 = 全部） */
  filter: ModelFilter
  /**
   * 预设要求的请求头（模板，`{{key}}` 由外壳替换成真实 key）。
   *
   * 不显示在界面上：它跟着预设走，用户只填一次 key。
   */
  headers?: Record<string, string>
}

export const EMPTY_FORM: FormState = {
  id: '',
  name: '',
  baseURL: '',
  apiKey: '',
  models: [],
  picked: [],
  filter: '',
}

/** 未知值不写入上限；保留旧常量名供调用方使用。 */
export const DEFAULT_CONTEXT = 0
export const DEFAULT_OUTPUT = 8_192

/** 现代 GPT 模型的常见上下文（中转站 `/models` 不报时的兜底）。 */
export const LONG_CONTEXT = 1_000_000

/**
 * GPT 模型的已知上下文兜底。
 *
 * 背景：`api.xingrenserver.top` 这类中转站的 `/models` 只有 id/display_name，
 * 不带 `limit.context`。以前一律回 128k，界面上 1M 的模型全被写成 128k。
 * 这里只对「能确认是长上下文」的 GPT 家族给值，其余仍回 0（交给默认值）：
 *   * gpt-6.1-sol：上游实际是 500k（群公告「除了 6.1sol 是 500k」）；
 *   * gpt-5.5 / 5.6 / 6.x 及更高：按 1M 兜底。
 *
 * 注意：这是**建议值**，不是硬覆盖：
 *   * 上游 `/models` 明确给了 `limit.context` 时永远以上游为准；
 *   * 没有上游数据时保留配置或表单里所有正值，包括 128k。
 */
export function inferContext(modelId: string): number {
  const text = (modelId ?? '').trim().toLowerCase()
  if (!text) return 0
  if (/(^|[/:])gpt-6\.1-sol(?:[.-]|$)/.test(text)) return 500_000
  if (/(^|[/:])gpt-(?:5\.[5-9]|6(?:\.\d+)?|[7-9])(?:[.-]|$)/.test(text)) {
    return LONG_CONTEXT
  }
  return 0
}

/** 预设 → 空表单（只填 id / 名称 / 地址 / key / 过滤模式）。 */
export function presetForm(preset: ProviderPreset): FormState {
  // 自带模型的预设直接铺进表单并全选：这类通道的 /models 不可用，
  // 不铺的话用户点「获取模型」只会拿到错误，最后连保存都点不动。
  const models: ModelOption[] = (preset.models ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    context: model.context,
    output: model.output,
    contextSource: 'catalog',
    outputSource: 'catalog',
  }))
  return {
    id: preset.id,
    name: preset.name,
    baseURL: preset.baseURL,
    apiKey: preset.apiKey ?? '',
    models,
    picked: models.map((model) => model.id),
    filter: preset.filter ?? '',
    headers: preset.headers ? { ...preset.headers } : undefined,
  }
}

/** DeepSeek 官方预设（保留旧名字）。 */
export function deepseekPreset(): FormState {
  return presetForm(PRESETS[0])
}

/** 配置里的一条模型（status 接口回来的形状）。 */
export type ProviderModelLike = {
  id: string
  name?: string
  context?: number
  output?: number
  fast?: boolean
}

/** 从配置里读出来的一条 provider → 表单（key 填掩码，用户不动就沿用磁盘上的真 key）。 */
export type ProviderLike = {
  id: string
  name: string
  baseURL: string
  keyMasked: string
  models: ProviderModelLike[]
  /** 配置里已有的请求头（status 目前不回，占位给以后的来源） */
  headers?: Record<string, string>
}

export function formFromProvider(info: ProviderLike): FormState {
  // 预设的请求头按地址反查（status 不回 headers，避免把 api-key 头里的真 key 再吐一遍）；
  // 以后如果 status 带回来了，优先用配置里的那份。
  const presetHeaders = info.headers ?? presetForBaseURL(info.baseURL)?.headers
  return {
    id: info.id,
    name: info.name,
    baseURL: info.baseURL,
    apiKey: info.keyMasked,
    models: migrateProviderLimits(info.baseURL, info.models).map((model) => ({
      id: model.id,
      name: model.name || model.id,
      context: model.context || 0,
      output: model.output || 0,
      contextSource: model.context ? 'config' : undefined,
      outputSource: model.output ? 'config' : undefined,
      fast: Boolean(model.fast),
    })),
    picked: info.models.map((model) => model.id),
    // 重新打开免费池条目时要继续只显示免费模型——按地址认，不依赖 id 命名
    filter: presetForBaseURL(info.baseURL)?.filter ?? '',
    headers: presetHeaders ? { ...presetHeaders } : undefined,
  }
}

/** 表单 → 草稿（只取校验要用的四个字段）。 */
export function toDraft(form: FormState): ProviderDraft {
  return {
    id: form.id,
    name: form.name,
    baseURL: form.baseURL,
    apiKey: form.apiKey,
  }
}

/** 能不能点「获取模型」：至少得有地址和 key（掩码也算有）。 */
export function canFetchModels(form: FormState): boolean {
  return Boolean(form.baseURL.trim() && form.apiKey.trim())
}

/**
 * 保存时要带的请求头。
 *
 * 只在当前地址仍匹配某个声明了 headers 的预设时才带：
 * 用户先点 DeepAI 预设、又把地址改成别家时，不能把 DeepAI 的 api-key 头
 * 一起写给那个新地址。
 */
export function headersForSave(form: FormState): Record<string, string> | undefined {
  if (!form.headers) return undefined
  const preset = presetForBaseURL(form.baseURL)
  if (!preset?.headers) return undefined
  return { ...(form.headers ?? preset.headers) }
}

/** 能不能点「保存」：草稿合法 + 至少勾一个模型。 */
export function canSave(form: FormState): boolean {
  return validateDraft(toDraft(form)).ok && form.picked.length > 0
}

/** 保存前的错误提示（不可保存时返回原因，可保存返回 null）。 */
export function saveBlockReason(form: FormState): string | null {
  const check = validateDraft(toDraft(form))
  if (!check.ok) return check.error
  if (form.picked.length === 0) return '至少勾选一个模型（先点「获取模型」）'
  return null
}

/**
 * 界面上要显示的模型清单。
 *
 * 现在直接用 `form.models`（远端与配置已经合并进来了）；保留这个函数名，
 * 只是把「取哪些」的规则集中一处。
 */
export function visibleModels(form: FormState): string[] {
  return form.models.map((model) => model.id)
}

/** 勾选/取消勾选。 */
export function togglePicked(form: FormState, modelId: string): FormState {
  const id = modelId.trim()
  if (!id) return form
  const has = form.picked.includes(id)
  return {
    ...form,
    picked: has ? form.picked.filter((item) => item !== id) : [...form.picked, id],
  }
}

/**
 * 全选 / 全不选。
 *
 * 范围是「界面上能看到的模型」（远端 ∪ 已勾选），否则手填的模型会在全选后反而被踢掉。
 */
export function setPickedAll(form: FormState, checked: boolean): FormState {
  return { ...form, picked: checked ? visibleModels(form) : [] }
}

/**
 * 改某个模型的上下文/输出上限。
 *
 * 空值或非数字按 0 处理（保存时不写 limit），负数和超大值夹到合理范围。
 */
export function updateModelLimit(
  form: FormState,
  modelId: string,
  field: 'context' | 'output',
  raw: string,
): FormState {
  const value = Number.parseInt(raw.replace(/[^\d]/g, ''), 10)
  const safe = Number.isFinite(value) && value > 0 ? Math.min(value, 100_000_000) : 0
  return {
    ...form,
    models: form.models.map((model) =>
      model.id === modelId ? { ...model, [field]: safe, [`${field}Source`]: safe ? 'manual' : undefined } : model,
    ),
  }
}

/**
 * 开启 / 关闭某条模型的 Fast 服务档位。
 *
 * 保存时会写成 `variants.fast = { service_tier: "fast" }`；关掉时只删这一个
 * 档位，不碰用户手写的 low/high/max 或其它 variants。
 */
export function updateModelFast(form: FormState, modelId: string, fast: boolean): FormState {
  return {
    ...form,
    models: form.models.map((model) =>
      model.id === modelId ? { ...model, fast } : model,
    ),
  }
}

/** 一条模型的最终上下文：只使用有依据的值，不按家族猜测。 */
export function effectiveContext(model: ModelOption): number {
  if (model.context > 0) return model.context
  return DEFAULT_CONTEXT
}

/**
 * 一条模型的最终输出上限。
 *
 * **0 表示「上游没给，别瞎写」**：opencode 不写 `limit.output` 时会用模型自己的上限；
 * 以前这里回落到 8192，等于把 Claude 这类 64k 输出的模型截断到 8k。
 */
export function effectiveOutput(model: ModelOption): number {
  return model.output > 0 ? model.output : 0
}

/**
 * 拉取成功后应用结果。
 *
 * 规则：
 *   * 已有模型保留「名字」（用户可能改过），但**上下文/输出以本次上游为准**——
 *     这正是「1M 的模型别显示成 128k」要修的事；
 *   * 新模型直接用上游给的元数据；
 *   * 首次拉取且还没勾选时默认全选。
 */
export function applyRemoteModels(form: FormState, remote: ModelOption[]): FormState {
  // 先按预设的过滤模式裁剪远端清单：免费池会把付费模型一起返回，
  // 不裁就会让用户在「免费」这一条里勾到要钱的模型（第一次发消息就 402）。
  const allowed = filterModels(remote, form.filter)
  // **保护：过滤后一个都没剩、但表单里本来有模型 —— 绝不能把清单清空。**
  // 触发场景都是实测过的：上游某次没带 free / 没带 cost 标记（接口变更、走了别的镜像），
  // 或返回空清单（接口抽风）。这时如果按过滤结果写回，表单就剩 0 个模型，
  // 用户接着点「保存」→ 配置里那条 provider 的 models 被整段删光，模型凭空消失。
  // 保留原样最安全：用户还能手动取消勾选，也能看到旧模型继续用。
  if (form.filter !== '' && allowed.length === 0 && form.models.length > 0) {
    return form
  }
  const byId = new Map(form.models.map((model) => [model.id, model]))
  for (const item of allowed) {
    const existing = byId.get(item.id)
    byId.set(item.id, {
      id: item.id,
      // 名字以上游为准：配置里存的名字是保存时按「模型名 (商家名)」自动拼的，
      // 不是用户的创作，所以上游改名（Flash → Flash 2）就该跟着变。
      // 以前用「旧名 != id」判断「用户改过」——保存后的名字永远带括号、条件永远成立，
      // 结果上游改名后界面一辈子显示旧名（实测确认）。
      // 上游没给 name 时才退回旧名，最后才按 id 拆词。
      name: item.name || existing?.name || prettyModelName(item.id),
      // 新元数据优先，无法获取时保留已有配置。
      context: item.context > 0 ? item.context : existing?.context || 0,
      output: item.output || existing?.output || 0,
      contextSource: item.context > 0 ? item.contextSource || 'api' : existing?.contextSource,
      outputSource: item.output > 0 ? item.outputSource || 'api' : existing?.outputSource,
      free: item.free,
      type: item.type,
      // 上游 `/models` 不报 Fast；重新拉取时保留用户在这条上的开关
      fast: item.fast ?? existing?.fast ?? false,
    })
  }
  // 并集是给「远端漏报某些模型」的中转站用的；但**过滤模式下不能并旧清单**——
  // 旧清单里可能躺着付费模型（用户先按「全部」拉过一次），并进来就又混进免费这一条了。
  const merged =
    form.filter === ''
      ? mergeModelIds(allowed.map((item) => item.id), form.models.map((item) => item.id))
      : allowed.map((item) => item.id)
  const models = merged
    .map((id) => byId.get(id))
    .filter((item): item is ModelOption => Boolean(item))
  // 已勾选的模型可能被过滤掉（从「全部」切到「只免费」）：收敛一次，
  // 否则保存会把看不见的付费模型一起写进配置。
  const visible = new Set(models.map((model) => model.id))
  const picked = form.picked.filter((id) => visible.has(id))
  return {
    ...form,
    models,
    picked: picked.length > 0 ? picked : models.map((model) => model.id),
  }
}

/**
 * 保存时提交的模型清单：只取勾选的，名字统一成「模型名 (商家名)」。
 */
export function toSaveModels(
  form: FormState,
  providerName: string,
): Array<{ id: string; name: string; context: number; output: number; fast: boolean }> {
  const name = providerName.trim() || form.name.trim() || form.id.trim()
  return form.models
    .filter((model) => form.picked.includes(model.id))
    .map((model) => ({
      id: model.id,
      // 上游给的 name 已经像人话就沿用它，否则按 id 拆
      name: modelDisplayName(model.name || model.id, name),
      context: effectiveContext(model),
      output: effectiveOutput(model),
      fast: Boolean(model.fast),
    }))
}
