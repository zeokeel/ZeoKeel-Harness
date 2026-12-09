import {
  chmodSync, closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readdirSync,
  unlinkSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { LogType } from './log-level.ts'
import { isErrorType } from './log-level.ts'
import { maskSecrets } from './mask-secrets.ts'

const OWNED_LOG_FILE = /^dsh-\d{4}-\d{2}-\d{2}(?:\.error)?(?:\.\d+)?\.log$/u

/** Owner-only directory mode for the diagnostic log directory (P2-35). */
const LOG_DIR_MODE = 0o700
/** Owner-only file mode for every log file (P2-35). Secrets are masked, but a
 * log still carries paths, host names and tool payloads. */
const LOG_FILE_MODE = 0o600
/**
 * 追加打开；`O_NOFOLLOW`（POSIX）让"打开那一刻被换成符号链接"也失败，而不是写穿到链接目标。
 * Windows 没有这个常量（`undefined` → 0）。
 */
const LOG_OPEN_FLAGS = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT
  | (fsConstants.O_NOFOLLOW ?? 0)
/**
 * 目录超上限后两次清理之间的最短间隔（AUDIT-2026-12-08 D-7）。清理删不到上限以下时
 * （Windows 上文件被占用、单个当前文件就超限），旧实现每写一行都要整目录 readdir + lstat。
 */
const DIRECTORY_CAP_COOLDOWN_MS = 5_000

/** Return whether a leaf name belongs to the desktop diagnostic log set. */
export function isDesktopLogFileName(name: string): boolean {
  return OWNED_LOG_FILE.test(name)
}

interface OwnedLogFile {
  readonly name: string
  readonly path: string
  readonly bytes: number
  readonly modifiedAt: number
}

function rotationSegment(name: string): number {
  return Number(/\.(\d+)\.log$/u.exec(name)?.[1] ?? 0)
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const character of text) {
    const next = Buffer.byteLength(character)
    if (bytes + next > maxBytes) break
    bytes += next
    end += character.length
  }
  return text.slice(0, end)
}

/** Sink configuration with its size ceilings. */
export interface LogFileSinkOptions {
  readonly maxFileBytes: number
  readonly maxDirectoryBytes: number
}

