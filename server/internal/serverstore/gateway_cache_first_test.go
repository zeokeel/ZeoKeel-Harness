package serverstore

import (
	"context"
	"fmt"
	"testing"
	"time"
)

// S-3（AUDIT-2026-12-08）：带 TTL 缓存的读入口在缓存命中时**不得**向连接池要连接。
//
// 判据形态：把池上限设成 1 并由测试独占那条连接 —— 任何一次 BeginTx / QueryRow 都会
// 阻塞在 waitForConn。修前（先 BEGIN 再查缓存）每个入口都会卡住直到超时；修后命中缓存
// 立即返回。超时后释放连接，让卡住的 goroutine 能收尾。
func TestS3CachedPriceReadsDoNotTouchPool(t *testing.T) {
	db, cleanup := newTestDB(t)
	defer cleanup()

	name := fmt.Sprintf("s3-cached-%d", time.Now().UnixNano())
	var provID int64
	if err := db.QueryRow(`INSERT INTO gateway_providers (name, base_url, api_key_enc, models)
		VALUES (?, 'https://upstream.example.com', 'x', '[]') RETURNING id`, "s3-prov-"+name).Scan(&provID); err != nil {
		t.Fatalf("造 provider: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO models (name, provider_id, display_name, default_params, input_price_per_1m,
		output_price_per_1m, cache_input_price_per_1m, offpeak_discount) VALUES (?, ?, ?, '{"t":1}', 1.5, 2.5, 0.5, 1.0)`,
		name, provID, name); err != nil {
		t.Fatalf("造模型: %v", err)
	}
	InvalidateModelConfig()
	settingsCache.invalidateAll()

	// 预热：每个入口各走一次（未命中 ⇒ 开事务读库并写缓存）。provID+1000 是
	// "该 provider 下无此模型行 ⇒ 回落 name 口径"的组合，回落结果也必须可缓存。
	missingProv := provID + 1000
	calls := map[string]func(){
		"ModelDefaultParams":         func() { _, _ = ModelDefaultParams(db, name) },
		"ModelPrices":                func() { ModelPrices(db, name) },
		"ModelPricesForProvider":     func() { ModelPricesForProvider(db, provID, name) },
		"ModelPricesForProvider/回落":  func() { ModelPricesForProvider(db, missingProv, name) },
		"ModelPricesForProviders":    func() { _, _ = ModelPricesForProviders(db, []int64{provID, missingProv}, name) },
		"ModelCachePrice":            func() { ModelCachePrice(db, name) },
		"ModelCachePriceForProvider": func() { ModelCachePriceForProvider(db, provID, name) },
		"ModelCachePriceForProvider/回落": func() {
			ModelCachePriceForProvider(db, missingProv, name)
		},
		"loadModelPriceInputs": func() { loadModelPriceInputs(db, provID, name) },
		"loadPeakWindows":      func() { loadPeakWindows(db) },
		"GetSetting":           func() { _, _, _ = GetSetting(db, PeakWindowsSetting) },
	}
	for _, fn := range calls {
		fn()
	}
	if pi := loadModelPriceInputs(db, provID, name); pi.inputPer1M != 1.5 || pi.outputPer1M != 2.5 || pi.cachePer1M != 0.5 {
		t.Fatalf("计价输入 = %+v, want in=1.5 out=2.5 cache=0.5", pi)
	}

	db.SetMaxOpenConns(1)
	held, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	released := false
	release := func() {
		if !released {
			released = true
			_ = held.Close()
		}
	}
	defer release()

	for label, fn := range calls {
		done := make(chan struct{})
		go func() { fn(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			release()
			<-done
			t.Fatalf("%s 在缓存命中时仍向连接池要连接（池已被占满，调用阻塞）", label)
		}
	}
}
