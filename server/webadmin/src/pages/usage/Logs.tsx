import { useCallback, useEffect, useRef, useState } from 'react'
import { request, ADMIN_API } from '../../api'
import { Button } from '../../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { Skeleton } from '../../components/ui/skeleton'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { PageHeader } from '../../components/page-header'
import { rangePreset, fmtTokens } from '../../lib/format'
import { fetchUsageList, sumRows, downloadCsv, fmtY, type UsageRequestRow } from './common'
import { isAbortError, useAbortScope } from '../../lib/use-abort-scope'

const SIZE = 20
const KINDS = [
  { value: '', label: '全部类型' },
  { value: 'chat', label: 'chat' },
  { value: 'embedding', label: 'embedding' },
  { value: 'search', label: 'search' },
]

/** 已应用的查询条件快照（F-7）：分页、统计、导出都只认它，不读输入框的草稿值。 */
interface LogQuery { from: string; to: string; username: string; model: string; kind: string }

const EXPORT_PAGE_SIZE = 100
const EXPORT_MAX_PAGES = 50
const EXPORT_MAX_ROWS = EXPORT_PAGE_SIZE * EXPORT_MAX_PAGES

function queryParams(q: LogQuery, page: number, size: number): URLSearchParams {
  const qs = new URLSearchParams({ from: q.from, to: q.to, page: String(page), size: String(size) })
  if (q.username) qs.set('username', q.username)
  if (q.model) qs.set('model', q.model)
  if (q.kind) qs.set('kind', q.kind)
  return qs
}

