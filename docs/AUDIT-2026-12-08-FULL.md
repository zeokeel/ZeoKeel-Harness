# 全仓自研代码审计报告（2026-12-08，性能优先）

- **基线**：`master` @ `7a1029e317`（2026-12-08 审计时的共同基线；PR #44 head `49aaf272c1` 与 PR #45 审计时 head `897ccfca39` 均从此提交分叉，两 PR 互不包含；PR #45 在 2026-12-09 已推进到 `6fbc248ed4`）。本报告随 PR #45 引入（`0f5e5a7312`），**不在 PR #44 树内**；PR #44 的 17 个文件（CI/workflow、`serverstore/dbtest.go`、docs/decision、`changes/*`）属于本报告树外，凡涉及“PR 上 Go 测试不再起 PostgreSQL / mac 预检 / CI 跳过规则”的结论只对 PR #44 成立，不能当作本 PR 的验证记录。
- **范围**：本仓自研代码全部 —— 服务端 `server/internal/**`（含 `cmd`、Docker/Caddy）与管理后台 `server/webadmin`；
  客户端 16 个自研包（`packages/host/*`、`packages/client/*`、`packages/vendor/memory-evolve`）与 `community/fabric`。
  `deepseek-harness/` 上游子模块**不审计**，但我方对其误用/未兜底计入我方缺陷。
- **重点**：性能（热路径、IO、锁、内存、轮询、N+1），其次是功能 bug、并发、安全。
- **方法**：8 路互相隔离的只读子代理并行审计（Opus 5.5），每路先对照历次 `docs/AUDIT-*` 排除已修条目；
  主控对**全部 P1 与高价值 P2 逐条回读源码独立复核**（下表"复核"列）。探针只落在会话临时目录，主树零写入。
- **纪律**：铁律 0 —— 本报告不含任何渠道/客户身份与真实域名/IP。

## 0. 结论摘要

| 级别 | 数量 | 说明 |
| --- | --- | --- |
| P0 | 0 | — |
| P1 | 7 | 计费漏收 1、提权 1、进程退出 1、主进程卡死 1、后台队列永久挂起 1、服务端写路径全局串行 1、OpenAI 协议上游必然 404 1（§2.5） |
| P2 | 37 | 以性能为主（每请求多余往返、同步全量重写、无界读取、轮询）；另含模型下发链路 3 条（§2.5） |
| P3 | 40+ | 低风险性能与体验问题 |

**建议修复顺序**：

1. **本周**：P1-1（计费漏收，可被用户稳定复现）、P1-2（cron 提权）、P1-3（桌面进程整体退出）、P1-5（连接器生命周期队列永久挂起）、
   §2.5 M-1/M-2（新增模型后路由不到；选 OpenAI 协议客户端 404，现网已有反馈）。
2. **下一迭代**：P1-4、P1-6，以及网关热路径一组 P2（§2.2 S-2～S-8：首字节前约 30 次 DB 往返、每 chunk 通用 JSON 解析、上游连接不复用）。
3. **持续改进**：其余 P2/P3。

**最值得关注的性能主线**：

- **服务端 LLM 网关**：每个流式请求在首字节前约 9 个事务、约 30 次 PG 往返（缓存命中也先开事务、每次写 usage 都探测分区目录、usage 按 id 访问不带分区键）；
  上游 Transport 每 host 只保留 2 条空闲连接；每个 usage 事件同步结算一次。
- **客户端主进程**：多处"每次小变更全量重写 JSON + fsync"（cron 账本每 30s、浏览器历史/下载、安装包续传状态每个网络块）；
  多处无节流 `MutationObserver` 全文档扫描；多处页面隐藏时仍在轮询。

---

## 1. P1（7 条，均已主控复核）

### P1-1 [bug/计费] Anthropic 流的 `message_start` 自带 `output_tokens:1`，导致兜底估算失效，输出几乎免单

- **位置**：`server/internal/llmgateway/messages.go:246-251`（`if lct > 0 { ct = lct; ctSeen = true }`）、`:338`（`if usageID > 0 && (pt <= 0 || ct <= 0)` 才走兜底）、`:229-232`（客户端断开时直接 `break`，不 drain）
- **触发**：官方形态的 `message_start` 带 `usage.output_tokens:1`，之后上游在 `message_delta` 之前截断，或客户端在收到正文后主动断开。
- **影响**：`ct=1` 让兜底条件不成立，只按"输入 + 1 个输出 token"计费；已交付的上千 token 正文不计费。客户端可以**稳定复现**。
- **为什么测试没抓到**：`audit_r4_billing_test.go:147` 等用例的 `message_start` 都写 `output_tokens:0` 或不带该字段。
- **修复**：输出侧只认 `message_delta` 的值，`message_start` 的 output 视为占位；或把兜底条件改成"未见 `message_delta`"；客户端断开后与 chat 路径一样 drain。补一条"`message_start` 带 output_tokens:1 + 中途断开"的回归用例。
- **复核**：✅ 已回读代码，合并逻辑与兜底条件如上。

### P1-2 [security/提权] 模型可以通过 cron 工具建一个以最高权限无人值守运行的任务

- **位置**：`packages/host/cron/src/tools.ts:66-73`（`permission` 只校验"是否在 roster 里"）、`:88`（`enabled: args.enabled ?? false`，模型可直接设为启用）、`:157-182`（`cron_run` 立即触发）
- **触发**：会话本身跑在"需审批"之类的受限预设下，模型（或被提示注入的网页/文档内容）调用
  `cron_create({permission:'<roster 中的完全访问预设>', enabled:true, ...})`，再调用 `cron_run`。
- **影响**：Host 新开一个会话，以完全访问、免审批的方式执行模型写好的提示词；关闭窗口照常执行，重启后仍在。`workspaceId`、`agentPreset` 也能任意指定。
- **前提说明**：本仓 `packages/**` 没有为 cron 工具单独设审批闸（`tools/pre-execute` 只有 `desktop/src/skill-routing.ts`）。
  如果上游的审批策略在受限预设下会先拦截 `cron_create` 这次调用，实际风险会下降；但在任何"该工具免审批"的预设下，这都是一次提权。
- **修复**：模型面传入的 `permission` 不得高于调用方会话的当前预设（或模型面禁止指定 permission，只有 GUI 能设）；`cron_create(enabled:true)`、`cron_set_enabled(true)`、`cron_run` 强制走用户确认。
- **复核**：✅ 已回读 `tools.ts`，校验逻辑如上。

### P1-3 [bug/可用性] wasm 应用签发 proof 不在出站预算之内，可能产生未处理的 rejection，导致整个桌面进程退出

- **位置**：`packages/host/wasm-apps-host/src/handler.ts:393-398`（`budget` 在 `attempt()` 之前建立并开始计时）、`:412`（先 `await deps.appProof?.get(...)`，之后才 `Promise.race([pending, budget])`）、`app-proof.ts:485-494,529-537`（签发 `fetch` 没有 signal，也没有超时）、`open-gate.ts:212-219`（同样问题）
- **触发**：proof 缓存约 15 分钟后需要重签，此时服务端不回包（网络黑洞/网关挂起），等待超过 75s 预算。
- **影响**：`budget` 在没有任何处理器的情况下 reject → unhandledRejection → 桌面壳 `main.ts:648` 安装的 `installFailLoud` 执行 `exit(1)`，**客户端整体退出**。
  另外 `inFlight` 是单飞，一次挂住的签发会让该应用后续所有子资源请求一起永久挂起。
- **证据**：子代理探针（timeoutMs=50、proof 永不返回）输出 `UNHANDLED REJECTION: app request budget exceeded`。
- **修复**：`budget` 建立时立即挂 `.catch(() => {})`；把 proof 获取也放进 race；`issue()` 的 fetch 加 `AbortSignal.timeout(15s)`；补"proof 永不返回"的回归用例。
- **复核**：✅ 已回读 `handler.ts`，确认 budget 先计时、proof 在 race 之外。

### P1-4 [perf/DoS] 浏览器文本脱敏器是 O(n²)，任意网页都能卡住 Electron 主进程

- **位置**：`packages/host/browser/src/store.ts:250-256`（`isUrlShapedRun`）、`:229-237`（`insideAbsoluteUrl`）。`scanKeyValueText` 对每个 `=` / `:` / `&` 分隔符各调用一次，每次都向两端线性扫到空白为止。
- **实测** `stripSensitiveText`：

  | 输入 | 长度 | 耗时 |
  | --- | --- | --- |
  | `'a:'` 重复 | 4 KiB | ~106ms |
  | `'a:'` 重复 | 16 KiB | ~1.5s |
  | `'a:'` 重复 | 64 KiB | ~21s |
  | `'a=b&'` 重复 | 64 KiB | ~9.3s |

  （2026-12-09 复核：Node 26.13.0，`'a:'.repeat(32768)` 实测 21 328 ms；报告初版的 36 s / 17 s 是同一台机器的偏慢读数，量级一致，但不要再用“36 s”或“>120 s”作阈值依据。）

