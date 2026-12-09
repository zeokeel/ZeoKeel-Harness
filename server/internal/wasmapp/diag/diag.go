// Package diag 是 WASM 应用平台**诊断 API 的数据面**(设计基线 §4.9 / §8):
// 按应用聚合最近的失败与被杀记录,把结构化错误码 + 可操作 hints 交给调用方。
//
// 为什么 hints 是产品的一部分而不是文案:§4.9 明写"第一消费者是 AI" ——
// 应用作者(或替他排障的 AI)拿到的不是"失败了",而是"下一步改什么"。
// 因此 hint 里出现的数值一律引用 limits 常量(数值单一真源,§5.5),
// 不在这里手写"10 秒""5000 行"。
package diag

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/limits"
	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/abi"
	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/apperr"
	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/applimits"
)

// Failure 是一条失败/被杀记录(§4.9:诊断必须带 guest exit code 与 stderr 尾巴)。
type Failure struct {
	CreatedAt time.Time `json:"created_at"`
	// Version 是这次失败实际执行的版本（空串 = 0089 之前的老数据，不伪装）。
	Version       string `json:"version"`
	Outcome       string `json:"outcome"`
	ReasonCode    string `json:"reason_code"`
	GuestExitCode int32  `json:"guest_exit_code"`
	StderrTail    string `json:"stderr_tail"`
	// Evidence 是**分类依据**（第三轮审计 P3-1）：RUNTIME_MEMORY 这类码光看 reason_code +
	// peak_memory_bytes 无法分辨"真 OOM / panic 误报 / 应用自己打印的同名文本"，而
	// stderr_tail 往往全是 goroutine 回溯。内容形如
	// `kind=stderr_oom_line; peak=…; limit=…; exit=2; anchored=true; line="runtime: out of memory: …"`，
	// 有界（capapi.MaxEvidenceBytes）。空串 = 这次失败没有留下结构化依据（旧行/无依据的码）。
	Evidence   string `json:"evidence"`
	CPUMs      int64  `json:"cpu_ms"`
	PeakMemory int64  `json:"peak_memory_bytes"`
	// DBRows / DBBytes 是**这次失败调用**里应用库读写累计的行数与字节数
	//（2026-09-21 补：这两个字段此前只写不读 —— `wasm_call_events` 有列、
	//  `serve.go` 也采集，但诊断的两条 SQL 都没 select 它们，而技能文档
	//  `references/diagnostics.md` 已经向作者承诺"数据库读写行数与字节"可见）。
	//
	// 为什么挂在失败记录上而不是概览：作者要回答的问题是"这一次请求到底写了几行"
	//（写失败/写少了/写多了），聚合的最大值答不了这个问题。
	DBRows  int64 `json:"db_rows"`
	DBBytes int64 `json:"db_bytes"`
}

// ReasonCount 是一个失败码的计数 + 它的可操作 hints。
type ReasonCount struct {
	ReasonCode string   `json:"reason_code"`
	Count      int64    `json:"count"`
	Hints      []string `json:"hints"`
}

// AppSummary 是一个应用在时间窗口内的失败概览。
//
// 类型名不叫 Summary 是因为 Go 不允许**类型与函数同名**,而函数名
// Summary 是模块间约定的调用入口(调用方通常用 `:=` 接结果,不显式写类型名)。
type AppSummary struct {
	AppID string    `json:"app_id"`
	Since time.Time `json:"since"`
	// Total 是窗口内全部调用数;Failed = Error + Killed(非 ok 即失败)。
	Total  int64 `json:"total"`
	OK     int64 `json:"ok"`
	Error  int64 `json:"error"`
	Killed int64 `json:"killed"`
	Failed int64 `json:"failed"`
	// Reasons 按次数降序(次数相同按错误码升序,保证输出稳定可比)。
	Reasons []ReasonCount `json:"reasons"`
	// Hints 是按 Reasons 顺序去重后的可操作建议(去重:同一 hint 不重复刷屏)。
	Hints              []string   `json:"hints"`
	MaxCPUMs           int64      `json:"max_cpu_ms"`
	MaxPeakMemoryBytes int64      `json:"max_peak_memory_bytes"`
	MaxQueueWaitMS     int64      `json:"max_queue_wait_ms"`
	LastFailureAt      *time.Time `json:"last_failure_at"`
	// Versions 是按**执行版本**聚合的调用结果（次数降序）。作者/管理员据此回答
	// "回滚后有没有止血、新版本是不是更差"（2026-10-22 生产评审 D-02）。
	// 空串项 = 0089 之前的老数据。
	Versions []VersionSummary `json:"versions"`
}

