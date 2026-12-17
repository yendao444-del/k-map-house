import { app, shell, BrowserWindow, clipboard, dialog, ClipboardItem, nativeImage, session } from 'electron'
import { registerTrustedRenderer, trustedIpcMain as ipcMain } from './trusted-ipc'
import { pathToFileURL } from 'node:url'
import 'dotenv/config'
import { basename, dirname, extname, join, resolve } from 'path'
import { tmpdir } from 'os'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  appendFileSync,
  renameSync,
  unlinkSync
} from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { registerDevGmailHandlers, startDevGmailOAuth } from './gmail-dev'
import { reportTelegramError } from './telegram-reporter'
import { registerTenantIdentityHandlers } from './tenant-identity-handlers'
import { registerContractTestLauncher } from './contract-test-launcher'
import { registerDevDevice } from './dev-device'
import { registerTrustedDevice } from './trusted-device'

type MarketScanRequest = {
  propertyAddress: string
  maxPages?: number
  sourceIds?: Array<'phongtro123' | 'nhatot' | 'muaban' | 'batdongsan'>
}
type MarketCrawlRequest = { locationUrl: string; maxPages?: number }

const benchmarkMode = process.env.KMAP_BENCHMARK === '1'
const startupMarkerPath = process.env.KMAP_STARTUP_MARKER
const writeStartupMark = (name: string): void => {
  if (!startupMarkerPath || !/^[a-z-]+$/.test(name)) return
  try {
    mkdirSync(dirname(startupMarkerPath), { recursive: true })
    appendFileSync(startupMarkerPath, JSON.stringify({ name, at: Date.now() }) + '\n', 'utf-8')
  } catch {
    // Instrumentation must never affect application startup.
  }
}
writeStartupMark('main-module-evaluated')
const contractTestMode = process.env.KMAP_CONTRACT_TEST === '1'
if (contractTestMode) {
  if (process.env.VITE_SUPABASE_URL !== 'https://gsianbstkmyutnhromwc.supabase.co' || process.env.VITE_CONTRACT_DB_SCHEMA !== 'ankhang_contract_test') throw new Error('Invalid Electron TEST backend.')
  const profile = resolve(process.env.KMAP_CONTRACT_TEST_PROFILE || '')
  if (basename(profile) !== '.contract-test-profile' || basename(dirname(profile)) !== 'webmobile') throw new Error('TEST requires its own webmobile profile.')
  app.setName('ankhang-contract-test')
  for (const [name, target] of [['userData', profile], ['sessionData', join(profile,'sessions')]] as const) {
    mkdirSync(target,{recursive:true}); app.setPath(name,target)
  }
}
if (benchmarkMode) {
  const profile = resolve(process.env.KMAP_BENCHMARK_PROFILE || '.')
  if (dirname(profile).toLowerCase() !== resolve(tmpdir()).toLowerCase() ||
      !/^dbyhome-bench-[a-f0-9]{32}$/.test(basename(profile))) {
    throw new Error('Benchmark requires a generated isolated profile in the OS temp directory.')
  }
  // Windows known-folder paths are not reliably overridden by APPDATA alone.
  // Set Electron paths before locks, handlers, windows or migration helpers.
  for (const [name, target] of [
    ['appData', profile], ['userData', join(profile, 'user-data')],
    ['sessionData', join(profile, 'session-data')], ['temp', join(profile, 'temp')]
  ] as const) {
    mkdirSync(target, { recursive: true })
    app.setPath(name, target)
  }
}

interface DBState {
  [key: string]: unknown
}

interface ZaloSendPayload {
  phone: string
  html: string
  fileName: string
  message?: string
}

function writeCrashLog(scope: string, error: unknown): void {
  try {
    const logDir = join(app.getPath('temp'), 'k-map-house-logs')
    mkdirSync(logDir, { recursive: true })
    const message =
      error instanceof Error ? `${error.message}\n${error.stack || ''}` : JSON.stringify(error)
    appendFileSync(
      join(logDir, 'main-crash.log'),
      `[${new Date().toISOString()}] ${scope}\n${message}\n\n`,
      'utf-8'
    )
  } catch {
    // ignore logging failures
  }
}

function writeDebugLog(scope: string, details?: unknown): void {
  if (process.env.KMAP_DEBUG_LOG !== '1') return

  try {
    const logDir = join(app.getPath('temp'), 'k-map-house-logs')
    mkdirSync(logDir, { recursive: true })
    const message =
      typeof details === 'string'
        ? details
        : details instanceof Error
          ? `${details.message}\n${details.stack || ''}`
          : details === undefined
            ? ''
            : JSON.stringify(details, null, 2)
    appendFileSync(
      join(logDir, 'main-debug.log'),
      `[${new Date().toISOString()}] ${scope}${message ? `\n${message}` : ''}\n\n`,
      'utf-8'
    )
  } catch {
    // ignore logging failures
  }
}

process.on('uncaughtException', (error) => {
  writeCrashLog('uncaughtException', error)
  void reportTelegramError('uncaughtException', { message: error instanceof Error ? error.message : error })
})

process.on('unhandledRejection', (error) => {
  writeCrashLog('unhandledRejection', error)
  void reportTelegramError('unhandledRejection', { message: error instanceof Error ? error.message : error })
})

function getDBPath(): string {
  return join(app.getPath('userData'), 'phongtro_db.json')
}

function getLegacyDBPath(): string {
  return join(app.getPath('appData'), 'app', 'phongtro_db.json')
}

function ensureDBLocation(): void {
  const currentPath = getDBPath()
  const legacyPath = getLegacyDBPath()

  if (existsSync(currentPath) || !existsSync(legacyPath)) return

  mkdirSync(app.getPath('userData'), { recursive: true })
  copyFileSync(legacyPath, currentPath)
}

function readDBFile(): DBState | null {
  ensureDBLocation()
  const dbPath = getDBPath()
  if (!existsSync(dbPath)) return null

  try {
    return JSON.parse(readFileSync(dbPath, 'utf-8')) as DBState
  } catch {
    return null
  }
}

// Write to a sibling file first, then swap it in, so a crash or power cut in the
// middle of a save leaves the previous file intact instead of a truncated one.
function writeJsonFileSafely(targetPath: string, data: unknown): void {
  mkdirSync(app.getPath('userData'), { recursive: true })
  const content = JSON.stringify(data, null, 2)
  const tempPath = `${targetPath}.${process.pid}.tmp`
  writeFileSync(tempPath, content, 'utf-8')
  try {
    renameSync(tempPath, targetPath)
  } catch {
    // Antivirus or a backup tool can briefly lock the target on Windows.
    writeFileSync(targetPath, content, 'utf-8')
    try { unlinkSync(tempPath) } catch { /* leftover temp file is harmless */ }
  }
}

function writeDBFile(data: DBState): void {
  writeJsonFileSafely(getDBPath(), data)
}

function setupDBHandlers(): void {
  ipcMain.handle('db:read', () => readDBFile())
  ipcMain.handle('db:write', (_event, data: DBState) => {
    writeDBFile(data)
    return true
  })
  ipcMain.handle('db:getPath', () => getDBPath())
}