- **入口**：
  - 页面标题：`runtime.ts:1525` → `:2380`。Chromium 截到 4096 字符，单次约 160ms；页面用定时器持续改 `document.title`，主线程就被持续占满。每次变化还会同步写账本，SSE 推送后每个壳页面再拉一次 `/state`、再脱敏一遍。
  - 不受长度限制的入口：对话框文案 `:2428`、剪贴板 `:4964`（先脱敏后截断）、错误文案 `:4776`、op-log `:6954`。
- **修复（2026-12-08 产品决定后更新）**：浏览器插件里的文本脱敏整体**移除**，不再优化算法（理由见 §6.1）。问题随之消失，每次导航的同步脱敏开销也一并去掉；补一条"64 KiB 标题原样保存、< 50ms"的回归用例。
- **复核**：✅ 已回读 `store.ts`，两个函数都是每次调用都向两端扫描。

### P1-5 [bug/perf] 连接器收到的压缩响应如果中途断流或超时，读取永不结束，后台生命周期队列被永久卡住

- **位置**：`packages/host/connectors/src/pinned-http.ts:338`，`message.pipe(decoder)`。`pipe` 不会把源流的错误传给解压流。默认请求头 `accept-encoding: gzip, deflate`（`:467`），所以这条路径很常走到。
- **实测**：gzip 正文中途断开时，`resp.text()` 超过 5s 仍挂住（不压缩时 101ms 内以 `aborted` 拒绝）；只发响应头后停住，即使 `AbortSignal.timeout(1000)` 触发，gzip 情况依然挂住。
- **影响**：`auth.ts:692` 的 `refreshOAuthToken` 在 `response.json()` 处永久挂起。它运行在 `index.ts:3756` 的 `runLifecycle` 串行队列里，之后的连接、断开、登出、切换用户全部排队，违背 `outbound.ts:85` 注释里"lifecycle task must unwind"的承诺。MCP 传输走同一路径，每次都泄漏一个正文读取器。
- **修复**：改用 `stream.pipeline(message, decoder, cb)`（或 `message.on('error'|'aborted', e => decoder.destroy(e))`）；超时覆盖正文读取阶段；补"gzip 断流"和"gzip 停住"两条回归用例。
- **复核**：✅ 已回读代码。

### P1-6 [perf/concurrency] wasm 应用防重放表存量过半后，每次调用都在全局锁下遍历整表

- **位置**：`server/internal/wasmapp/appproof/registry.go:262`，`if len(g.seen) > g.capacity/2 { for k, exp := range g.seen {...} }`
- **原因**：容量 100k、TTL 15 分钟，TTL 内的条目删不掉。约 55 次/s 的非幂等请求就能让存量超过 50k，之后每次 `Consume` 都在 mutex 下遍历 5–10 万条，却一条也删不掉。
- **调用面**：所有应用的 POST/PUT/DELETE（`api/proof.go:265`），以及签发 nonce 检查（`service.go:194`）。
- **实测**：存量 4 万时每次 235ns；6 万时 0.84ms；10 万时 1.17ms。全服非幂等写请求因此被**串行**压到约 700–1000 次/s。
- **修复**：`order` 按插入序排列，过期时间也单调递增，改为从 `head` 往后弹出已过期条目即可（均摊 O(1)），删除整表扫描。
- **复核**：✅ 已回读代码。

### P1-7 [bug] 新增 OpenAI 协议上游后，客户端对话必然 404（版本段非 `/v1` 的上游）

详见 §2.5 M-1：同步模型（`sync.go:97`，`base + "/models"`）与转发对话（`handler.go:379` `upstreamURLFor`，强制补 `/v1`）的 URL 拼法不一致，模型能同步、能下发，但对话打到不存在的路径。同链路另有 M-2（删除 provider / 渠道同步两条写路径不触发路由缓存失效，最多 30s 时好时坏）、M-3（客户端只在登录时拉目录）、M-4（双协议 base 拼接错误）。

---

## 2. 服务端（`server/`）

### 2.1 wasmapp（`server/internal/wasmapp`）

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| W-1 | P2 | bug | `hostcap/hostcap.go:158` | "是否在事务内"判断看的是共享句柄（`appDBConn` 没有覆盖 `InTx`）。A 请求持有事务时，同应用 B 请求的 `log` / `assets.read` / `abi.ping` 被误拒为 `host_call_in_tx` | `appDBConn.InTx()` 增加"本请求是否持有事务"的判断 |
| W-2 | P2 | bug | `appserver/serve.go:502-504`、`appdb/stmt.go:128` | 诊断里的 `db_rows` / `db_bytes` 是句柄累计值且从不清零，混入其他请求；`Exec` 不计数；`Stats()` 每请求多 2 次 `os.Stat` | 在 `appDBConn` 上按请求计数 |
| W-3 | P2 | security/DoS | `api/upload.go:174` → `:181` | 上传分片先读满 8 MiB 再校验会话归属，也没有并发闸；任意登录用户对不存在的 upload_id 并发请求，每连接常驻 8 MiB | 先 `Open` 校验归属，再流式写盘；加每用户并发上限 |
| W-4 | P2 | concurrency | `upload/upload.go:510` → `:575` | 上传会话数（4）和磁盘配额（48 MiB）的检查有竞态，并发 Create 可以绕过 | 按 publisher 加锁，把"统计→建目录"放进临界区 |
| W-5 | P2 | perf | `api/clientreq.go:191,336`、`appserver/serve.go:378,622` | 排队内存按 `len(body)` 记账，实际同时持有 raw / decoded / ReadAll 三份，约少记 3.4 倍（256 MiB 预算实放约 870 MiB） | 把解码后的字节直接传下去，置空原始 Body |
| W-6 | P2 | perf | `appserver/serve.go:164→255`、`:392` | 冷启动从 PG 读两次 ≤32 MiB 制品，且都在容量为 1 的 `compileSem` 内串行 | 同一次冷启动复用 `full` |
| W-7 | P2 | perf | `api/read.go:681`、`:759` | 员工端应用目录无 Limit 全量读取 + 每个应用 N+1 调 `firstReleaseOf`（读全部版本行），`config_json` 解析两遍 | SQL 侧过滤并分页；首版信息用 `DISTINCT ON` 批量取 |
| W-8 | P2 | perf | `api/rows.go:185,211`、`api/read.go:426` | 数据浏览每翻一页都对库内**所有表**做 `COUNT(*)`，每请求新开一个 appdb，没有语句超时 | 只 COUNT 目标表（或用 `LIMIT n+1`）；复用池化只读句柄 |
| W-9 | P2 | perf | `serve.go:64,121`、`client.go:203` | 每个应用请求（包括静态 304）都查 3 次 PG，30 个资源的页面就是 90+ 次往返 | 对 (app, current_release) 加短 TTL 缓存；部门信息推迟到 wasm 路径再查 |
| W-10 | P3 | perf/DoS | `readyz/readyz.go:930`（`AllowPublish`）、`:650`（`publishSnapshot`）、`api/upload.go:403-410` | 初版审计时 `AllowPublish` 每次调用都做全量快照（约 4096 次 Lstat + statfs + db.Ping），且发布闸门排在 `acquireUpload`（限流）之前。**2026-12-09 实际状态**：昂贵的读数已走 5 s TTL 缓存；缓存快照一旦带阻塞理由就作废并按此刻重采（`c18ac07a08`）；磁盘/编译可用性每次现采。**未做**：把 `publishGate()` 挪到 `acquireUpload` 之后——它仍在限流前执行；编译队列深度/DB 可达性等非磁盘阻塞理由最多滞后 5 s（功能取舍，不是遗漏的缓存 bug） | 顺序后移未做；若保持现状，在注释/文档中明确“非磁盘阻塞理由最多 5 s 假拒绝”，不要把它写成“已全部修复” |
| W-11 | P3 | perf | `appserver/dbpool.go`（acquire） | 请求路径在全局锁下扫描句柄池，并同步 `Retire()` **别的应用**的句柄 | 交给后台 sweep 异步关闭 |
| W-12 | P3 | perf（疑似） | `diag/diag.go:121-126` | “最近失败”查询只有 (app_id, created_at) 索引可用，失败稀少时要扫描大量成功行。0092 已加部分索引 `WHERE outcome <> 'ok'`，但查询仍绑定 `outcome <> $2`：`plan_cache_mode=auto` 下 custom plan 可命中，`force_generic_plan` 部署会静默退化（2026-12-09 补字面量，见 §7.3） | 把谓词字面量写进 SQL（不是用户输入）；用 `EXPLAIN (GENERIC_PLAN)` 确认走部分索引 |
| W-13 | P3 | bug | `compile/compiler.go:509` | 客户端断开后编译仍在跑，但"每用户同时 1 次编译"的占位已释放 | 占位跟随编译任务释放 |
| W-14 | P3 | design | `runtime/runtime.go`（pump） | 8 MiB 输出总量把 RPC 请求帧也算进去，错误文案却说"应用输出超限" | 确认意图，并修正文案或作者文档 |

