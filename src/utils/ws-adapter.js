/* 路口渠化图子窗口 —— 主/子窗口 websocket 适配层
 *
 * 架构：
 *  - 主窗口为每个打开的路口子窗口各维护一条独立 websocket 长连接
 *   （如打开 10 个路口 → 10 条 ws），子窗口不直连（缺 Authorization token）。
 *    动态数据经 BroadcastChannel 广播给对应子窗口。
 *    控制命令（协议 9.4.7，V1.39）不经本 Channel：子窗口直接经自身
 *    interStatus 已登录 WS 发送 msgtype:'ctrl'（utils/interStatus.js sendCtrl），
 *    应答亦为 ctrl 定向推送回本窗口连接。
 *  - 静态渠化配置体积较大，打开子窗口前由主窗口暂存 localStorage
 *   （key 带 nonce，TTL 30 分钟，打开新窗口时自动清扫过期条目），
 *    子窗口凭 window.name 回读；Channel 的 child-hello 握手仅作
 *    激活/补发通道，避免大对象过 Channel。
 *  - 任何子系统页面均可 import { openIntersectionPanel } 传参调用。
 *
 * 服务器协议（占位，接入真实后端时按此适配）：
 *  上行: { msgtype:'hello', role:'master', iid, token }
 *  下行: { msgtype:'welcome' }
 *        { msgtype:'state', iid, data:{ countdown, dyn:{...}, stage:{...} } }
 *        { msgtype:'plan-list', iid, plans:['P-01',...] }   // 方案号列表（临时方案下拉框数据源）
 */

/* TODO: 替换为真实 websocket 端点（支持 wss）；{iid} 占位由 openWsFor 拼接 */
const WS_URL_TPL = 'ws://<host>/ws/signal/{iid}'
const WS_RECONNECT_DELAY = 3000

/* Demo 模式：跳过真实 WebSocket 创建，直接模拟连接成功（用于无后端演示） */
export let DEMO_MODE = false
export function setDemoMode(enabled) {
  DEMO_MODE = !!enabled
}

export const CHANNEL_NAME = 'isp-signal-link'
const LS_PREFIX = 'isp:panel:'
const LS_TTL = 30 * 60 * 1000

export const PANEL_ROUTE = '/intersection-panel'
export const PANEL_W = 960
export const PANEL_H = 790

const PC_LS_PREFIX = 'isp:planconfig:'
const PC_ROUTE = '/plan-config'
const PC_W = 1600
const PC_H = 1000

/* ================= 主窗口端 ================= */

let masterStopped = false
let channel = null
const stateHandlers = new Set()
const wsStatusHandlers = new Set()  /* 主窗口本地订阅 ws 连接状态 */
const childWindows = new Map()   /* iid -> { win, tk, staticData, name } */
const wsMap = new Map()          /* iidStr -> { ws, ready, reconnectTimer } */
const plansCache = new Map()     /* iidKey -> plans[]（方案号列表） */

function getChannel() {
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (e) => onChannelMessage(e.data)
  }
  return channel
}

/* 初始化主窗口（仅建 Channel，不建 ws；ws 随子窗口打开按需创建） */
export function connectMaster() {
  getChannel()
  masterStopped = false
}

/* 断开所有路口 ws 并清理 */
export function disconnectMaster() {
  masterStopped = true
  for (const [iid] of wsMap) closeWsFor(iid)
  wsMap.clear()
}

/* 为主页面本地订阅动态数据（可选，用于地图点位状态等） */
export function onSignalState(handler) {
  stateHandlers.add(handler)
  return () => stateHandlers.delete(handler)
}

/* 广播 ws 连接状态：经 Channel 发给对应子窗口，同时通知主窗口本地订阅者 */
function broadcastWsStatus(iid, status) {
  const payload = { iid: String(iid), status }
  wsStatusHandlers.forEach((h) => h(payload))
  getChannel().postMessage({ msgtype: 'ws-status', iid: String(iid), tk: tkOf(iid), status })
}

/* 主页面本地订阅 ws 连接状态（可选） */
export function onWsStatus(handler) {
  wsStatusHandlers.add(handler)
  return () => wsStatusHandlers.delete(handler)
}

/* ---------- 每路口独立 websocket ---------- */