type InvestmentStore = {
  holdings?: Array<{ category?: string; symbol?: string }>
  transactions?: Array<{ assetSymbol?: string }>
  priceQuotes?: Array<{ assetSymbol?: string }>
  portfolioSnapshots?: unknown[]
  categoryTargets?: Record<string, number>
}

function getInvestmentPath(): string {
  return join(app.getPath('userData'), 'investment-portfolio.json')
}

function getLegacyInvestmentPath(): string {
  return join(app.getPath('appData'), 'com.ncpc.dbyfinance', 'portfolio-data.json')
}

function withoutCrypto(data: InvestmentStore): InvestmentStore {
  const knownCryptoSymbols = new Set(['BTC', 'ETH', 'BNB', 'SOL', 'USDT', 'ADA', 'XRP', 'DOT', 'DOGE', 'SHIB', 'AVAX', 'LINK', 'MATIC', 'LTC', 'UNI'])
  const cryptoSymbols = new Set(
    (data.holdings || [])
      .filter((item) => item.category === 'crypto')
      .map((item) => String(item.symbol || '').toUpperCase())
  )
  for (const item of data.holdings || []) {
    const symbol = String(item.symbol || '').toUpperCase()
    if (symbol.endsWith('USDT') || knownCryptoSymbols.has(symbol)) cryptoSymbols.add(symbol)
  }
  // Historical snapshots do not carry per-asset values, so they cannot be
  // safely adjusted after removing crypto. Rebuild the non-crypto history in
  // the renderer instead of showing inflated totals.
  const hadCrypto = cryptoSymbols.size > 0 || (data.holdings || []).some((item) => item.category === 'crypto')
  return {
    holdings: (data.holdings || []).filter((item) => item.category !== 'crypto'),
    transactions: (data.transactions || []).filter(
      (item) => !cryptoSymbols.has(String(item.assetSymbol || '').toUpperCase())
    ),
    priceQuotes: (data.priceQuotes || []).filter(
      (item) => !cryptoSymbols.has(String(item.assetSymbol || '').toUpperCase())
    ),
    portfolioSnapshots: hadCrypto ? [] : data.portfolioSnapshots || [],
    categoryTargets: Object.fromEntries(
      Object.entries(data.categoryTargets || {}).filter(([key]) => key !== 'crypto')
    )
  }
}

function readInvestmentStore(): { data: InvestmentStore; importedFrom?: string } {
  const target = getInvestmentPath()
  let source = target
  let importedFrom: string | undefined
  if (!existsSync(target) && existsSync(getLegacyInvestmentPath())) {
    source = getLegacyInvestmentPath()
    importedFrom = source
  }
  if (!existsSync(source)) return { data: { holdings: [], transactions: [], portfolioSnapshots: [] } }
  try {
    const data = withoutCrypto(JSON.parse(readFileSync(source, 'utf-8')) as InvestmentStore)
    if (importedFrom) {
      mkdirSync(app.getPath('userData'), { recursive: true })
      writeFileSync(target, JSON.stringify(data, null, 2), 'utf-8')
    }
    return { data, importedFrom }
  } catch {
    return { data: { holdings: [], transactions: [], portfolioSnapshots: [] } }
  }
}

function setupInvestmentHandlers(): void {
  ipcMain.removeHandler('investment:read')
  ipcMain.removeHandler('investment:write')
  ipcMain.removeHandler('investment:fundNav')
  ipcMain.removeHandler('investment:myHanhGold')
  ipcMain.handle('investment:myHanhGold', async () => {
    const { fetchMyHanhGoldPrices } = await import('./my-hanh-gold')
    return fetchMyHanhGoldPrices(join(app.getPath('userData'), 'my-hanh-estimate-history.json'))
  })
  ipcMain.removeHandler('investment:myHanhGoldHistory')
  ipcMain.handle('investment:myHanhGoldHistory', async () => {
    const { fetchMyHanhGoldHistory } = await import('./my-hanh-gold')
    return fetchMyHanhGoldHistory(join(app.getPath('userData'), 'my-hanh-estimate-history.json'))
  })
  ipcMain.handle('investment:read', () => readInvestmentStore())
  ipcMain.handle('investment:fundNav', async (_event, symbol: string) => {
    const { fetchFundNav } = await import('./fund-nav')
    return fetchFundNav(symbol)
  })
  ipcMain.handle('investment:write', (_event, data: InvestmentStore) => {
    writeJsonFileSafely(getInvestmentPath(), withoutCrypto(data))
    return true
  })
}

function setupMarketDataHandlers(): void {
  ipcMain.removeHandler('marketData:getSnapshot')
  ipcMain.removeHandler('marketData:scanMarket')
  ipcMain.removeHandler('marketData:scanPhongTro123')

  ipcMain.handle(
    'marketData:getSnapshot',
    async (_event, request?: string | { propertyAddress?: string }) => {
      const { getMarketSnapshot } = await import('./market-crawler')
      return getMarketSnapshot(typeof request === 'string' ? request : request?.propertyAddress)
    }
  )
  ipcMain.handle('marketData:scanMarket', async (_event, request: MarketScanRequest) => {
    const { scanMarket } = await import('./market-crawler')
    return scanMarket(request)
  })
  ipcMain.handle('marketData:scanPhongTro123', async (_event, request: MarketCrawlRequest) => {
    const { crawlPhongTro123 } = await import('./market-crawler')
    return crawlPhongTro123(request)
  })
}

function normalizeVietnamPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  if (digits.startsWith('84')) return `0${digits.slice(2)}`
  if (!digits.startsWith('0')) return `0${digits}`
  return digits
}

