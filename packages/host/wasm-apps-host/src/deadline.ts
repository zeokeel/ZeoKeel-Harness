/**
 * 把一个**不一定尊重 AbortSignal** 的 promise 绑到 signal 上（AUDIT-2026-12-08 P1-3）。
 *
 * 为什么需要：出站预算不能依赖适配器（或注入的 proof 提供者）是否真的看 signal ——
 * proof 签发挂住时，修前 handler/open-gate 会永远等下去，而预算 promise 到点 reject
 * 却无人处理 ⇒ unhandledRejection ⇒ 桌面壳 installFailLoud 让整个客户端退出。
 *
 * 落败的一方（signal 先到后原 promise 才 reject）会被消费掉，绝不留下未处理的 rejection。
 *
 * @module @zeokeel/dsh-wasm-apps-host/deadline
 */

/**
 * 与 signal 竞速。
 * @param promise - 被等待的操作。
 * @param signal - 截止信号（abort ⇒ 以 `message` reject）。
 * @param message - 截止时的错误文案（进 warn / 错误页 detail）。
 * @returns 原结果，或截止时 reject。
 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  promise.catch(() => {})
  if (signal.aborted) return Promise.reject(new Error(message))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(new Error(message)) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(cause instanceof Error ? cause : new Error(String(cause)))
      },
    )
  })
}