function openWsFor(iid) {
  const id = String(iid)
  if (wsMap.has(id) || masterStopped) return

  /* Demo 模式：模拟连接成功，不创建真实 WebSocket */
  if (DEMO_MODE) {
    const entry = { ws: null, ready: true, reconnectTimer: null }
    wsMap.set(id, entry)
    broadcastWsStatus(id, 'connected')
    return
  }

  const url = WS_URL_TPL.replace('{iid}', encodeURIComponent(id))
  let ws
  try {
    ws = new WebSocket(url)
  } catch (err) {
    console.error('[ws] 创建失败 (iid=' + id + '):', err)
    scheduleReconnect(id)
    return
  }
  const entry = { ws, ready: false, reconnectTimer: null }
  wsMap.set(id, entry)
  broadcastWsStatus(id, 'connecting')

  ws.onopen = () => {
    entry.ready = true
    ws.send(JSON.stringify({ msgtype: 'hello', role: 'master', iid: id, token: '' }))
    broadcastWsStatus(id, 'connected')
  }
  ws.onmessage = (e) => {
    let msg
    try { msg = JSON.parse(e.data) } catch { return }
    if (msg.msgtype === 'welcome') return
    if (msg.msgtype === 'plan-list') {
      const list = Array.isArray(msg.plans) ? msg.plans : (msg.data && msg.data.plans) || []
      plansCache.set(String(msg.iid ?? id), list)
      getChannel().postMessage({ msgtype: 'plan-list', iid: msg.iid ?? id, tk: tkOf(id), plans: list })
      return
    }
    if (msg.msgtype === 'state' && msg.iid != null) {
      const payload = { iid: msg.iid, data: msg.data }
      stateHandlers.forEach((h) => h(payload))
      getChannel().postMessage({ msgtype: 'state', iid: msg.iid, tk: tkOf(msg.iid), data: msg.data })
      return
    }
  }
  ws.onclose = () => {
    entry.ready = false
    wsMap.delete(id)
    broadcastWsStatus(id, 'disconnected')
    if (!masterStopped && childWindows.has(id)) scheduleReconnect(id)
  }
  ws.onerror = () => { /* onclose 统一处理 */ }
}

function closeWsFor(iid) {
  const id = String(iid)
  const entry = wsMap.get(id)
  if (!entry) return
  clearTimeout(entry.reconnectTimer)
  if (entry.ws) {
    entry.ws.onclose = null
    entry.ws.close()
  }
  wsMap.delete(id)
}

function scheduleReconnect(id) {
  const entry = wsMap.get(id)
  if (!entry) return
  clearTimeout(entry.reconnectTimer)
  entry.reconnectTimer = setTimeout(() => {
    wsMap.delete(id)
    openWsFor(id)
  }, WS_RECONNECT_DELAY)
}

/* ---------- Channel 消息 ---------- */

function tkOf(iid) {
  const rec = childWindows.get(String(iid))
  return rec ? rec.tk : ''
}

function sendCachedPlans(iidKey) {
  const list = plansCache.get(iidKey) ?? plansCache.get('*')
  if (list) {
    getChannel().postMessage({ msgtype: 'plan-list', iid: iidKey === '*' ? null : iidKey, plans: list })
  }
}

/* 子窗口上线时补发当前 ws 连接状态（子窗口加载期间可能错过状态广播） */
function sendCachedWsStatus(iid) {
  const id = String(iid)
  const entry = wsMap.get(id)
  let status = 'disconnected'
  if (entry) status = entry.ready ? 'connected' : 'connecting'
  getChannel().postMessage({ msgtype: 'ws-status', iid: id, tk: tkOf(id), status })
}

function onChannelMessage(msg) {
  if (!msg || msg.msgtype == null) return
  if (msg.msgtype === 'child-hello') {
    for (const [iid, rec] of childWindows) {
      if (msg.tk && rec.tk === msg.tk) {
        getChannel().postMessage({ msgtype: 'init-data', iid, tk: rec.tk, name: rec.name, staticData: rec.staticData })
        sendCachedPlans(String(iid))
        sendCachedWsStatus(String(iid))
        return
      }
    }
    if (msg.iid != null) {
      const rec = childWindows.get(String(msg.iid))
      if (rec) {
        getChannel().postMessage({ msgtype: 'init-data', iid: String(msg.iid), tk: rec.tk, name: rec.name, staticData: rec.staticData })
        sendCachedPlans(String(msg.iid))
        sendCachedWsStatus(String(msg.iid))
      }
    }
    return
  }
}

