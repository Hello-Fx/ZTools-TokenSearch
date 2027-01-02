import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { WINDOW_WIDTH } from '../../src/main/common/constants'
import { STANDARD_MAIN_WINDOW_HEADER_HEIGHT as headerHeight } from '../../src/shared/mainWindowLayout'

const projectRoot = path.resolve(__dirname, '../..')
const settingsUrl = 'http://127.0.0.1:15177'
const extraHeight = 40

/**
 * 在独立的新旧数据目录中启动源码宿主，缩放参数仅影响本次 Electron 进程。
 * @param dataRoot 当前测试的临时数据目录。
 * @param flags 传给 Electron 的显示参数。
 * @returns 启动后的测试实例。
 * @throws 创建隔离目录或启动 Electron 失败时抛出原错误。
 */
async function launchHost(dataRoot: string, flags: string[] = []): Promise<ElectronApplication> {
  const legacyRoot = path.join(dataRoot, 'legacy')
  await fs.mkdir(legacyRoot)
  return electron.launch({
    args: [...flags, projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_E2E: '1',
      ZTOOLS_DATA_ROOT: dataRoot,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacyRoot,
      ZTOOLS_SETTING_DEV_SERVER_URL: settingsUrl
    }
  })
}

test('Windows 非整数缩放下连续输入、清空和拖动后调整高度不漂移', async () => {
  test.skip(process.platform !== 'win32', '仅验证 Windows DPI 舍入')
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-search-dpi-'))
  let instance: ElectronApplication | undefined
  try {
    const app = await launchHost(dataRoot, ['--force-device-scale-factor=2.094'])
    instance = app
    const page = await app.firstWindow()
    const host = await app.browserWindow(page)
    const input = page.locator('.search-input')
    await expect(input).toBeVisible()
    const display = await app.evaluate(
      ({ screen }, win) => screen.getDisplayMatching(win.getBounds()),
      host
    )
    expect(display.scaleFactor).toBeCloseTo(2.094, 3)
    test.skip(display.workArea.width < WINDOW_WIDTH + 40, '当前屏幕缩放后没有足够空间观察横向漂移')

    // 在工作区顶部留出左右余量，避免贴边约束掩盖每次约 1 DIP 的移动。
    await page.evaluate(({ x, y }) => {
      window.ztools.setWindowSizeLock(true)
      window.ztools.setWindowPosition(x + 37, y)
      window.ztools.setWindowSizeLock(false)
    }, display.workArea)
    const start = await page.evaluate(() => window.ztools.getWindowPosition())
    expect(start.x).toBeGreaterThan(display.workArea.x + 30)
    const before = await host.evaluate((win) => win.getBounds())
    await input.pressSequentially('d'.repeat(38), { delay: 100 })
    await expect(input).toHaveValue('d'.repeat(38))
    await expect
      .poll(() => host.evaluate((win) => win.getBounds().height))
      .toBeGreaterThan(before.height)
    expect(await page.evaluate(() => window.ztools.getWindowPosition())).toEqual(start)
    await input.fill('')
    await expect.poll(() => host.evaluate((win) => win.getBounds())).toEqual(before)

    // 通过主窗口 IPC 模拟新的用户落点，重复展开和收起仍必须留在新位置。
    const moved = await page.evaluate(async ({ x, y }) => {
      window.ztools.setWindowSizeLock(true)
      window.ztools.setWindowPosition(x + 13, y + 23)
      window.ztools.setWindowSizeLock(false)
      return window.ztools.getWindowPosition()
    }, display.workArea)
    expect(moved.x).toBeLessThan(start.x)
    expect(moved.y).toBeGreaterThan(start.y)
    for (const height of [170, 170, 210, 120, 120]) {
      const position = await page.evaluate(async (h) => {
        window.ztools.resizeWindow(h)
        return window.ztools.getWindowPosition()
      }, height)
      expect(position).toEqual(moved)
      expect(
        Math.abs((await host.evaluate((win) => win.getBounds().height)) - height)
      ).toBeLessThanOrEqual(2)
    }
  } finally {
    await instance?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})

test('Windows 混合缩放下主窗和设置视图随拖动换屏限高并恢复', async () => {
  test.skip(process.platform !== 'win32', '仅验证 Windows 跨屏 DPI 切换')
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-multi-display-'))
  let instance: ElectronApplication | undefined

  try {
    const app = await launchHost(dataRoot)
    instance = app
    const page = await app.firstWindow()
    const host = await app.browserWindow(page)
    const hostId = await host.evaluate((win) => win.id)

    // 两屏都应容纳主窗宽度，且只有较高的工作区能完整展示目标正文。
    const displays = (await app.evaluate(({ screen }) => screen.getAllDisplays())).filter(
      (display) => display.workArea.width >= WINDOW_WIDTH
    )
    const pair = displays.flatMap((small) =>
      displays
        .filter(
          (large) =>
            large.scaleFactor !== small.scaleFactor &&
            large.workArea.height >= small.workArea.height + extraHeight + headerHeight
        )
        .map((large) => ({ small, large }))
    )[0]
    test.skip(!pair, '需要缩放比例不同且工作区高度差足够的两台显示器')
    const { small, large } = pair
    const requestedHeight = small.workArea.height + extraHeight

    // 等待嵌入视图的通用设置正文就绪，避免初始化高度覆盖测试请求。
    await page.locator('.search-input').fill('通用设置')
    await page.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
    await expect
      .poll(
        () =>
          host.evaluate((win, url) => {
            const view = win.contentView.children[0] as Electron.WebContentsView | undefined
            const contents = view?.webContents
            if (!contents?.getURL().startsWith(url) || contents.isLoading()) return ''
            return contents.executeJavaScript('document.body?.innerText || ""')
          }, settingsUrl),
        { timeout: 15_000 }
      )
      .toContain('紧凑顶部栏')

    /**
     * 通过主窗拖动 IPC 换屏，并让隔离进程中的鼠标始终指向另一屏。
     * @param target 主窗应移入的显示器。
     * @returns 主窗进入目标显示器后结束的 Promise。
     * @throws 主窗未在限时内进入目标显示器时断言失败。
     */
    async function dragTo(target: Electron.Display): Promise<void> {
      // 只覆盖测试进程内的坐标查询，不移动系统指针。
      const other = target.id === large.id ? small : large
      await app.evaluate(({ screen }, area) => {
        screen.getCursorScreenPoint = () => ({
          x: area.x + Math.floor(area.width / 2),
          y: area.y + Math.floor(area.height / 2)
        })
      }, other.workArea)

      // 从工作区顶部展开，避免窗口初始位置影响可用高度。
      const position = {
        x: target.workArea.x + Math.floor((target.workArea.width - WINDOW_WIDTH) / 2),
        y: target.workArea.y
      }
      await page.evaluate(({ x, y }) => {
        window.ztools.setWindowSizeLock(true)
        window.ztools.setWindowPosition(x, y)
        window.ztools.setWindowSizeLock(false)
      }, position)
      await expect
        .poll(() =>
          app.evaluate(({ BrowserWindow, screen }, id) => {
            const win = BrowserWindow.fromId(id)!
            return screen.getDisplayMatching(win.getBounds()).id
          }, hostId)
        )
        .toBe(target.id)
    }

    /**
     * 同时检查主窗内容高度、正文高度和视图底边，允许原生 DPI 换算误差。
     * @param expectedHeight 当前屏幕应显示的正文高度。
     * @returns 主窗与嵌入视图完成布局后结束的 Promise。
     * @throws 布局在限时内未达到预期时断言失败。
     */
    async function expectLayout(expectedHeight: number): Promise<void> {
      // 同一次采样读取两组原生边界，避免跨越 DPI 切换时的中间帧。
      await expect(async () => {
        const { height, child } = await host.evaluate((win) => ({
          height: win.getContentBounds().height,
          child: win.contentView.children[0].getBounds()
        }))
        expect(Math.abs(height - (headerHeight + expectedHeight))).toBeLessThanOrEqual(2)
        expect(Math.abs(child.height - expectedHeight)).toBeLessThanOrEqual(2)
        expect(Math.abs(child.y + child.height - height)).toBeLessThanOrEqual(2)
      }).toPass({ timeout: 5_000 })
    }

    // 只请求一次高度，确保回到大屏时由宿主恢复插件的原始意图。
    await dragTo(large)
    await host.evaluate((win, height) => {
      const view = win.contentView.children[0] as Electron.WebContentsView
      return view.webContents.executeJavaScript(`window.ztools.setExpendHeight(${height})`)
    }, requestedHeight)
    await expectLayout(requestedHeight)
    await dragTo(small)
    await expectLayout(small.workArea.height - headerHeight)
    await dragTo(large)
    await expectLayout(requestedHeight)
  } finally {
    // 条件跳过和断言失败也必须关闭实例并清除隔离目录。
    await instance?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})