### 2.2 serverstore + llmgateway

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| S-1 | P1 | — | — | 见 P1-1 | — |
| S-2 | P2 | perf | `serverstore/usage.go:363,492,514,517,534`、`wasm_app_opens.go:386` | `usage` 是 `PARTITION BY RANGE(created_at)`，但按 id 读写只写 `WHERE id=?`，无法分区裁剪；每条语句锁约 56 个关系，超过 16 个 fast-path 槽位，高并发下出现 LockManager 争用 | 插入时 `RETURNING id, created_at`，后续语句带 `AND created_at=?` |
| S-3 | P2 | perf | `serverstore/gateway.go:862-869,990,1097` | `ModelDefaultParams` / `ModelPrices*` 等先 BEGIN + SET LOCAL 再查缓存，缓存命中也要 3 次往返；一条流式请求约 4 次以上 | 池上入口先查 TTL 缓存，未命中再开事务 |
| S-4 | P2 | perf | `serverstore/usage.go:395` → `partitions.go:165` | 每次写 usage 都做一次完整的分区目录探测（约 6 次往返） | 进程内按月份记住"已确认存在"，遇到 23514/42P01 或保留期清理后失效 |
| S-5 | P2 | perf | `llmgateway/handler.go:1368`、`messages.go:234,240-241` | 每个 chunk 都 `json.Unmarshal` 到 `any`（约 12–16µs、33–37 次分配）；Anthropic 路径**每行新建 goroutine + timer**，每行还要多解析 2 次 | 复用 chat 路径的常驻读 goroutine；三次解析合并成一次，改用定向 struct |
| S-6 | P2 | perf | `llmgateway/handlers.go:144-147`、`util/netguard.go:118` | 上游 Transport 未设 `MaxIdleConnsPerHost`（默认 2），而且 client/sse 各持一个；内网 HTTP/1.1 推理服务并发超过 2 后几乎每个请求都新建连接，TIME_WAIT 堆积 | 设到并发量级（如 256），两个 client 共用一个 Transport |
| S-7 | P2 | concurrency | `llmgateway/body_memory.go:112-131` | `gatewayLimitsFor` 持全局锁做 DB 查询（`context.Background`）；缓存过期且连接池饱和时，所有网关请求被串行 | singleflight + 锁外加载，过期期间先返回旧值；DB 调用传请求 ctx |
| S-8 | P2 | perf | `llmgateway/handler.go:740-756`、`messages.go:257` | 每个 usage 事件都在泵循环里同步结算（约 8 次往返，含 `FOR UPDATE` + users 行锁），值没变也照样结算；上游每 chunk 报累计 usage 时就是每 token 一次写事务 | 内存里做 max 合并，到流结束或节流时再结算 |
| S-9 | P2 | perf+bug | `serverstore/usage.go:1018-1035,947-956` | `UserUsageSummary` 开 5 个事务且不带时间条件扫全部分区（账户卡每 10s 调一次）；保留期 DROP 分区后"累计"会变小 | 合成一条 FILTER 查询；历史部分并上 `usage_monthly` |
| S-10 | P3 | perf | `llmgateway/handler.go:166-181` | 流式请求体至少两次完整解码/重编码，failover 时每个候选再来一遍（550KB 约 8.5ms） | 合成一次改写 |
| S-11 | P3 | perf | `llmgateway/upstream.go:57-77` | 路由缓存没有 singleflight，过期瞬间并发跑 N+1 查询 | singleflight |
| S-12 | P3 | perf | `serverstore/gateway.go:1293,1305` | `ModelHasUsage` 用 `COUNT(*)` 判断存在性，且在持行锁时执行 | 改用 `EXISTS` |
| S-13 | P3 | perf | `serverstore/tokens.go:84-96` | `TouchTokenLastUsed` 多一次 SELECT（`GetTokenByHash` 已经取过）；管理会话每请求都无节流地 UPDATE | 条件 UPDATE：`WHERE last_used_at < now()-interval '1 min'` |
| S-14 | P3 | perf（疑似） | usage 索引 | `idx_usage_user_cost` 含 cost 列，结算 UPDATE 无法走 HOT；`idx_usage_kind` 基数低，且未找到使用者 | 用 `pg_stat_user_indexes` 确认后删除 |
| S-15 | P3 | perf | `serverstore/requests.go:104-115` | 管理面请求日志每翻一页都 `COUNT(*)` + OFFSET | keyset 分页，count 缓存 |
| S-16 | P3 | perf | `llmgateway/handler.go:874-877` | chat 流 drain 到截止时间后，因 Body 未关闭要白等 1s 才结算 | break 前先关闭 Body |

### 2.3 鉴权、目录同步与其余服务端包

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| A-1 | P2 | security/perf | `serverauth/handler.go:564-565`、`oidc.go:318,473`、`qr.go:494-507`、`admin.go:475` | 限流状态下**每个 429** 仍同步写一条哈希链审计（单 worker + 全局 advisory lock，队列 256，入队超时 5s）；攻击者可以挤满审计队列，导致管理员真实操作的审计**静默丢失**（调用方一律 `_ =`），审计表也无界增长 | 限流状态下按 (ip, action) 每分钟最多写一条并计数（✅ 已复核） |
| A-2 | P2 | concurrency | `serverauth/admin.go:1892-1899`、`dir_sync_scheduler.go:60`、`dirsync.go:300-345` | LDAP 目录同步没有互斥。配置保存触发的同步和定时同步并发时，旧配置那一轮会把新筛选范围内的合法员工**停用并吊销令牌**，之后不会自动恢复 | 进程内 TryLock；多实例部署再加 PG advisory lock |
| A-3 | P2 | bug/审计 | `clientplugins/clientplugins.go:251-256` | 管理面读的是 `CurrentUser`（员工上下文键），实际应为 `AdminUser`；"向全员桌面下发插件代码"的上传/启停/删除审计，操作人恒为空，`updated_by` 也恒为空 | 改用 `serverauth.AdminUser(c)`，启停审计记录新值（✅ 已复核） |
| A-4 | P2 | perf | `clientplugins.go:236-249`、`serverstore/client_plugins.go:82` | 插件 bundle 每次下载都把 ≤24 MiB 的 bytea 整个读进内存，没有缓存、ETag 和并发闸；新版本上线后所有在线客户端同时拉取（50 并发约 2–4 GB）；upload 还额外整行读 2 次 | 按 sha256 缓存 + `http.ServeContent`；元数据查询不选 content；加并发闸 |
| A-5 | P3 | bug | `serverauth/dirsync.go:240-246` | 目录同步用过期快照整行回写（status/role/quota），会把同步窗口期间管理员停用的用户写回启用 | 只更新 display_name / email |
| A-6 | P3 | perf/bug | `connectors/assertion.go` | 部分 IdP 每次签发都读全部设置并同步外呼身份端点，没有缓存和限流；端点故障时返回 409 "身份不符"（应为 503） | 短 TTL 缓存；故障返回 503 |
| A-7 | P3 | perf | `serverauth/usage_admin.go:78`、`admin.go:1229` | 用量总览/明细已限 90 天，但管理面主聚合 `GET /admin/usage` 仍不限 from/to 跨度；审计员角色也能触发全保留期聚合（2026-12-09 修复轮补主端点窗口，见 §7.3） | 限制窗口跨度 |
| A-8 | P3 | perf | `serverstore/audit.go:895` | 审计保留清理是一条不分批的 DELETE 加 EXISTS 子查询，首次清理或调低保留期时会出现长事务 | 分批删除 |
| A-9 | 残留 | security | `serverauth/qr.go` | QR 流程表全局 1000 / 每 IP 100，约 10 个来源 IP（IPv6 更容易拿到）就能让扫码登录不可用 5 分钟（QR 已按 /64 归并；OIDC 流程表仍按裸地址计数，2026-12-09 补，见 §7.3） | IPv6 按 /64 聚合 |
| A-10 | 残留 | security | `serverauth/dirsync.go` | 目录同步建的用户行不绑定 external_id，在允许自选用户名的 OIDC 下可被同名首登认领（09-13 P2-9 残留）。2026-12-09 复核：首版“建行即绑定”把 DN 写进 external_id 后，AD 转部门/改名的 DN 变化会让合法员工永久 401；本轮补 LDAP 权威重绑（见 §7.3） | 建行时绑定外部身份，并对 LDAP 已绑定行的 DN 变化做 CAS 重绑 |
| A-11 | 设计 | security | `connectors` 断言 | 所有连接器共用一个 HS256 密钥，任一依赖方拿到它都能为任意连接器签发断言 | 按连接器派生密钥 |

### 2.4 管理后台前端（`server/webadmin`）

无 P0/P1。路由全部懒加载，图表、二维码按需加载，未发现整包引入的大库，65 条管理面路径与 Go 路由逐条一致。