// VersionSummary 是单版本的调用聚合。
type VersionSummary struct {
	Version       string     `json:"version"`
	Total         int64      `json:"total"`
	Failed        int64      `json:"failed"`
	LastFailureAt *time.Time `json:"last_failure_at"`
}

// clampLimit 把调用方给的条数收敛到 limits 声明的默认值/上限:
// limit ≤ 0 = 默认,超过上限 = 上限(诊断接口绝不能因为一次 limit=1e9 拉全表)。
func clampLimit(limit int) int {
	if limit <= 0 {
		return limits.DiagnosticsDefaultLimit
	}
	if limit > limits.DiagnosticsMaxLimit {
		return limits.DiagnosticsMaxLimit
	}
	return limit
}

// requireAppID 拦住空 app_id:调用事件表按 app_id 分区语义查询,空串会把
// "某个应用的诊断"静默变成"全局诊断"(跨应用泄露 + 结果无意义)。
func requireAppID(appID string) error {
	if appID == "" {
		return errors.New("diag: app_id 不能为空")
	}
	return nil
}

// RecentFailures 返回某个应用最近的失败与被杀记录(最新在前)。
// limit ≤ 0 取 limits.DiagnosticsDefaultLimit,超过 limits.DiagnosticsMaxLimit 截断。
func RecentFailures(ctx context.Context, db *sql.DB, appID string, limit int) ([]Failure, error) {
	if err := requireAppID(appID); err != nil {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, recentFailuresQuery, appID, clampLimit(limit))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Failure{}
	for rows.Next() {
		var f Failure
		var created time.Time
		if err := rows.Scan(&created, &f.Version, &f.Outcome, &f.ReasonCode, &f.GuestExitCode,
			&f.StderrTail, &f.Evidence, &f.CPUMs, &f.PeakMemory, &f.DBRows, &f.DBBytes); err != nil {
			return nil, err
		}
		f.CreatedAt = created
		out = append(out, f)
	}
	return out, rows.Err()
}

// outcomeOK 是"成功"的唯一判定值(diag 只看"是不是 ok",其余一律算失败 ——
// 调用事件表刻意没有 outcome 的 CHECK 枚举,词汇表漂移时也要能看见)。
const outcomeOK = "ok"

// recentFailuresQuery 是「最近失败」的唯一 SQL（RecentFailures 与用例共用它）。
//
// ⚠️ `outcome` 的谓词必须是**字面量**（`<> 'ok'`），不能写成绑定参数
// （`outcome <> $2`）：0092 的部分索引条件是 `outcome <> 'ok'`，而规划器要做
// "查询谓词蕴含索引谓词"的证明 —— 绑定参数在 **generic plan** 下不是常量，证明不成立
// ⇒ 索引不命中，"失败稀少时要沿 (app_id, created_at DESC) 扫完保留期内全部成功事件"
// 的代价又回来了（AUDIT-2026-12-08 W-12 的收益消失）。
// outcomeOK 仍是唯一真源：编译期常量拼接，落进 SQL 文本里是字面量，没有注入面。
const recentFailuresQuery = `SELECT created_at, version, outcome, reason_code, guest_exit_code,
		stderr_tail, evidence, cpu_ms, peak_memory_bytes, db_rows, db_bytes
		FROM wasm_call_events
		WHERE app_id = $1 AND outcome <> '` + outcomeOK + `'
		ORDER BY created_at DESC, id DESC
		LIMIT $2`

// Summary 聚合某个应用自 since 以来的调用结果(§4.9 诊断 API)。
// since 必须由调用方显式给出:诊断窗口是审计口径的一部分,不能隐式取 now。
//
// 内存上限类提示按**编译期默认**渲染；装配侧已知生效值时用 SummaryWithMemoryPages。
func Summary(ctx context.Context, db *sql.DB, appID string, since time.Time) (AppSummary, error) {
	return SummaryWithMemoryPages(ctx, db, appID, since, 0)
}