// 请求日志:统计徽标 + 多条件过滤 + 明细分页 + 导出(对齐 new-api 日志页)
export default function UsageLogs() {
  const init = rangePreset(7)
  const [from, setFrom] = useState(init.from)
  const [to, setTo] = useState(init.to)
  const [username, setUsername] = useState('')
  const [model, setModel] = useState('')
  const [kind, setKind] = useState('')
  // F-7（AUDIT-2026-12-08）：此前翻页与导出直接读输入框里**未点「查询」**的值 ——
  // 屏幕上的明细是 A 条件，导出的文件却是 B 条件。
  const [applied, setApplied] = useState<LogQuery>({ from: init.from, to: init.to, username: '', model: '', kind: '' })
  const [page, setPage] = useState(1)
  const [rows, setRows] = useState<UsageRequestRow[]>([])
  const [total, setTotal] = useState(0)
  const [stats, setStats] = useState<{ cost: number; tokens: number; requests: number } | null>(null)
  const [statsError, setStatsError] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportMsg, setExportMsg] = useState('')
  // P2-46: 请求序号防乱序——快速翻页/改筛选时只有最新请求的响应能写 state。
  const loadSeq = useRef(0)
  const statsSeq = useRef(0)
  const exportingRef = useRef(false)
  const aborts = useAbortScope()

  const loadPage = useCallback(async (q: LogQuery, p: number) => {
    const current = ++loadSeq.current
    setLoading(true)
    setError('')
    try {
      const d = await request<{ rows: UsageRequestRow[]; total: number }>(
        `${ADMIN_API}/usage/requests?${queryParams(q, p, SIZE)}`, { signal: aborts.signal('list') })
      if (current !== loadSeq.current) return // P2-46: 过期响应丢弃
      setRows(d.rows ?? [])
      setTotal(d.total ?? 0)
    } catch (e: any) {
      if (current !== loadSeq.current || isAbortError(e)) return // P2-46: 过期响应不写错误
      // R15C-W-07（审计 2026-09-25，P2）：失败清空明细与总数(与 Audit 页同族)；
      // 否则旧明细会继续冒充本次筛选结果，而「导出 CSV」按条件重取数也会读到
      // 已经不可信的总数。
      setRows([])
      setTotal(0)
      setError(e.message || '查询失败')
    } finally {
      if (current === loadSeq.current) setLoading(false)
    }
  }, [aborts])

  // 统计徽标:区间聚合(G9: 与明细同一组 model/kind 过滤)。与页码无关 ——
  // F-7：只在「查询」时拉，并与明细并行；翻页不再串行重拉一遍日聚合。
  const loadStats = useCallback(async (q: LogQuery) => {
    const current = ++statsSeq.current
    setStatsError('')
    try {
      const agg = await fetchUsageList({
        group: 'day', from: q.from, to: q.to,
        ...(q.username ? { username: q.username } : {}), ...(q.model ? { model: q.model } : {}), ...(q.kind ? { kind: q.kind } : {}),
      })
      if (current !== statsSeq.current) return
      const s = sumRows(agg)
      setStats({ cost: s.cost, tokens: s.tokens, requests: s.requests })
    } catch (e: any) {
      if (current !== statsSeq.current) return
      setStats(null)
      setStatsError(e.message || '统计读取失败')
    }
  }, [])

  const runQuery = (q: LogQuery) => {
    setApplied(q)
    setPage(1)
    setExportMsg('')
    void Promise.all([loadPage(q, 1), loadStats(q)])
  }

  useEffect(() => { runQuery(applied) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const goPage = (p: number) => {
    setPage(p)
    void loadPage(applied, p)
  }

  const pages = Math.max(1, Math.ceil(total / SIZE))

  const exportCsv = async () => {
    // busy 锁用 ref：同一帧内的连点在 state 提交前也拦得住。
    if (exportingRef.current) return
    exportingRef.current = true
    setExporting(true)
    setExportMsg('')
    // 导出的是**已应用查询**的快照（与屏幕上的明细同一条件），上限 50 页 = 5000 行防爆炸。
    const q = applied
    try {
      const all: UsageRequestRow[] = []
      let serverTotal = 0
      for (let p = 1; p <= EXPORT_MAX_PAGES; p++) {
        const d = await request<{ rows: UsageRequestRow[]; total?: number }>(
          `${ADMIN_API}/usage/requests?${queryParams(q, p, EXPORT_PAGE_SIZE)}`, { signal: aborts.signal('export') })
        const batch = d.rows ?? []
        if (p === 1) serverTotal = d.total ?? 0
        all.push(...batch)
        if (batch.length < EXPORT_PAGE_SIZE) break
      }
      downloadCsv(`usage_logs_${q.from}_${q.to}.csv`,
        ['时间', '用户', '模型', '类型', '输入tokens', '输出tokens', '缓存tokens', '费用(¥)'],
        all.map((r) => [r.time, r.username, r.model, r.kind, r.prompt_tokens, r.completion_tokens, r.cache_tokens, (r.cost ?? 0).toFixed(4)]))
      // 此前超过 5000 行静默截断：管理员拿到的文件看起来完整、实际缺尾部。
      if (serverTotal > all.length && all.length >= EXPORT_MAX_ROWS) {
        setExportMsg(`仅导出前 ${EXPORT_MAX_ROWS} 行（共 ${serverTotal} 条）：请缩小日期区间或增加过滤条件后分批导出`)
      }
    } catch (e: any) {
      if (!isAbortError(e)) setExportMsg(`导出失败：${e.message || '请求失败'}`)
    } finally {
      exportingRef.current = false
      setExporting(false)
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="请求日志" desc="每次模型调用的计量记录(不含对话内容)· 默认近 7 天,最长 90 天" />

      {/* 统计徽标(new-api CommonLogsStats 式) */}
      <div className="flex flex-wrap items-center gap-3">
        <Badge variant="secondary">区间请求 {stats ? stats.requests.toLocaleString() : '…'}</Badge>
        <Badge variant="secondary">区间消耗 {stats ? fmtY(stats.cost) : '…'}</Badge>
        <Badge variant="outline">平均每请求 {stats && stats.requests > 0 ? fmtY(stats.cost / stats.requests) : '—'}</Badge>
        <Badge variant="outline">区间 tokens {stats ? fmtTokens(stats.tokens) : '…'}</Badge>
        {statsError && <span className="text-sm text-destructive">统计读取失败：{statsError}</span>}
      </div>

      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">过滤条件</CardTitle>
          <Button size="sm" variant="outline" onClick={() => runQuery({ from, to, username, model, kind })} disabled={loading}>查询</Button>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end gap-3">
          <div>
            <Label className="mb-1 block text-sm text-muted-foreground" htmlFor="lg-from">起始日期</Label>
            <Input id="lg-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label className="mb-1 block text-sm text-muted-foreground" htmlFor="lg-to">结束日期</Label>
            <Input id="lg-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <Label className="mb-1 block text-sm text-muted-foreground" htmlFor="lg-user">用户名</Label>
            <Input id="lg-user" placeholder="精确用户名" value={username} onChange={(e) => setUsername(e.target.value)} className="w-40" />
          </div>
          <div>
            <Label className="mb-1 block text-sm text-muted-foreground" htmlFor="lg-model">模型</Label>
            <Input id="lg-model" placeholder="精确模型名" value={model} onChange={(e) => setModel(e.target.value)} className="w-40" />
          </div>
          <div>
            <Label className="mb-1 block text-sm text-muted-foreground">类型</Label>
            <Select value={kind} onValueChange={(v) => setKind(v)}>
              <SelectTrigger className="w-32" aria-label="请求类型"><SelectValue /></SelectTrigger>
              <SelectContent>
                {KINDS.map((k) => <SelectItem key={k.value} value={k.value}>{k.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">明细</CardTitle>
          <Button size="sm" variant="outline" onClick={() => void exportCsv()} disabled={total === 0 || exporting}>
            {exporting ? '导出中…' : '导出 CSV'}
          </Button>
        </CardHeader>
        <CardContent>
          {exportMsg && <div className="mb-2 text-sm text-destructive">{exportMsg}</div>}
          {error && <div className="mb-2 text-sm text-destructive">{error}</div>}
          {loading ? <Skeleton className="h-80 w-full" /> : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>时间</TableHead>
                    <TableHead>用户</TableHead>
                    <TableHead>模型</TableHead>
                    <TableHead>类型</TableHead>
                    <TableHead className="text-right">输入</TableHead>
                    <TableHead className="text-right">输出</TableHead>
                    <TableHead className="text-right">缓存</TableHead>
                    <TableHead className="text-right">费用</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="tabular-nums">{r.time.replace('T', ' ').slice(0, 19)}</TableCell>
                      <TableCell>{r.username || `#${r.user_id}`}</TableCell>
                      <TableCell>{r.model}</TableCell>
                      <TableCell><Badge variant="outline">{r.kind}</Badge></TableCell>
                      <TableCell className="text-right tabular-nums">{fmtTokens(r.prompt_tokens)}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmtTokens(r.completion_tokens)}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmtTokens(r.cache_tokens)}</TableCell>
                      <TableCell className="text-right tabular-nums">{fmtY(r.cost)}</TableCell>
                    </TableRow>
                  ))}
                  {/* R15C-W-07：失败 ≠ 空态 —— error 在场时不渲染「暂无数据」(那是"已确认没有记录"的语义)。 */}
                  {rows.length === 0 && !error && <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground">暂无数据</TableCell></TableRow>}
                </TableBody>
              </Table>
              {/* 分页 */}
              <div className="mt-3 flex items-center justify-between text-sm text-muted-foreground">
                <span>共 {total} 条 · 第 {page} / {pages} 页</span>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => goPage(page - 1)}>上一页</Button>
                  <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => goPage(page + 1)}>下一页</Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