| # | 级别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- |
| F-1 | P2 perf | `pages/Capabilities.tsx:238-249,344-347` | 为算 tab 徽章计数，每次都拉 `approvals?status=all`（服务端 `capabilities.go:735` 不分页，返回全部历史版本），tab=all 时还与 `load` 重复请求 | 服务端提供 counts；列表分页 |
| F-2 | P2 perf | `pages/GatewayFiles.tsx:143-145,330` | 每敲一个字、每翻一页都**串行**重拉一次与过滤条件无关、不分页的按用户汇总（`gateway_files.go:644` 全表 GROUP BY） | 汇总单独挂一个 effect 并加 LIMIT；明细与汇总并行请求 |
| F-3 | P2 bug | `pages/Marketplace.tsx:198`、`pages/Agents.tsx:157` | approvals 请求失败被 `.catch(() => ({approvals: []}))` 吞掉，组织条目静默消失 | 显示错误横幅，或把列表标为不完整 |
| F-4 | P3 security | `App.tsx:271`、`llmgateway/admin.go:1784` | `server_base_url` 只在前端校验 scheme，服务端直接落库并渲染成侧栏 `<a href>`（仅 super_admin 可写） | 服务端也按 http(s) 校验 |
| F-5 | P3 | `pages/Audit.tsx:321,342-349` | 每次应用筛选发两次请求；翻页时重拉保留策略 | 只保留 effect 那一路 |
| F-6 | P3 | `pages/usage/Overview.tsx:56-65` | 每次改日期区间都对每个上游实时查一次余额（服务端无缓存，外呼 N 次） | 只在挂载和手动刷新时查；服务端加短 TTL |
| F-7 | P3 | `pages/usage/Logs.tsx:46-51,75-89,141` | 导出没有错误处理和 busy 锁，用的是未提交的筛选值，超过 5000 行静默截断；翻页时串行重拉日聚合 | 导出用已应用查询的快照，截断时明示 |
| F-8 | P3 | `pages/Users.tsx:554-556,154-158` | 翻页用的是未提交的搜索词；读取失败时旧行仍可操作 | 使用已应用的 q；失败时清空列表 |
| F-9 | P3 | `components/user-search-select.tsx:70` | 用户超过 200 人时，已设主管显示成"未选择" | 按 id 单独解析显示名 |
| F-10 | P3 | 全站 | 没有 AbortController，慢接口在页面卸载后仍跑完 | 慢接口接入取消 |

### 2.5 专项：新增模型后协议选择与下发链路（OpenAI 协议客户端 404）

**现象**（用户反馈）：后台新增模型并选择上游协议后，模型无法稳定下发到客户端；选 OpenAI 协议时，客户端请求报 404。

**链路**：
1. 后台 `gateway_providers.protocol` 与 `models`；
2. `ListModels`（`llmgateway/models.go`，**每次直接查库**）经 bootstrap 下发 `models[].protocols`；
3. 客户端 `enterprise/src/bootstrap.ts` 写入 `modelProtocols`；
4. `GatewayAdapter` 按模型选择适配器：OpenAI 走 `<server>/v1/chat/completions`，Anthropic 走 `<server>/v1/messages`；
5. 网关用 `MatchModelsByProtocol` 选出上游（`LoadUpstreams`，**有 30s 缓存**），再用 `upstreamURLFor` 拼出上游地址转发。

**用响应体区分 404 的来源**：

| 404 响应体 | 来源 | 对应条目 |
| --- | --- | --- |
| `{"error":{"code":"UPSTREAM_ERROR","message":"上游请求失败"}}` 或上游自身的 message | 上游 404，网关原样回传状态码（`handler.go:563` 只收敛错误体） | M-1 / M-4 |
| `{"error":{"code":"NOT_FOUND","message":"模型不存在或不可用"}}` | 网关自身找不到路由（`handler.go:124`、`messages.go:425`） | M-2 / M-3 / M-5 |

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| M-1 | **P1** | bug | `llmgateway/sync.go:97`、`llmgateway/handler.go:373-385` | **同步模型与转发对话用了两套 URL 拼法**：同步是 `base + "/models"`，原样拼接；转发是 `upstreamURLFor`，只要 base 不以 `/v1` 结尾就硬塞一段 `/v1`。版本段不是 `/v1` 的 OpenAI 兼容上游（`/api/v3`、`/api/paas/v4`、`/v1beta/openai` 这一类），模型能同步、能下发，但**每次对话都打到不存在的路径**，上游返回 404。`embeddings` / `completions` / `responses` 共用同一个函数，同样受影响。Anthropic 协议原样使用 base，不受影响，所以表现为"只有选 OpenAI 才 404" | base_url 统一视为"`/chat/completions` 之前的 OpenAI 根地址"：只有域名、无路径时才补 `/v1`，有路径就原样拼接；同步、对话、embeddings 共用一个函数。存量数据先扫 `gateway_providers`，处理"带路径但依赖自动补 `/v1`"的旧值；后台增加"测试连接"，打真实的对话地址 |
| M-2 | P2 | bug | `llmgateway/upstream.go:36,45-51`、`handlers.go:76`、`serverstore/gateway.go:315,370,447,486,648,721,1146,1208,1332` | **路由缓存的失效链有两条窄缺口，不是“从不失效”**：base 已在 `handlers.go:76` 注册 `RegisterModelsChangedHook(InvalidateUpstreams)`，`serverstore/gateway.go` 有 9 处、`llmgateway/admin.go` 有 5 处调用 `InvalidateModelsChanged`，多数写路径会失效缓存；真正漏的是“删除 provider”与“渠道同步”两条写路径不触发回调 ⇒ 目录（每次查库）已更新、路由（30s TTL）仍是旧的，新增模型/删除上游后最多 30s 内 `NOT_FOUND`，过一会儿自愈，表现为“时好时坏” | 在这两条漏掉的写路径提交后调用 `notifyModelsChanged`（直接 `InvalidateUpstreams` + 通知其它监听者）；补“新增/删除/同步后立即生效”的用例 |
| M-3 | P2 | design | `enterprise/src/bootstrap.ts:85,197` | **客户端只在会话事件时拉一次目录**（登录 / 恢复 / 换账号），没有轮询，也没有失败后重拉。新增模型要等重新登录或重启才可见；管理员把上游从 anthropic 改成 openai 后，已运行的客户端继续用旧的 `modelProtocols` 打 `/v1/messages`，网关按 anthropic 协议查不到这个模型，返回 404 | 定期重拉（例如 5 分钟一次，窗口获得焦点时也拉）；收到网关 `NOT_FOUND` 时立即触发一次 bootstrap 重新同步 |
| M-4 | P2 | bug | `llmgateway/messages.go:488-498` | `both`（双协议）配以 `/v1` 结尾的 base 时，`anthropicBaseURL` 拼出 `…/v1/anthropic/v1/messages`，结果 404。客户端遇到双协议模型优先走 Anthropic（`model-protocol.ts`），所以这类配置等于必然 404 | 先去掉结尾的 `/v1`，再拼 `/anthropic/v1` |
| M-5 | P3 | bug | `llmgateway/upstream.go:146-158` 与 `models.go:43-46` | 某个上游的 key 解不开或 `models` JSON 损坏时，路由会跳过它，但 `ListModels` 仍把它的模型下发给客户端，结果是永久 404 | 目录与路由按同一判据过滤 |

**证据**：URL 拼接函数原样复刻后实测（会话临时目录 `urlprobe/main.go`）：

| 后台填的 base_url | 同步模型 | 实际转发对话 |
| --- | --- | --- |
| `https://api.example.com` | `…/models` | `…/v1/chat/completions` |
| `https://api.example.com/v1` | `…/v1/models` ✅ | `…/v1/chat/completions` ✅ |
| `https://ark.example.com/api/v3` | `…/api/v3/models` ✅ | `…/api/v3/v1/chat/completions` ❌ |
| `https://open.example.com/api/paas/v4` | `…/v4/models` ✅ | `…/v4/v1/chat/completions` ❌ |
| `https://gen.example.com/v1beta/openai` | `…/openai/models` ✅ | `…/openai/v1/chat/completions` ❌ |
| `both` + `https://api.example.com/v1`（Anthropic 侧） | — | `…/v1/anthropic/v1/messages` ❌ |

结论来自读代码和函数复刻测试，没有连真实上游，也没有起数据库。修复时应把上表转成 `upstreamURLFor` 的表驱动回归用例。

---

## 3. 客户端自研插件与功能

