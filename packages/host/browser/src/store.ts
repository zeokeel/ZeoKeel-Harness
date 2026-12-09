/**
 * BrowserStore (v4 §8): per-user local durability for bookmarks, history,
 * downloads and the group ledger. Append-only JSONL files + in-memory index
 * (rebuilt on load with tail-truncation recovery); bounded retention; records
 * are stored verbatim (2026-12-08 owner decision: the local client is fully
 * public to its local user, so URLs/titles/file names are not masked); the
 * store is LOCAL (never synced) and shared across sessions with actor/group tags.
 *
 * 2026-09-15 审计（P1/P2）后的落盘契约，改这块前先读：
 *
 * 1. **只有 `ENOENT` 算首次运行**。EACCES/EIO/EDQUOT/杀软锁文件都意味着"磁盘上可能
 *    还有数据，只是我读不到"：该集合进入**只读降级**（拒绝 append/rewrite + 告警），
 *    并保持 `loaded = false`，让下一次 `load()` 成为重试入口；降级期间被接受的记录
 *    留在内存与 pending 队列里，读恢复后补落盘。这是用户数据（书签/历史/下载/账本），
 *    任何可能丢数据的路径一律往"拒绝覆盖 + 告警"方向修。
 * 2. **整文件重写一律原子替换**（`.tmp` + `renameSync`）：直接 `writeFileSync` 先截断
 *    再写，崩溃/写满会留下半个文件。坏账本改名备份成 `*.corrupt-<ts>` 后以空账本启动，
 *    绝不静默丢弃。
 * @module @zeokeel/dsh-browser
 */

import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'

/** Persisted tab ledger (v4.2 single pool): registry metadata + active tab.
 * Views are re-materialized by the runtime on restore. */
export interface BrowserLedger {
  version: 1
  activeTabId: number | undefined
  tabs: Array<{ tabId: number; url: string; title: string }>
  savedAt: number
}

/** Actor of a record. `restore` = a tab re-materialized from the persisted
 * ledger at boot/session switch (neither a fresh AI action nor a user click;
 * it must not surface the window or claim the agent's attribution). */
export type RecordActor = 'ai' | 'user' | 'restore'

export interface HistoryEntry {
  seq: number
  time: number
  url: string
  title: string
  actor: RecordActor
  group: string
}

export interface BookmarkEntry {
  id: number
  url: string
  title: string
  createdAt: number
  actor: RecordActor
  group: string
}

export interface DownloadEntry {
  id: number
  url: string
  fileName: string
  path: string
  size: number
  status: 'in-progress' | 'done' | 'cancelled' | 'rejected'
  createdAt: number
  actor: RecordActor
  group: string
}

export interface StoreOptions {
  /** Root directory for this user's browser store (userData/browser-store/<user>). */
  dir: string
  /** History retention: max entries (default 5000). */
  historyLimit?: number
  /** Bookmark cap (default 500). */
  bookmarkLimit?: number
  /** Download record cap (default 200). */
  downloadLimit?: number
  /** History retention window (ms, default 90 days). */
  historyWindowMs?: number
  /** In-memory index (tests can share across instances via reload). */
  load?: boolean
  /**
   * 告警出口（2026-09-15 审计 P1/P2）：读失败降级、坏文件隔离、写失败都从这里出。
   * 缺省 `console.error`；注入回调便于测试断言"确实告警了、且说的是哪一类"。
   */
  warn?: (message: string) => void
}

const DEFAULTS = {
  historyLimit: 5000,
  bookmarkLimit: 500,
  downloadLimit: 200,
  historyWindowMs: 90 * 24 * 60 * 60 * 1000,
} as const

/** 集合文件名（也是"降级/pending"的键）。groups 是快照式账本，其余是追加式 JSONL。 */
const STORE_COLLECTIONS = ['history', 'bookmarks', 'downloads', 'groups'] as const

/** 只有"文件确实不存在"才等于首次运行（2026-09-15 审计 P1）：EACCES/EIO/EDQUOT/
 * EBUSY（杀软锁文件）都意味着"磁盘上可能还有数据，只是我读不到"，绝不当空集合。 */
function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** 诊断用的错误代码（不打印可能带路径的完整 message）。 */
function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && code !== '') return code
  }
  return error instanceof Error ? error.name : 'unknown'
}

