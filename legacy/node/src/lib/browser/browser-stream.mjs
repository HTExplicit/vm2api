const ACTIVE_INTERVAL = 200
const IDLE_INTERVAL = 1000
const MAX_DIMENSION = 1280

async function resizeJpeg(image, { width, height, maxDimension }) {
  const ratio = Math.min(1, maxDimension / Math.max(width, height))
  if (ratio === 1) return { image, width, height }
  const { default: sharp } = await import('sharp')
  const { data, info } = await sharp(image)
    .resize({
      width: Math.round(width * ratio),
      height: Math.round(height * ratio),
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 60 })
    .toBuffer({ resolveWithObject: true })
  return { image: data, width: info.width, height: info.height }
}

async function imageDimensions(image) {
  const { default: sharp } = await import('sharp')
  const { width, height } = await sharp(image).metadata()
  return { width, height }
}

async function pressKey(keyboard, value) {
  let key = String(value)
  const modifiers = []
  let prefix
  while ((prefix = /^(Control|Meta|Alt|Shift)\+/.exec(key))) {
    modifiers.push(prefix[1])
    key = key.slice(prefix[0].length)
  }
  const held = []
  try {
    for (const modifier of modifiers) {
      await keyboard.down(modifier)
      held.push(modifier)
    }
    await keyboard.press(key)
  } finally {
    for (const modifier of held.reverse()) await keyboard.up(modifier)
  }
}

function message(error) {
  return String(error?.message || '浏览器操作失败')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[key]')
    .slice(0, 300)
}

// A disconnected viewer cannot prevent other viewers or the resource owner from closing.
export function closeBrowserClient(ws) {
  try {
    ws.close()
  } catch {}
}

export function broadcastBrowserStatus(clients, message, detach) {
  let wire
  for (const ws of clients) {
    if (ws.readyState !== 1) continue
    wire ??= JSON.stringify(message)
    try {
      ws.send(wire)
    } catch {
      detach(ws)
      closeBrowserClient(ws)
    }
  }
}

function ready(ws) {
  return ws.readyState === 1 && !ws.bufferedAmount
}

/** One capture loop per browser. Slow clients skip frames rather than queue them. */
export class BrowserStream {
  constructor({
    page,
    assertCurrent = () => {},
    onInput = () => {},
    onClose = () => {},
    onContinue = () => {},
    onReturnToAuthorization = () => {},
    canReturnToAuthorization = () => false,
    isInputLocked = () => false,
    isAuthorizationCompleting = () => false,
    now = Date.now,
    resize = resizeJpeg,
    measure = imageDimensions,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    Object.assign(this, {
      page,
      assertCurrent,
      onInput,
      onClose,
      onContinue,
      onReturnToAuthorization,
      canReturnToAuthorization,
      isInputLocked,
      isAuthorizationCompleting,
      now,
      resize,
      measure,
      setTimer,
      clearTimer,
    })
    this.clients = new Map()
    this.closed = false
    this.capturing = false
    this.lastCaptureAt = -Infinity
    this.frameRequested = false
    this.pendingInputs = 0
    this.sequence = 0
    this.inputTail = Promise.resolve()
    this.viewportDirty = true
    this.navigationLoading = false
    this.navigation = () => {
      this.viewportDirty = true
      this.requestFrame()
    }
    this.frameNavigated = (frame) => {
      if (frame !== this.page.mainFrame()) return
      this.sendNavigation()
    }
    page.on?.('domcontentloaded', this.navigation)
    page.on?.('framenavigated', this.frameNavigated)
  }

  navigationState(error) {
    const inputLocked = this.isInputLocked()
    return {
      type: 'navigation',
      url: this.page.url(),
      loading: this.navigationLoading,
      canReturnToAuthorization: !inputLocked && this.canReturnToAuthorization(),
      inputLocked,
      ...(error ? { error: message(error) } : {}),
    }
  }

  sendNavigation(error) {
    if (this.closed) return
    broadcastBrowserStatus(this.clients.keys(), this.navigationState(error), (ws) => this.detach(ws))
  }

  attach(ws) {
    if (this.closed) return closeBrowserClient(ws)
    if (this.clients.has(ws)) return
    const client = {
      ws,
      mode: 'smooth',
      pressedButtons: new Set(),
      message: (raw) => this.receive(ws, raw),
      detach: () => this.detach(ws),
    }
    this.clients.set(ws, client)
    ws.on('message', client.message)
    ws.on('close', client.detach)
    ws.on('error', client.detach)
    if (ws.readyState === 1) broadcastBrowserStatus([ws], this.navigationState(), client.detach)
    this.schedule(0)
  }

  detach(ws) {
    const client = this.clients.get(ws)
    if (!client) return
    ws.off('message', client.message)
    ws.off('close', client.detach)
    ws.off('error', client.detach)
    this.clients.delete(ws)
    if (!this.clients.size) this.clearSchedule()
    // A pending mouse-down may still add a button after disconnection.
    if (this.closed || (!this.pendingInputs && !client.pressedButtons.size)) return
    this.enqueue(async () => {
      if (this.closed) return
      for (const button of client.pressedButtons) {
        await this.page.mouse.up({ button })
        this.requestFrame()
      }
    })
  }

  requestFrame() {
    if (this.closed) return
    this.frameRequested = true
    this.schedule()
  }

  clearSchedule() {
    if (this.timer != null) this.clearTimer(this.timer)
    this.timer = null
    this.timerAt = null
  }

  schedule(delay) {
    if (this.closed || !this.clients.size || this.capturing || this.pendingInputs) return
    // Allow a full quiet second after a slow capture, unless an input requested a frame.
    const now = this.now()
    delay ??= this.frameRequested ? Math.max(0, this.lastCaptureAt + ACTIVE_INTERVAL - now) : IDLE_INTERVAL
    const at = now + delay
    if (this.timer != null && this.timerAt <= at) return
    this.clearSchedule()
    this.timerAt = at
    this.timer = this.setTimer(() => {
      this.timer = null
      this.timerAt = null
      void this.capture()
    }, delay)
    this.timer?.unref?.()
  }

  async #current() {
    try {
      await this.assertCurrent()
      return !this.closed
    } catch (error) {
      this.close()
      await this.onClose(error)
      return false
    }
  }