### 3.1 desktop / enterprise / gateway-client / host-home / host-locale

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| D-1 | P2 | leak | `desktop/scripts/e2e-client.mjs:376-383,1167`；上游 workspace-changes `recorder.ts:270` | 上游插件为每个会话在系统临时目录 `mkdtemp` 一个 git 对象库，只在 dispose 时删除。我方 e2e 没有重定向 `TMPDIR`，清理时又直接 SIGKILL，**每跑一次漏约 540 MB**（本机发现 19 个，把 5.8G 的 `/tmp` tmpfs 撑满）；生产中 `shutdown.ts` 的 5s 宽限内常删不完，强退或崩溃也会遗留 | e2e 设 `TMPDIR/TEMP/TMP=<workDir>/tmp` 并在 cleanup 时删除；产品启动前把 TMPDIR 指到 `<homeDir>/tmp/run-<pid>`，并回收 PID 已死的目录；向上游提 issue |
| D-2 | P2 | perf | `desktop/src/update-download.ts:906-922` | 安装包下载**每个网络块**都原子重写一次续传状态（mkdir + 写临时文件 + rename）；200 MB 包要 3k–13k 次，Windows 上每次还会被 Defender 扫描 | 每 ≥4 MB 或 ≥1s 写一次，结束/中止时强制写（✅ 已复核） |
| D-3 | P2 | perf/bug | `desktop/src/macos-update-install.ts:118-119` | macOS 原地更新在主进程 `spawnSync` 依次跑 hdiutil / plutil / codesign / du，**没有 timeout**；挂载卡死时主进程永久挂起 | 改成异步 `execFile` + 每条命令超时，超时走 fallback |
| D-4 | P2 | bug | `enterprise/src/server-connector/tls.ts:114-115` | TLS pin 按 `host:port` 匹配，但 Electron `setCertificateVerifyProc` 的 Request **没有 port 字段**（`electron.d.ts:23416` 起只有 hostname / certificate / verificationResult / errorCode 等），按文档配置的 pin 永远匹配不上；`tests/tls.spec.ts` 手动注入 `port:443`，是假绿；每次握手还同步读取并解析指纹库 | 键统一为 hostname，兼容旧键；指纹库放内存缓存；测试改用真实请求形状（✅ 已复核） |
| D-5 | P2 | perf | `enterprise/src/error-reporting.ts:10` | 顶层静态 import `@sentry/node`（205 个模块，约 130 ms），未启用上报的用户每次启动也要付这笔 | 拿到 DSN 后再 `createRequire` 加载 |
| D-6 | P3 | perf | `desktop/src/main.ts`、`shell-environment.ts:13,151` | 登录 shell 环境捕获在 `whenReady` 之后才串行 await（0.3–1.5 s），整段启动链全串行 | 提前发起这个 promise；窗口与 boot 并行 |
| D-7 | P3 | perf | `desktop/src/log-files.ts:232-239` | 每行日志都 `existsSync` + `lstatSync` + `appendFileSync`；目录超上限后每写一行都全目录扫描 | 持有 fd；清理加冷却时间 |
| D-8 | P3 | leak | `desktop/src/skill-routing.ts:538,674-690` | agent 销毁后 states / tables 可能残留，异步 refresh 会把已销毁 agent 的表重新插回去（持有整个 Agent 对象） | 销毁时无条件删除；写入前检查是否已销毁 |
| D-9 | P3 | bug | `gateway-client/src/auth.ts:331-349` | `fetchJSON` 先 clearTimeout 再读 body，慢 body 会无限挂起，而且没有大小上限 | 把读 body 放进计时范围并加上限 |
| D-10 | P3 | perf（疑似） | `desktop/src/electron-runtime.ts:203-239,1380-1382` | 每个子 frame 加载完成都会启动一个 250 ms 轮询（5–6 s），iframe 频繁重载时会叠加 | 先按登录页 origin 过滤 |

### 3.2 browser / connectors

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| B-1 | P1 | — | — | 见 P1-4、P1-5 | — |
| B-2 | P2 | perf（回归） | `browser/src/index.ts:1029`、`shell-pages.ts:535,1429` | 心跳用的是注释帧 `': ping'`，EventSource 收到时不触发任何事件，于是壳页面/蒙版页判定"4s 无事件"后每 1.5 s 轮询一次 `/state` + `/ops`（约 60 KB），从应用启动起永不停止 | 心跳改成具名事件并计入 `lastSseAt` |
| B-3 | P2 | perf | `browser/src/store.ts:888-894,1004`、`guard.ts:363`、`runtime.ts:6347` | 历史达到上限后，每次导航都同步整体重写（约 0.9 MB）；下载**每个进度事件**都整体重写 downloads.jsonl 并推送事件，50 条的事件缓冲被挤掉 | 历史批量裁剪；下载进度只在内存更新，节流落盘 |
| B-4 | P2 | perf（疑似） | `browser/src/shots.ts`、`runtime.ts:3743-3749` | 整页截图不限高度（无限滚动页约需 512 MB 栅格），8 MiB 上限是截完才检查，超限还会再截一次 | 截图前按最大像素数限制高度或缩放 |
| B-5 | P3 | perf | `runtime.ts:5911-5961,6617` | `wait_for` 每 50–250 ms 读一次 `innerText`（强制整页排版），每轮新建远程对象且从不释放 | 页内 MutationObserver + `awaitPromise` |
| B-6 | P3 | perf | `runtime.ts:4673,7384-7405` | 没有跨进程 iframe 的页面上，frame:N 首次调用必然空等 500 ms，再加一轮 Runtime 重启 | 按需等待 |
| B-7 | P3 | leak | `connectors/src/pinned-http.ts:217-224`、`auth.ts:378,394` | 被淘汰的 keep-alive Agent 不销毁，空闲 socket 泄漏；第三方元数据 `.json()` 不限大小（含解压后） | 淘汰时 `destroy()`；读取加上限 |
| B-8 | P3 | bug | `browser/src/shell-pages.ts:351,1111` | refresh 不合并、不排序，旧响应可能覆盖新状态 | 序号守卫 + 合并 |
| B-9 | P3 | bug（疑似） | `browser/src/guard.ts:70` | 并发同名下载可能落到同一路径并互相覆盖 | 用 O_EXCL 占位 |

### 3.3 wasm-apps / wasm-apps-host

两个包里都没有 `WebAssembly.*` 调用，wasm 只在服务端执行，所以不存在客户端编译缓存类问题。

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| H-1 | P1 | — | — | 见 P1-3 | — |
| H-2 | P2 | perf | `wasm-apps-host/src/cache.ts:371-397,566-569`、`handler.ts:614-622` | 每次写缓存都递归扫描整个缓存树（串行 stat），handler 等写完才返回；1000 条时每次 put 约 82 ms，冷启动一个上百资源的应用会多出数十秒 | 内存维护 total 与 LRU 索引；put 不阻塞响应 |
| H-3 | P2 | bug | `wasm-apps-host/src/wasm-apps.ts:580-606` | `gatewayRequest` 的超时和取消只覆盖到响应头，读 body 不受限也不可取消 | 计时器和 signal 延续到 body 读完，并加上限 |
| H-4 | P2 | security/DoS | `wasm-apps-host/src/handler.ts:303-317` | 应用 AI 桥先 `arrayBuffer()` 读满整个请求体，再判断体积；content-length 预检在 AI 分支之后 | 先查声明长度，再流式计数读取 |
| H-5 | P3 | perf | `electron-adapter.ts:293`、`handler.ts:619,629`、`app-protocol.ts:431-433` | 响应路径多余拷贝 3 次；`decodeBase64Body` 用正则处理 8 MiB 约 26 ms（直接 `Buffer.from` 2–4 ms），峰值内存超过 60 MiB | 共用一份 Buffer；先解码再校验 |
| H-6 | P3 | — | `electron-adapter.ts:291-311` | `createPlatformFetch` 本地不设响应上限 | 本地按上限截断 |
| H-7 | P3 | perf | `cache.ts:418` | 为比较 ETag 读入整个 body | 增加只读 meta 的路径 |
| H-8 | P3 | perf | `client/wasm-apps/.../publish-app.ts:672-679` | 渲染主线程同步对最大 32 MiB 文件做 base64，卡顿数百 ms | `FileReader` / `toBase64` |
| H-9 | P3 | bug（疑似） | `cache.ts:446-452` | 登出清缓存时，在途 put 会重新落盘上一用户的内容 | 清缓存时按代际作废在途写入 |

### 3.4 cron / capability-center / memory-evolve / 客户端 UI 小包 / fabric