// SummaryWithMemoryPages 与 Summary 同义，但按**生效**的单实例内存页数渲染提示
// （memoryPages=0 ⇒ 编译期默认 limits.InstanceMemoryPages；见 HintsForMemoryPages）。
func SummaryWithMemoryPages(ctx context.Context, db *sql.DB, appID string, since time.Time,
	memoryPages uint32) (AppSummary, error) {
	return SummaryWithLimits(ctx, db, appID, since, memoryPages, applimits.Defaults())
}

// SummaryWithLimits 与 SummaryWithMemoryPages 同义，但时间预算也按**生效**的限制项渲染。
func SummaryWithLimits(ctx context.Context, db *sql.DB, appID string, since time.Time,
	memoryPages uint32, lim applimits.Limits) (AppSummary, error) {
	return summaryWithLimits(ctx, db, appID, since, memoryPages, lim, nil)
}

// SummaryWithAppLimits 与 SummaryWithLimits 相同，但把**该应用**的生效并发四轴
// （全局 + per-app 覆盖，来自 queue.Scheduler.EffectiveOptions）一并交给提示渲染。
//
// 为什么需要它（2026-10-22 生产化评审）：429 提示里写的是"默认 N 个在跑"，而管理员
// 可以把某个应用单独调成 1 或 4；作者看到默认值会按错误的并发模型调优。诊断的第一
// 消费者是 AI（§4.9），数字必须与**这个应用**实际被判定的值一致。
func SummaryWithAppLimits(ctx context.Context, db *sql.DB, appID string, since time.Time,
	memoryPages uint32, lim applimits.Limits, axes limits.Axes) (AppSummary, error) {
	return summaryWithLimits(ctx, db, appID, since, memoryPages, lim, &axes)
}

func summaryWithLimits(ctx context.Context, db *sql.DB, appID string, since time.Time,
	memoryPages uint32, lim applimits.Limits, axes *limits.Axes) (AppSummary, error) {
	out := AppSummary{AppID: appID, Since: since, Reasons: []ReasonCount{}, Hints: []string{}}
	if err := requireAppID(appID); err != nil {
		return out, err
	}
	rows, err := db.QueryContext(ctx, `SELECT outcome, reason_code, count(*),
		max(cpu_ms), max(peak_memory_bytes), max(queue_wait_ms), max(created_at)
		FROM wasm_call_events
		WHERE app_id = $1 AND created_at >= $2
		GROUP BY outcome, reason_code`, appID, since.UTC())
	if err != nil {
		return out, err
	}
	defer rows.Close()
	// reasons 先按错误码累积(同一错误码可能出现在 error 与 killed 两种 outcome 上),
	// 最后统一排序,避免"同一个码在列表里出现两次"。
	type bucket struct {
		count int64
	}
	perReason := map[string]*bucket{}
	for rows.Next() {
		var outcome, reason string
		var n, maxCPU, maxMem, maxQueue int64
		var last time.Time
		if err := rows.Scan(&outcome, &reason, &n, &maxCPU, &maxMem, &maxQueue, &last); err != nil {
			return out, err
		}
		out.Total += n
		switch outcome {
		case outcomeOK:
			out.OK += n
		case "killed":
			out.Killed += n
		default:
			out.Error += n
		}
		if outcome != outcomeOK {
			out.Failed += n
			if out.LastFailureAt == nil || last.After(*out.LastFailureAt) {
				t := last
				out.LastFailureAt = &t
			}
			if b, ok := perReason[reason]; ok {
				b.count += n
			} else {
				perReason[reason] = &bucket{count: n}
			}
		}
		if maxCPU > out.MaxCPUMs {
			out.MaxCPUMs = maxCPU
		}
		if maxMem > out.MaxPeakMemoryBytes {
			out.MaxPeakMemoryBytes = maxMem
		}
		if maxQueue > out.MaxQueueWaitMS {
			out.MaxQueueWaitMS = maxQueue
		}
	}
	if err := rows.Err(); err != nil {
		return out, err
	}
	// 按版本聚合（同一窗口、同一 app）：诊断必须能回答"哪个版本在失败"。
	if err := summarizeVersions(ctx, db, appID, since, &out); err != nil {
		return out, err
	}
	for code, b := range perReason {
		out.Reasons = append(out.Reasons, ReasonCount{
			ReasonCode: code, Count: b.count, Hints: hintsForLimits(code, memoryPages, lim, axes)})
	}
	// 次数降序、同次数按错误码升序:输出稳定,便于 AI 与页面直接对比两次诊断。
	sortReasons(out.Reasons)
	seen := map[string]bool{}
	unmapped := false
	for _, r := range out.Reasons {
		if len(r.Hints) == 0 {
			unmapped = true
		}
		for _, h := range r.Hints {
			if !seen[h] {
				seen[h] = true
				out.Hints = append(out.Hints, h)
			}
		}
	}
	if unmapped {
		out.Hints = append(out.Hints,
			"有失败码没有对应的内置提示:把 stderr_tail 与 reason_code 一起交给 AI,并对照设计基线 §7.4 失败语义表")
	}
	return out, nil
}