/* 供任何子系统调用的入口：打开（或复用）某路口的渠化图子窗口 */
export function openIntersectionPanel({ iid, name, staticData }) {
  const id = String(iid)
  cleanupExpiredPanels()

  const rec = childWindows.get(id)
  if (rec && !rec.win.closed) {
    rec.tk = String(Date.now())
    rec.staticData = staticData
    rec.name = name
    stashPanel(id, rec.tk, name, staticData)
    getChannel().postMessage({ msgtype: 'init-data', iid: id, tk: rec.tk, name, staticData })
    rec.win.focus()
    return rec.win
  }

  const tk = String(Date.now())
  stashPanel(id, tk, name, staticData)
  const win = window.open(
    PANEL_ROUTE,
    `isp-panel-${id}-${tk}`,
    `popup=yes,width=${PANEL_W},height=${PANEL_H},left=80,top=40,menubar=no,toolbar=no,location=no,status=no,resizable=yes`
  )
  if (win) {
    childWindows.set(id, { win, tk, staticData, name })
    openWsFor(iid)   /* 为该路口建立独立 websocket */
  }
  return win
}

function stashPanel(iid, tk, name, staticData) {
  try {
    localStorage.setItem(LS_PREFIX + iid + ':' + tk, JSON.stringify({ name, staticData, expires: Date.now() + LS_TTL }))
  } catch (err) {
    console.warn('[panel] 静态渠化暂存失败:', err)
  }
}

function cleanupExpiredPanels() {
  const now = Date.now()
  try {
    const drop = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(LS_PREFIX)) continue
      try {
        const raw = JSON.parse(localStorage.getItem(key))
        if (!raw || raw.expires < now) drop.push(key)
      } catch { drop.push(key) }
    }
    drop.forEach((k) => localStorage.removeItem(k))
  } catch { /* localStorage 不可用时忽略 */ }
}

/* ================= 方案配置子窗口 ================= */

const planConfigWindows = new Map()  /* iid -> { win, tk, staticData, name } */

/* 供任何子系统调用：打开（或复用）某路口的方案配置子窗口 */
export function openPlanConfigPanel({ iid, name, staticData }) {
  const id = String(iid)

  /* 清理过期 localStorage 条目 */
  const now = Date.now()
  try {
    const drop = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(PC_LS_PREFIX)) continue
      try {
        const raw = JSON.parse(localStorage.getItem(key))
        if (!raw || raw.expires < now) drop.push(key)
      } catch { drop.push(key) }
    }
    drop.forEach((k) => localStorage.removeItem(k))
  } catch { /* ignore */ }

  const rec = planConfigWindows.get(id)
  if (rec && !rec.win.closed) {
    rec.tk = String(Date.now())
    rec.staticData = staticData
    rec.name = name
    try {
      localStorage.setItem(PC_LS_PREFIX + id + ':' + rec.tk, JSON.stringify({ name, staticData, expires: now + LS_TTL }))
    } catch {}
    rec.win.focus()
    return rec.win
  }

  const tk = String(Date.now())
  try {
    localStorage.setItem(PC_LS_PREFIX + id + ':' + tk, JSON.stringify({ name, staticData, expires: now + LS_TTL }))
  } catch (err) {
    console.warn('[planconfig] 静态渠化暂存失败:', err)
  }
  const win = window.open(
    PC_ROUTE,
    `pc-panel-${id}-${tk}`,
    `popup=yes,width=${PC_W},height=${PC_H},left=60,top=30,menubar=no,toolbar=no,location=no,status=no,resizable=yes`
  )
  if (win) {
    planConfigWindows.set(id, { win, tk, staticData, name })
  }
  return win
}

/* ================= 子窗口端 ================= */

let childChannel = null
const dynamicHandlers = new Set()
const plansHandlers = new Set()
const childWsStatusHandlers = new Set()
let childRef = null

