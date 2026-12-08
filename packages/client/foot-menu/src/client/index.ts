/**
 * 客户端半边：字典 + 提供 `zeokeelFootMenu` 服务 + 注册**唯一**一个底部座位占用者。
 *
 * 座位（`sidebar.footer.action`）以前有五个占用者（定时任务 / 能力中心 / 连接器 /
 * 浏览器 / 应用中心，各一整行）。现在只有这一个：它渲染「更多」行 + 向上浮层，
 * 条目由兄弟插件经 `zeokeelFootMenu` 登记（见 `contract.ts`）。
 *
 * 纪律：运行时的值导入只允许平台模块表里的包；`@deepseek-ai/*` 与兄弟包一律 type-only
 * 进入（跨插件协作只走 Cordis 服务与槽位）。
 *
 * @module @zeokeel/dsh-foot-menu/client
 */

import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the slot runtime props + SlotMap into this compilation face.
import type {} from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: declares the sidebar foot action slot contract (`sidebar.footer.action`)
// and its `wide` runtime prop.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createFootMenuService, installFootMenu } from './contract.ts'
import { FootMenuRow } from './FootMenuRow.tsx'
import { en, setActiveLocale, t, type FootMenuKey, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Foot lane copy. */
    'foot-menu': FootMenuKey
  }
}

/** Stable Cordis plugin name for the foot lane client half. */
export const name = 'zeokeel-foot-menu-client'

/** Locale namespace owning the foot lane copy. */
const LOCALE_NS = 'foot-menu'

/** Services required: the slot registry (the single foot seat) and locale. */
export const inject = ['slots', 'locale']

// 类型出口（**必须显式再导出**）：消费者用 `import type {} from
// '@zeokeel/dsh-foot-menu/client'` 取 `declare module '@deepseek-ai/cordis'` 的
// `Context` 合并，而那个合并住在 `./contract.ts`。`apply` 的实现体里对
// contract 的引用会被声明生成擦掉，若不在这里再导出，`index.d.ts` 就不再引用
// contract.d.ts —— 消费者编译期拿不到 `ctx.zeokeelFootMenu`（TS2339），而运行时
// 一切正常（最难查的一类漂移）。
export type { FootMenuEntry, FootMenuService } from './contract.ts'

function openSettingsFromLauncher(): boolean {
  if (typeof document === 'undefined') return false
  const triggers = [...document.querySelectorAll('button[aria-haspopup="menu"]')]
    .filter(button => ['账号菜单', 'Account menu'].includes(button.getAttribute('aria-label') ?? ''))
  for (const trigger of triggers) {
    const internals = trigger as unknown as Record<string, unknown>
    const fiberKey = Object.keys(internals).find(key => key.startsWith('__reactFiber$'))
    if (fiberKey === undefined) continue
    let fiber = internals[fiberKey] as { memoizedProps?: unknown, return?: unknown } | null
    let depth = 0
    while (fiber !== null && depth < 40) {
      const props = fiber.memoizedProps as { openSettings?: unknown } | null | undefined
      if (props !== null && props !== undefined && typeof props.openSettings === 'function') {
        props.openSettings()
        return true
      }
      fiber = (fiber.return ?? null) as { memoizedProps?: unknown, return?: unknown } | null
      depth += 1
    }
  }
  return false
}

/**
 * Open the upstream settings modal through the official `settings.launcher`
 * menu. The account trigger itself is hidden (it duplicates our 更多 row), so
 * this is the only user-visible path: click the hidden trigger, then its
 * `设置` menu item. The menu is made invisible for the bridge so a stray
 * popover never flashes at the hidden anchor.
 */
