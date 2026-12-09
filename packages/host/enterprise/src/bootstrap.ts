import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { subscribeSession } from './session-service.ts'
import { createSessionEpoch } from './session-epoch.ts'
import { getBootstrap } from './server-connector/bootstrap.ts'
import { AuthError } from './server-connector/auth.ts'
import { GATEWAY_LLM_ROW_ID, TOKEN_ENV } from './gateway-contract.ts'
import type { Session } from './server-connector/config.ts'
import { gatewayProtocol, gatewayProtocols } from './model-protocol.ts'
import { syncClientPlugins } from './client-plugin-provisioning.ts'
import { GATEWAY_MODEL_NOT_FOUND_EVENT } from './gateway-adapter.ts'

/** Stable Cordis plugin name. */
export const name = 'bootstrap'

/** Services consumed: settings writes and the session being synced. */
export const inject = ['settings', 'zeokeelSession']

const GATEWAY_LLM_NS = GATEWAY_LLM_ROW_ID as SettingsNamespace
const AGENT_DEFAULT_MODEL_NS = 'agent-default-model' as SettingsNamespace
const WEB_SEARCH_DEEPSEEK_NS = 'web-search-deepseek' as SettingsNamespace

/**
 * 目录定时重拉间隔（AUDIT-2026-12-08 M-3）。此前只在会话事件（登录/恢复/换账号）时拉
 * 一次：新增模型要重登才可见，管理员改了上游协议后已运行的客户端继续按旧协议请求 ⇒ 404。
 */
export const CATALOG_REFRESH_INTERVAL_MS = 5 * 60_000
/** 焦点/404 触发的重拉与上一次同步之间的最短间隔（防止切窗口或连续失败刷屏）。 */
export const CATALOG_REFRESH_MIN_GAP_MS = 30_000

/**
 * `sync` 的两个独立维度（AUDIT-2026-12-08 M-3 回归修复）。
 *
 * `applyDefaultModel` 必须与"拉目录"分开：`agent-default-model` 这个 namespace 既承载
 * 服务端下发的默认模型，**也是用户在模型选择器里保存的选择**（`session-controller.selectModel`
 * → `agentDefaultModel.saveSelection` 写同一个 profile entry）。目录重拉（定时/焦点/404）
 * 若照旧无条件 `settings.replace`，就会把用户刚选的模型/思考强度静默改回服务端默认；
 * 而"服务端改了 default_model"的生效点按既有语义是登录/换会话（本维度为 true 的那条路径）。
 */
interface SyncOptions {
  /**
   * 是否把服务端 `default_model` / `default_thinking_level` 写进 `agent-default-model`。
   * 会话事件（登录/恢复/换账号）为 true；目录重拉为 false。缺省 true（保持会话事件语义）。
   */
  readonly applyDefaultModel?: boolean
  /** 是否触发客户端插件分发；只有会话事件那一次为 true（下载 + 安装是登录时的事）。 */
  readonly provisionPlugins?: boolean
}

/** `desktopRuntime` 里本插件用到的那一面（无头组合/测试替身可以没有）。 */
interface FocusSource {
  onWindowFocus?(listener: () => void): () => void
}

/** The provider route the `llm-deepseek` adapter registers (gateway repoints its base URL). */
const DEEPSEEK_PROVIDER = 'deepseek-official'

/**
 * Extract the server-configured output cap from a model's `default_params`
 * JSON (`{"max_output": N}`). The gateway injects this cap only when the
 * client omits `max_tokens`; mapping it onto the catalog model's `maxTokens`
 * makes the client send exactly the server-configured value (M5) instead of
 * its own 256k default, so the server-side cap actually applies.
 */
