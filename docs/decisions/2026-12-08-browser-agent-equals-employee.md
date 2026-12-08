# 内置浏览器：智能体 = 员工分身（撤销文本脱敏、凭据窗口与本机访问拦截）

## 决定（仓库所有者，2026-12-08，定案）

> 智能体是员工的分身：员工能访问、能看到的，智能体都可以访问、可以看到。
> 本地客户端对它的本地用户完全公开。

内置浏览器插件（`packages/host/browser/`）据此撤销所有"对智能体隐藏数据/限制可达范围"
的过度防护。

## 撤销了什么

1. **全部文本脱敏/掩码**：`src/sensitive.ts` 整个删除；`store.ts` 的
   `stripSensitiveUrl` / `stripSensitiveText` / `maskSensitive*` / `maskCredentialUrlsInText`；
   `runtime.ts` 的 `maskBrowserSummary`、`redactSecretsText` / `redactFilledSecrets*` 与短口令
   启发式；`eval-policy.ts` 的 `maskEvalResult` / `maskContentText` 及其 cookie/认证头/关键词
   规则；`tools.ts` 的 `safeHit` / `redactTabSecrets`；`snapshot.ts` 的 `projectText` 投影钩子。
   标题、URL、历史、书签、下载、账本、op log、对话框、剪贴板、错误文案、eval 结果、快照、
   `browser_fetch` 结果一律原样透传。旧的 `stripSensitiveText` 在标题路径上对 `a:` 重复串是
   O(n²)（64 KiB 标题实测 >2 分钟），随之消失。
2. **注入凭据后的限制**：`BrowserTab.filledSecrets`、凭据活性窗口（tab 级与 origin 级、
   `credentialWindowTtlMs`）、`CREDENTIAL_WINDOW_*_REFUSAL` 驱动的截图/eval 拒绝、
   `liveSecrets`、下载显示路径替换、popup 继承值集合（`open()` 的 `inheritSecretsFrom` 参数）。
   `browser_fill_credentials` 本身（站点绑定、TOCTOU 复核、站点不符文案）保持不变。
3. **eval 出网拦截**：`EVAL_EGRESS_BLOCKED_MARKER`、`EVAL_EGRESS_SOURCE`、
   `wrapEvalExpression` 的 `denyEgress`、`assertCredentialTabExpression`。
4. **按主机拒绝导航**：`isForbiddenLocalTarget`（含 shell origin 精确匹配）、
   `guard.isLocalHostname`、`will-frame-navigate` 闸门、`browser_fetch` / `browser_download` /
   `window.open` / 应用窗口导航上的本机目标拒绝。本机、私网、内网主机与公网同等放行。

## 保留了什么、为什么

- **scheme 判定**（`guard.classifyNavigation`）：浏览器标签只放行 `http:` / `https:` / `about:`；
  `javascript:`、`data:`、`file:`、`chrome:`、`devtools:`、应用自定义 scheme 等一律拒；空串、
  超过 8192 字符、或 Node 解析不出的**带 scheme 绝对 URL** 也拒（读不出 scheme 就无法证明它在
  允许集里）。它从不按主机/IP 段拒 http(s)。
- **应用窗口只走自己的 origin**：那是 wasm 应用沙箱，不是对智能体的限制。
- **宿主控制面自己的防护**：`loopback.ts` 的同源标记与写面持有性证明、标签分区里没有
  `dsh-auth-*`（`audit-0921-credential-isolation.spec.ts`）。它们保护宿主 UI API 免受网页侵害，
  与智能体能否访问本机无关；本机放行后这一层更要保持。
- **eval 的破坏性操作护栏**（`validateEvalExpression` + `EVAL_BLOCK_SOURCE`）：拒绝的是
  导航（`location.*`、`history.*`）、`document.write/open/close`、写 cookie / storage、
  `eval` / `Function`。它们不是出网拦截也不隐藏任何页面数据，而是防止一次 eval 绕过导航策略
  或毁掉用户的页面状态；`fetch`/XHR/WebSocket 在任何标签上都放行。另保留语法/长度判定
  （`MAX_EVAL_PROGRAM`）与结果体积上限（`MAX_EVAL_RESULT_BYTES` 及深度/宽度/单串上限）。
- **eval 期间的顶层导航闸**（`will-navigate` / `will-redirect` 在 `evalInFlight` 时拒绝）：
  `window.location` 不可 shim 的兜底，同属破坏性护栏。
- **纯长度截断**（op log 摘要、快照 200 字符、正文 64 KiB、剪贴板 64 KiB 等）：体积原因。
- `browser_fetch` 不跟随重定向（`redirect:'error'`）：作为工具契约保留（结果描述的是所请求
  URL 本身的响应），不再承担本机防护职责。

## 接受的风险

被提示注入的页面内容现在以员工的完整可达范围行事：能读到注入过的口令、能让智能体访问
本机/内网服务、能经 eval 把数据发出去。所有者知情并接受这一风险——智能体的权限边界与员工
一致，靠工作区权限（`danger-full-access` / `/permission`）与浏览器窗口内的可见操作流约束，
而不是靠浏览器插件内的脱敏与拦截。

变更记录：`changes/2026-12-08-browser-drop-text-redaction.json`。
