/* CDP 驱动：预览三个管理面板的共享样式重塑效果 */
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
      logs.push(`[console.${msg.params.type}] ${text}`)
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push('[exception] ' + JSON.stringify(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails))
    }
  })
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1680, height: 1000, deviceScaleFactor: 1, mobile: false })
  await cdp.send('Page.navigate', { url: 'http://localhost:5173/preview-admin-panels' })
  await new Promise(r => setTimeout(r, 3500))

  const evalJs = async expr => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error')
    return r.result?.value
  }

  const shot = async name => {
    const png = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(png.data, 'base64'))
  }

  const state = await evalJs(`JSON.stringify({
    panels: document.querySelectorAll('.admin-panel').length,
    roleRows: document.querySelectorAll('.role-panel tbody tr:not(.empty)').length,
    userRows: document.querySelectorAll('.user-panel tbody tr:not(.empty)').length,
    menuRows: document.querySelectorAll('.menu-panel tbody tr:not(.empty)').length,
    bg: getComputedStyle(document.querySelector('.admin-panel')).backgroundImage.slice(0, 60),
  })`)
  console.log('STATE:', state)
  await shot('admin-1-three-panels')

  // 角色面板：打开新增弹窗（含双列授权树）
  await evalJs(`document.querySelector('.role-panel .btn-add').click()`)
  await new Promise(r => setTimeout(r, 800))
  await shot('admin-2-role-modal')

  // 关闭角色弹窗 → 用户面板：打开权限查看弹窗
  await evalJs(`document.querySelector('.role-panel .btn-cancel').click()`)
  await evalJs(`document.querySelector('.user-panel .op-perm').click()`)
  await new Promise(r => setTimeout(r, 800))
  await shot('admin-3-user-perms')

  // 关闭权限弹窗 → 菜单面板：打开新增弹窗
  await evalJs(`document.querySelector('.user-panel .modal-foot .btn-cancel').click()`)
  await evalJs(`document.querySelector('.menu-panel .btn-add').click()`)
  await new Promise(r => setTimeout(r, 800))
  await shot('admin-4-menu-modal')

  fs.writeFileSync(OUT + '/admin-console.log', logs.join('\n'))
  console.log('--- console ---')
  console.log(logs.join('\n'))
  process.exit(0)
}

main().catch(e => { console.error('FATAL', e); process.exit(1) })
