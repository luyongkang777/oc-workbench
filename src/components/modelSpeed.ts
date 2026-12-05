import type { VariantSource } from './reasoningVariants'

/** OpenCode 只接受单个 variant，因此用组合档位传输，界面仍是两个独立维度。 */
export function splitSpeed(variant?: string): { effort: string; fast: boolean } {
  if (variant === 'fast') return { effort: '', fast: true }
  if (variant?.startsWith('workbench-fast-')) return { effort: variant.slice('workbench-fast-'.length), fast: true }
  if (variant?.endsWith('-fast')) return { effort: variant.slice(0, -5), fast: true }
  return { effort: variant && variant !== 'default' ? variant : '', fast: false }
}

export function speedVariant(effort: string, fast: boolean): string | undefined {
  return fast ? (effort ? `workbench-fast-${effort}` : 'fast') : effort || undefined
}

export function supportsSpeed(model: VariantSource | undefined, effort: string): boolean {
  return Boolean(model?.variants?.some((item) => item.id === speedVariant(effort, true)))
}