  async capture() {
    if (this.closed || this.capturing || this.pendingInputs || !this.clients.size) return
    this.clearSchedule()
    this.capturing = true
    this.frameRequested = false
    this.lastCaptureAt = this.now()
    try {
      if (!(await this.#current())) return
      const viewers = []
      for (const client of this.clients.values()) if (ready(client.ws)) viewers.push(client)
      if (!viewers.length) return
      if (this.viewportDirty) {
        // Clear first so navigation during evaluate() requests another measurement.
        this.viewportDirty = false
        this.viewport = await this.page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      }
      const { width, height } = this.viewport
      if (this.closed) return
      const image = Buffer.from(await this.page.screenshot({ type: 'jpeg', quality: 70 }))
      if (this.closed) return
      const pixels = await this.measure(image)
      if (this.closed) return
      const native = { image, ...pixels }
      const smooth = viewers.some((client) => client.mode === 'smooth')
        ? await this.resize(image, { ...pixels, maxDimension: MAX_DIMENSION })
        : null
      const seq = ++this.sequence
      const headers = {}
      for (const client of viewers) {
        const { ws, mode: quality } = client
        if (this.clients.get(ws) !== client || !ready(ws)) continue
        const frame = quality === 'native' ? native : smooth
        if (!frame) continue
        headers[quality] ??= JSON.stringify({
          type: 'frame',
          seq,
          mime: 'image/jpeg',
          width,
          height,
          imageWidth: frame.width,
          imageHeight: frame.height,
          quality,
        })
        try {
          ws.send(headers[quality])
          ws.send(frame.image, { binary: true })
        } catch {
          this.detach(ws)
          closeBrowserClient(ws)
        }
      }
    } catch {
      // Navigation can interrupt measurement or capture. Retry on the current page.
      this.viewportDirty = true
    } finally {
      this.capturing = false
      this.schedule()
    }
  }

  receive(ws, raw) {
    let input
    try {
      input = JSON.parse(String(raw))
    } catch {
      return
    }
    const client = this.clients.get(ws)
    if (!client || this.closed || !input || typeof input.type !== 'string') return
    if (input.type === 'close') {
      // Closing the browser interrupts a pending goto; it must not wait behind it.
      void this.input(ws, input)
      return
    }
    if (input.type === 'quality') {
      if (input.mode === 'smooth' || input.mode === 'native') {
        client.mode = input.mode
        this.requestFrame()
      }
      return
    }
    if (input.type === 'move' && this.moveTask) {
      Object.assign(this.moveTask, { ws, input, client })
      return
    }
    const task = { ws, input, client }
    this.moveTask = input.type === 'move' ? task : null
    this.enqueue(() => {
      if (this.moveTask === task) this.moveTask = null
      if (this.clients.get(task.ws) === task.client) return this.input(task.ws, task.input)
    })
  }

  enqueue(action) {
    this.pendingInputs++
    this.clearSchedule()
    this.inputTail = this.inputTail
      .then(action)
      .catch(() => {})
      .finally(() => {
        this.pendingInputs--
        if (!this.pendingInputs) this.schedule()
      })
  }

  async input(ws, input) {
    const client = this.clients.get(ws)
    if (this.closed || !client || ws.readyState !== 1) return
    const navigationInput = input.type === 'navigate' || input.type === 'return_to_authorization'
    let navigationStarted = false
    let authorizationCompletingAtStart = false
    try {
      if (!(await this.#current()) || this.clients.get(ws) !== client) return
      if ((await this.onInput(input, ws)) === false) {
        if (navigationInput) this.sendNavigation()
        return
      }
      if (this.closed || this.clients.get(ws) !== client) return
      if (input.type === 'close') {
        await this.onClose()
        return
      }
      if (navigationInput) {
        if (this.isInputLocked()) {
          this.sendNavigation()
          return
        }
        let url
        if (input.type === 'navigate') {
          url = String(input.url || '').trim()
          let parsed
          try {
            parsed = new URL(url)
          } catch {
            throw new Error('请输入完整的 http:// 或 https:// 链接。')
          }
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error('仅支持 http:// 或 https:// 链接。')
          }
        } else if (!this.canReturnToAuthorization()) {
          throw new Error('当前授权会话已结束，无法返回原授权页面。')
        }
        authorizationCompletingAtStart = this.isAuthorizationCompleting()
        navigationStarted = true
        this.navigationLoading = true
        this.sendNavigation()
        if (input.type === 'navigate') {
          await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
        } else {
          await this.onReturnToAuthorization(input, ws)
        }
        this.navigationLoading = false
        this.sendNavigation()
      } else if (input.type === 'continue') await this.onContinue(input, ws)
      else if (input.type === 'click')
        await this.page.mouse.click(Number(input.x), Number(input.y), { button: input.button || 'left' })
      else if (input.type === 'mouse_down' || input.type === 'mouse_up') {
        await this.page.mouse.move(Number(input.x), Number(input.y))
        const button = input.button || 'left'
        if (input.type === 'mouse_down') {
          await this.page.mouse.down({ button })
          client.pressedButtons.add(button)
        } else {
          await this.page.mouse.up({ button })
          client.pressedButtons.delete(button)
        }
      } else if (input.type === 'move') await this.page.mouse.move(Number(input.x), Number(input.y))
      else if (input.type === 'scroll')
        await this.page.mouse.wheel({ deltaX: Number(input.deltaX) || 0, deltaY: Number(input.deltaY) || 0 })
      else if (input.type === 'key') {
        await pressKey(this.page.keyboard, input.key)
        this.viewportDirty = true
      } else if (input.type === 'text') await this.page.keyboard.sendCharacter(String(input.text))
      else return
      if (this.clients.get(ws) === client && ws.readyState === 1)
        ws.send(JSON.stringify({ type: 'input_ack', seq: input.seq ?? null }))
      if (input.type !== 'move') this.requestFrame()
    } catch (error) {
      if (navigationInput) {
        this.navigationLoading = false
        if (navigationStarted) {
          const completing = !authorizationCompletingAtStart && this.isAuthorizationCompleting()
          const reason =
            error?.name === 'TimeoutError' ? '页面打开超时，请检查链接后重试。' : '页面打开失败，请检查链接后重试。'
          error = completing ? null : new Error(reason)
        }
        this.sendNavigation(error)
        this.requestFrame()
      } else if (this.clients.get(ws) === client && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'status', status: 'error', message: message(error) }))
      }
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.clearSchedule()
    this.page.off?.('domcontentloaded', this.navigation)
    this.page.off?.('framenavigated', this.frameNavigated)
    for (const ws of this.clients.keys()) {
      this.detach(ws)
      closeBrowserClient(ws)
    }
  }
}
