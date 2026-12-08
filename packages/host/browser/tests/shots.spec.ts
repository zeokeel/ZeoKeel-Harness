import { describe, expect, it, vi } from 'vitest'
import type { NativeWebContents } from '../src/electron-adapter.ts'
import { captureScreenshot, captureScreenshotViaCdp, SCREENSHOT_MAX_OUTPUT_HEIGHT, SCREENSHOT_MAX_OUTPUT_PIXELS } from '../src/shots.ts'

interface FakeImage {
  size: { width: number; height: number }
  getSize: () => { width: number; height: number }
  toJPEG: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
}

function image(width: number, height = 800): FakeImage {
  const img: FakeImage = {
    size: { width, height },
    getSize: () => img.size,
    toJPEG: vi.fn(() => Buffer.from('jpeg-bytes')),
    resize: vi.fn(() => img),
  }
  return img
}

function webContents(inner: FakeImage | null): NativeWebContents {
  return {
    isDestroyed: () => inner === null,
    capturePage: vi.fn(async () => inner),
  } as unknown as NativeWebContents
}

describe('captureScreenshot', () => {
  it('returns a JPEG data URL with default width and quality', async () => {
    const url = await captureScreenshot(webContents(image(1024)))
    expect(url).toBe(`data:image/jpeg;base64,${Buffer.from('jpeg-bytes').toString('base64')}`)
  })

  it('downscales when the page is wider than maxWidth', async () => {
    const img = image(4000)
    const url = await captureScreenshot(webContents(img), 1280, 70)
    expect(img.resize).toHaveBeenCalledWith({ width: 1280, quality: 'good' })
    expect(url).toMatch(/^data:image\/jpeg;base64,/)
  })

  it('passes through width at-or-below maxWidth unchanged', async () => {
    const img = image(1280)
    await captureScreenshot(webContents(img), 1280, 70)
    expect(img.resize).not.toHaveBeenCalled()
  })

  it('clamps quality into 1..100', async () => {
    const img = image(800)
    await captureScreenshot(webContents(img), 1280, 0)
    expect(img.toJPEG).toHaveBeenCalledWith(1)
    await captureScreenshot(webContents(img), 1280, 101)
    expect(img.toJPEG).toHaveBeenCalledWith(100)
    await captureScreenshot(webContents(img), 1280, -5)
    expect(img.toJPEG).toHaveBeenCalledWith(1)
  })

  it('throws when the tab was destroyed', async () => {
    await expect(captureScreenshot(webContents(null))).rejects.toThrow('browser: tab was destroyed')
  })

  it('clamps maxWidth to at least 1px', async () => {
    const img = image(2000)
    await captureScreenshot(webContents(img), 0, 70)
    expect(img.resize).toHaveBeenCalledWith({ width: 1, quality: 'good' })
  })
})

describe('captureScreenshotViaCdp（隐藏窗口兜底）', () => {
  const png = Buffer.from('renderer-frame').toString('base64')

  function sender(metrics: unknown, data: string | undefined = png) {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const send = async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params })
      if (method === 'Page.getLayoutMetrics') return metrics
      if (method === 'Page.captureScreenshot') return { data }
      return {}
    }
    return { send, calls }
  }

  it('走渲染器侧抓帧并返回 JPEG data URL', async () => {
    const { send, calls } = sender({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } })
    const url = await captureScreenshotViaCdp(send, 1280, 70)
    expect(url).toBe(`data:image/jpeg;base64,${png}`)
    const capture = calls.find((c) => c.method === 'Page.captureScreenshot')
    expect(capture?.params).toMatchObject({ format: 'jpeg', quality: 70, fromSurface: false })
    expect(capture?.params?.clip).toBeUndefined()
  })

  it('没有布局信息时不加 clip（宁可不缩放也不报错）', async () => {
    const { send, calls } = sender({})
    await expect(captureScreenshotViaCdp(send, 1280, 70)).resolves.toMatch(/^data:image\/jpeg;base64,/u)
    expect(calls.find((c) => c.method === 'Page.captureScreenshot')?.params?.clip).toBeUndefined()
  })

  it('渲染器没给图时报错（不返回空 data URL）', async () => {
    const { send } = sender({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }, '')
    await expect(captureScreenshotViaCdp(send)).rejects.toThrow('renderer returned no image')
  })

  it('B-4（AUDIT-2026-12-08）：整页截图在抓帧前把输出栅格压进上限', async () => {
    const { send, calls } = sender({ cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 }, contentSize: { width: 1280, height: 50_000 } })
    await captureScreenshotViaCdp(send, 1280, 70, { fullPage: true })
    const clip = calls.find((c) => c.method === 'Page.captureScreenshot')?.params?.clip as { width: number, height: number, scale: number }
    expect(clip.height).toBe(50_000)
    expect(clip.height * clip.scale).toBeLessThanOrEqual(SCREENSHOT_MAX_OUTPUT_HEIGHT)
    expect(clip.width * clip.scale * clip.height * clip.scale).toBeLessThanOrEqual(SCREENSHOT_MAX_OUTPUT_PIXELS)
  })

  it('B-4：最小缩放也装不下的无限滚动页直接拒绝，不向渲染器要超大位图', async () => {
    const { send, calls } = sender({ cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 }, contentSize: { width: 1280, height: 2_000_000 } })
    await expect(captureScreenshotViaCdp(send, 1280, 70, { fullPage: true })).rejects.toThrow('too tall for a full-page capture')
    expect(calls.some((c) => c.method === 'Page.captureScreenshot')).toBe(false)
  })

  it('质量同样夹到 1..100', async () => {
    const { send, calls } = sender({ cssLayoutViewport: { clientWidth: 100, clientHeight: 100 } })
    await captureScreenshotViaCdp(send, 1280, 0)
    expect(calls.find((c) => c.method === 'Page.captureScreenshot')?.params?.quality).toBe(1)
  })
})