function openOfficialSettings(): void {
  if (typeof document === 'undefined') return
  if (openSettingsFromLauncher()) return
  const trigger = [...document.querySelectorAll('button[aria-haspopup="menu"]')]
    .find(button => ['账号菜单', 'Account menu'].includes(button.getAttribute('aria-label') ?? '')) as HTMLButtonElement | undefined
  if (trigger === undefined) return
  const style = document.createElement('style')
  style.setAttribute('data-zeokeel-settings-bridge', '')
  style.textContent = 'html[data-zeokeel-settings-bridge] [role="menu"]{visibility:hidden !important}'
  document.head.append(style)
  document.documentElement.setAttribute('data-zeokeel-settings-bridge', '')
  let finished = false
  const cleanup = (): void => {
    if (finished) return
    finished = true
    document.documentElement.removeAttribute('data-zeokeel-settings-bridge')
    style.remove()
  }
  const clickItem = (attempt = 0): void => {
    // Scope to the official menu: our own foot menu also has a 设置 item and
    // its id starts with `zeokeel-foot-menu-`; clicking it here would recurse.
    const menu = [...document.querySelectorAll('[role="menu"]')]
      .find(candidate => !candidate.id.startsWith('zeokeel-foot-menu-'))
    const item = menu === undefined ? undefined : [...menu.querySelectorAll('[role="menuitem"]')]
      .find(candidate => /^(设置|Settings)(?:\s|$)/u.test((candidate.textContent ?? '').trim())) as HTMLElement | undefined
    if (item !== undefined) {
      item.click()
      cleanup()
      return
    }
    if (attempt < 40) {
      setTimeout(() => clickItem(attempt + 1), 25)
      return
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    cleanup()
  }
  trigger.click()
  clickItem()
}

/**
 * Open the official Schedule manager (registered in `main` under key
 * `schedules`). The official sidebar row is hidden by this plugin, so the
 * click is the supported way to select that panel without duplicating it.
 */
function openOfficialSchedulePanel(): void {
  if (typeof document === 'undefined') return
  const rows = [...document.querySelectorAll('button')].filter(button =>
    [...button.classList].some(token => token === 'panelRow' || token.endsWith('_panelRow')))
  const label = t('footMenu.schedule')
  const target = rows.find(button => button.getAttribute('aria-label') === label)
  // 找不到官方行时不要先关掉当前面板：那会让用户“点一下只剩空白”。
  if (target === undefined) return
  // 官方面板走 layout，而本产品的 panel-surface 用 html[data-dsh-panel-active]
  // 让位主列：不先关掉当前桌面面板，官方页会被 stylesheet 的 :not(...) 规则隐藏，
  // 表现为“点了没反应”。广播一个 null 激活事件让 panel-surface 走 close()。
  document.dispatchEvent(new CustomEvent('dsh-panel-activate', { detail: null }))
  target.click()
}

/**
 * Register the foot lane: the one sidebar foot occupant plus the `zeokeelFootMenu`
 * registry every sibling panel entry registers into.
 * @param ctx - browser Cordis context.
 */
/**
 * Hide official client chrome that this product replaces. Exported for jsdom
 * regression tests: callers pass the document to keep the effect testable.
 *
 * - `sidebar.panellist` rows for 自动化任务 / 插件 (duplicate product entries);
 * - official AccountMenu's 登录 / 退出登录 / 意见反馈 items;
 * - settings navigation entries for 模型 / 内置插件.
 */
export function installProductChromeHiding(doc: Document): () => void {
  hideProductChrome(doc)
  // AUDIT-2026-12-08 C-3：流式输出时 React 每次提交都会触发观察器，而一次扫描要
  // 两遍 querySelectorAll('button') + 正则（大页面约 33 ms）。合并到每帧一次，且只有
  // 新增节点才可能带来新的官方入口，纯删除不扫描。
  const view = doc.defaultView
  const schedule = view?.requestAnimationFrame?.bind(view) ?? ((cb: () => void) => setTimeout(cb, 16) as unknown as number)
  const cancel = view?.cancelAnimationFrame?.bind(view) ?? ((id: number) => clearTimeout(id))
  let frame: number | null = null
  const observer = new MutationObserver((records) => {
    if (frame !== null) return
    if (!records.some(record => record.addedNodes.length > 0)) return
    frame = schedule(() => {
      frame = null
      hideProductChrome(doc)
    })
  })
  observer.observe(doc.body, { childList: true, subtree: true })
  return () => {
    observer.disconnect()
    if (frame !== null) cancel(frame)
    frame = null
  }
}

export function hideProductChrome(doc: Document): void {
  // 官方 sidebar.panellist 的重复入口：自动化任务（自研 cron 的替身入口已移到
  // 「更多」浮层）与插件（本产品不暴露官方插件管理页）。
  const panelLabels = new Set(['自动化任务', 'Automation tasks', '插件', 'Plugins'])
  // 官方账户菜单里的认证/反馈项：本产品用自己的账户卡与渠道反馈入口。
  const accountItemLabels = new Set([
    '登录', '退出登录', '意见反馈',
    'Sign in', 'Sign out', 'Feedback',
  ])
  const visibleText = (el: Element): string => (el.textContent ?? '').replace(/\s+/gu, ' ').trim()
  const hidePanelRows = (): void => {
    for (const button of doc.querySelectorAll('button')) {
      const tokens = [...button.classList]
      if (!tokens.some(token => token === 'panelRow' || token.endsWith('_panelRow'))) continue
      if (panelLabels.has(button.getAttribute('aria-label') ?? '')) button.style.display = 'none'
    }
    // 官方账户菜单的触发行（第二个「更多」）：本产品只保留自己的「更多」，
    // 设置已并入该浮层；触发按钮保留在 DOM 里，供 openOfficialSettings 桥接。
    for (const button of doc.querySelectorAll('button[aria-haspopup="menu"]')) {
      if (['账号菜单', 'Account menu'].includes(button.getAttribute('aria-label') ?? '')) (button as HTMLElement).style.display = 'none'
    }
  }
  const settingsNavLabels = new Set(['模型', 'Models', '内置插件', 'Built-in plugins'])
  const hideSettingsNav = (): void => {
    const generals = [...doc.querySelectorAll('button')].filter(button => /^(通用设置|General)$/u.test(visibleText(button)))
    for (const general of generals) {
      const container = general.closest('[role="dialog"]') ?? general.parentElement?.parentElement
      if (container == null) continue
      for (const button of container.querySelectorAll('button')) {
        if (settingsNavLabels.has(visibleText(button))) button.style.display = 'none'
      }
    }
  }
  const hideAccountItems = (): void => {
    // 只处理同时含「设置」的菜单：那是官方 AccountMenu；本产品自己的 foot-menu
    // 浮层与账户卡浮层都没有「设置」项，不会被误伤。
    for (const menu of doc.querySelectorAll('[role="menu"]')) {
      const items = [...menu.querySelectorAll('button, [role="menuitem"]')]
      const hasSettings = items.some((item) => {
        const text = visibleText(item)
        return text.startsWith('设置') || text.startsWith('Settings')
      })
      if (!hasSettings) continue
      for (const item of items) {
        const text = visibleText(item)
        if ([...accountItemLabels].some(label => text === label || text.startsWith(`${label} `))) {
          (item as HTMLElement).style.display = 'none'
        }
      }
    }
  }
  hidePanelRows()
  hideSettingsNav()
  hideAccountItems()
}

export function apply(ctx: ClientContext): void {
  // Foot lane dictionaries (zh key source, en mirror).
  ctx.effect(() => {
    const off = ctx.locale.register(LOCALE_NS, { zh, en })
    return () => { off() }
  }, 'foot-menu: client dictionaries')

  // Follow the active locale so the module-level `t()` renders in English when
  // that is the user's choice instead of always reading the zh key source.
  ctx.effect(() => {
    const locale = ctx.locale as unknown as {
      getLocale?: () => { active?: unknown }
      subscribe?: (listener: () => void) => () => void
    }
    const sync = (): void => {
      try {
        const active = locale.getLocale?.()?.active
        if (typeof active === 'string') setActiveLocale(active)
      } catch { /* keep the last known locale */ }
    }
    sync()
    if (typeof locale.subscribe !== 'function') return () => {}
    return locale.subscribe(sync)
  }, 'foot-menu: follow active locale')

  // Hover/focus feedback for the row and the popover items (行内几何 + 注入的少量
  // 全局样式：与浏览器/连接器插件原先的 `.zeokeel-*-trigger:hover` 写法同源)。
  //
  // **透明底必须与 hover 底同处一张样式表**：行内 `background: transparent` 的
  // 优先级高于任何选择器规则，写进行内联样式就等于把 `:hover` 永久压死
  //（2026-09-21 行查发现的真实缺陷，账户行同一根因）。类名留在元素上，
  // `:hover` 规则靠特异性取胜。
  ctx.effect(() => {
    // 宿主半边可能在无 DOM 环境里被加载（SSR 预渲染 / node 单测）。
    if (typeof document === 'undefined') return () => {}
    const style = document.createElement('style')
    style.textContent = [
      '.zeokeel-foot-menu-trigger { background: transparent; }',
      '.zeokeel-foot-menu-trigger:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.zeokeel-foot-menu-item { background: transparent; }',
      '.zeokeel-foot-menu-item:hover, .zeokeel-foot-menu-item:focus-visible { background: var(--dsw-alias-interactive-bg-hover); }',
    ].join('\n')
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'foot-menu: hover styles')

  // 登记表：条目跨 bundle 传数据（ReactNode 不过界），兄弟插件在各自的 apply 里
  // 用 `ctx.zeokeelFootMenu.add(...)` 登记，注销函数由它们的 `ctx.effect` 调用。
  const service = createFootMenuService()
  ctx.effect(() => installFootMenu(ctx, service), 'foot-menu: menu registry')

  // 官方「自动化任务」（0.2.1）：取代自研 cron，入口固定在「更多」浮层的原来第一位
  // （order -10）。官方自己在 `sidebar.panellist` 还渲染一行同名入口；本插件把它隐藏，
  // 保证同一功能只有这一个入口、位置不变。
  ctx.effect(() => service.add({
    id: 'schedules',
    order: -10,
    title: () => t('footMenu.schedule'),
    activate: openOfficialSchedulePanel,
  }), 'foot-menu: official automation entry')
  // 官方账户菜单的第二个「更多」只承载「设置」；把它隐藏，并把设置收进本浮层，
  // 保证左下角只有一个「更多」。打开设置仍走官方 settings.launcher 的菜单项。
  ctx.effect(() => service.add({
    id: 'settings',
    order: 10,
    title: () => t('footMenu.settings'),
    activate: openOfficialSettings,
  }), 'foot-menu: official settings entry')
  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    return installProductChromeHiding(document)
  }, 'foot-menu: hide official duplicate entries and account menu auth/feedback items')

  // 唯一占用者：整个底部功能区只剩这一行（账目卡与设置各自在别的座位）。
  ctx.effect(
    () => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'zeokeel-foot-menu',
      order: 10,
    }, FootMenuRow)),
    'foot-menu: sidebar row',
  )
}