function localDateSuffix(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Build the file name for one date, level kind, and rotation segment. */
export function logFileName(suffix: string, error: boolean, segment: number): string {
  const base = `dsh-${suffix}${error ? '.error' : ''}`
  return segment === 0 ? `${base}.log` : `${base}.${segment}.log`
}

/** 当前持有的追加句柄（AUDIT-2026-12-08 D-7：持有 fd，轮转/换日/清理时才重开）。 */
interface HeldLogFile {
  readonly path: string
  readonly fd: number
}

/** Per-day file sink with synchronous appends, size rotation, and a directory cap. */
export class LogFileSink {
  private readonly directory: string
  private readonly maxFileBytes: number
  private readonly maxDirectoryBytes: number
  private currentDate: string | undefined
  private allBytes = 0
  private errorBytes = 0
  private allSegment = 0
  private errorSegment = 0
  private directoryBytes: number
  /** Paths already tightened to 0600 in this process (one chmod per file). */
  private readonly chmodded = new Set<string>()
  private readonly held: { all?: HeldLogFile, error?: HeldLogFile } = {}
  private capEnforcedAt = Number.NEGATIVE_INFINITY

  constructor(directory: string, options: LogFileSinkOptions) {
    this.directory = directory
    this.maxFileBytes = options.maxFileBytes
    this.maxDirectoryBytes = options.maxDirectoryBytes
    if (this.maxFileBytes < 2 || this.maxDirectoryBytes < 1) {
      throw new Error('dsh-plugin-desktop: log size limits must be positive')
    }
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: LOG_DIR_MODE })
    const directoryStats = lstatSync(directory)
    if (directoryStats.isSymbolicLink()) {
      throw new Error('dsh-plugin-desktop: refusing linked log directory')
    }
    if (!directoryStats.isDirectory()) {
      throw new Error('dsh-plugin-desktop: log path is not a directory')
    }
    // P2-35: tighten an existing (pre-upgrade) directory to owner-only. Best
    // effort — a foreign-owned dir or a platform without POSIX modes must not
    // break startup.
    try {
      chmodSync(directory, LOG_DIR_MODE)
    } catch {
      // keep the platform default
    }
    // Existing files written by an older version may still be 0644: tighten
    // them once here so the very first read of a legacy log dir is safe.
    for (const entry of this.ownedFiles()) {
      try {
        chmodSync(entry.path, LOG_FILE_MODE)
        this.chmodded.add(entry.path)
      } catch {
        // best effort
      }
    }
    this.directoryBytes = this.measureDirectoryBytes()
  }

  /** Append one rendered line, routing by level and rotating on size/date. */
  write(type: LogType, line: string): void {
    const suffix = localDateSuffix(new Date())
    if (suffix !== this.currentDate) this.rollDate(suffix)
    const masked = maskSecrets(line)
    this.append('all', masked)
    if (isErrorType(type)) this.append('error', masked)
    this.maybeEnforceDirectoryCap()
  }

  /** Write a startup header line to the current full-log file (before ordinary lines). */
  writeHeader(line: string): void {
    const suffix = localDateSuffix(new Date())
    if (suffix !== this.currentDate) this.rollDate(suffix)
    this.append('all', line)
    this.maybeEnforceDirectoryCap()
  }

  /** Delete log files modified more than `days` days ago. */
  purgeOlderThan(days: number): void {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    this.closeHeld()
    for (const entry of this.ownedFiles()) {
      if (entry.modifiedAt >= cutoff) continue
      try {
        unlinkSync(entry.path)
      } catch {
        // Locked logs remain eligible for the next startup cleanup.
      }
    }
    this.directoryBytes = this.measureDirectoryBytes()
  }

  /** Delete every file in the directory and reset the rotation state. */
  clear(): void {
    // 先关句柄：Windows 上被自己持有的文件删不掉（或只是"待删除"，名字还占着）。
    this.closeHeld()
    for (const entry of this.ownedFiles()) {
      try {
        unlinkSync(entry.path)
      } catch {
        // A viewer may keep one Windows log locked; leave it in place.
      }
    }
    this.directoryBytes = this.measureDirectoryBytes()
    this.resetState()
  }

  /** Close the held append handles and reset the in-memory date/rotation state. */
  close(): void {
    this.closeHeld()
    this.resetState()
  }

  /** 超上限才清理，且两次清理之间至少隔 {@link DIRECTORY_CAP_COOLDOWN_MS}。 */
  private maybeEnforceDirectoryCap(): void {
    if (this.directoryBytes <= this.maxDirectoryBytes) return
    const now = Date.now()
    if (now - this.capEnforcedAt < DIRECTORY_CAP_COOLDOWN_MS) return
    this.capEnforcedAt = now
    this.enforceDirectoryCap()
  }

  private closeHeld(): void {
    for (const kind of ['all', 'error'] as const) this.closeHandle(kind)
  }

  private closeHandle(kind: 'all' | 'error'): void {
    const held = this.held[kind]
    if (held === undefined) return
    delete this.held[kind]
    try {
      closeSync(held.fd)
    } catch {
      // 已失效的句柄无需再处理。
    }
  }

  /** Delete oldest files until the directory is under the cap. */
  enforceDirectoryCap(): void {
    const entries = this.ownedFiles().sort((a, b) =>
      a.modifiedAt - b.modifiedAt || rotationSegment(a.name) - rotationSegment(b.name),
    )
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    let deleted = false
    for (const entry of entries) {
      if (total <= this.maxDirectoryBytes) break
      // 删的可能正是当前持有的文件：POSIX 上继续写会落进已删除的 inode（日志静默丢失），
      // Windows 上删不掉。删之前先放掉句柄，下一行按新状态重开。
      this.closeHeld()
      try {
        unlinkSync(entry.path)
        total -= entry.bytes
        deleted = true
      } catch {
        // Continue with other old segments when one Windows file is locked.
      }
    }
    this.directoryBytes = total
    if (deleted && this.currentDate !== undefined) this.rollDate(this.currentDate)
  }

  private resetState(): void {
    this.currentDate = undefined
    this.allBytes = 0
    this.errorBytes = 0
    this.allSegment = 0
    this.errorSegment = 0
  }

  private rollDate(suffix: string): void {
    this.currentDate = suffix
    const all = this.loadState(suffix, false)
    const error = this.loadState(suffix, true)
    this.allBytes = all.bytes
    this.errorBytes = error.bytes
    this.allSegment = all.segment
    this.errorSegment = error.segment
  }

  private loadState(suffix: string, error: boolean): { bytes: number, segment: number } {
    const prefix = `dsh-${suffix}${error ? '.error' : ''}`
    let current = { bytes: 0, segment: 0 }
    for (const entry of this.ownedFiles()) {
      const name = entry.name
      let segment: number | undefined
      if (name === `${prefix}.log`) segment = 0
      else if (name.startsWith(`${prefix}.`) && name.endsWith('.log')) {
        const value = name.slice(prefix.length + 1, -4)
        if (/^\d+$/u.test(value)) segment = Number(value)
      }
      if (segment === undefined || segment < current.segment) continue
      current = { bytes: entry.bytes, segment }
    }
    return current
  }

  private append(kind: 'all' | 'error', line: string): void {
    const isAll = kind === 'all'
    let bytes = isAll ? this.allBytes : this.errorBytes
    let segment = isAll ? this.allSegment : this.errorSegment
    const renderedLine = truncateUtf8(line, this.maxFileBytes - 1)
    const lineBytes = Buffer.byteLength(renderedLine) + 1
    if (bytes + lineBytes > this.maxFileBytes) {
      segment += 1
      bytes = 0
    }
    let path = join(this.directory, logFileName(this.currentDate!, !isAll, segment))
    let held = this.held[kind]
    if (held?.path !== path) {
      this.closeHandle(kind)
      // 换文件时才检查占位（每行都 existsSync + lstatSync 是 D-7 的另一半开销）。
      while (existsSync(path)) {
        const stats = lstatSync(path)
        if (stats.isFile() && !stats.isSymbolicLink()) break
        segment += 1
        bytes = 0
        path = join(this.directory, logFileName(this.currentDate!, !isAll, segment))
      }
      held = { path, fd: openSync(path, LOG_OPEN_FLAGS, LOG_FILE_MODE) }
      this.held[kind] = held
      // P2-35: owner-only. Once per file per process — covers a file created by
      // an older version (0644) without a chmod syscall on every log line.
      if (!this.chmodded.has(path)) {
        this.chmodded.add(path)
        try {
          chmodSync(path, LOG_FILE_MODE)
        } catch {
          // Best effort (platform without POSIX modes / foreign-owned file).
          this.chmodded.delete(path)
        }
      }
    }
    try {
      writeSync(held.fd, `${renderedLine}\n`)
    } catch (cause) {
      // 句柄坏了就放掉，下一行重开；本行的失败照旧交给调用方。
      this.closeHandle(kind)
      throw cause
    }
    this.directoryBytes += lineBytes
    const nextBytes = bytes + lineBytes
    if (isAll) {
      this.allSegment = segment
      this.allBytes = nextBytes
    } else {
      this.errorSegment = segment
      this.errorBytes = nextBytes
    }
  }

  private measureDirectoryBytes(): number {
    return this.ownedFiles().reduce((total, entry) => total + entry.bytes, 0)
  }

  private ownedFiles(): OwnedLogFile[] {
    const entries: OwnedLogFile[] = []
    for (const name of readdirSync(this.directory)) {
      if (!isDesktopLogFileName(name)) continue
      const path = join(this.directory, name)
      try {
        const stats = lstatSync(path)
        if (!stats.isFile()) continue
        entries.push({ name, path, bytes: stats.size, modifiedAt: stats.mtimeMs })
      } catch {
        // Files may disappear between directory enumeration and inspection.
      }
    }
    return entries
  }
}
