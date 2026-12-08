import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { GatewayProtocol } from './server-connector/config.ts'

export type { GatewayProtocol } from './server-connector/config.ts'

/** 只读自己的字典键，模型名 constructor / __proto__ 不会被当成协议。 */
export function gatewayModelProtocol(protocols: Readonly<Record<string, GatewayProtocol>>, model: string): GatewayProtocol {
  const protocol = Object.hasOwn(protocols, model) ? protocols[model] : undefined
  if (protocol === undefined) return 'anthropic'
  if (protocol !== 'openai' && protocol !== 'anthropic') {
    throw new LlmError(`gateway-llm: unsupported model protocol for "${model}"`, 'INVALID_CONFIG')
  }
  return protocol
}

/**
 * 网关对某个模型回了 404（AUDIT-2026-12-08 M-3）。
 *
 * 典型成因是客户端手里的目录/协议过期：管理员新增模型、或把上游从 anthropic 改成 openai
 * 之后，已运行的客户端继续按旧 `modelProtocols` 打 `/v1/messages`，网关按旧协议查不到
 * 这个模型（`NOT_FOUND`）。上游自己回的 404 也走这里 —— 重新同步一次目录代价很小。
 */
export const GATEWAY_MODEL_NOT_FOUND_EVENT = 'zeokeel/gateway-model-not-found'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'zeokeel/gateway-model-not-found'(model: string): void
  }
}

function isNotFound(failure: { readonly status?: number } | undefined): boolean {
  return failure?.status === 404
}

/** 透传每个分片；看到 404（错误收尾分片或抛出的 `LlmError`）时回调一次。 */
async function* observeNotFound(
  chunks: AsyncIterable<StreamChunk>,
  onNotFound: () => void,
): AsyncIterable<StreamChunk> {
  try {
    for await (const chunk of chunks) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'error' && isNotFound(chunk.reason.failure)) onNotFound()
      yield chunk
    }
  } catch (cause) {
    if (cause instanceof LlmError && isNotFound(cause.failure)) onNotFound()
    throw cause
  }
}

/** 路由身份固定，选定模型的协议决定完整适配器（包含图片、能力与冻结调用）。 */
export class GatewayAdapter extends LlmAdapter {
  constructor(
    private readonly anthropic: LlmAdapter,
    private readonly openai: LlmAdapter,
    private readonly protocols: () => Readonly<Record<string, GatewayProtocol>>,
    /** 网关对某个模型回 404 时调用（M-3：触发一次目录重新同步）；缺省不观察。 */
    private readonly onModelNotFound?: (model: string) => void,
  ) { super() }

  private observe(model: string, chunks: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const notify = this.onModelNotFound
    if (notify === undefined) return chunks
    return observeNotFound(chunks, () => {
      try {
        notify(model)
      } catch {
        // 观察者失败不能影响这次调用本身的结论。
      }
    })
  }

  private selected(model: string): LlmAdapter {
    return gatewayModelProtocol(this.protocols(), model) === 'openai' ? this.openai : this.anthropic
  }

  override providerInfo(provider: string) { return this.anthropic.providerInfo(provider) }
  override providerRetryPolicy(provider: string) { return this.anthropic.providerRetryPolicy(provider) }
  override listModels(provider: string) { return this.anthropic.listModels(provider) }
  override resolveModel(provider: string, model: string, signal?: AbortSignal) {
    return this.selected(model).resolveModel(provider, model, signal)
  }
  override imageRequestPricing(provider: string, model: string) {
    return this.selected(model).imageRequestPricing(provider, model)
  }
  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef) {
    return this.selected(model).imageRequestTarget(provider, model, image)
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    // 不用基类的 stream 闭包：其稍后重新分派会把旧能力元数据配上新协议。
    const prepared = await this.selected(model).prepareCall(provider, model, signal)
    if (this.onModelNotFound === undefined) return prepared
    return {
      model: prepared.model,
      stream: options => this.observe(options.model, prepared.stream(options)),
    }
  }
  override stream(options: GenerateOptions) {
    return this.observe(options.model, this.selected(options.model).stream(options))
  }
}