| # | 级别 | 类别 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- | --- | --- |
| C-1 | P1 | — | — | 见 P1-2 | — |
| C-2 | P2 | perf | `cron/src/host-scheduler.ts:102`、`host-ledger.ts:221,630,814,1065` | 调度器**每 30s** 写 `lastTickAt`，每次都全量深拷贝 + 整份账本 JSON 重写 + fsync；每次执行还要 4 次全量 mutate；执行记录原样复制 prompt（最多 100 条，prompt 无长度上限）；`lastTickAt` 变化每 30s 必推一帧 SSE，客户端随即拉 2 次 `/state`。实测 50 任务 × 4 KB prompt 时账本约 20.7 MB、单次 mutate 约 104 ms | `lastTickAt` 只放内存；执行记录存 hash 而非 prompt；mutate 只备份改动的 job（✅ 已复核） |
| C-3 | P2 | perf | `client/foot-menu/src/client/index.ts:154-215` | 对 body 子树挂无节流的 MutationObserver，每次变化都两遍 `querySelectorAll('button')` + 正则；流式输出时每次 React 提交都触发（3000 个按钮时约 33 ms/次） | rAF 合并（同包已有现成写法），或改用 CSS 隐藏 |
| C-4 | P3 | perf | `client/panel-surface/src/client/surface.tsx:120,150,266` | 任何 DOM 变化都让打开中的面板整棵重渲染（4 个面板挂 4 个常驻观察器）；疑似 container 脱离文档后不重建 | 只在激活状态变化时 render；检查 `isConnected` |
| C-5 | P3 | perf | `memory-evolve/src/client/advisor/advisor-store.ts:36,377,482` | 总闸开启后 Advisor 每秒轮询，每次都 patch 新对象引发重渲染，窗口隐藏时也不停 | 判等后再 patch；`document.hidden` 时暂停 |
| C-6 | P3 | perf | `memory-evolve` 的 `context-meter-warn.ts:88`、`session-filter.ts:261` | 默认关闭的增强功能开启后是无节流观察器（含 `getComputedStyle` 强制样式重算） | rAF 合并 |
| C-7 | P3 | perf | `client/account-card/src/client/AccountCard.tsx:53,572` | 每 10s 两次请求并无条件 `setUsage`，窗口隐藏也轮询（服务端对应 S-9 的重查询） | 判等；不可见时暂停 |
| C-8 | P3 | bug（疑似） | `capability-center/src/host/skill-install.ts:3706` | 技能内容哈希的目录排序用了依赖区域设置的 `localeCompare`，切换语言后可能批量误判"已本地修改" | 按码点比较（同步更新 vendored 侧和 parity 测试） |
| C-9 | P3 | perf | `memory-evolve/lib/store.js:1667` | `SuggestionQueue.append` 每追加一条都整文件读写，累计 O(n²)，且队列无上限 | 追加写 + 上限 |
| — | ✅ | — | `community/fabric` | 没有 main / exports / bin / DSH 入口，符合约束 | — |

---

## 4. 已检查且未发现问题的区域（摘要）

- **服务端**：
  - 路由只有 `/api/server`、`/api/client/v2` 两个业务前缀（加上有意保留的网关 `/v1`），旧前缀未回归。
  - SQL 全部参数化。
  - 余额扣减用条件 UPDATE + 行锁 + ledger 差额收敛，是幂等的。
  - 限流 map 有上限；retention 分批或按分区 DROP。
  - archiveutil 防住了 zip slip 和炸弹包。
  - 出站请求都走 SafeOutbound 并有超时。
  - `http.Server` 四类超时齐全、优雅关停；Docker 以非 root 运行。
  - 已修条目未回归：WDB-1 先判长度再物化；P0-3 服务路径不拉制品字节。
- **webadmin**：路由懒加载、CSRF 单飞续期、token 不落 localStorage、无 innerHTML、主要列表都有序号守卫。
- **桌面**：
  - BrowserWindow 开启 contextIsolation / sandbox，nodeIntegration 关闭。
  - 外链白名单；三个导航钩子共用同一闸门。
  - 更新清单强制 https，sha256 流式校验。
  - 令牌用 safeStorage 存储。
- **browser / connectors**：CDP 订阅与超时清理齐全；各缓冲都有上限；OAuth 使用 state + PKCE S256，回调只监听回环地址；token 刷新单飞；DNS 钉扎且拒绝 3xx。
- **wasm 宿主**：`wasm_path` 做 realpath 包含判定；应用窗口沙箱与导航闸门在位；深链队列有上限。
- **cron / 能力中心**：补跑与重叠执行已防住；原子写 + 文件锁；技能归档防 zip slip/炸弹包；按技能名加锁防并发安装/卸载。

## 5. 方法局限

- 没有起 PostgreSQL。S-2、S-4、S-14、W-12 等数据库性能结论来自读代码和 PG 机制推理，建议在预发库上用 `EXPLAIN (ANALYZE, BUFFERS)` 与 `pg_stat_statements` 验证。
- 没有跑 `yarn check`、e2e 和全量 Go 门禁；网关微基准在低功耗 CPU 上测得，量级可信，绝对值偏慢。
- P1-2 的实际可利用程度取决于上游审批策略对 `cron_create` 的拦截行为，需要在受限预设下实测一次。
- prebuild 的增量判定因本机产物不全没有得出结论。
- 子代理的探针放在会话临时目录，没有入库；修复时应把关键探针转成会先失败的回归用例（AGENTS.md §9）。

## 6. 过度防护与降级（2026-12-08 补充）

### 6.1 产品口径（所有者决定）

> **agent 是员工的分身：员工有什么权限、能看什么，agent 就能看什么。本地客户端对本地用户完全公开。**

据此，浏览器插件（`packages/host/browser`）的以下防护被认定为过度防护，予以移除（实施提交 `479000659f`，已在 PR #45 内；决策记录 `docs/decisions/2026-12-08-browser-agent-equals-employee.md`。原报告写的分支 `browser-drop-text-redaction` 在仓库 ref 里不存在，不要按分支名复现）：

| 移除项 | 原用途 | 为什么不需要 |
| --- | --- | --- |
| 文本脱敏：`stripSensitiveText` / `stripSensitiveUrl` / `mask*` / eval 结果打码 | 对历史、书签、下载、账本、标题、op-log、对话框、剪贴板中的 `key=value`、URL 凭据参数打码 | 这些数据存在用户自己的磁盘上、显示在用户自己的界面里，脱敏防不了任何人，反而让原文不可逆地丢失；它还是 P1-4（O(n²) DoS）的来源 |
| 已填凭据回流打码：`filledSecrets` / `redactSecretsText` | 防止凭据库代填的密码随页面文字回流进模型上下文 | 员工本人能看到自己的密码，agent 作为分身同样可以 |
| 凭据窗口：填完凭据后的一段时间内拒绝截图、eval、快照 | 防止 agent 看到含凭据的页面 | 同上 |
| eval 出网拦截（`denyEgress`）、凭据页 eval 限制 | 防止页面脚本把数据外发 | 员工可以访问的网络，agent 都可以访问 |
| 本机/内网目标导航拒绝、`browser_fetch` 的本机 URL 拦截 | 防止 agent 访问本机控制面与内网 | 员工可以访问本机与内网，agent 同样可以 |

**保留**：URL 协议的合法性校验（`javascript:` 等非网页协议）、wasm 应用窗口的同源规则（这是应用沙箱，与 agent 无关）、宿主壳页面本机 API 的同源防护（这层防的是网页攻击宿主界面，不是限制 agent）、为控制体积而做的长度截断。

**已接受的风险**：页面内容里的提示注入，从此以员工的完整权限行事（可以外发数据、访问本机与内网）。这是该口径的直接后果，所有者已知并接受。

### 6.2 其他过度防护造成的性能代价（建议）

| # | 防护 | 代价 | 建议 |
| --- | --- | --- | --- |
| O-1 | 每次读库都开事务钉 search_path（R13-GH3，`serverstore/usage_ledger.go:3495`，实测约 50 个调用点；初版写 62，按 `newUsageReadConn` 45 + `Context` 2 + `WithUsageSearchPathRead` 3 计） | S-3、S-4 的大头：缓存命中也要 3 次往返；网关首字节前约 30 次往返。要利用它，攻击者得先有数据库 DDL 权限，到那一步这层防护已经没有意义 | 改为连接级设置一次（DSN `options=-c search_path=<schema>` 或 pgx `AfterConnect`），或者表名带 schema 前缀；纯读不开事务 |
| O-2 | cron 账本为了一个 `lastTickAt` 每 30s 全量重写 + fsync（C-2） | 主线程阻塞几十到上百毫秒，每天写盘 0.7–3.5 GB | `lastTickAt` 只放内存 |
| O-3 | 安装包下载每个网络块都原子写续传状态（D-2） | 上千次建文件 + rename | 按 4 MB / 1s 节流 |
| O-4 | 被限流的请求也逐条写哈希链审计（A-1） | 全局串行，真实审计反被挤掉 | 限流状态下只写计数 |
| O-5 | 出站请求体每次都完整 JSON 往返净化，failover 每个候选再来一遍（S-10） | 550 KB 约 8.5 ms | 先用 `containsJSONKey` 判断，无私有字段直接放行 |

### 6.3 本报告中安全定级过高的条目（降级）

| 条目 | 原定级 | 调整后 | 理由 |
| --- | --- | --- | --- |
| F-4 `server_base_url` XSS | P3 | 撤销 | 只有 super_admin 能写，super_admin 本来就能改全部配置 |
| H-4 AI 桥先读完请求体再判大小 | P2 | P3（内存卫生） | "攻击者"是员工自己客户端里的应用，最多影响本机 |
| W-3 上传分片先读满再校验归属 | P2 | P3 | 要先登录才能打，且有路由层和全局预算兜底 |
| A-11 连接器共用一把 HS256 密钥 | 设计 | 撤销 | 依赖方都在信任边界内 |
| P1-4 浏览器脱敏 O(n²) | P1 | 已通过移除脱敏解决 | 见 §6.1 |