/* iid/tk 解析：URL 参数优先，其次 window.name（格式 isp-panel-{iid}-{tk}） */
function parseChildRef() {
  if (childRef) return childRef
  let iid = ''
  let tk = ''
  try {
    const q = new URLSearchParams(location.search)
    iid = q.get('iid') || ''
    tk = q.get('tk') || ''
  } catch { /* location 不可用时忽略 */ }
  if ((!iid || !tk) && typeof window !== 'undefined') {
    const m = /^isp-panel-(.+)-(\d{6,})$/.exec(window.name || '')
    if (m) {
      if (!iid) iid = m[1]
      if (!tk) tk = m[2]
    }
  }
  childRef = { iid, tk }
  return childRef
}

export function initChild() {
  const { iid, tk } = parseChildRef()
  let name = ''
  let staticData = null
  try {
    const raw = JSON.parse(localStorage.getItem(LS_PREFIX + iid + ':' + tk) || 'null')
    if (raw) {
      name = raw.name || ''
      staticData = raw.staticData || null
    }
  } catch { /* 忽略损坏数据 */ }

  childChannel = new BroadcastChannel(CHANNEL_NAME)
  childChannel.onmessage = (e) => {
    const msg = e.data
    if (!msg) return
    if (msg.msgtype === 'state' && String(msg.iid) === iid) {
      dynamicHandlers.forEach((h) => h(msg.data))
    } else if (msg.msgtype === 'plan-list' && (msg.iid == null || String(msg.iid) === iid)) {
      /* 主窗口转发的方案号列表（全局或本路口） */
      plansHandlers.forEach((h) => h(msg.plans || []))
    } else if (msg.msgtype === 'init-data' && String(msg.iid) === iid) {
      /* 主窗口补发 / 复用热更新（nonce 可能已轮换，按 iid 匹配） */
      if (msg.tk) childRef = { iid, tk: msg.tk }
      if (!staticData && msg.staticData) staticData = msg.staticData
      if (!name && msg.name) {
        name = msg.name
        document.title = msg.name
      }
      dynamicHandlers.forEach((h) => h({ __init: true, name: msg.name, staticData: msg.staticData }))
    } else if (msg.msgtype === 'ws-status' && String(msg.iid) === iid) {
      childWsStatusHandlers.forEach((h) => h(msg.status))
    }
  }
  /* 上线握手：通知主窗口（带 nonce 防止多主窗口串扰） */
  childChannel.postMessage({ msgtype: 'child-hello', iid, tk })
  if (name) document.title = name
  return { iid, tk, name, staticData }
}

export function onChildDynamic(handler) {
  dynamicHandlers.add(handler)
  return () => dynamicHandlers.delete(handler)
}

export function onChildPlans(handler) {
  plansHandlers.add(handler)
  return () => plansHandlers.delete(handler)
}

export function onChildWsStatus(handler) {
  childWsStatusHandlers.add(handler)
  return () => childWsStatusHandlers.delete(handler)
}

/* 控制命令（协议 9.4.7，V1.39）不再经 Channel 由主窗口代发：子窗口直接经自身
 * interStatus 已登录 WS 发送 msgtype:'ctrl'（见 utils/interStatus.js sendCtrl），
 * ctrl 定向推送也回到本窗口连接，无需转发配对。 */

/* ================= 方案配置子窗口端 ================= */

/* 方案配置子窗口初始化：从 URL/window.name 解析 iid/tk，从 localStorage 读取静态渠化数据 */
export function initPlanConfigChild() {
  let iid = ''
  let tk = ''
  try {
    const q = new URLSearchParams(location.search)
    iid = q.get('iid') || ''
    tk = q.get('tk') || ''
  } catch { /* ignore */ }
  if ((!iid || !tk) && typeof window !== 'undefined') {
    const m = /^pc-panel-(.+)-(\d{6,})$/.exec(window.name || '')
    if (m) {
      if (!iid) iid = m[1]
      if (!tk) tk = m[2]
    }
  }
  let name = ''
  let staticData = null
  try {
    const raw = JSON.parse(localStorage.getItem(PC_LS_PREFIX + iid + ':' + tk) || 'null')
    if (raw) {
      name = raw.name || ''
      staticData = raw.staticData || null
    }
  } catch { /* ignore */ }
  if (name) document.title = name
  return { iid, tk, name, staticData }
}
