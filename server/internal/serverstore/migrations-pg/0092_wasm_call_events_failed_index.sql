-- 0092：应用诊断「最近失败」查询的部分索引（AUDIT-2026-12-08 W-12）。
--
-- diag 的"最近失败"查询是
--     WHERE app_id = $1 AND outcome <> 'ok' ORDER BY created_at DESC LIMIT n
-- 而 0069 只有 (app_id, created_at DESC)。失败稀少时，规划器要沿该索引扫完保留期内
-- 这个应用的全部成功事件才能凑够 n 条失败（实测 PG18：30 万行成功 + 20 行失败，
-- 并行全表扫描约 20 ms / 5455 buffers）。部分索引只收录失败行，同一查询降为
-- Index Scan（约 0.06 ms），且成功事件的写入不付索引维护成本。
CREATE INDEX IF NOT EXISTS idx_wasm_call_events_app_failed
  ON wasm_call_events (app_id, created_at DESC)
  WHERE outcome <> 'ok';