// summarizeVersions 按 version 聚合窗口内调用（空串 = 0089 前老数据）。
func summarizeVersions(ctx context.Context, db *sql.DB, appID string, since time.Time, out *AppSummary) error {
	rows, err := db.QueryContext(ctx, `SELECT version, count(*),
		count(*) FILTER (WHERE outcome <> $3),
		max(created_at) FILTER (WHERE outcome <> $3)
		FROM wasm_call_events
		WHERE app_id = $1 AND created_at >= $2
		GROUP BY version
		ORDER BY count(*) DESC, version`, appID, since.UTC(), outcomeOK)
	if err != nil {
		return err
	}
	defer rows.Close()
	out.Versions = []VersionSummary{}
	for rows.Next() {
		var v VersionSummary
		var last any
		if err := rows.Scan(&v.Version, &v.Total, &v.Failed, &last); err != nil {
			return err
		}
		v.LastFailureAt = nullableTime(last)
		out.Versions = append(out.Versions, v)
	}
	return rows.Err()
}

// nullableTime 把 SQL NULL 转成 *time.Time（pgx 的 time.Time / []byte / nil 三种形态）。
func nullableTime(v any) *time.Time {
	switch t := v.(type) {
	case time.Time:
		tt := t
		return &tt
	case []byte:
		if parsed, err := time.Parse(time.RFC3339Nano, string(t)); err == nil {
			return &parsed
		}
	}
	return nil
}

func sortReasons(rs []ReasonCount) {
	for i := 1; i < len(rs); i++ {
		for j := i; j > 0; j-- {
			if rs[j-1].Count > rs[j].Count ||
				(rs[j-1].Count == rs[j].Count && rs[j-1].ReasonCode <= rs[j].ReasonCode) {
				break
			}
			rs[j-1], rs[j] = rs[j], rs[j-1]
		}
	}
}

// 可配置时间预算在提示文本里的**占位符**（2026-10-01）。
//
// 为什么用占位符而不是在表里直接 fmt.Sprintf 一个值：这三项现在是控制台可配置的
// （applimits 的 guest_budget_seconds / host_call_budget_seconds /
// sql_statement_budget_seconds），而表是包级初始化一次 ⇒ 把值烤进文本就会在
// "控制台改过"之后说谎，作者会按过期的数字去优化 —— 与 R1-rt-25 那条内存提示
// 是同一个缺陷形态。占位符在大括号里，不会与 fmt 的 `%` 动词混淆
// （hints_format_test 会扫残留的 `%<字母>`）。
// ⚠️ 这三对常量是"表里写的 token"与"渲染器替换的 token"的**唯一连接点**：
// 改常量必须同时改表里的字面量（`TestBudgetTokensAppearInTable` 会把漏改判红，
// 否则替换静默无效 —— 提示里留一个花括号 token 给作者看）。
const (
	hintGuestBudget    = "{guest_budget}"
	hintHostCallBudget = "{host_call_budget}"
	hintSQLBudget      = "{sql_budget}"
)