/** 一次集合读取的结果（2026-09-15 审计 P1/P2）。 */
interface CollectionRead<T> {
  /** 磁盘内容；`undefined` = 读失败，磁盘状态未知（内存原样保留，不做任何覆盖）。 */
  entries: T[] | undefined
  /** 这次读取是否干净：坏行会让它为 false ⇒ 保持只读降级，绝不重写磁盘。 */
  clean: boolean
}

/** 一次账本读取的结果。`known=false` = 读失败（磁盘状态未知）。 */
interface LedgerRead {
  known: boolean
  ledger: BrowserLedger | undefined
}

/** BrowserStore (see module doc). */
export class BrowserStore {
  private readonly history: HistoryEntry[] = []
  private readonly bookmarks: BookmarkEntry[] = []
  private readonly downloads: DownloadEntry[] = []
  private ledger: BrowserLedger | undefined
  private historySeq = 0
  /** Records still in history.jsonl that the in-memory index already pruned
   * (AUDIT-2026-12-08 B-3: rewrite in batches, not on every navigation). */
  private historyDiskSlack = 0
  private bookmarkSeq = 0
  private downloadSeq = 0
  readonly options: StoreOptions & Required<Pick<StoreOptions, 'historyLimit' | 'bookmarkLimit' | 'downloadLimit' | 'historyWindowMs'>>
  private loaded = false
  /**
   * 只读降级的集合（2026-09-15 审计 P1/P2）：读失败（非 ENOENT）、坏行、写失败都会
   * 落到这里。此后该集合拒绝一切 append/rewrite——内存里可能只是磁盘的残缺副本，
   * 继续写会把磁盘上还完好的旧数据整批覆盖掉，"一次瞬时 I/O 错误后历史全没"正是
   * 这条路径。
   */
  private readonly degraded = new Set<string>()
  /**
   * 降级期间被接受、但没能落盘的记录（每集合一份，保持写入顺序）。
   *
   * 不变式：内存索引 = 磁盘内容 + 这份 pending。读恢复后按序补落盘，否则"重试成功"
   * 反而会把降级窗口里记下的书签/历史丢掉（只在内存里、进程一退就没了）。
   */
  private readonly pending = new Map<string, unknown[]>()
  /** 降级期间的账本（groups 是快照式文件：最后一次保存胜出）。 */
  private pendingLedger: BrowserLedger | undefined

  constructor(options: StoreOptions) {
    this.options = { ...DEFAULTS, ...options }
    if (options.load !== false) this.load()
  }

  // ------------------------------------------------------------------ files

  private filePath(name: string): string {
    return join(this.options.dir, `${name}.jsonl`)
  }

  /**
   * Load all collection files.
   *
   * Idempotent once loaded; also the **retry entry point** after a degraded load
   * (2026-09-15 audit P1): a failed read keeps `loaded = false`, so calling
   * `load()` again re-reads the collections and, when the I/O recovers, replays
   * the records that were accepted but never persisted.
   *
   * 只有 `ENOENT` 算"首次运行"；其它错误（EACCES/EIO/EDQUOT/杀软锁文件）一律
   * 只读降级 + 告警，绝不当空集合。
   */
  load(): void {
    if (this.loaded) return
    if (this.ensureStoreDir()) {
      const history = this.readCollection<HistoryEntry>('history')
      const bookmarks = this.readCollection<BookmarkEntry>('bookmarks')
      const downloads = this.readCollection<DownloadEntry>('downloads')
      this.settle<HistoryEntry>('history', history, (disk, replay) => this.applyHistory(disk, replay))
      this.settle<BookmarkEntry>('bookmarks', bookmarks, (disk, replay) => this.applyBookmarks(disk, replay))
      this.settle<DownloadEntry>('downloads', downloads, (disk, replay) => this.applyDownloads(disk, replay))
      this.settleLedger(this.readLedger())
    }
    // 有集合处于只读降级时保持 loaded=false：下次 load() 就是重试（2026-09-15 审计 P1）。
    this.loaded = this.degraded.size === 0
  }

