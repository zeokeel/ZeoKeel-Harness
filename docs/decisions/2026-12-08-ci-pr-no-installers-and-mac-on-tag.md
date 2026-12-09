# 决策：PR 不再产出安装包，mac/Windows 只在发版跑（2026-12-08）

## 背景

2026-09-06 的 CI 重设计把「每个 push/PR 提交都产出三平台安装包 + server 二进制（Artifacts 可下载）」
写成了产品承诺。实际复盘的结论是：**PR 上的三平台安装包没有消费者，却买下了最贵的一段机器时间。**

复核依据（都能在仓库里查到）：

| 事实 | 位置 |
| --- | --- |
| `release` job 用 `download-artifact` 的 `pattern: desktop-*` 取安装包 | `.github/workflows/ci.yml` release job |
| 该 job 的 `if:` 是 `startsWith(github.ref, 'refs/tags/v')` ⇒ **PR 上根本不执行** | 同上 |
| 三个 desktop job 的产物上传步骤本来就有 tag 守卫 | 同上；另见 `docs/AUDIT-2026-09-23-FULL.md` 里 2026-09-12 审计 P1-1 |
| PR 上安装包唯一的"消费者"是 `pr-summary` 贴的一条链接（给人看，不是判据） | `pr-summary` job |

同时，mac 的排队问题（用户现场反馈）根因是：`desktop-macos` 的 `if:` 与 Linux/Windows **逐字相同**，
而 `runs-on: macos-15` 是 GitHub 托管池 ⇒ **每一个 PR / 分支推送都要占一个排队不可控的 mac runner**，
而它产出的 `dist/mac-smoke/*.dmg` 在任何下游都不存在。

## 决策

**1. 三个 desktop job 只在 tag 上跑。**

```yaml
if: startsWith(github.ref, 'refs/tags/v') && (needs.changes.result != 'success' || needs.changes.outputs.code == 'true')
```

保留 `needs.changes` 的 fail-safe 合取项：分类器失败（输出为空）时照跑，宁可多打包不可漏打包。

**2. PR / 分支推送只跑真正的门禁：**

```
changes → gate-guards → gate → server → webadmin-variants → pr-summary
```

不占用任何 mac / Windows runner。

**3. 平台专属的判据与打包同生命周期，不单独保留。**

| 判据 | 为什么不能搬去 Linux | 现在何时跑 |
| --- | --- | --- |
| macOS 原地更新帮手（真 `/bin/sh` + `ditto` + `codesign`） | `describe.skipIf(process.platform !== 'darwin')`；ubuntu 上 5 条全 skipped 且 exit 0，与"通过"不可区分 | tag |
| Windows 静默安装验证（P6） | 要真跑 Setup.exe | tag |
| 客户端 E2E（Xvfb 起真包） | e2e 跑的就是刚打出来的 AppImage，没有包就没有 e2e 面 | tag |

**4. `pr-summary` 必须把「判据 job」与「仅 tag 产物 job」分开算。**

PR 上 desktop-* 恒为 `skipped`，那是**正常态**。若把它们留在 `notSuccess` 里，每个 PR 都会显示
「⚠️ CI 未通过」，是把正常态误报成故障。正文改为附一句：

> 安装包（Linux / Windows / macOS）只随 **发版 tag** 产出，PR 不打包。

## 被废除的旧承诺

2026-09-06 重设计里的「每个提交都产出可下载产物」**自此作废**。取代它的是：

| 事件 | 产出 |
| --- | --- |
| PR / 分支推送 | 门禁结果 + `zeokeel-server-linux-amd64`（server 二进制） |
| tag 推送 | 全量门禁 + 三平台安装包 + 服务端镜像归档（GitHub Release） |
| 发版前手动预检 | `workflow_dispatch` 的 `macos-preflight` job（mac 判据 + 未签名 smoke 包） |

## 平台分工原则（新增约束）

**能在 ubuntu 上做的，绝不占用 Windows / macOS runner。** 判定口径：

- 纯 git / 网络 / 文本处理（如 `AWS CLI`、R2 中转）⇒ 必须搬回 ubuntu；
- **例外（已评估，结论是不搬）**：渠道仓的 `Fetch channel packages` / `channels.list` 不搬 ——
  它们要跨 OS 传给三个打包 job，唯一通道是 artifact，而 artifact 对任何登录账号可下载，
  渠道目录名与 `channel.json` 的产品名/appId 属于客户身份。评估全文见 `ci.yml` 的
  「平台分工评估(2026-12-08)：渠道包**不**搬回 ubuntu」注释；其余纯 git/网络步骤照本条原则搬。
- 真机工具链（`ditto` / `codesign` / `notarytool` / NSIS / 静默安装）⇒ 才允许留在对应平台；
- 每条被搬走的步骤都要在对应的 `changes/` 记录里写明「它为什么不需要在 win/mac 上跑」，
  否则下一次有人会把它搬回去。

## 影响与残留

- **分支保护**：`Desktop (macOS)` / `Desktop (Windows installer)` / `Desktop (Linux)` 目前在 master 的
  必需检查里（`docs/decisions/2026-10-04-codeql-fork-pr-coverage.md:28` 有实测 API 采样）。
  改完之后它们在 PR 上恒为 `skipped`（GitHub 按通过计），**需要在仓库设置里移除**，
  否则会长期误导评审人。这一步只能由仓库管理员在 GitHub 侧操作。
- **守卫登记**：`scripts/check-workflows.mjs` 的 `REGISTERED_JOBS` 里三条 `ifValue` 已同步；
  该表是**逐字比对**，改 `if:` 必须同时改登记值，否则 `yarn check` 变红。
- **死分支清理**：三个 desktop job 里 `!startsWith(github.ref, 'refs/tags/v')` 的上传/smoke 分支已删；
  **artifact 出口的 tag 守卫保留**（第二道门：将来若有人把 `if:` 放宽回 PR，出口不会跟着失守）。

## 回滚

单次 `git revert` 即可恢复旧形态（`ci.yml` 的 `if:` 与 pr-summary 文案 + `check-workflows.mjs`
的三条登记值）。无数据/迁移影响。