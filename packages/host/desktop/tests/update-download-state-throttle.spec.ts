import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// AUDIT-2026-12-08 D-2：续传 sidecar（`.partial.json`）曾在**每个网络块**之后原子重写一次
// （mkdir + 临时文件 + rename），200 MB 安装包要几千次。这里数 sidecar 写入次数作判据。
const sidecarWrites: string[] = []
vi.mock('@deepseek-ai/dsh-atomic-write', async (importActual) => {
  const actual = await importActual<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return {
    ...actual,
    writeFileAtomic: async (...args: Parameters<typeof actual.writeFileAtomic>) => {
      const [filename, data] = args
      if (String(filename).endsWith('.partial.json')) sidecarWrites.push(String(data))
      return actual.writeFileAtomic(...args)
    },
  }
})

const { downloadDesktopUpdate, serverManifestURL, UpdateDownloadError } = await import('../src/update-download.ts')

const MANIFEST_URL = serverManifestURL('https://server.test')
const ARTIFACT_URL = 'https://artifacts.test/mac.dmg'
const CHUNK = 1024
const CHUNKS = 512

const roots: string[] = []
afterEach(async () => {
  sidecarWrites.length = 0
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function dmgArtifact(): Uint8Array {
  const artifact = Buffer.alloc(CHUNK * CHUNKS, 0x5a)
  artifact.write('koly', artifact.byteLength - 512, 'ascii')
  return artifact
}

function manifest(digest: string, size: number): Response {
  return Response.json({
    schema: 1,
    channel_id: 'official',
    server: { version: '2.7.0', image_tag: 'v2.7.0' },
    client: { version: '2.7.0', assets: { 'mac-universal': { url: ARTIFACT_URL, sha256: digest, size } } },
  })
}

/** 每 CHUNK 字节一个独立的 read()；`failAfter` 个块之后断流。 */
function chunkedBody(artifact: Uint8Array, failAfter?: number): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (failAfter !== undefined && index === failAfter) {
        controller.error(new TypeError('socket hang up'))
        return
      }
      if (index * CHUNK >= artifact.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(Uint8Array.from(artifact.subarray(index * CHUNK, (index + 1) * CHUNK)))
      index += 1
    },
  })
}

describe('update download resume sidecar throttling (D-2)', () => {
  it('does not rewrite the sidecar once per network chunk', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'dsh-update-throttle-'))
    roots.push(userDataPath)
    const artifact = dmgArtifact()
    const digest = createHash('sha256').update(artifact).digest('hex')
    const result = await downloadDesktopUpdate({
      manifestURL: MANIFEST_URL,
      platform: 'darwin',
      version: '2.7.0',
      userDataPath,
      request: async (url) => url === MANIFEST_URL
        ? manifest(digest, artifact.byteLength)
        : new Response(chunkedBody(artifact), {
            status: 200,
            headers: { 'content-length': String(artifact.byteLength), etag: '"r1"' },
          }),
    })
    expect(await readFile(result)).toEqual(Buffer.from(artifact))
    // 512 个块、0.5 MB、远小于 1 s：只允许"开头一次 + 结束一次"量级，而不是 512 次。
    expect(sidecarWrites.length).toBeLessThanOrEqual(3)
  })

  it('force-writes the latest received offset when the stream is cut', async () => {
    const userDataPath = await mkdtemp(join(tmpdir(), 'dsh-update-throttle-'))
    roots.push(userDataPath)
    const artifact = dmgArtifact()
    const digest = createHash('sha256').update(artifact).digest('hex')
    const cutAt = 300
    await expect(downloadDesktopUpdate({
      manifestURL: MANIFEST_URL,
      platform: 'darwin',
      version: '2.7.0',
      userDataPath,
      request: async (url) => url === MANIFEST_URL
        ? manifest(digest, artifact.byteLength)
        : new Response(chunkedBody(artifact, cutAt), {
            status: 200,
            headers: { 'content-length': String(artifact.byteLength), etag: '"r1"' },
          }),
    })).rejects.toBeInstanceOf(UpdateDownloadError)
    const last = JSON.parse(sidecarWrites.at(-1) ?? '{}') as { receivedBytes?: number }
    expect(last.receivedBytes).toBe(cutAt * CHUNK)
    expect(sidecarWrites.length).toBeLessThanOrEqual(3)
  })
})