  /** 目录都建不出来时全线只读降级：存储坏了也不能让浏览器起不来。 */
  private ensureStoreDir(): boolean {
    try {
      mkdirSync(this.options.dir, { recursive: true })
      return true
    } catch (error) {
      this.warn(`[browser-store] 创建 store 目录失败（${errorCode(error)}）：本次会话书签/历史/下载/分组均不落盘，也不会覆盖磁盘上的旧数据`)
      for (const name of STORE_COLLECTIONS) this.degraded.add(name)
      return false
    }
  }

  /**
   * 读取一个集合文件（2026-09-15 审计 P1/P2）。
   *
   * - 文件不存在（ENOENT）⇒ 空集合，算干净；
   * - 其它读错误 ⇒ `entries: undefined`（磁盘状态未知）+ 只读降级；
   * - 尾部半行（进程被杀/写盘中断）⇒ 丢掉那半行并把完整行原子写回。留着它的话，
   *   下一次 append 会把这半行变成"文件中段"的坏行，之后的记录**全部读不到**；
   * - 文件中间的坏行 ⇒ 不静默丢弃：告警 + 只读降级（绝不重写原文件），后面的完整行
   *   照样读进来（恢复期不会被写，能救多少救多少）。
   */
  private readCollection<T>(name: string): CollectionRead<T> {
    const path = this.filePath(name)
    let content: string
    try {
      content = readFileSync(path, 'utf8')
    } catch (error) {
      if (isMissingFileError(error)) return { entries: [], clean: true }
      this.degrade(name, `读取 ${name}.jsonl 失败（${errorCode(error)}）`)
      return { entries: undefined, clean: false }
    }
    const entries: T[] = []
    const goodLines: string[] = []
    const lines = content.split('\n')
    let lastContentLine = -1
    for (let i = 0; i < lines.length; i++) if (lines[i]!.trim() !== '') lastContentLine = i
    let clean = true
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (line.trim() === '') continue
      try {
        entries.push(JSON.parse(line) as T)
        goodLines.push(line)
      } catch (error) {
        if (i === lastContentLine) {
          this.warn(`[browser-store] ${name}.jsonl 末尾是半行/坏行（${errorCode(error)}）：按截断恢复到 ${goodLines.length} 条`)
          // 修不好（写 .tmp 或 rename 失败）就当"这次读取不干净"：半行还在文件里，
          // 继续 append 会把它变成中段坏行，而且 clean=true 会把刚设置的降级又解掉。
          if (!this.repairTruncated(name, path, goodLines)) clean = false
          break
        }
        clean = false
        this.degrade(name, `${name}.jsonl 第 ${i + 1} 行损坏（${errorCode(error)}）`)
      }
    }
    return { entries, clean }
  }

  /** 尾部截断修复：把完整行（逐字节）原子写回；修复不了就只读降级并返回 false。 */
  private repairTruncated(name: string, path: string, goodLines: readonly string[]): boolean {
    try {
      this.writeAtomic(path, goodLines.length > 0 ? `${goodLines.join('\n')}\n` : '')
      return true
    } catch (error) {
      this.degrade(name, `修复 ${name}.jsonl 的截断尾部失败（${errorCode(error)}）`)
      return false
    }
  }

  /**
   * 把一次读取结果落进内存（2026-09-15 审计 P1/P2）：
   * - `entries === undefined`（读失败）⇒ 内存原样（含降级期新增），只读降级继续；
   * - 不干净（坏行）⇒ 内存 = 能读到的部分 + pending，**仍保持只读降级**、不补落盘；
   * - 干净 ⇒ 内存 = 磁盘 + pending，pending 补落盘，解除降级。
   */
  private settle<T>(name: string, read: CollectionRead<T>, apply: (disk: T[], replay: T[]) => void): void {
    if (read.entries === undefined) return
    const replay = (this.pending.get(name) ?? []) as T[]
    // pending 只有在"这次读取干净、且已补落盘"之后才算结清：坏行/写失败时它必须留在
    // 队列里，否则下一次重建内存（内存 = 磁盘 + pending）会把降级窗口的记录整批丢掉。
    if (read.clean) {
      this.pending.delete(name)
      this.degraded.delete(name)
    }
    apply(read.entries, replay)
    if (read.clean) this.replayPending(name, replay)
  }

  /** pending 补落盘；中途失败就把剩下的留在 pending 里，等下次 load() 再试。 */
  private replayPending<T>(name: string, replay: readonly T[]): void {
    for (let i = 0; i < replay.length; i++) {
      if (!this.append(name, replay[i])) {
        this.pending.set(name, replay.slice(i) as unknown[])
        return
      }
    }
  }

  /** 账本落内存：磁盘状态已知才动内存，恢复后优先用降级窗口里最后一次保存的那份。 */
  private settleLedger(read: LedgerRead): void {
    if (!read.known) return
    const replay = this.pendingLedger
    this.pendingLedger = undefined
    this.degraded.delete('groups')
    this.ledger = replay ?? read.ledger
    if (replay !== undefined) this.writeLedger(replay)
  }

  /** 内存索引重建：磁盘内容在前，降级期未落盘的记录按序接在后面（seq 续接磁盘）。 */
  private applyHistory(disk: HistoryEntry[], replay: HistoryEntry[]): void {
    this.history.length = 0
    this.historySeq = 0
    for (const entry of disk) {
      if (entry.seq > this.historySeq) this.historySeq = entry.seq
      this.history.push(entry)
    }
    for (const entry of replay) {
      entry.seq = ++this.historySeq
      this.history.push(entry)
    }
    // The file may carry up to 10% batched-prune slack (B-3): readers must
    // still see the bounded index right after a reload.
    this.historyDiskSlack = 0
    this.trimHistoryIndex()
  }

  private applyBookmarks(disk: BookmarkEntry[], replay: BookmarkEntry[]): void {
    this.bookmarks.length = 0
    this.bookmarkSeq = 0
    const used = new Set<number>()
    for (const entry of disk) {
      if (entry.id > this.bookmarkSeq) this.bookmarkSeq = entry.id
      used.add(entry.id)
      this.bookmarks.push(entry)
    }
    for (const entry of replay) {
      // 降级期间的 id 由"内存里的另一个计数器"发出，可能与磁盘条目撞号：撞了就换新号，
      // 宁可换号也不能丢记录（那个 id 只在降级窗口内有效）。
      if (used.has(entry.id)) entry.id = ++this.bookmarkSeq
      else if (entry.id > this.bookmarkSeq) this.bookmarkSeq = entry.id
      used.add(entry.id)
      this.bookmarks.push(entry)
    }
  }

  private applyDownloads(disk: DownloadEntry[], replay: DownloadEntry[]): void {
    this.downloads.length = 0
    this.downloadSeq = 0
    const used = new Set<number>()
    for (const entry of disk) {
      if (entry.id > this.downloadSeq) this.downloadSeq = entry.id
      used.add(entry.id)
      this.downloads.push(entry)
    }
    for (const entry of replay) {
      if (used.has(entry.id)) entry.id = ++this.downloadSeq
      else if (entry.id > this.downloadSeq) this.downloadSeq = entry.id
      used.add(entry.id)
      this.downloads.push(entry)
    }
  }

  /** 追加一条记录；返回是否真的落盘（降级/写失败一律 false 并记入 pending）。 */
  private append(name: string, entry: unknown): boolean {
    if (this.degraded.has(name)) {
      this.notePending(name, entry)
      return false
    }
    try {
      appendFileSync(this.filePath(name), `${JSON.stringify(entry)}\n`)
      return true
    } catch (error) {
      // Storage failures must never break browser actions — 但也不能当作写成功了：
      // 磁盘满/配额超限时继续 rewrite 只会把好文件写坏（2026-09-15 审计 P1）。
      this.notePending(name, entry)
      this.degrade(name, `追加 ${name}.jsonl 失败（${errorCode(error)}）`)
      return false
    }
  }

  /** 记下一条"只在内存里"的记录；上限 = 该集合的保留上限，降级期也不会无限增长。 */
  private notePending(name: string, entry: unknown): void {
    const cap = this.pendingCap(name)
    const list = this.pending.get(name) ?? []
    list.push(entry)
    while (list.length > cap) list.shift()
    this.pending.set(name, list)
  }

  private pendingCap(name: string): number {
    if (name === 'history') return Math.max(1, this.options.historyLimit)
    if (name === 'bookmarks') return Math.max(1, this.options.bookmarkLimit)
    if (name === 'downloads') return Math.max(1, this.options.downloadLimit)
    return 1 // groups：快照式，最后一次保存胜出
  }

  private readLedger(): LedgerRead {
    const path = this.filePath('groups')
    let raw: string
    try {
      raw = readFileSync(path, 'utf8').trim()
    } catch (error) {
      if (isMissingFileError(error)) return { known: true, ledger: undefined }
      this.degrade('groups', `读取 groups.jsonl 失败（${errorCode(error)}）`)
      return { known: false, ledger: undefined }
    }
    if (raw === '') return { known: true, ledger: undefined }
    try {
      const parsed = JSON.parse(raw) as unknown
      // 非对象（`null`/`123`/`"x"`）不是账本：按坏文件处理，别让 getGroupLedger() 返回数字。
      if (typeof parsed !== 'object' || parsed === null) throw new Error('ledger is not an object')
      return { known: true, ledger: parsed as BrowserLedger }
    } catch (error) {
      // 2026-09-15 审计 P2：坏账本不再静默丢弃——原文件改名隔离（`*.corrupt-<ts>`）+
      // 告警，本次以空账本启动（groups 是快照式文件，没法像 JSONL 那样只留能读的部分）。
      const backup = this.quarantine(path)
      this.warn(`[browser-store] groups.jsonl 损坏（${errorCode(error)}）${backup === undefined ? '，且备份失败' : `，原文件已备份为 ${backup}`}；本次以空账本启动`)
      return { known: true, ledger: undefined }
    }
  }

  /** 把坏文件改名隔离（备份名带时间戳）；绝不当场删除或覆盖它。 */
  private quarantine(path: string): string | undefined {
    const backup = `${path}.corrupt-${Date.now()}`
    try {
      renameSync(path, backup)
      return backup
    } catch {
      return undefined
    }
  }

  private writeLedger(ledger: BrowserLedger): void {
    if (this.degraded.has('groups')) {
      this.pendingLedger = ledger
      return
    }
    try {
      this.writeAtomic(this.filePath('groups'), JSON.stringify(ledger))
    } catch (error) {
      // 账本是快照：降级期间以最后一次保存为准，恢复后补写（见 settleLedger）。
      this.pendingLedger = ledger
      this.degrade('groups', `写入 groups.jsonl 失败（${errorCode(error)}）`)
    }
  }

  // ----------------------------------------------------------------- history

  addHistory(entry: Omit<HistoryEntry, 'seq'>): HistoryEntry {
    const record: HistoryEntry = { ...entry, seq: ++this.historySeq }
    this.history.push(record)
    this.append('history', record)
    this.pruneHistory()
    return record
  }

  /** Search history (newest first; filters: text/url substring, group, actor,
   * time window). */
  queryHistory(filter: { q?: string | undefined; group?: string | undefined; actor?: RecordActor | undefined; since?: number | undefined; until?: number | undefined; limit?: number | undefined } = {}): HistoryEntry[] {
    const limit = filter.limit ?? 100
    const q = filter.q?.toLowerCase()
    const out: HistoryEntry[] = []
    for (let i = this.history.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = this.history[i]!
      if (filter.group !== undefined && entry.group !== filter.group) continue
      if (filter.actor !== undefined && entry.actor !== filter.actor) continue
      if (filter.since !== undefined && entry.time < filter.since) continue
      if (filter.until !== undefined && entry.time > filter.until) continue
      if (q !== undefined && q !== '') {
        const hay = `${entry.url} ${entry.title}`.toLowerCase()
        if (!hay.includes(q)) continue
      }
      out.push(entry)
    }
    return out
  }

  /**
   * Trim the in-memory index to the retention bounds on every add, but rewrite
   * history.jsonl only once the pruned-but-still-on-disk records exceed 10% of
   * `historyLimit` (AUDIT-2026-12-08 B-3). At the cap the old code rewrote the
   * whole file (~0.9 MB at 5000 entries) synchronously on EVERY navigation. The
   * file therefore holds at most `historyLimit * 1.1` lines; readers only ever
   * see the trimmed index.
   */
  private pruneHistory(): void {
    if (this.trimHistoryIndex() === 0) return
    if (this.historyDiskSlack <= Math.floor(this.options.historyLimit / 10)) return
    this.rewrite('history', this.history)
    this.historyDiskSlack = 0
  }

  /** Drop index entries past the retention bounds (memory only); the dropped
   * records are counted as disk slack until the next batched rewrite.
   * @returns how many entries were dropped. */
  private trimHistoryIndex(): number {
    const cutoff = Date.now() - this.options.historyWindowMs
    let removed = 0
    while (this.history.length > this.options.historyLimit || (this.history[0] !== undefined && this.history[0].time < cutoff)) {
      if (this.history.length <= this.options.historyLimit && this.history[0]!.time >= cutoff) break
      this.history.shift()
      removed++
    }
    this.historyDiskSlack += removed
    return removed
  }

  // --------------------------------------------------------------- bookmarks

  addBookmark(entry: Omit<BookmarkEntry, 'id' | 'createdAt'>): BookmarkEntry {
    // Idempotent: same URL re-bookmark updates the stamp.
    const { url, title } = entry
    const existing = this.bookmarks.find((b) => b.url === url)
    if (existing !== undefined) {
      existing.title = title
      existing.actor = entry.actor
      existing.group = entry.group
      existing.createdAt = Date.now()
      // Idempotent hits must reach disk too (P2-27): the in-memory record was
      // updated but the file kept the old title/actor, so a restart reverted
      // the bookmark to its first stamp.
      this.rewrite('bookmarks', this.bookmarks)
      return existing
    }
    const record: BookmarkEntry = { ...entry, id: ++this.bookmarkSeq, createdAt: Date.now(), url, title }
    this.bookmarks.push(record)
    this.append('bookmarks', record)
    this.pruneBookmarks()
    return record
  }

  queryBookmarks(filter: { q?: string | undefined; limit?: number | undefined } = {}): BookmarkEntry[] {
    const limit = filter.limit ?? 200
    const q = filter.q?.toLowerCase()
    const out: BookmarkEntry[] = []
    for (let i = this.bookmarks.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = this.bookmarks[i]!
      if (q !== undefined && q !== '') {
        const hay = `${entry.url} ${entry.title}`.toLowerCase()
        if (!hay.includes(q)) continue
      }
      out.push(entry)
    }
    return out
  }

  removeBookmark(id: number): boolean {
    const idx = this.bookmarks.findIndex((b) => b.id === id)
    if (idx < 0) return false
    this.bookmarks.splice(idx, 1)
    this.rewrite('bookmarks', this.bookmarks)
    return true
  }

  private pruneBookmarks(): void {
    if (this.bookmarks.length > this.options.bookmarkLimit) {
      while (this.bookmarks.length > this.options.bookmarkLimit) this.bookmarks.shift()
      this.rewrite('bookmarks', this.bookmarks)
    }
  }

  // --------------------------------------------------------------- downloads

  addDownload(entry: Omit<DownloadEntry, 'id' | 'createdAt' | 'status'> & { status?: DownloadEntry['status'] }): DownloadEntry {
    const { status: statusOverride, ...rest } = entry
    const record: DownloadEntry = {
      ...rest,
      id: ++this.downloadSeq,
      createdAt: Date.now(),
      status: statusOverride ?? 'done',
    }
    this.downloads.push(record)
    this.append('downloads', record)
    this.pruneDownloads()
    return record
  }

  /**
   * Apply a download patch. Progress ticks (size only, status unchanged) stay in
   * memory — readers see them through {@link queryDownloads} — and the file is
   * rewritten only when the status or path changes (AUDIT-2026-12-08 B-3: every
   * Electron `updated` event used to rewrite downloads.jsonl in full).
   * @returns true when the status changed (the caller's cue to publish an event).
   */
  updateDownload(id: number, patch: Partial<Pick<DownloadEntry, 'status' | 'path' | 'size'>>): boolean {
    const entry = this.downloads.find((d) => d.id === id)
    if (entry === undefined) return false
    const statusChanged = patch.status !== undefined && patch.status !== entry.status
    const pathChanged = patch.path !== undefined && patch.path !== entry.path
    Object.assign(entry, patch)
    if (statusChanged || pathChanged) this.rewrite('downloads', this.downloads)
    return statusChanged
  }

  queryDownloads(filter: { status?: DownloadEntry['status'] | undefined; limit?: number | undefined } = {}): DownloadEntry[] {
    const limit = filter.limit ?? 100
    const out: DownloadEntry[] = []
    for (let i = this.downloads.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = this.downloads[i]!
      if (filter.status !== undefined && entry.status !== filter.status) continue
      out.push(entry)
    }
    return out
  }

  removeDownload(id: number): boolean {
    const idx = this.downloads.findIndex((d) => d.id === id)
    if (idx < 0) return false
    this.downloads.splice(idx, 1)
    this.rewrite('downloads', this.downloads)
    return true
  }

  private pruneDownloads(): void {
    if (this.downloads.length > this.options.downloadLimit) {
      while (this.downloads.length > this.options.downloadLimit) this.downloads.shift()
      this.rewrite('downloads', this.downloads)
    }
  }

  // ------------------------------------------------------------------ ledger

  getGroupLedger(): BrowserLedger | undefined {
    return this.ledger
  }

  saveGroupLedger(ledger: BrowserLedger): void {
    this.ledger = ledger
    this.writeLedger(ledger)
  }

  // ---------------------------------------------------------------- internals

  /**
   * 整文件重写（2026-09-15 审计 P1/P2）。
   *
   * - 只读降级期间**绝不重写**：内存里可能只是磁盘的一个残缺副本，rewrite 会把磁盘上
   *   还完好的记录整批抹掉——这正是"一次瞬时 I/O 错误后整批历史/书签静默消失"的路径。
   *   降级期间的删除/更新/裁剪（rewrite 类操作）不重放，恢复后以磁盘版本为准。
   * - 干净路径改成先写 `.tmp` 再 rename（{@link writeAtomic}）。
   */
  private rewrite(name: string, entries: unknown[]): void {
    if (this.degraded.has(name)) return
    try {
      this.writeAtomic(this.filePath(name), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : ''))
    } catch (error) {
      this.degrade(name, `重写 ${name}.jsonl 失败（${errorCode(error)}）`)
    }
  }

  /**
   * 原子替换（2026-09-15 审计 P2）：先写同目录 `.tmp`，再 `renameSync` 覆盖目标。
   *
   * 直接 `writeFileSync(目标)` 会**先截断**目标再写：进程被杀、磁盘写满、杀软拦写都会
   * 留下一个"写了一半的 JSON"——账本文件于是整个读不出来，JSONL 则退化成截断文件。
   * rename 在同一文件系统内是原子的：目标要么是旧内容、要么是新内容。
   */
  private writeAtomic(path: string, content: string): void {
    const tmp = `${path}.tmp`
    writeFileSync(tmp, content)
    renameSync(tmp, path)
  }

  /** 告警出口：注入式（测试断言）或缺省 console.error；告警自身绝不影响浏览器动作。 */
  private warn(message: string): void {
    try {
      const sink = this.options.warn
      if (sink !== undefined) sink(message)
      else console.error(message)
    } catch {
      // 告警出口自己抛错也不能冒泡到浏览器动作上。
    }
  }

  /**
   * 把一个集合标成只读降级（2026-09-15 审计 P1/P2）：拒绝 append/rewrite，并保持
   * `loaded = false`，让下一次 `load()` 成为重试入口。首次进入时告警一次（避免刷屏）。
   */
  private degrade(name: string, reason: string): void {
    if (!this.degraded.has(name)) {
      this.warn(`[browser-store] ${reason}；${name} 进入只读降级：本次不再写入/重写该文件（避免覆盖磁盘上的旧数据），下次 load() 重试`)
    }
    this.degraded.add(name)
    this.loaded = false
  }

  /** 只读降级的集合（诊断/测试用；空数组 = 一切正常）。 */
  degradedCollections(): string[] {
    return [...this.degraded]
  }

  /** Directory stat for tests/diagnostics. */
  pathOf(name: string): string {
    return this.filePath(name)
  }

  async ensureDir(): Promise<void> {
    await mkdir(this.options.dir, { recursive: true })
  }

  get dir(): string {
    return this.options.dir
  }

  /** Counts (tests). */
  counts(): { history: number; bookmarks: number; downloads: number } {
    return { history: this.history.length, bookmarks: this.bookmarks.length, downloads: this.downloads.length }
  }

  /** Existing file byte size (tests). */
  fileSize(name: string): number {
    try {
      return statSync(this.filePath(name)).size
    } catch {
      return 0
    }
  }

}
