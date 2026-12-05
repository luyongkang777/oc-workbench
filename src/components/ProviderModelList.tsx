import { effectiveContext } from './providerForm'
import type { ProviderController } from '../hooks/useProviderPanel'

type Props = {
  controller: ProviderController
}

const sourceName = { api: '接口返回', catalog: '目录参考', config: '已保存', manual: '手动设置' }

/** 模型清单：勾选 + 上下文/输出可编辑（单独成文件，保持面板主体 ≤300 行）。 */
export default function ProviderModelList({ controller }: Props) {
  const { form, models } = controller
  if (models.length === 0) return null
  return (
                  <div className="provider-models">
                    <div className="provider-models-head">
                      <span>
                        模型（已选 {form.picked.length} / 共 {models.length}）
                      </span>
                      <span className="provider-models-actions">
                        <button
                          type="button"
                          className="provider-btn"
                          onClick={() => controller.selectAll(true)}
                          disabled={controller.busy || form.picked.length === models.length}
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          className="provider-btn"
                          onClick={() => controller.selectAll(false)}
                          disabled={controller.busy || form.picked.length === 0}
                        >
                          取消全选
                        </button>
                      </span>
                    </div>
                    <div className="provider-models-grid">
                      {form.models.map((model) => (
                        <div key={model.id} className="provider-model">
                          <label className="provider-model-pick">
                            <input
                              type="checkbox"
                              checked={form.picked.includes(model.id)}
                              onChange={() => controller.toggle(model.id)}
                            />
                            <span className="provider-model-name" title={model.id}>
                              {model.name || model.id}
                            </span>
                          </label>
                          <label className="provider-model-limit" title="上下文长度（token）">
                            <span>上下文{model.contextSource ? `（${sourceName[model.contextSource]}）` : ''}</span>
                            <input
                              className="provider-input provider-limit-input"
                              inputMode="numeric"
                              placeholder="未提供"
                              value={effectiveContext(model) > 0 ? String(effectiveContext(model)) : ''}
                              onChange={(event) =>
                                controller.limit(model.id, 'context', event.target.value)
                              }
                            />
                          </label>
                          <label className="provider-model-limit" title="单次输出上限（token）">
                            <span>输出{model.outputSource ? `（${sourceName[model.outputSource]}）` : ''}</span>
                            <input
                              className="provider-input provider-limit-input"
                              inputMode="numeric"
                              placeholder="未提供"
                              value={model.output > 0 ? String(model.output) : ''}
                              onChange={(event) =>
                                controller.limit(model.id, 'output', event.target.value)
                              }
                            />
                          </label>
                          <label
                            className="provider-model-limit provider-model-fast"
                            title="Fast 服务档位：请求带 service_tier=fast，中转站支持时明显更快"
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(model.fast)}
                              onChange={(event) =>
                                controller.fast(model.id, event.target.checked)
                              }
                            />
                            <span>快速</span>
                          </label>
                        </div>
                      ))}
                    </div>
                  </div>
  )
}
