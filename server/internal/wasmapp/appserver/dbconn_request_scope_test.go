package appserver

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/abi"
	"github.com/zeokeel/zeokeel-harness/server/internal/wasmapp/hostcap"
)

// AUDIT-2026-12-08 W-1：hostcap 的"事务内只允许读写"闸门看的是 DB.InTx()。
// appDBConn 若直接透传共享句柄的 InTx，A 请求持有事务时，同应用 B 请求的
// log / assets.read / abi.ping 会被误拒为 host_call_in_tx —— B 根本不在事务里。
func TestAppDBConn_InTxIsPerRequest(t *testing.T) {
	e := newEnv(t)
	appID := e.appID("intxreq")
	e.publishApp(appSpec{appID: appID, wasm: appBinary(t, "dbapp")})
	if rec := e.get(appID, "/define?table=t"); rec.Code != http.StatusOK {
		t.Fatalf("建表应 200，得到 %d body=%s", rec.Code, rec.Body.String())
	}
	handle := e.srv.appdbs.lookup(appID)
	if handle == nil {
		t.Fatal("首请求后池里应有该应用的句柄")
	}
	ctx := context.Background()
	a := &appDBConn{DB: handle.db, handle: handle}
	b := &appDBConn{DB: handle.db, handle: handle}
	tx, err := a.Begin(ctx)
	if err != nil {
		t.Fatalf("A 开事务失败：%v", err)
	}
	defer func() { _ = a.Rollback(ctx, abi.TxParams{TxID: tx.TxID}) }()

	if !a.InTx() {
		t.Fatal("事务持有者 A 的 InTx 必须为真（事务闸门对它生效）")
	}
	if b.InTx() {
		t.Fatal("B 没有开事务：InTx 必须为假，否则 B 的非 DB 宿主调用会被误拒")
	}
	capsB := &hostcap.Capabilities{AppID: appID, DB: b}
	if _, f := capsB.Dispatch(ctx, abi.MethodPing, nil); f != nil {
		t.Fatalf("B 的 abi.ping 不应被事务闸门拒绝：%v", f)
	}
	capsA := &hostcap.Capabilities{AppID: appID, DB: a}
	if _, f := capsA.Dispatch(ctx, abi.MethodPing, nil); f == nil {
		t.Fatal("A 在事务内调用 abi.ping 必须被拒（§4.4 不变量不能因本修复放松）")
	}
	// B 的数据库调用仍由所有权闸拒绝（W-1 只放开非 DB 宿主调用）。
	_, qerr := b.Query(ctx, abi.SQLParams{SQL: "SELECT id FROM t"})
	assertDBDenied(t, qerr, "事务期间的另一请求 db.query")
}

// AUDIT-2026-12-08 W-2：诊断字段 db_rows / db_bytes 必须是**本请求**的计量。
// 修前 Stats() 透传句柄级累计值（从不清零、混入并发请求），Exec 也不计数。
func TestAppDBConn_StatsArePerRequest(t *testing.T) {
	e := newEnv(t)
	appID := e.appID("statsreq")
	e.publishApp(appSpec{appID: appID, wasm: appBinary(t, "dbapp")})
	if rec := e.get(appID, "/define?table=t"); rec.Code != http.StatusOK {
		t.Fatalf("建表应 200，得到 %d body=%s", rec.Code, rec.Body.String())
	}
	handle := e.srv.appdbs.lookup(appID)
	if handle == nil {
		t.Fatal("首请求后池里应有该应用的句柄")
	}
	ctx := context.Background()
	a := &appDBConn{DB: handle.db, handle: handle}
	for i := 1; i <= 3; i++ {
		if _, err := a.Exec(ctx, abi.SQLParams{
			SQL: "INSERT INTO t (id, v) VALUES (?, ?)", Args: []any{float64(100 + i), "row"},
		}); err != nil {
			t.Fatalf("写入失败：%v", err)
		}
	}
	res, err := a.Query(ctx, abi.SQLParams{SQL: "SELECT id, v FROM t"})
	if err != nil {
		t.Fatalf("查询失败：%v", err)
	}
	st := a.Stats()
	if want := int64(3 + len(res.Rows)); st.Rows != want {
		t.Fatalf("A 的 db_rows 应 = 3 行写 + %d 行读 = %d，得到 %d", len(res.Rows), want, st.Rows)
	}
	if st.Bytes <= 0 {
		t.Fatalf("A 的 db_bytes 应 > 0，得到 %d", st.Bytes)
	}

	b := &appDBConn{DB: handle.db, handle: handle}
	if got := b.Stats(); got.Rows != 0 || got.Bytes != 0 {
		t.Fatalf("新请求 B 尚未读写，计量必须为 0（不得混入句柄累计值），得到 rows=%d bytes=%d", got.Rows, got.Bytes)
	}
}

// AUDIT-2026-12-08 W-11：acquire 只处理本应用的那一条句柄。修前它在全局锁下扫描整个池，
// 并把**别的应用**的空闲句柄就地同步 Retire —— B 的请求替 A 付关库成本。现在别的应用
// 的空闲句柄留给后台 sweepIdle。
func TestAppDBPool_AcquireDoesNotRetireOtherAppsInline(t *testing.T) {
	e := newEnv(t)
	appA := e.appID("w11-a")
	appB := e.appID("w11-b")
	e.publishApp(appSpec{appID: appA, wasm: appBinary(t, "dbapp")})
	e.publishApp(appSpec{appID: appB, wasm: appBinary(t, "dbapp")})
	if rec := e.get(appA, "/define?table=t"); rec.Code != http.StatusOK {
		t.Fatalf("A 应 200，得到 %d", rec.Code)
	}
	e.advance(appDBIdleTimeout + time.Minute)
	if rec := e.get(appB, "/define?table=t"); rec.Code != http.StatusOK {
		t.Fatalf("B 应 200，得到 %d", rec.Code)
	}
	if e.srv.appdbs.lookup(appA) == nil {
		t.Fatal("B 的请求不应在请求路径上回收 A 的空闲句柄（交给后台 sweepIdle）")
	}
	if n, _ := e.srv.appdbs.sweepIdle(); n != 1 {
		t.Fatalf("后台 sweepIdle 应回收 A 的空闲句柄 1 个，得到 %d", n)
	}
	if e.srv.appdbs.lookup(appA) != nil {
		t.Fatal("sweepIdle 之后 A 的空闲句柄应已回收")
	}
	if e.srv.appdbs.lookup(appB) == nil {
		t.Fatal("刚用过的 B 不应被回收")
	}
}