export function maxOutputFromDefaultParams(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const value = JSON.parse(raw) as { max_output?: unknown }
    if (typeof value.max_output === 'number' && Number.isFinite(value.max_output) && value.max_output > 0) {
      return Math.floor(value.max_output)
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Validate and project the server-delivered input modalities (0058).
 * Invalid/empty values yield undefined (the llm-deepseek settings schema then
 * defaults to text-only), so a misconfigured server can never inject an
 * unknown modality that would invalidate the whole settings section.
 */
export function resolveInputModalities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const filtered = raw.filter((m): m is string => m === 'text' || m === 'image')
  if (filtered.length === 0) return undefined
  return [...new Set(filtered)]
}

/**
 * Project a gateway session onto the DSH model settings: the gateway model
 * catalog drives the `llm-deepseek` models list, and the gateway default model
 * becomes the Agent default. Clearing the session resets both to composition
 * defaults.
 */
export function apply(ctx: Context): void {
  // Z2-01：会话代际守卫（唯一实现见 session-epoch.ts）。
  //
  // `sync` 的第一次 await 是 `getBootstrap`（fetchJSON 缺省 15s 超时）。期间用户可能
  // 已经登出、甚至登录到**另一台**服务端 —— 迟到的响应会把上一台的模型目录/默认模型/
  // 搜索地址写进当前会话，而 `ZEOKEEL_GATEWAY_TOKEN` 已经是新服务端的令牌
  // （`gateway-model.ts` 先落地）⇒ 一次 web 搜索就把新会话的 bearer 发到旧服务端的
  // `/v1/messages`。所以每个 await 之后都要重新问一次"我还是最新那一代吗"。
  const epochs = createSessionEpoch()
  // M-3：定时/焦点/404 重拉复用同一个 `sync` 与同一套代际守卫；只有会话事件那一次
  // 才触发客户端插件分发（下载 + 安装是登录时的事，不随每次重拉重复）。
  let currentSession: Session | null = null
  let lastSyncAt = Number.NEGATIVE_INFINITY
  let inFlight = 0

  const sync = async (session: Session | null, options: SyncOptions = {}): Promise<void> => {
    const applyDefaultModel = options.applyDefaultModel ?? true
    const provisionPlugins = options.provisionPlugins ?? true
    const epoch = epochs.begin()
    lastSyncAt = Date.now()
    if (session === null) {
      await ctx.settings.replace(AGENT_DEFAULT_MODEL_NS, {})
      if (!epochs.isCurrent(epoch)) return
      await ctx.settings.replace(GATEWAY_LLM_NS, {})
      if (!epochs.isCurrent(epoch)) return
      await ctx.settings.replace(WEB_SEARCH_DEEPSEEK_NS, {})
      return
    }
    try {
      const { config: cfg } = await getBootstrap(session)
      if (!epochs.isCurrent(epoch)) return
      // 服务端下发的思考强度(2026-08):llm-deepseek 适配器的
      // connection.defaults.reasoningEffort 来自 settings(off|low|high|max),
      // 这是实际生效点;同时写 agent-default-model 保持 UI 展示一致。
      const reasoningEffort = cfg.web?.default_thinking_level
      await ctx.settings.update(GATEWAY_LLM_NS, {
        // 每次给全部模型写入选择，旧服务端目录也覆盖同名模型的旧协议。
        modelProtocols: Object.fromEntries(cfg.models.map(model => [model.id, gatewayProtocol(model)])),
        models: cfg.models.map((m) => {
          const maxTokens = maxOutputFromDefaultParams(m.default_params)
          const inputModalities = resolveInputModalities(m.input_modalities)
          return {
            id: m.id,
            name: m.display_name,
            ...maxTokens === undefined ? {} : { maxTokens },
            // 0058:图片支持配置随模型清单下发;缺失 = 仅 text(适配器据此
            // 拒绝图片输入,与服务端「配置未下发」时旧行为一致)。
            ...inputModalities === undefined ? {} : { inputModalities },
          }
        }),
        ...reasoningEffort ? { reasoningEffort } : {},
      })
      if (!epochs.isCurrent(epoch)) return
      // 目录重拉不写 `agent-default-model`：那个 entry 同时是用户保存的默认模型（见 SyncOptions）。
      if (applyDefaultModel) {
        const defaultModel = cfg.models.find(model => model.id === cfg.default_model)
        const defaultReasoningEffort = defaultModel !== undefined && gatewayProtocol(defaultModel) === 'anthropic'
          ? reasoningEffort : undefined
        await ctx.settings.replace(AGENT_DEFAULT_MODEL_NS, {
          provider: DEEPSEEK_PROVIDER,
          model: cfg.default_model,
          ...defaultReasoningEffort ? { reasoningEffort: defaultReasoningEffort } : {},
        })
        if (!epochs.isCurrent(epoch)) return
      }
      // 原生网页搜索是独立的 Messages 服务，不支持 Chat Completions 的原生搜索工具。
      // 优先默认模型，否则选择可用的 Anthropic 模型；没有时用不可解析端点使
      // provider.available() 为 false，避免错误协议请求或回落官方端点携带网关令牌。
      const searchModel = cfg.models.find(model => model.id === cfg.default_model && gatewayProtocols(model.protocols).includes('anthropic'))
        ?? cfg.models.find(model => gatewayProtocols(model.protocols).includes('anthropic'))
      const searchProvider = cfg.web?.search_provider ?? 'auto'
      // 搜索关闭时把 baseURL 置空:web-search-deepseek 的 available() 要求
      // URL.canParse(baseURL),空串会让 provider 明确不可用,而不是回落官方端点。
      const searchEnabled = searchProvider !== 'off' && searchModel !== undefined
      await ctx.settings.update(WEB_SEARCH_DEEPSEEK_NS, {
        apiKeyEnv: TOKEN_ENV,
        baseURL: searchEnabled ? `${session.serverURL.replace(/\/+$/, '')}/v1` : '',
        model: searchModel?.id ?? cfg.default_model,
      })
      // 全局客户端插件（2026-11）：设置写完之后再触发，且**不等待** —— 下载 + pnpm
      // 安装可能要几秒，不能挡住模型/bootstrap 设置流程。模块内部吞掉所有失败并
      // 记日志（下次登录重试）；这里的 catch 只是最后一道保险。
      if (!epochs.isCurrent(epoch) || !provisionPlugins) return
      void syncClientPlugins(ctx, session, cfg.plugins).catch((cause) => ctx.logger.error(cause))
    } catch (cause) {
      // 迟到的失败同样不能落地（否则一次早已作废的 bootstrap 失败会把当前会话的
      // 状态改掉，甚至清掉别人的会话）。
      if (!epochs.isCurrent(epoch)) return
      // M2: a revoked/expired/disabled session must not linger. Clear it so
      // the auth-gate tripwire reloads the window into the login page.
      //
      // R22-V1-N3（同族收口）：`session` 是**订阅那一刻**的那一份，而 `sync` 里有
      // await —— 期间用户可能已经重新登录。无条件 `clear()` 会把新登录一起清掉
      // （与 auth-gate 的迟到 401 同一签名）⇒ 由会话服务判定"还是不是同一位"。
      //
      // Z2-01：这里的两把尺子量的是**同一件事**（这次响应属于哪一代会话），只是
      // 判据不同 —— 代际（上一行）判"期间是否又开始了新的一次同步"，令牌判"当前
      // 会话是否就是发起这次请求的那一个"。两者都要过：代际挡住"同令牌重登"，
      // 令牌挡住"代际看不出的一次换人"。代际的唯一实现见 session-epoch.ts。
      if (cause instanceof AuthError && cause.kind === 'auth_expired') {
        ctx.zeokeelSession.clearIfCurrent(session.token)
        return
      }
      ctx.logger.error('zeokeel bootstrap sync failed')
      ctx.logger.error(cause)
    }
  }

  /**
   * 重拉当前会话的目录。会话事件触发的同步还没落地时不插队：新的一代会把它作废，
   * 而它负责的插件分发也会跟着被丢掉。
   *
   * 只刷新目录相关 settings（`GATEWAY_LLM_NS` 的 models/modelProtocols、web-search），
   * **不重放**服务端默认模型（`agent-default-model` 是用户保存的选择，见 SyncOptions）；
   * 也不触发客户端插件分发（那是登录时的事）。
   * @param throttled - 焦点/404 触发时为 true（受最短间隔约束）；定时器为 false。
   */
  const refresh = (throttled: boolean): void => {
    const session = currentSession
    if (session === null || inFlight > 0) return
    if (throttled && Date.now() - lastSyncAt < CATALOG_REFRESH_MIN_GAP_MS) return
    inFlight += 1
    void sync(session, { applyDefaultModel: false, provisionPlugins: false })
      .catch((cause) => ctx.logger.error(cause))
      .finally(() => { inFlight -= 1 })
  }

  // 注册顺序：自定义事件先于 subscribeSession（后者在恢复已完成时会同步补发一次会话事件）。
  ctx.on(GATEWAY_MODEL_NOT_FOUND_EVENT, () => { refresh(true) })
  ctx.effect?.(() => {
    const timer = setInterval(() => { refresh(false) }, CATALOG_REFRESH_INTERVAL_MS)
    ;(timer as { unref?: () => void }).unref?.()
    return () => { clearInterval(timer) }
  })
  const runtime = ctx.get?.('desktopRuntime') as FocusSource | undefined
  if (typeof runtime?.onWindowFocus === 'function') {
    ctx.effect?.(() => runtime.onWindowFocus!(() => { refresh(true) }))
  }

  // subscribeSession 而不是裸 ctx.on：`restore()` 在 SessionService 构造期就启动，
  // 完成时机与插件装载顺序无关 —— 恢复型启动下首个会话事件可能早于本插件 apply，
  // 裸订阅会整个漏掉它（2026-09-05 现场：旧会话下视觉模型缺 inputModalities、
  // 上传图片被拒，重新登录即恢复，根因就是这次同步没跑）。
  subscribeSession(ctx, (session) => {
    currentSession = session
    inFlight += 1
    // 登录/恢复/换会话：服务端默认模型在这里落地（目录重拉不再碰它）。
    void sync(session).catch((cause) => ctx.logger.error(cause)).finally(() => { inFlight -= 1 })
  })
}