// BudgetTokens 返回全部预算占位符（自检用）。
func BudgetTokens() []string { return []string{hintGuestBudget, hintHostCallBudget, hintSQLBudget} }

// renderBudgetHints 把占位符替换成**当前生效**的预算值。
func renderBudgetHints(hints []string, lim applimits.Limits) []string {
	replacer := strings.NewReplacer(
		hintGuestBudget, lim.GuestBudget().String(),
		hintHostCallBudget, lim.HostCallBudget().String(),
		hintSQLBudget, lim.SQLStatementBudget().String(),
	)
	for i, h := range hints {
		hints[i] = replacer.Replace(h)
	}
	return hints
}

// HintsFor 返回某个失败码的可操作提示(§4.9「结构化错误码 + hints」)。
// 未覆盖的码返回 nil(Summary 会补一条通用建议),不返回空串占位。
//
// ⚠️ 内存上限那一条按**编译期默认**渲染。装配侧已知生效值(instance_memory_mb)时用
// HintsForMemoryPages —— 否则控制台把上限改成 16 MiB 后，提示里还写 64 MiB，
// 作者会按过期的数字去优化（R1-rt-25）。
func HintsFor(reasonCode string) []string {
	return HintsForLimits(reasonCode, 0, applimits.Defaults())
}

// HintsForMemoryPages 与 HintsFor 同义，但按**生效**的单实例内存页数渲染内存类提示
// （memoryPages=0 ⇒ 编译期默认 limits.InstanceMemoryPages）；时间预算按编译期默认渲染。
func HintsForMemoryPages(reasonCode string, memoryPages uint32) []string {
	return HintsForLimits(reasonCode, memoryPages, applimits.Defaults())
}

// HintsForLimits 按**生效**的内存与时间预算渲染提示（内存 memoryPages=0 / 预算零值 ⇒
// 各自的编译期默认）。装配侧拿得到当前限制项时必须走它：控制台改过预算之后，
// 提示里还写旧数字就是让作者按过期值调优（R1-rt-25 的同一形态，2026-10-01 扩到时间预算）。
func HintsForLimits(reasonCode string, memoryPages uint32, lim applimits.Limits) []string {
	return hintsForLimits(reasonCode, memoryPages, lim, nil)
}

// HintsForApp 与 HintsForLimits 相同，但 429 类提示按**该应用**的生效四轴渲染
// （`axes` 为全局 + per-app 覆盖的生效值；零值 = 不渲染应用级文案）。
func HintsForApp(reasonCode string, memoryPages uint32, lim applimits.Limits, axes limits.Axes) []string {
	return hintsForLimits(reasonCode, memoryPages, lim, &axes)
}

func hintsForLimits(reasonCode string, memoryPages uint32, lim applimits.Limits, axes *limits.Axes) []string {
	hints, ok := hintTable[apperr.Code(reasonCode)]
	if !ok {
		return nil
	}
	out := make([]string, len(hints))
	copy(out, hints)
	if apperr.Code(reasonCode) == apperr.CodeRuntimeMemory {
		out[0] = memoryLimitHint(memoryPages)
	}
	if lim.GuestBudgetSeconds <= 0 && lim.HostCallBudgetSeconds <= 0 && lim.SQLStatementBudgetSeconds <= 0 {
		lim = applimits.Defaults()
	}
	if axes != nil && apperr.Code(reasonCode) == apperr.CodeAppQueueFull && axes.AppRunning > 0 {
		// 应用级生效值优先：作者排障时要知道"这个应用"到底被判成多少。
		out[0] = fmt.Sprintf("本应用生效上限：每应用队列 %d、每用户同应用在跑 %d 个（+ 排队 %d 个）、每用户跨应用在跑 %d 个（管理员可在应用详情 → 限流里覆盖；全局默认是队列 %d / 在跑 %d / 占槽 %d）",
			axes.AppQueue, axes.UserPerAppRunning, axes.UserPerAppQueued, limits.UserGlobalRunning,
			limits.AppQueueDepth, limits.UserPerAppRunning, limits.UserPerAppQueued)
	}
	return renderBudgetHints(out, lim)
}

