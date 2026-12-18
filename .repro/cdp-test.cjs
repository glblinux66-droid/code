/* CDP 驱动：无头 Edge 复现 MapConfigPanel 预览地图问题 */
const fs = require('fs')

const CDP_PORT = 9223
const OUT = 'E:/code/Cursor-code/new-web/.repro'

async function getTargetWs() {
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
      const list = await res.json()
      const page = list.find(t => t.type === 'page')
      if (page) return page.webSocketDebuggerUrl
    } catch {}
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error('no CDP target')
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let id = 0
    const pending = new Map()
    const handlers = []
    ws.onopen = () => resolve({
      send(method, params = {}, sessionId) {
        return new Promise((res, rej) => {
          const msgId = ++id
          pending.set(msgId, { res, rej })
          ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }))
        })
      },
      on(fn) { handlers.push(fn) },
      close() { ws.close() },
    })
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.res(msg.result)
      } else {
        handlers.forEach(fn => fn(msg))
      }
    }
    ws.onerror = e => reject(new Error('ws error'))
  })
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const wsUrl = await getTargetWs()
  const cdp = await connect(wsUrl)
  const logs = []
  cdp.on(msg => {
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ')
      logs.push(`[console.${msg.params.type}] ${text}`)
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push('[exception] ' + JSON.stringify(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails))
    }
  })
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Page.navigate', { url: 'http://localhost:5173/test-mapdialog.html' })
  await new Promise(r => setTimeout(r, 7000)) // 等 visible 翻转 + 地图瓦片加载

  const evalJs = async expr => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    return r.result?.value
  }

  const state = async () => await evalJs(`(() => {
    const wrap = document.querySelector('.preview-map')
    const el = document.querySelector('.mapcfg-box--style .preview-map')
    const inst = el && el.__vueParentComponent
    const s = inst && inst.setupState
    const canvases = wrap ? wrap.querySelectorAll('canvas').length : -1
    return JSON.stringify({
      hasDialog: !!el,
      canvases,
      selectedStyle: s ? s.selectedStyle : null,
      isSuper: s ? !!s.isSuper : null,
      chipOn: (document.querySelector('.style-chip.on')||{}).textContent || null,
    })
  })()`)
  console.log('STATE before click:', await state())

  const pre = await cdp.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(OUT + '/1-before-click.png', Buffer.from(pre.data, 'base64'))

  // 点击「深色风格」chip
  await evalJs(`(() => { const chips = document.querySelectorAll('.style-chip'); chips[chips.length-1].click(); return true })()`)
  await new Promise(r => setTimeout(r, 5000))

  console.log('STATE after click:', await state())
  const post = await cdp.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(OUT + '/2-after-dark-click.png', Buffer.from(post.data, 'base64'))

  // 尝试拖动地图：在画布中心按下、移动、抬起
  const rect = await evalJs(`(() => { const c = document.querySelector('.preview-map canvas'); const r = c.getBoundingClientRect(); return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height}) })()`)
  const { x, y, w, h } = JSON.parse(rect)
  const cx = Math.round(x + w / 2), cy = Math.round(y + h / 2)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 })
  for (let i = 1; i <= 10; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx - i * 12, y: cy - i * 6, button: 'left', buttons: 1 })
    await new Promise(r => setTimeout(r, 40))
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx - 120, y: cy - 60, button: 'left', clickCount: 1 })
  await new Promise(r => setTimeout(r, 2500))
  const afterDrag = await cdp.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(OUT + '/3-after-drag.png', Buffer.from(afterDrag.data, 'base64'))

  const same = post.data === afterDrag.data
  console.log('drag changed pixels:', !same)

  // 缩放按钮点击
  const zoomed = await evalJs(`(() => { const btns = document.querySelectorAll('.preview-map .maplibregl-ctrl-group button'); return btns.length })()`)
  console.log('zoom buttons:', zoomed)
  if (zoomed >= 1) {
    await evalJs(`document.querySelectorAll('.preview-map .maplibregl-ctrl-group button')[0].click()`)
    await new Promise(r => setTimeout(r, 2000))
    const z = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(OUT + '/4-after-zoomin.png', Buffer.from(z.data, 'base64'))
    console.log('zoom-in changed pixels:', z.data !== afterDrag.data)
  }

  fs.writeFileSync(OUT + '/console.log', logs.join('\n'))
  console.log('--- console output ---')
  console.log(logs.join('\n'))
  process.exit(0)
}

main().catch(e => { console.error('FATAL', e); process.exit(1) })
