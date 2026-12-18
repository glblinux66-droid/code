/* CDP 驱动：基础数据管理系统全量窗口截图验证 */
const fs = require('fs')

const CDP_PORT = 9223
const BASE = 'http://localhost:5175'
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
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const msgId = ++id
          pending.set(msgId, { res, rej })
          ws.send(JSON.stringify({ id: msgId, method, params }))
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
    ws.onerror = () => reject(new Error('ws error'))
  })
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const cdp = await connect(await getTargetWs())
  const logs = []
  cdp.on(msg => {
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ')
      if (!/DevTools|favicon/.test(text)) logs.push(`[console.${msg.params.type}] ${text.slice(0, 200)}`)
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push('[exception] ' + String(msg.params.exceptionDetails?.exception?.description || '').slice(0, 300))
    }
  })
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1680, height: 1000, deviceScaleFactor: 1, mobile: false })
  await cdp.send('Page.navigate', { url: `${BASE}/preview-subsystem/1` })
  await new Promise(r => setTimeout(r, 6000))

  const evalJs = async expr => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(String(r.exceptionDetails.exception?.description || 'eval error').slice(0, 400))
    return r.result?.value
  }
  const shot = async name => {
    const png = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(`${OUT}/sub-${name}.png`, Buffer.from(png.data, 'base64'))
    console.log('shot:', name)
  }
  const clickMenu = async label => evalJs(`
    (() => { const el = [...document.querySelectorAll('.menu-item')].find(m => m.textContent.trim().includes('${label}')); if (el) el.click(); return !!el })()
  `)
  const closePanels = async () => evalJs(`
    [...document.querySelectorAll('.admin-panel .btn-close')].forEach(b => b.click()); true
  `)

  const state = await evalJs(`JSON.stringify({
    title: document.title,
    menus: document.querySelectorAll('.menu-item').length,
    mapCanvas: !!document.querySelector('.map-container canvas'),
    headerBg: getComputedStyle(document.querySelector('.subsys-header')).backgroundImage,
  })`)
  console.log('STATE:', state)
  await shot('0-shell')

  await clickMenu('路口信息'); await new Promise(r => setTimeout(r, 2200)); await shot('1-roadinfo')
  await closePanels()
  await clickMenu('区域管理'); await new Promise(r => setTimeout(r, 1500)); await shot('2-area')
  await closePanels()
  await clickMenu('通信机配置'); await new Promise(r => setTimeout(r, 1500))
  await evalJs(`[...document.querySelectorAll('.comm-panel .op-edit')][0]?.click(); true`)
  await new Promise(r => setTimeout(r, 600)); await shot('3-comm-edit')
  await closePanels()
  await clickMenu('道路管理'); await new Promise(r => setTimeout(r, 1800)); await shot('4-road')
  await closePanels()
  await clickMenu('路段管理'); await new Promise(r => setTimeout(r, 1800))
  await evalJs(`[...document.querySelectorAll('.seg-panel .sbtn.sm')].find(b => b.textContent.includes('编辑'))?.click(); true`)
  await new Promise(r => setTimeout(r, 800)); await shot('5-seg-edit')
  await closePanels()
  await evalJs(`window.__preview.showConfig(); true`)
  await new Promise(r => setTimeout(r, 3000)); await shot('6-intersection-config')
  await evalJs(`document.querySelector('.config-page .btn-close')?.click(); true`)
  await new Promise(r => setTimeout(r, 500))
  await evalJs(`window.__preview.showTransfer(); true`)
  await new Promise(r => setTimeout(r, 800)); await shot('7-transfer')

  fs.writeFileSync(OUT + '/sub-console.log', logs.join('\n'))
  console.log('--- console tail ---')
  console.log(logs.slice(-12).join('\n'))
  process.exit(0)
}

main().catch(e => { console.error('FATAL', e); process.exit(1) })