async function waitForWebContentsReady(
  webContents: Electron.WebContents,
  timeoutMs = 1500
): Promise<void> {
  const ready = webContents.executeJavaScript(`
    (async () => {
      if (document.fonts?.ready) await document.fonts.ready
      // Never capture an invoice before its QR/logo images have decoded.
      await Promise.all(Array.from(document.images).map((image) => image.decode().catch(() => undefined)))
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()
  `)
  await Promise.race([ready, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
}

function secureExportHtml(html: string): string {
  const csp = "default-src 'none'; script-src 'none'; connect-src 'none'; img-src data: blob: file:; style-src 'unsafe-inline'; font-src data: file: http://localhost:*; base-uri 'none'; form-action 'none'; object-src 'none'"
  if (!/<head(?:\s[^>]*)?>/i.test(html)) throw new Error('Nội dung tài liệu thiếu phần head.')
  return html.replace(/<head(?:\s[^>]*)?>/i, (head) =>
    `${head}<meta http-equiv="Content-Security-Policy" content="${csp}">`
  )
}

function stitchImagesVertically(images: Electron.NativeImage[]): Electron.NativeImage {
  if (images.length === 1) return images[0]
  // Work in physical pixels so HiDPI captures are not resampled.
  const scaleFactor = images[0].getScaleFactors()[0] || 1
  const width = Math.min(...images.map((image) => image.getSize(scaleFactor).width))
  const rows: Buffer[] = []
  let height = 0
  for (const image of images) {
    const size = image.getSize(scaleFactor)
    const bitmap = image.toBitmap({ scaleFactor }) // BGRA, 4 bytes per pixel
    for (let y = 0; y < size.height; y += 1) {
      rows.push(bitmap.subarray(y * size.width * 4, (y * size.width + width) * 4))
    }
    height += size.height
  }
  return nativeImage.createFromBitmap(Buffer.concat(rows), { width, height, scaleFactor })
}

async function captureHtmlImage(
  rawHtml: string,
  htmlPath: string
): Promise<Electron.NativeImage> {
  const captureWindow = new BrowserWindow({
    width: 820,
    height: 1180,
    show: false,
    frame: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
  })

  try {
    writeFileSync(htmlPath, secureExportHtml(rawHtml), 'utf-8')
    await captureWindow.loadFile(htmlPath)
    await waitForWebContentsReady(captureWindow.webContents)

    const contentSize = (await captureWindow.webContents.executeJavaScript(`
      (() => {
        window.scrollTo(0, 0)
        const doc = document.documentElement
        const body = document.body
        const exportRoot = document.querySelector('.capture-page') || body
        const rootRect = exportRoot.getBoundingClientRect()
        const width = Math.max(
          Math.ceil(rootRect.width + 24),
          doc?.scrollWidth || 0,
          doc?.clientWidth || 0,
          body?.scrollWidth || 0,
          body?.offsetWidth || 0
        )
        const height = Math.max(
          Math.ceil(rootRect.height + 4),
          doc?.scrollHeight || 0,
          doc?.clientHeight || 0,
          body?.scrollHeight || 0,
          body?.offsetHeight || 0
        )
        return { width, height }
      })()
    `)) as { width?: number; height?: number }

    const captureWidth = Math.min(
      2200,
      Math.max(820, Math.ceil(Number(contentSize?.width || 820)) + 12)
    )
    const captureHeight = Math.min(
      9000,
      Math.max(400, Math.ceil(Number(contentSize?.height || 400)) + 4)
    )

    captureWindow.setContentSize(captureWidth, captureHeight)
    await waitForWebContentsReady(captureWindow.webContents, 300)

    const actualBounds = captureWindow.getContentBounds()
    const viewportWidth = Math.max(1, actualBounds.width)
    const viewportHeight = Math.max(1, actualBounds.height)

    if (viewportHeight >= captureHeight - 8) {
      return await captureWindow.webContents.capturePage({
        x: 0,
        y: 0,
        width: viewportWidth,
        height: viewportHeight
      })
    }

    // Windows caps a hidden window at the screen's work area, so a tall
    // invoice (with the payment QR at the bottom) does not fit in one shot.
    // Scroll through it and stitch the slices at full size instead of
    // shrinking the whole page.
    const totalHeight = Number(
      await captureWindow.webContents.executeJavaScript(
        `(() => { document.documentElement.style.overflow = 'hidden'; return Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)) })()`
      )
    ) || captureHeight
    const slices: Electron.NativeImage[] = []
    for (let top = 0; top < totalHeight; top += viewportHeight) {
      const scrolled = Number(
        await captureWindow.webContents.executeJavaScript(
          `(() => { window.scrollTo(0, ${top}); return window.scrollY })()`
        )
      )
      await waitForWebContentsReady(captureWindow.webContents, 300)
      // The last slice cannot scroll past the end: keep only the part not
      // already captured by the previous slice.
      const skip = Math.max(0, top - scrolled)
      const height = Math.min(viewportHeight, totalHeight - top)
      if (height <= 0) break
      slices.push(
        await captureWindow.webContents.capturePage({
          x: 0,
          y: skip,
          width: viewportWidth,
          height: Math.min(height, viewportHeight - skip)
        })
      )
    }
    return stitchImagesVertically(slices)
  } finally {
    captureWindow.destroy()
  }
}

function setupZaloHandlers(): void {
  ipcMain.removeHandler('zalo:send')

  ipcMain.handle('zalo:send', async (_event, payload: ZaloSendPayload) => {
    try {
      const normalizedPhone = normalizeVietnamPhone(payload.phone)
      if (!normalizedPhone) {
        return { ok: false, error: 'Thieu so dien thoai nguoi nhan.' }
      }

      const tempDir = join(app.getPath('temp'), 'phongtro-zalo')
      mkdirSync(tempDir, { recursive: true })

      const safeFileName = payload.fileName.replace(/[^\w.-]+/g, '_')
      const baseName = safeFileName.endsWith('.png') ? safeFileName.slice(0, -4) : safeFileName
      const imagePath = join(tempDir, `${baseName}.png`)
      const htmlPath = join(tempDir, `${baseName}.html`)

      const image = await captureHtmlImage(payload.html, htmlPath)
      writeFileSync(imagePath, image.toPNG())
      await clipboard.write([
        new ClipboardItem({
          'image/png': new Blob([image.toPNG() as unknown as BlobPart], { type: 'image/png' })
        })
      ])

      if (payload.message) {
        clipboard.writeText(payload.message)
      }

      await shell.openExternal(`https://zalo.me/${normalizedPhone}`)
      return { ok: true, imagePath, phone: normalizedPhone }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Khong the gui noi dung qua Zalo.'
      return { ok: false, error: message }
    }
  })
}

function setupInvoiceHandlers(): void {
  ipcMain.removeHandler('invoice:saveImage')
  ipcMain.removeHandler('invoice:saveImageToDownloads')

  const captureInvoiceImage = async (rawHtml: string, targetPath: string): Promise<void> => {
    const tempDir = join(app.getPath('temp'), 'phongtro-invoices')
    mkdirSync(tempDir, { recursive: true })
    const htmlPath = join(
      tempDir,
      `invoice_temp_${Date.now()}_${Math.random().toString(36).slice(2)}.html`
    )
    const image = await captureHtmlImage(rawHtml, htmlPath)
    writeFileSync(targetPath, image.toJPEG(92))
  }

  ipcMain.handle(
    'invoice:saveImageToDownloads',
    async (_event, payload: { html: string; fileName: string }) => {
      try {
        const rawFileName = typeof payload?.fileName === 'string' ? payload.fileName : ''
        const rawHtml = typeof payload?.html === 'string' ? payload.html : ''

        if (!rawHtml.trim()) {
          return { ok: false, error: 'Du lieu hoa don rong, khong the tao anh.' }
        }

        const safeBaseName =
          rawFileName
            .replace(/[<>:"/\\|?*\u0000-\u001F]+/g, '_')
            .replace(/\.(jpg|jpeg|png)$/i, '')
            .trim() || `hoa-don-${Date.now()}`
        const downloadsDir = app.getPath('downloads')
        mkdirSync(downloadsDir, { recursive: true })
        let targetPath = join(downloadsDir, `${safeBaseName}.jpg`)
        let index = 2
        while (existsSync(targetPath)) {
          targetPath = join(downloadsDir, `${safeBaseName}-${index}.jpg`)
          index += 1
        }

        await captureInvoiceImage(rawHtml, targetPath)
        return { ok: true, filePath: targetPath }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Khong the luu anh hoa don.'
        return { ok: false, error: message }
      }
    }
  )

  ipcMain.handle(
    'invoice:saveImage',
    async (_event, payload: { html: string; fileName: string }) => {
      try {
        const { dialog } = require('electron')
        const rawFileName = typeof payload?.fileName === 'string' ? payload.fileName : ''
        const rawHtml = typeof payload?.html === 'string' ? payload.html : ''

        if (!rawHtml.trim()) {
          return { ok: false, error: 'Du lieu hoa don rong, khong the tao anh.' }
        }

        const safeDefaultName =
          rawFileName.replace(/[<>:"/\\|?*\u0000-\u001F]+/g, '_').trim() ||
          `hoa-don-${Date.now()}.jpg`

        const saveResult = await dialog.showSaveDialog({
          title: 'Luu anh hoa don',
          defaultPath: safeDefaultName,
          filters: [{ name: 'Images', extensions: ['jpg', 'png'] }]
        })

        if (saveResult.canceled || !saveResult.filePath) {
          return { ok: true, canceled: true }
        }

        const tempDir = join(app.getPath('temp'), 'phongtro-invoices')
        mkdirSync(tempDir, { recursive: true })
        const htmlPath = join(tempDir, `invoice_temp_${Date.now()}.html`)

        const captureWindow = new BrowserWindow({
          width: 820,
          height: 1180,
          show: false,
          frame: false,
          webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
        })

        try {
          writeFileSync(htmlPath, secureExportHtml(rawHtml), 'utf-8')
          await captureWindow.loadFile(htmlPath)
          await waitForWebContentsReady(captureWindow.webContents)

          const contentSize = (await captureWindow.webContents.executeJavaScript(`
          (() => {
            window.scrollTo(0, 0)
            const doc = document.documentElement
            const body = document.body
            const exportRoot = document.querySelector('.capture-page') || body
            const rootRect = exportRoot.getBoundingClientRect()
            const width = Math.max(
              Math.ceil(rootRect.width + 24),
              doc?.scrollWidth || 0,
              doc?.clientWidth || 0,
              body?.scrollWidth || 0,
              body?.offsetWidth || 0
            )
            const height = Math.max(
              Math.ceil(rootRect.height + 4),
              doc?.scrollHeight || 0,
              doc?.clientHeight || 0,
              body?.scrollHeight || 0,
              body?.offsetHeight || 0
            )
            return { width, height }
          })()
        `)) as { width?: number; height?: number }

          const captureWidth = Math.min(
            2200,
            Math.max(820, Math.ceil(Number(contentSize?.width || 820)) + 12)
          )
          const captureHeight = Math.min(
            9000,
            Math.max(400, Math.ceil(Number(contentSize?.height || 400)) + 4)
          )

          captureWindow.setContentSize(captureWidth, captureHeight)
          await waitForWebContentsReady(captureWindow.webContents, 300)

          // On some displays, Electron caps hidden-window height to the work area.
          // If content is taller than the capturable viewport, scale it down to avoid clipping.
          const actualBounds = captureWindow.getContentBounds()
          const viewportWidth = Math.max(1, actualBounds.width)
          const viewportHeight = Math.max(1, actualBounds.height)

          if (viewportHeight < captureHeight - 8) {
            const scale = Math.max(0.45, Math.min(1, (viewportHeight - 16) / captureHeight))
            await captureWindow.webContents.executeJavaScript(`
            (() => {
              const s = ${scale}
              document.documentElement.style.overflow = 'hidden'
              document.body.style.transformOrigin = 'top left'
              document.body.style.transform = 'scale(' + s + ')'
              document.body.style.width = (100 / s) + '%'
              document.body.style.margin = '0'
            })()
          `)
            await waitForWebContentsReady(captureWindow.webContents, 300)
          }

          const image = await captureWindow.webContents.capturePage({
            x: 0,
            y: 0,
            width: viewportWidth,
            height: viewportHeight
          })
          const selectedExt = extname(saveResult.filePath).toLowerCase()
          const targetExt =
            selectedExt === '.jpg' || selectedExt === '.jpeg' || selectedExt === '.png'
              ? selectedExt
              : '.jpg'
          const targetPath = selectedExt
            ? saveResult.filePath
            : `${saveResult.filePath}${targetExt}`

          if (targetExt === '.png') {
            writeFileSync(targetPath, image.toPNG())
          } else {
            writeFileSync(targetPath, image.toJPEG(92))
          }

          return { ok: true, filePath: targetPath }
        } finally {
          captureWindow.destroy()
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Khong the luu anh hoa don.'
        return { ok: false, error: message }
      }
    }
  )
}

function setupContractHandlers(): void {
  ipcMain.removeHandler('contract:savePDF')

  ipcMain.handle(
    'contract:savePDF',
    async (_event, payload: { html: string; fileName: string }) => {
      try {
        const { dialog } = require('electron')
        const rawHtml = typeof payload?.html === 'string' ? payload.html : ''
        const rawFileName = typeof payload?.fileName === 'string' ? payload.fileName : ''

        if (!rawHtml.trim()) {
          return { ok: false, error: 'Nội dung hợp đồng rỗng.' }
        }

        const safeDefaultName =
          rawFileName.replace(/[<>:"/\\|?*\u0000-\u001F]+/g, '_').trim() ||
          `hop-dong-${Date.now()}.pdf`

        const saveResult = await dialog.showSaveDialog({
          title: 'Lưu hợp đồng PDF',
          defaultPath: safeDefaultName,
          filters: [{ name: 'PDF', extensions: ['pdf'] }]
        })

        if (saveResult.canceled || !saveResult.filePath) {
          return { ok: true, canceled: true }
        }

        const tempDir = join(app.getPath('temp'), 'phongtro-contracts')
        mkdirSync(tempDir, { recursive: true })
        const htmlPath = join(tempDir, `contract_temp_${Date.now()}.html`)
        writeFileSync(htmlPath, secureExportHtml(rawHtml), 'utf-8')

        const pdfWindow = new BrowserWindow({
          width: 794,
          height: 1123,
          show: false,
          frame: false,
          webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
        })

        try {
          await pdfWindow.loadFile(htmlPath)
          await waitForWebContentsReady(pdfWindow.webContents, 1200)
          const pdfBuffer = await pdfWindow.webContents.printToPDF({
            pageSize: 'A4',
            printBackground: true,
            margins: { top: 0, bottom: 0, left: 0, right: 0 }
          })
          const targetPath = saveResult.filePath.endsWith('.pdf')
            ? saveResult.filePath
            : `${saveResult.filePath}.pdf`
          writeFileSync(targetPath, pdfBuffer)
          return { ok: true, filePath: targetPath }
        } finally {
          pdfWindow.destroy()
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Không thể tạo file PDF.'
        return { ok: false, error: message }
      }
    }
  )
}

/* Legacy privileged IPC handlers. Replaced by the authenticated Supabase Edge Function.
function verifyAdminAccessToken(accessToken: unknown): Promise<{ ok: boolean; error?: string }> {
  const token = typeof accessToken === 'string' ? accessToken.trim() : ''
  const supabaseUrl = process.env.SUPABASE_URL || ''
  const serviceRoleKey = ''
  if (!token || !supabaseUrl || !serviceRoleKey) return Promise.resolve({ ok: false, error: 'Phiên đăng nhập không hợp lệ.' })

  const request = (path: string): Promise<{ status: number; data: any }> => new Promise((resolve, reject) => {
    const urlObj = new URL(supabaseUrl)
    const req = https.request({
      hostname: urlObj.hostname,
      path,
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, apikey: serviceRoleKey, Accept: 'application/json' }
    }, (res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => { body += chunk.toString() })
      res.on('end', () => {
        try { resolve({ status: res.statusCode || 500, data: body ? JSON.parse(body) : null }) }
        catch { resolve({ status: res.statusCode || 500, data: null }) }
      })
    })
    req.on('error', reject)
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Yêu cầu xác thực quá thời gian chờ.')) })
    req.end()
  })

  return request('/auth/v1/user').then(async (authResult) => {
    const userId = authResult.status === 200 ? authResult.data?.id : ''
    if (!userId) return { ok: false, error: 'Phiên đăng nhập đã hết hạn.' }
    const profileResult = await request(`/rest/v1/users?id=eq.${encodeURIComponent(userId)}&select=role,status`)
    const profile = Array.isArray(profileResult.data) ? profileResult.data[0] : null
    if (profileResult.status !== 200 || profile?.role !== 'admin' || profile?.status !== 'active') {
      return { ok: false, error: 'Bạn không có quyền quản trị.' }
    }
    return { ok: true }
  }).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : 'Không thể xác thực phiên.' }))
}

function setupSupabaseAdminHandlers(): void {
  ipcMain.removeHandler('supabase:admin:createUser')
  ipcMain.removeHandler('supabase:admin:resetPassword')
  ipcMain.removeHandler('supabase:admin:deleteUser')
  ipcMain.removeHandler('supabase:admin:updateUser')

  const supabaseUrl = process.env.SUPABASE_URL || ''
  const serviceRoleKey = ''

  function supabaseAdminRequest(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    return new Promise((resolve) => {
      if (!supabaseUrl || !serviceRoleKey) {
        resolve({ ok: false, error: 'Chua cau hinh SUPABASE_URL hoac SUPABASE_SERVICE_ROLE_KEY trong .env' })
        return
      }
      const urlObj = new URL(supabaseUrl)
      const bodyStr = body ? JSON.stringify(body) : undefined
      const options: import('https').RequestOptions = {
        hostname: urlObj.hostname,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${serviceRoleKey}`,
          'apikey': serviceRoleKey,
          ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {})
        }
      }
      const req = https.request(options, (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => { data += chunk.toString() })
        res.on('end', () => {
          try {
            const parsed = data ? JSON.parse(data) : {}
            const ok = (res.statusCode || 500) < 300
            resolve(ok ? { ok: true, data: parsed } : { ok: false, error: parsed?.message || `HTTP ${res.statusCode}` })
          } catch {
            resolve({ ok: false, error: 'Phan hoi khong hop le tu Supabase.' })
          }
        })
      })
      req.on('error', (err: Error) => { resolve({ ok: false, error: err.message }) })
      req.setTimeout(15000, () => { req.destroy(); resolve({ ok: false, error: 'Yeu cau qua thoi gian cho.' }) })
      if (bodyStr) req.write(bodyStr)
      req.end()
    })
  }

  ipcMain.handle('supabase:admin:createUser', async (_event, data: {
    email: string; password: string; full_name: string; username?: string
  }, accessToken: string) => {
    if (typeof data.password !== 'string' || data.password.length < 12) return { ok: false, error: 'Mật khẩu quản trị phải có ít nhất 12 ký tự.' }
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return auth
    return supabaseAdminRequest('POST', '/auth/v1/admin/users', {
      email: data.email,
      password: data.password,
      email_confirm: true,
      user_metadata: { full_name: data.full_name, username: data.username || data.email.split('@')[0] }
    })
  })

  ipcMain.handle('supabase:admin:resetPassword', async (_event, userId: string, newPassword: string, accessToken: string) => {
    if (typeof newPassword !== 'string' || newPassword.length < 12) return { ok: false, error: 'Mật khẩu quản trị phải có ít nhất 12 ký tự.' }
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return auth
    return supabaseAdminRequest('PUT', `/auth/v1/admin/users/${userId}`, { password: newPassword })
  })

  ipcMain.handle('supabase:admin:deleteUser', async (_event, userId: string, accessToken: string) => {
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return auth
    return supabaseAdminRequest('DELETE', `/auth/v1/admin/users/${userId}`)
  })

  ipcMain.handle('supabase:admin:updateUser', async (_event, userId: string, updates: Record<string, unknown>, accessToken: string) => {
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return auth
    return supabaseAdminRequest('PUT', `/auth/v1/admin/users/${userId}`, updates)
  })
}


function setupBankLookupHandlers(): void {
  ipcMain.removeHandler('bank:lookup')

  ipcMain.handle('bank:lookup', (_event, bin: string, accountNumber: string) => {
    return new Promise((resolve) => {
      const body = JSON.stringify({ bin, accountNumber })
      const options = {
        hostname: 'api.vietqr.io',
        path: '/v2/lookup',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'x-client-id': process.env.VIETQR_CLIENT_ID || '',
          'x-api-key': process.env.VIETQR_API_KEY || ''
        }
      }
      const req = https.request(options, (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => {
          data += chunk.toString()
        })
        res.on('end', () => {
          try {
            resolve({ ok: true, data: JSON.parse(data) })
          } catch {
            resolve({ ok: false, error: 'Phan hoi khong hop le tu ngan hang.' })
          }
        })
      })
      req.on('error', (err: Error) => {
        resolve({ ok: false, error: err.message })
      })
      req.setTimeout(10000, () => {
        req.destroy()
        resolve({ ok: false, error: 'Yeu cau qua thoi gian cho.' })
      })
      req.write(body)
      req.end()
    })
  })
}

function setupSepayHandlers(): void {
  const supabaseUrl = process.env.SUPABASE_URL || ''
  const serviceRoleKey = ''

  const requestSecret = (method: string, path: string, body?: unknown): Promise<{ ok: boolean; data?: unknown; error?: string }> =>
    new Promise((resolve) => {
      if (!supabaseUrl || !serviceRoleKey) {
        resolve({ ok: false, error: 'Chưa cấu hình Supabase service role.' })
        return
      }
      const urlObj = new URL(supabaseUrl)
      const bodyStr = body === undefined ? undefined : JSON.stringify(body)
      const req = https.request({
        hostname: urlObj.hostname,
        path,
        method,
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          apikey: serviceRoleKey,
          'Content-Type': 'application/json',
          Prefer: 'return=representation,resolution=merge-duplicates',
          ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {})
        }
      }, (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => { data += chunk.toString() })
        res.on('end', () => {
          try {
            const parsed = data ? JSON.parse(data) : null
            const ok = (res.statusCode || 500) < 300
            resolve(ok ? { ok: true, data: parsed } : { ok: false, error: parsed?.message || `HTTP ${res.statusCode}` })
          } catch {
            resolve({ ok: false, error: 'Phản hồi không hợp lệ từ Supabase.' })
          }
        })
      })
      req.on('error', (err: Error) => resolve({ ok: false, error: err.message }))
      req.setTimeout(10000, () => { req.destroy(); resolve({ ok: false, error: 'Yêu cầu quá thời gian chờ.' }) })
      if (bodyStr) req.write(bodyStr)
      req.end()
    })

  const readSepayToken = async (): Promise<string> => {
    const result = await requestSecret('GET', '/rest/v1/app_secrets?id=eq.default&select=sepay_api_token')
    if (!result.ok) throw new Error(result.error || 'Không đọc được cấu hình SePay.')
    const row = Array.isArray(result.data) ? result.data[0] : null
    return typeof row?.sepay_api_token === 'string' ? row.sepay_api_token.trim() : ''
  }

  ipcMain.removeHandler('sepay:getTokenStatus')
  ipcMain.removeHandler('sepay:setToken')
  ipcMain.removeHandler('sepay:fetchTransactions')

  ipcMain.handle('sepay:getTokenStatus', async (_event, accessToken: string) => {
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return { ...auth, configured: false }
    try {
      const token = await readSepayToken()
      return { ok: true, configured: Boolean(token), maskedToken: token ? `••••••••${token.slice(-4)}` : '' }
    } catch (error) {
      return { ok: false, configured: false, error: error instanceof Error ? error.message : 'Không đọc được cấu hình SePay.' }
    }
  })

  ipcMain.handle('sepay:setToken', async (_event, rawToken: string, accessToken: string) => {
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return auth
    const token = typeof rawToken === 'string' ? rawToken.trim() : ''
    if (token && token.length < 12) return { ok: false, error: 'API Token SePay không hợp lệ.' }
    const result = await requestSecret('POST', '/rest/v1/app_secrets', { id: 'default', sepay_api_token: token || null })
    return result.ok ? { ok: true } : { ok: false, error: result.error }
  })

  ipcMain.handle('sepay:fetchTransactions', async (_event, accessToken: string) => {
    const auth = await verifyAdminAccessToken(accessToken)
    if (!auth.ok) return auth
    let token = ''
    try {
      token = await readSepayToken()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Không đọc được cấu hình SePay.' }
    }
    if (!token) return { ok: false, error: 'Vui lòng thiết lập API Token SePay trong Cài đặt.' }
    return new Promise((resolve) => {
      const options = {
        hostname: 'my.sepay.vn',
        path: '/userapi/transactions/list',
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'AN-KHANG-HOME/1.0'
        }
      }
      const req = https.request(options, (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => {
          data += chunk.toString()
        })
        res.on('end', () => {
          const statusCode = res.statusCode || 0
          try {
            const parsed = JSON.parse(data)
            if (statusCode >= 400) {
              const detail = parsed?.error || parsed?.message || `HTTP ${statusCode}`
              resolve({ ok: false, error: `SePay từ chối yêu cầu (${statusCode}): ${detail}` })
              return
            }
            resolve({ ok: true, data: parsed })
          } catch {
            const detail = data.trim().replace(/\s+/g, ' ').slice(0, 180)
            resolve({ ok: false, error: `SePay trả phản hồi không phải JSON (HTTP ${statusCode})${detail ? `: ${detail}` : '.'}` })
          }
        })
      })
      req.on('error', (err: Error) => {
        resolve({ ok: false, error: err.message })
      })
      req.setTimeout(10000, () => {
        req.destroy()
        resolve({ ok: false, error: 'Yêu cầu quá thời gian chờ.' })
      })
      req.end()
    })
  })
}

*/

/* function setupAuthHandlers(): void {
  ipcMain.handle('auth:ensureAdmin', async () => {
    const db = ensureBaseStructure(readDBFile())
    let changed = false
    for (const user of db.users || []) {
      if (
        user.role === 'admin' &&
        user.username.trim().toLowerCase() === 'admin' &&
        user.full_name.trim().toLowerCase() !== 'admin'
      ) {
        user.full_name = 'Admin'
        changed = true
      }
    }

    const hasAdmin = (db.users || []).some((user) => user.role === 'admin' && user.status === 'active')
    if (!hasAdmin) {
      const hash = await bcrypt.hash('admin123', 10)
      db.users?.push({
        id: `user-${Date.now()}`,
        username: 'admin',
        full_name: 'Admin',
        password_hash: hash,
        role: 'admin',
        status: 'active',
        created_at: new Date().toISOString()
      })
      changed = true
    }

    if (changed) {
      writeDBFile(db)
    }
  })

  ipcMain.handle('auth:login', async (_event, username: string, password: string) => {
    const db = ensureBaseStructure(readDBFile())
    const normalizedUsername = username.trim().toLowerCase()
    const user = (db.users || []).find(
      (entry) => entry.username.trim().toLowerCase() === normalizedUsername && entry.status === 'active'
    )

    if (!user) {
      return { ok: false, error: 'Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.' }
    }

    const isValid = await bcrypt.compare(password, user.password_hash)
    if (!isValid) {
      return { ok: false, error: 'Mật khẩu không đúng.' }
    }

    user.last_login_at = new Date().toISOString()
    writeDBFile(db)
    currentSession = { id: user.id, username: user.username, role: user.role }
    const { password_hash: _passwordHash, ...safeUser } = user
    return { ok: true, user: safeUser }
  })

  ipcMain.handle('auth:logout', () => {
    currentSession = null
    return { ok: true }
  })

  ipcMain.handle('auth:session', () => currentSession)

  ipcMain.handle('auth:updateUser', async (_event, userId: string, updates: { full_name?: string; avatar_url?: string }) => {
    try {
      const db = ensureBaseStructure(readDBFile())
      const user = (db.users || []).find((u) => u.id === userId)
      if (!user) {
        return { ok: false, error: 'Không tìm thấy tài khoản.' }
      }
      if (updates.full_name !== undefined) user.full_name = updates.full_name
      if (updates.avatar_url !== undefined) (user as any).avatar_url = updates.avatar_url
      writeDBFile(db)
      const { password_hash: _ph, ...safeUser } = user as any
      return { ok: true, user: safeUser }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Cập nhật thất bại.' }
    }
  })
} */

const VIETNAMESE_DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín']

function readVietnameseThreeDigits(value: number, forceHundreds: boolean): string {
  const hundreds = Math.floor(value / 100)
  const tens = Math.floor((value % 100) / 10)
  const units = value % 10
  const words: string[] = []

  if (hundreds > 0) {
    words.push(VIETNAMESE_DIGITS[hundreds], 'trăm')
  } else if (forceHundreds && value > 0) {
    words.push('không', 'trăm')
  }

  if (tens > 1) {
    words.push(VIETNAMESE_DIGITS[tens], 'mươi')
    if (units === 1) words.push('mốt')
    else if (units === 4) words.push('tư')
    else if (units === 5) words.push('lăm')
    else if (units > 0) words.push(VIETNAMESE_DIGITS[units])
  } else if (tens === 1) {
    words.push('mười')
    if (units === 5) words.push('lăm')
    else if (units > 0) words.push(VIETNAMESE_DIGITS[units])
  } else if (units > 0) {
    if (hundreds > 0 || forceHundreds) words.push('lẻ')
    words.push(VIETNAMESE_DIGITS[units])
  }

  return words.join(' ')
}

function amountToVietnameseWords(amount: number): string {
  if (amount === 0) return 'không'

  const scaleNames = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ', 'triệu tỷ']
  const groups: number[] = []
  let remaining = amount

  while (remaining > 0) {
    groups.push(remaining % 1000)
    remaining = Math.floor(remaining / 1000)
  }

  const words: string[] = []
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]
    if (group === 0) continue

    words.push(readVietnameseThreeDigits(group, words.length > 0 && group < 100))
    if (scaleNames[index]) words.push(scaleNames[index])
  }

  return words.join(' ').trim()
}

function setupTtsHandlers(): void {
  ipcMain.removeHandler('tts:synthesizePayment')
  const pendingAudio = new Map<number, Promise<Buffer>>()

  ipcMain.handle('tts:synthesizePayment', async (_event, rawAmount: unknown) => {
    const amount = Math.round(Number(rawAmount))
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 999_999_999_999) {
      return { ok: false, error: 'Số tiền thông báo không hợp lệ.' }
    }

    const createAudio = async (): Promise<Buffer> => {
      const cacheDir = join(app.getPath('temp'), 'an-khang-home-tts')
      const audioPath = join(cacheDir, 'namminh-' + amount + '.mp3')
      mkdirSync(cacheDir, { recursive: true })

      if (existsSync(audioPath)) {
        const cachedAudio = readFileSync(audioPath)
        if (cachedAudio.length > 100) return cachedAudio
      }

      const { EdgeTTS } = await import('node-edge-tts')
      const tts = new EdgeTTS({
        voice: 'vi-VN-NamMinhNeural',
        lang: 'vi-VN',
        outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
        rate: '+4%',
        timeout: 12_000
      })
      const text = 'Đã nhận được ' + amountToVietnameseWords(amount) + ' đồng.'
      await tts.ttsPromise(text, audioPath)

      const audio = readFileSync(audioPath)
      if (audio.length <= 100) throw new Error('Microsoft Edge không trả về âm thanh.')
      return audio
    }

    let task = pendingAudio.get(amount)
    if (!task) {
      task = createAudio()
      pendingAudio.set(amount, task)
    }

    try {
      const audio = await task
      return { ok: true, audioBase64: audio.toString('base64') }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Không tạo được giọng đọc.'
      writeDebugLog('tts:synthesizePayment:error', message)
      return { ok: false, error: message }
    } finally {
      if (pendingAudio.get(amount) === task) pendingAudio.delete(amount)
    }
  })
}

function setupPerformanceHandlers(): void {
  ipcMain.removeHandler('perf:getMetrics')
  ipcMain.removeAllListeners('perf:startup-mark')
  ipcMain.on('perf:startup-mark', (_event, name: unknown) => {
    const markerPath = process.env.KMAP_STARTUP_MARKER
    if (!markerPath || typeof name !== 'string' || !/^[a-z-]+$/.test(name)) return
    try {
      mkdirSync(join(markerPath, '..'), { recursive: true })
      appendFileSync(markerPath, JSON.stringify({ name, at: Date.now() }) + '\n', 'utf-8')
    } catch {
      // Benchmark instrumentation must never affect app startup.
    }
  })
  if (benchmarkMode && process.env.KMAP_STARTUP_MARKER) {
    appendFileSync(process.env.KMAP_STARTUP_MARKER,
      JSON.stringify({ name: 'profile-isolated', at: Date.now() }) + '\n', 'utf-8')
  }
  ipcMain.handle('perf:getMetrics', async (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender)
    const processes = app.getAppMetrics()
    const senderPid = senderWindow?.webContents.getOSProcessId()
    const senderMetric = senderPid
      ? processes.find((metric) => metric.pid === senderPid)
      : undefined

    return {
      capturedAt: new Date().toISOString(),
      sender: senderWindow
        ? {
            processId: senderWindow.webContents.getOSProcessId(),
            memory: senderMetric?.memory
          }
        : undefined,
      processes: processes.map((metric) => ({
        type: metric.type,
        pid: metric.pid,
        cpu: metric.cpu,
        memory: metric.memory
      }))
    }
  })
}

function setupWindowThemeHandlers(): void {
  ipcMain.removeHandler('window:setInvestmentTitleBar')
  ipcMain.handle('window:setInvestmentTitleBar', (event, active: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || process.platform !== 'win32' || process.env.KMAP_SAFE_WINDOW === '1') return
    window.setTitleBarOverlay({
      color: active === true ? '#084632' : '#ffffff',
      symbolColor: active === true ? '#ffffff' : '#334155',
      height: 40
    })
  })
}

// Avoid renderer/GPU crashes on production machines with unstable graphics drivers.
// Keep the stable software path by default. Set KMAP_ENABLE_GPU=1 for an
// isolated benchmark on a target machine; this makes the performance tradeoff
// explicit and reversible without changing stored data or user profiles.
if (process.env.KMAP_ENABLE_GPU !== '1') app.disableHardwareAcceleration()
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
writeStartupMark('main-runtime-configured')

// Prevent duplicate windows, background polling, and simultaneous writes to
// the same local profile when the launcher is opened more than once.
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const mainWindow = BrowserWindow.getAllWindows()[0]
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

function createWindow(): void {
  const useSafeWindow = process.env.KMAP_SAFE_WINDOW === '1'
  const useCustomTitleBar = !useSafeWindow && process.platform === 'win32'
  let rendererCrashDialogOpen = false
  let rendererConsoleErrorsLogged = 0
  const mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    show: contractTestMode,
    autoHideMenuBar: true,
    title: contractTestMode ? 'AN KHANG HOME · ELECTRON TEST · Phòng 999' : 'AN KHANG HOME',
    backgroundColor: '#ffffff',
    icon: useSafeWindow ? undefined : icon,
    ...(useCustomTitleBar
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: '#ffffff',
            symbolColor: '#334155',
            height: 40
          }
        }
      : {}),
    webPreferences: {
      additionalArguments: benchmarkMode ? ['--kmap-benchmark'] : [],
      preload: useSafeWindow ? undefined : join(__dirname, '../preload/index.js'),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true
    }
  })

  if (contractTestMode) mainWindow.on('page-title-updated', event => {
    event.preventDefault()
  })

  // The toolkit suppresses Ctrl+R in packaged builds. Handle recovery in the
  // main process so a waiting renderer request cannot trap the user.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.code !== 'KeyR' || !(input.control || input.meta) || input.alt) return
    event.preventDefault()
    mainWindow.webContents.reload()
  })

  mainWindow.on('ready-to-show', () => {
    writeStartupMark('window-ready-to-show')
    writeDebugLog('window:ready-to-show')
    mainWindow.show()
  })

  mainWindow.on('closed', () => {
    writeDebugLog('window:closed')
  })

  mainWindow.on('unresponsive', () => {
    writeCrashLog('window:unresponsive', { version: app.getVersion() })
    void reportTelegramError('window-unresponsive')
  })

  mainWindow.webContents.on('did-start-loading', () => {
    writeDebugLog('webContents:did-start-loading')
  })

  mainWindow.webContents.on('did-finish-load', () => {
    writeStartupMark('renderer-document-loaded')
    writeDebugLog('webContents:did-finish-load', mainWindow.webContents.getURL())
  })

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      writeDebugLog('webContents:did-fail-load', { errorCode, errorDescription, validatedURL })
      if (isMainFrame && errorCode !== -3) {
        writeCrashLog('webContents:did-fail-load', {
          version: app.getVersion(),
          errorCode,
          errorDescription,
          validatedURL
        })
        void reportTelegramError('did-fail-load', { errorCode, errorDescription, validatedURL })
      }
    }
  )

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    writeCrashLog('webContents:render-process-gone', {
      version: app.getVersion(),
      url: mainWindow.webContents.getURL(),
      ...details
    })
    void reportTelegramError('renderer-crash', {
      reason: details.reason,
      exitCode: details.exitCode,
      url: mainWindow.webContents.getURL()
    })
    if (details.reason === 'clean-exit' || rendererCrashDialogOpen || mainWindow.isDestroyed()) return
    rendererCrashDialogOpen = true
    const logDir = join(app.getPath('temp'), 'k-map-house-logs')
    // A native dialog remains usable even when the renderer process has died.
    void dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'DBY HOME - Lỗi hiển thị',
      message: 'Tiến trình hiển thị đã dừng.',
      detail: `Phiên bản: ${app.getVersion()}\nNguyên nhân: ${details.reason}\nMã lỗi: ${details.exitCode}\nLog: ${join(logDir, 'main-crash.log')}`,
      buttons: ['Mở thư mục log', 'Tải lại màn hình'],
      defaultId: 0,
      cancelId: 0
    }).then(async ({ response }) => {
      if (response === 0) await shell.openPath(logDir)
      if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.reload()
      }
    }).catch((error) => writeCrashLog('renderer:recovery-error', error))
      .finally(() => { rendererCrashDialogOpen = false })
  })

  mainWindow.webContents.on('console-message', (details) => {
    if (details.level !== 'error' || rendererConsoleErrorsLogged >= 20) return
    if (/jwt expired|token is expired|session.*expired/i.test(details.message)) {
      writeDebugLog('renderer:auth-session-expired', details.message)
      return
    }
    rendererConsoleErrorsLogged += 1
    writeCrashLog('renderer:console-error', {
      version: app.getVersion(),
      message: details.message,
      sourceId: details.sourceId,
      lineNumber: details.lineNumber
    })
    void reportTelegramError('renderer-console-error', {
      message: details.message,
      sourceId: details.sourceId,
      lineNumber: details.lineNumber
    })
  })

  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    writeCrashLog('webContents:preload-error', {
      version: app.getVersion(),
      preloadPath,
      error: error.message,
      stack: error.stack
    })
    void reportTelegramError('preload-error', { preloadPath, message: error.message, stack: error.stack })
  })

  const safeRendererUrl = 'data:text/html;charset=utf-8,<html><body><h1>AN KHANG HOME Safe Window</h1></body></html>'
  const rendererFile = join(__dirname, '../renderer/index.html')
  const devRendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
  registerTrustedRenderer(mainWindow, useSafeWindow ? safeRendererUrl : devRendererUrl || pathToFileURL(rendererFile).href)

  mainWindow.webContents.setWindowOpenHandler((details) => {
    try {
      const url = new URL(details.url)
      if (url.protocol !== 'https:') return { action: 'deny' }
      void shell.openExternal(url.toString())
    } catch {
      return { action: 'deny' }
    }
    return { action: 'deny' }
  })

  if (useSafeWindow) {
    mainWindow.loadURL(safeRendererUrl)
  } else if (devRendererUrl) {
    mainWindow.loadURL(devRendererUrl)
  } else {
    mainWindow.loadFile(rendererFile)
  }
}