按 §6.1 的口径，**客户端** connectors 出站守卫里"拒绝私网/回环地址、http 只允许回环"的部分（`connectors/src/outbound.ts`）**已决定放开**（2026-12-08）：连接器可以经 http/https 访问员工能到达的任意地址，包括内网、回环、私网 IP；只保留 URL 格式与协议的合法性校验。P1-5（gzip 断流导致读取挂起）在同一批改动中修复。**服务端**的 SafeOutbound / SSRF 防护不在此列：服务端不是员工的分身，它处在机房网络位置，防的是借服务端访问元数据服务与内网。

## 7. 修复状态与验证（2026-12-08 首轮 → 2026-12-09 修复轮）

### 7.1 口径与基线

- 初版（提交 `0f5e5a7312`）把“代码已改”与“验收已过”混写成 ✅，并在末尾写“由 CI 验证”。这两句都不成立：本 PR 自己的 `de-catalog-refresh` / `de-run-temp-dir` 记录仍是 `implemented`（desktop 单包门禁 `VERDICT FAIL`，含 wait-budget 2 条），`browser-drop-text-redaction` 自认 B-3/B-4/B-9 未做变异回退；`897ccfca39` 的 CI 也不是全绿（`cmd/server TestSelfLockPeriodicReclaimHeals`、webadmin `Audit.test.tsx`、`check:ci-scripts` flake）。本版改为按条目给“代码状态 / 验证状态”，不再用“全部修复”这种复合结论。
- 基线：`master @ 7a1029e317`。PR #44 head `49aaf272c1` 与 PR #45 head `6fbc248ed4` 均从此提交分叉、互不包含；本报告随 PR #45 引入，**不在 PR #44 树内**。
- 验证分级：**A** = 命令 + 实际输出已回填到 `changes/*.json` 的 `verification`；**B** = 分支内回归用例已提交、待集成/CI 复跑（本节只写命令与预期，不写“已通过”）；**C** = 仅代码/静态核对，未跑；**D** = 未修/部分修/撤销。`6fbc248ed4` 的 CI 绿只覆盖该提交已有的内容，不覆盖 2026-12-09 修复轮（后者并入本 PR 后才统一复跑）。

### 7.2 首轮条目状态

**P1 逐条**：

| 条目 | 代码状态 | 验证状态与方式 | 备注 |
| --- | --- | --- | --- |
| P1-1 计费漏收 | 已修 `16fb5a2e3c` | **A**：`go test ./internal/llmgateway/ -run TestP11`（作者本机 PG 回填 2 PASS；全包 326.9s） | 引入 P1-2 忙等，12-09 修（§7.3） |
| P1-2 cron 提权 | 已修 `999c0bb1e9` | **A**：`audit-1208-cron-caller-permission.spec.ts` 9/9 | 残余：`POST /api/cron/action` 仍接受任意 roster 内 permission（GUI 面，记录已注明） |
| P1-3 wasm proof 退出 | 已修 `4f5f9dbbe0` | **A**：`proof-budget.spec.ts` 4 条 | — |
| P1-4 浏览器脱敏 O(n²) | 已修（整体移除脱敏）`479000659f` | **A**：`agent-equals-employee-verbatim.spec.ts` + shell-origin 8/8；旧实现 64 KiB ≈21.3s（§1） | 账本重放、`browser_run` 控制台文本见决策记录「已知后果」；B-4 的 clip 分支 12-09 补 |
| P1-5 gzip 断流挂起 | 已修 `985a4db0c5` | **A**：`pinned-http-body-and-pool.spec.ts` 11 条 + connectors 记录已回填 | — |
| P1-6 防重放表扫描 | 已修 `1f2309c5d7` | **A**：`-run ReplayGuard` ok；bench 40k/60k/100k ≈244/231/596ns | — |
| P1-7/M-1 OpenAI 404 | 已修 `5b3a403d76` | **A**：URL 表 5 组 + 3 条 PG 路由用例 | M-2 的窄缺口同一提交修复；M-4/M-5 同批 |

**P2/P3 分组**（细节以 `changes/2026-12-08-*.json` 为准；`status=implemented` 的条目不算验收通过）：

| 范围 | 代码状态 | 验证状态 | 备注 |
| --- | --- | --- | --- |
| §2.1 W-1～W-14 | 已修（W-7 分页、W-8 句柄复用留后续） | B（包内用例/包门禁；W-10 见 §7.3） | W-10 只做缓存 + 阻塞项重采，顺序未动；W-12 见 §7.3 |
| §2.2 S-2～S-16 | 已修（S-14 待 pg_stat；S-15 仍 OFFSET） | B | S-15 只在 page>1 复用总数 |
| §2.3 A-1～A-6、A-11 | 已修 / 撤销 | B | A-7/A-9/A-10 见 §7.3；A-11 撤销 |
| §2.4 F-1～F-10 | 已修 | B | F-4 撤销；F-6 的 `?refresh=1` 仍无生产调用方（§7.4） |
| §2.5 M-1～M-5 | 已修 | B/A | M-2 只补删除 provider/渠道同步两条；M-3 的默认模型重置见 §7.3 |
| §3.1 D-1～D-10 | 已修 | B | D-6 只前移 shell 环境捕获，窗口与 boot 并行未做 |
| §3.2 B-2～B-9 | 已修（B-2/B-4 见 §7.3） | B | B-2 的服务端具名心跳行缺测试锁定，12-09 补重连 resync |
| §3.3 H-2～H-9 | 已修 | B | H-4/W-3 按 §6.3 降级 |
| §3.4 C-2～C-9 | 已修 | B | — |
| §6.2 O-1～O-5 | 已修 | B | O-1 调用点实测约 50（不是 62） |
| §6.1 移除面 | 浏览器/客户端 connectors 已移除；服务端 URL 校验镜像放开 | B | 服务端 SafeOutbound/SSRF 保留；旧地址策略文档仍有漂移（§7.4） |

`au-approvals-counts-paging`、`au-connector-assertion-identity`、`de-catalog-refresh`、`de-run-temp-dir` 四条记录仍是 `implemented`：前两条的 PG 用例在作者环境未跑，后两条的 desktop 门禁有 wait-budget 2 条失败（本机无 Electron 二进制；CI 绿不等于记录已回填 `verified`）。本报告不替它们改状态。

### 7.3 2026-12-09 修复轮（并入本 PR 后统一验证）

