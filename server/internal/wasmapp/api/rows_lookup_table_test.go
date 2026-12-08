package api

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

// countingQueryer 记录经过它的 COUNT(*) 语句数。
type countingQueryer struct {
	db     *sql.DB
	counts int
}

func (q *countingQueryer) note(query string) {
	if strings.Contains(strings.ToUpper(query), "COUNT(*)") {
		q.counts++
	}
}

func (q *countingQueryer) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	q.note(query)
	return q.db.QueryContext(ctx, query, args...)
}

func (q *countingQueryer) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	q.note(query)
	return q.db.QueryRowContext(ctx, query, args...)
}

// AUDIT-2026-12-08 W-8：数据浏览翻一页只 COUNT 目标表。修前对库内每张表都做
// PRAGMA + COUNT(*)（经 listAppTables），翻一页的代价随全库行数增长。
func TestLookupAppTableCountsOnlyTarget(t *testing.T) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	for _, stmt := range []string{
		`CREATE TABLE alpha (id INTEGER, v TEXT)`,
		`CREATE TABLE beta (id INTEGER)`,
		`CREATE TABLE gamma (id INTEGER)`,
		`INSERT INTO beta (id) VALUES (1), (2), (3)`,
	} {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}

	q := &countingQueryer{db: db}
	target, _, err := lookupAppTable(ctx, q, "beta", 20)
	if err != nil {
		t.Fatal(err)
	}
	if target == nil || target.Rows != 3 || len(target.Columns) != 1 {
		t.Fatalf("目标表自省结果不对: %+v", target)
	}
	if q.counts != 1 {
		t.Fatalf("翻一页对 %d 张表做了 COUNT(*)，want 只数目标表 1 次", q.counts)
	}

	q.counts = 0
	missing, available, err := lookupAppTable(ctx, q, "nope", 2)
	if err != nil {
		t.Fatal(err)
	}
	if missing != nil || len(available) != 2 || q.counts != 0 {
		t.Fatalf("表不存在时应只返回表名提示（最多 2 个）且不做 COUNT: target=%+v available=%v counts=%d",
			missing, available, q.counts)
	}
}