// memoryLimitHintFormat 是"单实例线性内存上限"这条提示的**唯一**文案真源：
// 静态表（编译期默认）与按生效值渲染共用它，避免两处文案漂移。
const memoryLimitHintFormat = "单实例线性内存上限 %d MiB:不要一次性把大结果集读进内存"

// memoryLimitHint 按生效页数渲染内存上限提示（0 ⇒ 编译期默认）。
func memoryLimitHint(memoryPages uint32) string {
	if memoryPages == 0 {
		memoryPages = limits.InstanceMemoryPages
	}
	return fmt.Sprintf(memoryLimitHintFormat, int64(memoryPages)*int64(limits.WasmPageSize)>>20)
}

// hintTable 是失败码 → 可操作建议的唯一真源。每条都说"下一步改什么",
// 而不是复述错误码含义;涉及上限的数值一律由 limits 求值(§5.5 数值单一真源)。
var hintTable = map[apperr.Code][]string{
	apperr.CodeRuntimeTimeout: {
		"guest 执行预算是 {guest_budget}:把长任务拆成多次请求,不要在单次请求里做整批计算",
		"宿主调用(db.* / log / assets.read)期间不计入 guest 计时 ⇒ 超时基本都是应用自己的循环没有收敛",
		"检查有没有无退出的重试循环;请求超时后实例被销毁,内存里的中间状态不会保留",
	},
	apperr.CodeRuntimeMemory: {
		fmt.Sprintf(memoryLimitHintFormat, limits.InstanceMemoryPages*limits.WasmPageSize>>20),
		// 2026-09-23 审计 A-1：结果预算收到"可交付量级"（168 KiB，与单帧自洽）——
		// 这里必须按 KiB 打印，`>>20` 会印成 0 MiB（预算已经小于 1 MiB）。
		fmt.Sprintf("db.query 单次最多返回 %d 行 / %d KiB,更大的结果要分页(LIMIT/OFFSET)", limits.SQLMaxRows, limits.SQLMaxResultBytes>>10),
		"Go 运行时自身常驻数 MiB 堆,留给业务数据的内存比预期少;先在 db.query 里 WHERE 收窄再聚合",
	},
	apperr.CodeRuntimeGuestExit: {
		"guest 以非零码退出且没有写出响应帧:在返回/panic 之前用 log() 打点,定位最后执行到哪一步",
		"stderr_tail 里有原始输出;Go 的 os.Exit(非零) 与未 recover 的 panic 都会走到这里",
		"响应必须由应用写到 stdout 的协议帧里 —— 只 exit 不写帧等于把失败报成空响应",
	},
	apperr.CodeDBLimit: {
		fmt.Sprintf("触到 SQL 硬限(单语句 {sql_budget} / %d 行 / %d KiB):先加 WHERE 与 LIMIT,再考虑分页", limits.SQLMaxRows, limits.SQLMaxResultBytes>>10),
		fmt.Sprintf("应用库体积上限 %d MB:平台不提供扩容旋钮,需要自己删旧数据或做汇总表", limits.AppDBMaxBytes>>20),
		"一次只发一条语句(多语句一定被拒),复杂查询拆成多次 db.query",
	},
	apperr.CodeDBDenied: {
		"语句种类只允许 SELECT / INSERT / UPDATE / DELETE:DDL(建表/改表)一律拒,建表只能走 db.define",
		fmt.Sprintf("保留列 %s 由平台维护,应用提到即拒;每个应用的表数和列数都有上限", limits.ReservedRowIDColumn),
		"PRAGMA / ATTACH / 多语句 / 参数化缺失都会被拒:按 db.query(sql, args) 的参数化写法改",
	},
	apperr.CodeAppQueueFull: {
		// 数值必须来自 limits（默认值），且注明"管理员可改" —— 写死 1 会在
		// user_per_app_running 默认 2 / per-app 覆盖成 3 时给作者错误的调优方向
		// （2026-10-22 反证 F-1）。
		fmt.Sprintf("每应用队列 %d、每用户同应用在跑 %d 个（默认值；管理员可在控制台改，也可按应用覆盖）+ 队列 %d 个、每用户跨应用在跑 %d 个",
			limits.AppQueueDepth, limits.UserPerAppRunning, limits.UserPerAppQueued, limits.UserGlobalRunning),
		fmt.Sprintf("收到 429 不要立刻重试(只会继续撞队列):按 Retry-After 退避,默认 %d 秒", limits.RetryAfterSeconds),
		"把多次小请求合并成一次请求,或在页面上提示稍后重试",
	},
	// ⚠️ `apperr.CodeAIBalanceInsufficient` 的提示已随 W4 删除（总纲 §21.3）：
	// 服务端 ai.chat 被删后，这条失败码不再由平台产生 —— AI 余额不足改由
	// **客户端 AI loop** 在应用页里呈现（§21.2 的错误码 `ai_balance_insufficient`），
	// 服务端诊断面无从也无需给出"应用侧该怎么办"的建议。
	apperr.CodeRuntimeTrap: {
		"wasm trap(越界访问 / 除零 / unreachable):先看 stderr_tail 的原始 trap 信息",
		"Go 里 panic 必须先 recover 再写错误响应,否则 panic 直接变成 guest 退出",
	},
	apperr.CodeRuntimeNoResponse: {
		"guest 正常退出但没有写出响应帧:检查写响应的那条路径是否真的被执行(fd_write 的返回值是否被忽略)",
		"每个请求都必须写且只写一帧;提前 return 的分支同样要写",
	},
	apperr.CodeRuntimeOutputOverrun: {
		fmt.Sprintf("协议帧单行上限 %d MiB:不要把大对象一次性写进响应,分页或改走 db 查询", limits.ProtocolLineMaxBytes>>20),
		// ⚠️ 口径是"**可交付**"而不是"总输出闸门"（2026-09-23 审计 ABI-1；A-6 订正取值）：
		// 响应体必须装进**一个**帧（pump 读到第一个响应帧即结束），所以能交付的体量
		// 远小于 limits.AppResponseBodyMaxBytes(8 MiB)——那个数是平台侧的总输出闸门，
		// 不是"能拿到多少"。而"保证可交付"的数按**最坏 JSON 转义（6 倍）**反推 =
		// limits.MaxDeliverablePayloadBytes（168 KiB）：原来的 512 KiB 被 `<`×512 KiB
		// （编码后 3,145,840 B > 1 MiB 帧）直接证伪。
		fmt.Sprintf("应用响应体必须装进**一个**帧:单帧负载上限 %d MiB,实际可用约 %d KiB(含响应头与 JSON 转义开销)",
			abi.MaxFrameBytes>>20, abi.MaxResponseBodyBytes>>10),
	},
	apperr.CodeHostCallOverBudget: {
		"宿主调用超过预算({host_call_budget}):缩小输入或拆成多次调用",
		"宿主调用必须带 ctx,超时后平台按失败处理且不会返回部分结果",
	},
	// ⚠️ `apperr.CodeAIRateLimited` 的提示已随 W4 删除（总纲 §21.3）：平台不再有
	// 服务端 AI 调用，网关限流由客户端 AI loop 自己退避（§21.2 的 `ai_rate_limited`）。
	apperr.CodeAuthRequired: {
		"当前请求是匿名的(未登录):身份相关能力一律不可用",
		"需要身份时把应用配置的 access 设为 login 或 whitelist(改配置 = 发新版),或在页面上引导登录",
	},
	apperr.CodeAppFrozen: {
		"应用已被冻结(只读快照):这是平台管理员的处置动作,应用侧无法自行恢复",
		"需要解冻/导出请联系平台管理员;冻结期内请求一律被拒",
	},
	apperr.CodeModuleKilled: {
		"请求被宿主强制终止(超时或平台取消):按 RUNTIME_TIMEOUT 的路径排查,不要把它当成页面错误",
		"被杀的请求没有响应帧,客户端应显示可重试的提示",
	},
	apperr.CodeModuleLoadQueued: {
		"这是平台侧排队(冷编译/冷加载串行),不是应用出错:稍后重试即可",
		"若持续出现:降低首次打开并发,或减小应用体积/首次编译耗时;运维可调 compile_concurrency",
	},
}
