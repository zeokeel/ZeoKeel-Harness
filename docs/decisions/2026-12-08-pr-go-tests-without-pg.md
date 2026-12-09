# 决策：PR 上的 Go 测试不起 PostgreSQL（2026-12-08）

## 背景

`Go server` job 是 PR 关键路径上最慢的一段：实测 **10m11s**，其中 `go test` 占 **419s**。

本地实测（同一台 4 vCPU）给出了两个数字：

| 场景 | 全仓 `go test ./... -count=1 -p 4` |
| --- | --- |
| **无 PG** | **132s**，1676 个用例 pass、1784 个 skip、0 fail、EXIT=0 |
| **有 PG** | **419s**，3460 个用例全跑 |

差的 **~4.8 分钟**不是"测试写得冗余"，而是 **466 个建库点**的模板库克隆与迁移开销
（`internal/serverstore/dbtest.go` 的 `NewTestDB`，30 个包在用）。

而 `server/Makefile` 早就写明：

> `make test` … **不依赖数据库，无 PG 时 DB 用例自动 Skip**，设 `PG_DSN_TEST` 则全量

也就是说"无 PG 可运行"一直是既有设计，只是 CI 主动起了容器把它变成必跑。

## 决策

**PG 容器只在非 PR 触发面上起（master push；tag 上容器仍会起，但 Go 测试整体不跑）；PR 走无 PG 模式。**

`PG_DSN_TEST` **不在 job 级 `env:` 里给**（2026-12-08 实测踩过：GitHub 表达式里 `''` 是
**falsy**，`cond && '' || dsn` 永远得到 `dsn` ⇒ PR 上照样把 DSN 设进环境，`cmd/server` 的
`requireRealDB` 判"显式配了真库却连不上" ⇒ 27 个用例红）。最终形态是**步骤内 shell 条件导出**：

```yaml
steps:
  - name: Start PostgreSQL
    if: github.event_name != 'pull_request'
  - name: Go tests (repo-wide) + WASM case-level report
    if: github.ref_type != 'tag'          # tag 只编译+打包+发布（既有约定）
    run: |
      set -euo pipefail
      if [ "${GITHUB_EVENT_NAME}" != "pull_request" ]; then
        export PG_DSN_TEST="postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable"
      fi
      go test -tags=skills,apps,connectors ./... -count=1 -p 4 -timeout 25m -json > go-test.json
      DB_SKIP_FLAG=""
      if [ "${{ github.event_name }}" = "pull_request" ]; then DB_SKIP_FLAG="--allow-db-skip"; fi
      node ../scripts/wasm/check-go-test-json.mjs go-test.json $DB_SKIP_FLAG ...
```

`PG_DSN_TEST` **不存在**时，`requireTestPG` 把 DB 用例标记为 skip（既有行为，未改）。
两条承重条件由 `check-workflows.mjs` 的 `[SK-12]` 逐字看守（`--allow-db-skip` 只能由
`event_name == 'pull_request'` 给出、`PG_DSN_TEST` 只能在 `!= 'pull_request'` 分支导出）。

## 为什么不"重写所有测试成纯函数"

被跳过的 1784 个用例里，绝大多数的价值正是**因为它们打的是真 SQL**：

| 类别 | 纯函数能否替代 | 例子 |
| --- | --- | --- |
| 事务/并发/锁/分区边界 | ❌ | `TestEnsureUsagePartitionConcurrent`、`TestCleanupUsageRetentionDropsOrphanDetachedTable` |
| 账本不变量（涉及钱） | ❌ | `users.balance_money == SUM(balance_ledger.amount)` 的对账 |
| 授权/双门制查询语义 | ❌ | `agent_grants` 祖先链、部门继承 |
| 简单 CRUD | ✅（但也最便宜） | `users_test.go` 里"INSERT 后能 SELECT" |

`docs/AUDIT-2026-09-13-SERVER-SECURITY.md:9` 记过一次教训：**门禁全绿不等于安全**——
当时 P0 恰恰被测试断言锁成了预期。所以这层判据的价值不在"数量"，在"打的是真库"。
把 466 个建库点换成假数据 = 把这些 P0 防线全部换成桩返回值。

## 判据的配套改动

无 PG 模式会让 `wasm-case-gate`（`scripts/wasm/check-go-test-json.mjs`）的
"用例级 0 skip"判据每 PR 必红。所以新增 `--allow-db-skip`，**只在 PR 上传**：

| 条件 | 结果 |
| --- | --- |
| 不传 `--allow-db-skip` | **与改动前逐字相同**（零 skip；528 个 DB skip 仍判红） |
| 传了，且 skip 原因是 `requireTestPG` 的固定前缀 `DB test skipped: postgres unavailable at …` | 记为合法 DB skip（**不是**"文本里含该词"就算 —— 自由文本豁免已被 2026-12-08 审计判为可绕过） |
| 传了，但 skip 原因不是该固定前缀（静默 `t.Skip()`、伪造文案等） | 仍判红 |
| 传了，但报告里**一个 pass 的包都没有** | 判红（"PG 挂了却当成没事"的真实形态） |
| 传了，但 DB-skip 的包数 > 有 pass 的包数 | 判红（形态可疑） |

### 关键用例的处理（`requiresDB`）

`--require` 钉了 3 条契约用例，其中 **2 条依赖 DB**：

| 用例 | requiresDB | PR 上 | master push 上（tag 上 Go 测试整体不跑） |
| --- | --- | --- | --- |
| `TestCheckClientOrigin`（纯函数） | ❌ | **必须真 pass** | 必须真 pass |
| `TestClientRequest_LoginRequiredWithoutIdentityIs401` | ✅ | 记"本次未判定（缺 PG）" | **强制 pass** |
| `TestClientFrameUser_ProjectsUserRowAndPublisherFlag` | ✅ | 记"本次未判定（缺 PG）" | **强制 pass** |

"未判定"既不算通过也不算失败，且日志明写"master push 上会强制（tag 上 Go 测试整体不跑）"。
改名、别包 pass、真失败仍然各报各的（变异测试已验证：把 `TestCheckClientOrigin` 改名 ⇒ exit 1）。

## 顺带修掉的一个假失败

`serverstore` 里有"先 `t.Run` 收集每条路径的终态、再在父层断言彼此一致"的测试形状
（如 `TestR15SG01DefaultModelClearedByEveryPrunePath`）。子用例被跳过时收集不到终态，
父层报 `夹具失效：只收集到 0/4 条路径` —— **那不是缺陷，是缺库**，但会让 PR 变红。

新增 `serverstore.RequireTestPGOrSkip(t)`：在父测试第一行调用，无库时把父测试整体
标记为 skipped（子测试不再单独 Skip）。有库时只做一次 Ping，不改变任何既有行为。
**纪律：新增"聚合子测试结果"的父测试必须用它。**

## 影响

| 指标 | 改动前 | 改动后 |
| --- | --- | --- |
| PR 上 `Go server` | 10m11s | **≈ 2m40s** |
| PR 上 SQL 判据 | 全跑 | 延后到 master push（tag 只编译+打包+发布，不跑 Go 测试） |
| PR 上 `go test` 用例数 | 3460 | 1676 |
| master push | 全量 | **全量不变** |
| tag | 只编译+打包+发布（既有 tag 约定：该提交已在 PR/master push 跑过） | **不变**（Go 测试本来就不跑） |

## 回滚

`git revert` 即可。`RequireTestPGOrSkip` 会变成未被调用的辅助函数（无害）。