| 条目 | 改动/位置 | 验证方式 | 当前状态 |
| --- | --- | --- | --- |
| W-10 快照阻塞项重采 | `readyz.go` `publishSnapshot`；作者提交 `c18ac07a08` | `cd server && go test ./cmd/server -run TestSelfLockPeriodicReclaimHeals -count=1` | **已修**，随 `6fbc248ed4` CI 绿；顺序未动（§7.4） |
| A-1 审计出口登记 | `audit_throttle.go` 字段/方法改名 + `Audit.test.tsx` 登记；作者提交 `6fbc248ed4` | `cd server/webadmin && npx vitest run src/pages/Audit.test.tsx`（27/27） | **已修**，随 `6fbc248ed4` CI 绿 |
| drain 忙等 | `messages.go:299-301` 断开后不再 select 永久关闭的 `ctx.Done()`；chat 泵同形 | `cd server && PG_DSN_TEST=postgres://… go test ./internal/llmgateway/ -count=1 -run 'TestP11|TestAnthropicClientGoneDrainDoesNotSpin|TestChatClientGoneDrainDoesNotSpin|TestClientGoneDrainDeadlineWakesWithoutIdleTick' -v`；`… -race` | **已随 fix/pr45 全量验证通过**：5 个用例 PASS（计费 2000/900 不回退；两条泵 drain 窗口轮次增长 ≤5，修复前变异 411,948/394,156 轮）；`-race` 全包 ok 278.279s、0 data race（`changes/2026-12-09-gw-anthropic-drain-busy-spin.json`） |
| A-10 LDAP DN 重绑 | `dirsync.go` 对 `external_source='ldap'` 做旧 DN CAS 重绑 + `RebindLDAPExternalIdentity` | `cd server && PG_DSN_TEST=postgres://… go test ./internal/serverauth/ -count=1 -run 'TestA10DirSyncBindsExternalIdentity|TestA10RebindOnLDAPDNChange' -v`；store 层 `./internal/serverstore -run TestRebindLDAPExternalIdentityCAS` | **已随 fix/pr45 全量验证通过**：2 个用例 PASS（DN 变化后重绑 + 1 条 dirsync_identity_rebind 审计、OIDC 绑定不动、新 DN 登录成功）；store CAS 1 个用例 PASS（`changes/2026-12-09-st-a10-ldap-dn-rebind.json`） |
| A-7 主聚合窗口 | `admin.go` 的 `usage` 补 `usageWindowWithinMax` | `cd server && PG_DSN_TEST=postgres://… go test ./internal/serverauth/ -count=1 -run 'TestA7Usage' -v`；`… -run 'Usage|R15C' -v` | **已随 fix/pr45 全量验证通过**：4 个用例 PASS（90 天通过 / 91 天 400 / 主聚合端点在任何聚合之前拒绝）；`Usage|R15C` 28 个用例不回退（`changes/2026-12-09-au-usage-main-window.json`） |
| A-9 OIDC /64 | `oidc.go` 复用 QR 的 IPv6 /64 归并 | `cd server && go test ./internal/serverauth/ -count=1 -run 'TestA9' -v`；`PG_DSN_TEST=postgres://… go test ./internal/serverauth/ -count=1 -run 'OIDC|Oidc' -v` | **已随 fix/pr45 全量验证通过**：4 个用例 PASS（同一 /64 第 101 条拒、另一 /64 与 IPv4 不受影响）；OIDC 32 个用例 0 SKIP / 0 FAIL（`changes/2026-12-09-au-oidc-ipv6-64.json`） |
| M-3 保留用户默认模型 | `bootstrap.ts` 的 `refresh()` 传 `applyDefaultModel:false`，只在会话事件写 `agent-default-model` | `corepack yarn workspace @zeokeel/dsh-enterprise vitest run tests/bootstrap-refresh.spec.ts tests/bootstrap.spec.ts`；`node scripts/check-workspaces.mjs --only @zeokeel/dsh-enterprise` | **已随 fix/pr45 全量验证通过**：26 tests passed；单包门禁 VERDICT PASS 21/21（本机需 `DSH_AGENTS_HOME` 指向空目录：默认 `~/.agents/skills` 的既有技能会让 2 条无关墓碑用例报 RESIDUE——环境）（`changes/2026-12-09-de-catalog-refresh-keep-user-default.json`） |
| B-2 重连再同步 | `shell-pages.ts` 的 `es.onopen` 触发一次 `refresh()`，心跳仍不拉状态 | `corepack yarn workspace @zeokeel/dsh-browser vitest run tests/shell-pages.behavior.spec.ts tests/shell-pages.spec.ts`；`… tests/shell-ui-defects.spec.ts` | **已随 fix/pr45 全量验证通过**：53 / 58 tests passed（behavior 46 + shell-pages 7 / behavior 46 + shell-ui-defects 12）；包全量 1000 passed（`changes/2026-12-09-browser-b2-reconnect-resync.json`） |
| B-4 clip 像素上限 | `shots.ts` 的 clip 分支同样按最大像素/高度缩放或拒绝 | `corepack yarn workspace @zeokeel/dsh-browser vitest run tests/shots.spec.ts`；`… tests/hidden-window-fallbacks.spec.ts` | **已随 fix/pr45 全量验证通过**：16 / 28 tests passed；1280×2,000,000（2.56 Gpx）clip 在抓帧前被拒（`changes/2026-12-09-browser-b4-clip-pixel-cap.json`） |
| W-12 字面量谓词 | `diag.go` 的 `RecentFailures` 直接用 `outcome <> 'ok'`，匹配 0092 部分索引 | `cd server && PG_DSN_TEST=postgres://… go test ./internal/wasmapp/diag/ -count=1 -run 'TestRecentFailuresQueryUsesLiteralOutcomePredicate|TestRecentFailuresQueryHitsFailedPartialIndex' -v`；`go test ./internal/wasmapp/diag/ -count=1 && cd .. && node scripts/check-migration-range.mjs` | **已随 fix/pr45 全量验证通过**：2 个用例 PASS（字面量谓词 + force_generic_plan 下命中 idx_wasm_call_events_app_failed）；diag 全包与 0001–0092 / 84 个迁移校验和一致（`changes/2026-12-09-wa-w12-diag-partial-index.json`） |
| 内网 http OAuth 刷新 | `mcp-oauth-provider.ts` / `auth.ts`：刷新改走自研 `refreshOAuthToken`（保留 redirect 栅栏、截止、1 MiB 上限） | `corepack yarn workspace @zeokeel/dsh-connectors vitest run tests/token-refresh.spec.ts tests/token-refresh-single-owner.spec.ts tests/oauth-redirect.spec.ts`；`node scripts/check-workspaces.mjs --only @zeokeel/dsh-connectors` | **已随 fix/pr45 全量验证通过**（定向 35/35）；单包门禁 609/610 passed，唯一失败是 live 公网 E2E 的 `mcp.deepwiki.com` DNS 解析 5000 ms 超时（环境限制，非本改动）（`changes/2026-12-09-cp-insecure-token-refresh.json`） |

> 上表 9 条 2026-12-09 记录的 `verification` 已按 fix/pr45 的实测输出回填：全仓 Go 包（`go test -tags=skills,apps,connectors ./...`，真 PG 18）EXIT=0、20/20 根守卫、webadmin 1081 tests、`make webadmin-variant-tests` 全绿（fix/pr45 实跑日志 `final-go.log` / `final-ts.log` / `integration-ts.log`）；逐条定向命令见各行。命令里的 `postgres://…` 是 DSN 占位符（执行前换成可连接的测试库），与 `changes/2026-12-08-gw-model-routing-chain.json` 同口径。仍属环境限制的只有两处：`check-workspaces` 全量里 `@zeokeel/dsh-connectors` 的 live 公网 E2E（`mcp.deepwiki.com` DNS 超时）失败，以及本机 `~/.agents/skills` 已装技能让 enterprise 的 2 条无关墓碑用例报 RESIDUE（用 `DSH_AGENTS_HOME` 隔离后门禁 21/21 通过）；两者都与本轮改动无关。

### 7.4 仍存的 P2/P3、未验证项与取舍

- **W-10 只修了缓存部分**：`publishGate()` 仍在 `acquireUpload` 之前（限流前）；编译队列深度、DB 可达性等非磁盘阻塞理由最多滞后 5 s（`ReadyzSnapshotTTL`）。这是“缓存只省放行路径开销”的取舍，不是缓存 bug；若要求“故障恢复立即放行”，需把阻塞理由全部现采或加失效通道。
- **W-10 的注释仍语义反转**：`server/internal/wasmapp/readyz/readyz_cache_test.go:121-125` 还是 base 的“Snapshot 不做缓存”说明，而 `AllowPublish` 已走 `publishSnapshot`；属代码注释，不在本次 docs 修改面，留给代码 owner。
- **W-12 是防御性收口**：默认 `plan_cache_mode=auto` 下 PG 仍保留 custom plan（`EXPLAIN EXECUTE` 走部分索引）；只有 `force_generic_plan` 部署会静默退化。因此按 P3 处理，不阻断合并。
- **首轮遗留**：W-7 分页、W-8 句柄复用（需改客户端契约/包依赖）；S-14 冗余索引待生产 `pg_stat_user_indexes` 确认；S-15 仍用 OFFSET（page>1 复用总数）；D-6 只前移 shell 环境捕获，窗口与 boot 并行未做。
- **相邻残余（不在本 PR 修复面）**：A-1 的节流键不含拒绝来源桶、溢出键写入速率约 4096 条/分钟；A-6 无 singleflight；F-6 的 `?refresh=1` 无生产调用方、webadmin 刷新按钮仍可能读 60s 缓存。这些是 2026-12-09 审计的 P3 级残余，未纳入本轮。
- **占位符清理范围（重要）**：`897ccfca39` 只清了一个客户端夹具（`packages/host/connectors/tests/audit-server-catalog.spec.ts`）。HEAD 仍有 **19 处 `销售易`、15 处 `xiaoshouyi`、42 处 `sales-easy`**，多数是 base 既有，含 `server/internal/serverstore/migrations-pg/0042_connectors.sql`、`0084_sales_easy_endpoint_discovery.sql`（迁移带校验和、不可直接改内容，只能新增迁移）。该提交是“夹具占位符化”，不是“公开面清理完成”；`check-no-real-domains` 零命中是因为 `xiaoshouyi.com` 在白名单。彻底清理（README/site/docs/迁移外的存量）需所有者单独决定，不在本 PR 范围。
- **文档漂移（P3）**：`site/src/content/docs/**/philosophy.md` 中英与 `docs/decisions/2026-09-22-client-system-proxy-ban.md` 仍写旧的客户端地址策略；服务端 SafeOutbound/SSRF 未放宽。本 PR 未改这些文件。
- **未验证项**：2026-12-09 修复轮的全部代码改动、`de-*` 两条 `implemented` 记录的 wait-budget 2 条、以及所有 `PG_DSN_TEST` 用例的“修前变红”都还没有在集成分支上复跑；本报告不把“用例存在”当成“验收通过”。

**集成后建议的复跑顺序**：`go test ./...`（真 PG + `-count=1`）→ `node scripts/check-workspaces.mjs` → `make webadmin-variant-tests`（或 CI 等价）→ `node scripts/check-root-guards.mjs` → `node scripts/check-change-intent.mjs` → `node scripts/check-doc-claims.mjs`。前一条失败时不要用后一条的通过来抵消。