if (hasSingleInstanceLock) app.whenReady().then(() => {
  writeStartupMark('app-ready')
  // Keep the runtime app name aligned with electron-builder so Windows uses
  // the packaged DBY HOME identity for the taskbar entry and shortcuts.
  app.setName(contractTestMode ? 'ankhang-contract-test' : 'DBY HOME')
  writeCrashLog('app:startup', {
    version: app.getVersion(), appPath: app.getAppPath(), executable: process.execPath,
    electron: process.versions.electron, hardwareAcceleration: app.isHardwareAccelerationEnabled()
  })
  electronApp.setAppUserModelId(contractTestMode ? 'com.kmaphouse.contracttest' : 'com.kmaphouse.app')
  writeDebugLog('app:ready', { version: app.getVersion(), userData: app.getPath('userData') })
  ensureDBLocation()

  // Electron grants every web permission (camera, microphone, location,
  // notifications…) unless the app says otherwise. The UI only copies text to
  // the clipboard and may go full screen; refuse everything else.
  const allowedPermissions = new Set(['clipboard-sanitized-write', 'fullscreen'])
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(allowedPermissions.has(permission))
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  if (is.dev) {
    ipcMain.on('ping', () => console.log('pong'))
  }

  writeStartupMark('core-ipc-ready')

  setupDBHandlers()
  setupInvestmentHandlers()
  setupMarketDataHandlers()
  setupZaloHandlers()
  setupInvoiceHandlers()
  setupContractHandlers()
  setupTtsHandlers()
  setupPerformanceHandlers()
  setupWindowThemeHandlers()
  registerDevGmailHandlers()
  registerTenantIdentityHandlers()
  registerContractTestLauncher()
  registerDevDevice()
  registerTrustedDevice()
  writeStartupMark('all-ipc-ready')
  createWindow()
  writeStartupMark('window-created')

  // Explicit local TEST diagnostic: consent is completed by the user in the
  // browser; tokens remain encrypted in this Electron TEST profile.
  if ((contractTestMode && process.env.KMAP_TEST_GMAIL_CONNECT === '1') || process.env.KMAP_GMAIL_CONNECT === '1') {
    void startDevGmailOAuth({ openBrowser: false }).then(result => {
      writeFileSync(join(app.getPath('userData'), 'gmail-connect-result.json'), JSON.stringify(result))
    })
  }

  // Optional network/update services load after the first window is created;
  // their IPC handlers are ready before the user can reach those settings.
  if (!contractTestMode) void import('./update-handlers').then(({ registerUpdateHandlers }) => registerUpdateHandlers())
  else {
    ipcMain.handle('update:getResult', () => null)
    ipcMain.handle('update:getCurrentVersion', () => app.getVersion())
    ipcMain.handle('update:getHistory', () => [])
    ipcMain.handle('update:check', () => ({ ok: false, error: 'Môi trường TEST không kiểm tra cập nhật.' }))
    ipcMain.handle('update:installLatest', () => ({ ok: false, error: 'Môi trường TEST không cài cập nhật.' }))
  }
  if (!contractTestMode) void import('./telegram-ultraviewer').then(({ startTelegramUltraViewerBot }) => {
    const stopTelegramUltraViewerBot = startTelegramUltraViewerBot()
    app.once('before-quit', stopTelegramUltraViewerBot)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('child-process-gone', (_event, details) => {
  writeCrashLog('app:child-process-gone', { version: app.getVersion(), ...details })
  void reportTelegramError('child-process-gone', details as unknown as Record<string, unknown>)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
