/**
 * 每次运行一个私有临时目录：`<homeDir>/tmp/run-<pid>`（AUDIT-2026-12-08 D-1）。
 *
 * 上游 workspace-changes 插件为每个会话在系统临时目录 `mkdtemp` 一个 git 对象库，只在
 * dispose 时删除。关停的 5 s 宽限里常删不完，强退/崩溃更是全部遗留 —— 实测一次运行
 * 漏约 540 MB，几次就把 tmpfs 形态的 `/tmp` 撑满。把本进程的临时目录收进数据根下的
 * `run-<pid>`，启动时回收**属主 PID 已死**的兄弟目录，残留就有了确定的回收点。
 *
 * 口径：
 * - 放在数据根（`~/.zeokeel-harness` 一类，无空格）而不是 Electron userData
 *   （macOS 上是 `~/Library/Application Support/<产品名>`，带空格）：不少脚本不给
 *   `$TMPDIR` 加引号；路径也要短，Unix 域套接字路径上限 104 字节（macOS）。
 * - 存活判据复用文档锁回收的 `probeOwnerLiveness`：只有 `ESRCH` 证明属主已死，
 *   `EPERM`/未知一律保留（同一数据根可能被别的渠道实例共用）。
 * - 回收异步进行：残留可能有几百 MB，不能卡启动路径。
 * - 子进程经 `process.env` 继承：POSIX 设 `TMPDIR`，Windows 设 `TEMP`/`TMP`
 *   （`os.tmpdir()` 每次调用都重新读这些变量）。
 */

import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { probeOwnerLiveness, type OwnerLiveness } from './document-lock-recovery.ts'

const RUN_DIRECTORY = /^run-([1-9][0-9]*)$/u
const PRIVATE_DIRECTORY_MODE = 0o700

/** {@link installRunTempDir} 的输入。 */
export interface RunTempDirOptions {
  /** 数据根（`applyInstallDshHome` 的结果）。 */
  readonly home: string
  /** 本进程 PID；缺省 `process.pid`。 */
  readonly pid?: number
  /** 缺省 `process.platform`。 */
  readonly platform?: NodeJS.Platform
  /** 要改写的环境；缺省 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv
  /** 存活探测；缺省 `process.kill(pid, 0)` 的三态映射。 */
  readonly probe?: (pid: number) => OwnerLiveness
}

/** 安装结果。 */
export interface RunTempDirResult {
  /** 本次运行的临时目录。 */
  readonly path: string
  /** 后台回收：resolve 为已删除的目录名（失败的条目只是留到下次）。 */
  readonly reclaimed: Promise<readonly string[]>
}

/**
 * 建本次运行的临时目录、改写环境，并在后台回收属主已死的 `run-*`。
 * @param options - 见 {@link RunTempDirOptions}。
 * @returns 目录路径与后台回收的结果。
 */
export function installRunTempDir(options: RunTempDirOptions): RunTempDirResult {
  const pid = options.pid ?? process.pid
  const env = options.env ?? process.env
  const probe = options.probe ?? probeOwnerLiveness
  const root = join(options.home, 'tmp')
  mkdirSync(root, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const path = join(root, `run-${String(pid)}`)
  // 同号目录只可能是上一轮复用了这个 PID 的运行留下的：它已经死了（我们正活着用这个号）。
  rmSync(path, { recursive: true, force: true })
  mkdirSync(path, { mode: PRIVATE_DIRECTORY_MODE })

  if ((options.platform ?? process.platform) === 'win32') {
    env.TEMP = path
    env.TMP = path
  } else {
    env.TMPDIR = path
  }

  const stale: string[] = []
  for (const name of readdirSync(root)) {
    const owner = RUN_DIRECTORY.exec(name)?.[1]
    if (owner === undefined || Number(owner) === pid) continue
    if (probe(Number(owner)) === 'gone') stale.push(name)
  }
  const reclaimed = Promise.all(stale.map(async (name) => {
    try {
      await rm(join(root, name), { recursive: true, force: true, maxRetries: 2 })
      return name
    } catch {
      return undefined
    }
  })).then(names => names.filter((name): name is string => name !== undefined))
  return { path, reclaimed }
}
