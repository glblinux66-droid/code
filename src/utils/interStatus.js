/* 路口在线态 WebSocket 客户端（协议 9.4.3，V1.29）
 *
 * 链路：
 *  1. 连接 center WebSocket（任意路径可升级，开发经 vite 代理 /wspush）
 *  2. 首条消息发登录帧 {"msgtype":"login",username,password,captcha}
 *     （验证码经 GET /captcha 静默获取——该接口明文回传码值；凭据来自 sessionStorage）
 *  3. 登录成功应答后追加发送一条 get_all_inter_status（9.4.3）获取全部路口在线状态：
 *     无在线 comm 时 center 直接应答缓存全量（inter_status 格式，单条消息返回）；
 *     有在线 comm 时应答 ok，结果经 inter_status 广播推送（所有登录连接各一份）下发
 *  4. 推送 {"msgtype":"inter_status","inters":[[路口编号,0/1],...],"total":N,"online":N,"offline":N}
 *     —— inters 为本次变化的行，合并进模块级权威在线表 onlineStore
 *
 * 在线状态一致性：onlineStore 为**唯一权威数据**（模块级 reactive Map，跨页面共享），
 * 全部 UI（路口列表状态点、在线/离线统计、地图点位）直接绑定它，推送到达即全部联动。
 *
 * WS 生命周期为**应用级常驻**：登录成功后启动（Login.vue / main.js 恢复会话时），
 * 注销时停止并清空（store/user.js logout）；子系统页面挂载时幂等兜底启动一次
 * （window.open 独立窗口可能错过应用级启动），卸载不停止连接，
 * 保证无论前端停留在哪个页面/窗口，推送都持续合并、界面持续更新。
 * 跨窗口一致性：各子系统为独立浏览器窗口（各自 JS 环境与 WS 连接），权威在线表
 * 经 localStorage 播种/写回/storage 事件监听实时共享——任一窗口收到推送，其他窗口
 * 同步合并，新开窗口打开即有正确初始状态。
 *
 * 断线指数退避重连（2s 起、上限 15s）；鉴权类失败（用户名/密码错误）停止重试。
 */
import { reactive } from 'vue'
import { getCaptcha } from './request'
import { getWsCredential } from '../store/wsCred'
import { useUserStore } from '../store/user'

const RECONNECT_BASE = 2000
const RECONNECT_MAX = 15000
/* 配置上载/下载（9.4.4/9.4.5，V1.36）：5 秒未收到定向推送即重发，最多发送 3 次（连续 3 次收不到判失败） */
const UPLOAD_TIMEOUT = 5000
const UPLOAD_MAX_SENDS = 3

let ws = null
let stopped = true
let reconnectTimer = null
let attempts = 0
let loggedIn = false
const listeners = new Set()

/* center 连接意外断开监听（onclose 且非手动停止/登录被拒时触发一次）：
 * ConnLostOverlay 订阅后锁定页面并 5 秒倒计时退出登录 */
const connLostListeners = new Set()

export function subscribeConnLost(cb) {
  connLostListeners.add(cb)
  return () => connLostListeners.delete(cb)
}

function notifyConnLost() {
  for (const cb of connLostListeners) {
    try { cb() } catch { /* 监听器异常不影响连接模块 */ }
  }
}

/* 权威在线表：intersection_no(string) → 0/1；reactive Map，由 inter_status 推送维护。
 * 全部 UI 直接绑定该 Map（列表状态点/在线离线统计在 render 或 computed 中 .get/.has
 * 即建立依赖，推送 set 后自动重算）；地图点位等命令式图层经 subscribeInterStatus 重画。 */
const onlineStore = reactive(new Map())

/* 跨窗口共享在线态：每个子系统是 window.open 的独立窗口（各自 JS 环境、各自 WS），
 * 模块级 onlineStore 不跨窗口。将权威在线表写入 localStorage 供新开窗口启动时播种，
 * 避免新窗口在收到第一条推送前短暂显示陈旧状态（登录成功会自动发 get_all_inter_status）。 */
const SEED_KEY = 'uscp_inter_status'

function seedOnlineStore() {
  try {
    const raw = localStorage.getItem(SEED_KEY)
    if (!raw) return
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) {
      for (const row of arr) {
        if (Array.isArray(row) && row[0] != null) {
          onlineStore.set(String(row[0]), Number(row[1]) === 1 ? 1 : 0)
        }
      }
    }
  } catch { /* 播种失败按全离线处理 */ }
}

function persistOnlineStore() {
  try { localStorage.setItem(SEED_KEY, JSON.stringify([...onlineStore])) } catch { /* 忽略 */ }
}

/* 跨窗口实时同步（storage 事件只在“其他窗口”触发，本窗口写回不会回环）：
 * center 的推送注册表按用户取“最后一条连接”（E:\code\new-center\web通信协议.md 9.4.3
 * 规定应广播给所有登录连接，center 现实现为每用户单连接覆盖），同一账号在两个
 * 子系统窗口先后登录时，仅后登录窗口收到 inter_status。收到推送的窗口写回
 * localStorage，其他窗口经 storage 事件合并进本地权威表 → 两窗口界面同时联动。 */
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (e.key !== SEED_KEY || e.newValue == null) return
    let arr = null
    try { arr = JSON.parse(e.newValue) } catch { return }
    if (!Array.isArray(arr)) return
    let changed = false
    for (const row of arr) {
      if (Array.isArray(row) && row[0] != null) {
        const key = String(row[0])
        const val = Number(row[1]) === 1 ? 1 : 0
        if (onlineStore.get(key) !== val) { onlineStore.set(key, val); changed = true }
      }
    }
    if (changed) notify(arr, null)
  })
}

seedOnlineStore()

/* 当前未决的传输请求（上载 9.4.4 / 下载 9.4.5 共用一问一答串行单槽，一次仅一个流程） */
let currentTransfer = null

function notify(rows, totals) {
  listeners.forEach(cb => {
    try { cb(rows, totals) } catch (e) { console.warn('[在线态] 订阅回调异常:', e) }
  })
}

/* 共享响应式在线表（唯一权威数据）：任意页面/组件直接引用绑定即可实时更新 */
export function getOnlineStore() {
  return onlineStore
}

/* 在线快照（普通 Map 副本，供脱离响应式体系的一次性读取） */
export function getOnlineSnapshot() {
  return new Map(onlineStore)
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}/wspush`
}

function scheduleReconnect() {
  if (stopped) return
  const delay = Math.min(RECONNECT_BASE * Math.pow(2, attempts), RECONNECT_MAX)
  attempts++
  reconnectTimer = setTimeout(connect, delay)
}

function closeSocket() {
  if (ws) {
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
    try { ws.close() } catch { /* 忽略 */ }
    ws = null
  }
  settleTransfer(new Error('连接中断，传输终止'))
  settleCtrl(new Error('连接中断，指令下发终止'))
}

async function buildLoginFrame() {
  const cred = getWsCredential()
  if (!cred) return null
  const cap = await getCaptcha().catch(() => null)
  if (!cap || !cap.captcha) return null
  return { msgtype: 'login', username: cred.username, password: cred.password, captcha: String(cap.captcha) }
}

async function connect() {
  if (stopped) return
  const frame = await buildLoginFrame()
  if (stopped) return
  if (!frame) {
    if (!attempts) console.warn('[在线态] 缺少 WS 登录凭据或验证码，跳过在线态推送')
    return
  }
  let socket
  try {
    socket = new WebSocket(wsUrl())
  } catch (e) {
    scheduleReconnect()
    return
  }
  ws = socket
  loggedIn = false
  socket.onopen = () => {
    attempts = 0
    socket.send(JSON.stringify(frame))
  }
  socket.onmessage = ev => {
    let msg = null
    try { msg = JSON.parse(ev.data) } catch { return }
    if (!msg) return
    /* 定向推送：配置上载（9.4.4）/ 下载（9.4.5）——按 msgtype+table 匹配当前未决
       请求（一问一答串行；下载只推最终结果一条，灯组三步串联在 center 内完成） */
    if (msg.msgtype === 'upload_config' || msg.msgtype === 'download_config') {
      if (currentTransfer
        && msg.msgtype === (currentTransfer.kind === 'download' ? 'download_config' : 'upload_config')
        && String(msg.table) === String(currentTransfer.table)) {
        settleTransfer(null, { table: msg.table, result: msg.result, em: msg.em || '', Data: msg.Data || {} })
      }
      return
    }
    /* 推送（9.4.3）：先合并权威在线表，再通知各页面订阅者（两子系统状态由此保持一致） */
    if (msg.msgtype === 'inter_status') {
      if (Array.isArray(msg.inters)) {
        console.log('[在线态] 收到推送', msg.inters.length, '行:',
          JSON.stringify(msg.inters),
          '| total/online/offline:', msg.total, msg.online, msg.offline)
        for (const row of msg.inters) {
          if (Array.isArray(row) && row[0] != null) {
            onlineStore.set(String(row[0]), Number(row[1]) === 1 ? 1 : 0)
          }
        }
        persistOnlineStore()
        notify(msg.inters, { total: msg.total, online: msg.online, offline: msg.offline })
      }
      return
    }
    /* 路口实时状态定向推送（9.4.6，V1.37）：订阅路口的 3.5.4 status 数据体原样透传，
       分发给本窗口的监视订阅者（渠化图子窗口实时监视） */
    if (msg.msgtype === 'intersection_status') {
      for (const cb of interStatusPushListeners) {
        try { cb(msg) } catch { /* 监听器异常不影响推送链路 */ }
      }
      return
    }
    /* 控制命令定向推送（9.4.7，V1.39）：cmd+inter_id 匹配未决控制命令（单次下发，
       无重发），按信号机 result/em 原文结算；其他命令的晚到推送按未登记忽略 */
    if (msg.msgtype === 'ctrl') {
      if (currentCtrl && String(msg.cmd) === currentCtrl.cmd
        && String(msg.inter_id) === currentCtrl.interId) {
        settleCtrl(null, { cmd: msg.cmd, result: msg.result, em: msg.em || '', Data: msg.Data || {} })
      }
      return
    }
    if (msg.code === undefined) return
    /* 登录成功应答：标记已登录并追加发送 get_all_inter_status（见内）；后续 code:0
       为各类请求（全量查询/上载/下载/订阅）的受理 ok，等待定向/广播推送 */
    if (msg.code === 0) {
      /* V1.45 起后端同名重复登录不再轮换会话 token（登录应答回传原 token），此处同步
         为幂等无操作；保留是为兼容 V1.44 及更早后端（每次登录轮换 token、旧端 token
         被作废）与原 token 过期后重新激活的场景：WS 静默登录/重连拿到的最新 token
         同步到用户会话（state + localStorage + 请求层 Authorization），避免管理类
         写操作携带已作废 token 被 center 以 errcode 1104（super admin required）拒绝 */
      if (typeof msg.token === 'string' && msg.token) {
        try { useUserStore().setToken(msg.token) } catch { /* store 未就绪不阻断推送 */ }
      }
      if (!loggedIn) {
        loggedIn = true
        /* 登录流程成功后追加发送一条全量查询（9.4.3）：无在线 comm 时 center 直接
           应答缓存全量（inter_status 格式）；有在线 comm 时应答 ok、数据经
           inter_status 广播推送下发。仅登录成功首次进入（!loggedIn → true）发送，
           后续 code:0 为各类请求受理 ok，不重复发送。 */
        try { socket.send(JSON.stringify({ msgtype: 'get_all_inter_status' })) } catch { /* 发送失败等重连重登后再发 */ }
      }
      return
    }
    const text = String(msg.msg || '')
    if (!loggedIn) {
      /* 登录阶段错误：鉴权类致命失败停止重试，其余重连重新登录 */
      if (text.includes('username or password error') || text.includes('account disabled') || text.includes('account expired')) {
        console.warn('[在线态] WS 登录被拒，停止重连:', text)
        stopped = true
        closeSocket()
        return
      }
      if (socket === ws) {
        closeSocket()
        scheduleReconnect()
      }
      return
    }
    /* 登录后的 code:-1：上载/下载/控制命令的受理错误（未登录/参数非法/未绑定通信机/
       离线/发送失败等），立即失败不重发 */
    if (currentCtrl) settleCtrl(new Error(text || '指令下发被拒绝'))
    if (currentTransfer) {
      const label = currentTransfer.kind === 'download' ? '下载' : '上载'
      settleTransfer(new Error(text || label + '请求被拒绝'))
    }
  }
  socket.onclose = () => {
    if (ws === socket) ws = null
    /* 连接断开（含文本帧解码失败等协议级失败）立即终止未决传输，
       避免重发计时器到点后撞上 null 连接抛出费解的 null 异常 */
    settleTransfer(new Error('连接中断，传输终止'))
    /* 意外断开（非手动停止 stopInterStatusWs、非 WS 登录被拒）：通知全局监听
       （App 级 ConnLostOverlay 锁定页面并 5 秒倒计时退出登录） */
    if (!stopped) notifyConnLost()
    scheduleReconnect()
  }
  socket.onerror = () => { /* onclose 随后触发，统一走重连 */ }
}

function settleTransfer(err, value) {
  const u = currentTransfer
  if (!u || u.settled) return
  currentTransfer = null
  clearTimeout(u.timer)
  u.settled = true
  if (err) u.reject(err)
  else u.resolve(value)
}

function sendTransferOnce() {
  const u = currentTransfer
  if (!u || u.settled) return
  u.attempts++
  try { if (u.onAttempt) u.onAttempt(u.attempts) } catch { /* 回调异常不影响传输 */ }
  /* 重发前复核连接就绪（可能已在等待期间断开），未就绪直接判失败 */
  if (stopped || !ws || ws.readyState !== WebSocket.OPEN) {
    settleTransfer(new Error('数据推送通道未连接，传输终止'))
    return
  }
  try {
    ws.send(JSON.stringify({
      msgtype: u.kind === 'download' ? 'download_config' : 'upload_config',
      table: String(u.table),
      inter_id: String(u.interId),
    }))
  } catch (e) {
    settleTransfer(new Error('发送失败：' + (e.message || e)))
    return
  }
  clearTimeout(u.timer)
  u.timer = setTimeout(() => {
    /* 5 秒未收到定向推送（V1.36）：未满发送次数则重发（重发为新 SQ 全新链路——下载灯组
       从 txn_begin 重走，center 幂等受理，旧 SQ 应答晚到忽略） */
    if (u.attempts >= UPLOAD_MAX_SENDS) settleTransfer(new Error(`连续 ${UPLOAD_MAX_SENDS} 次未收到应答`))
    else sendTransferOnce()
  }, UPLOAD_TIMEOUT)
}

function startTransfer(kind, table, interId, onAttempt, resolve, reject) {
  if (stopped || !ws || ws.readyState !== WebSocket.OPEN) {
    reject(new Error('数据推送通道未连接（请稍后重试）'))
    return
  }
  if (currentTransfer) {
    reject(new Error('已有上载/下载请求进行中，请等待完成'))
    return
  }
  currentTransfer = { kind, table, interId, attempts: 0, timer: null, settled: false, onAttempt, resolve, reject }
  sendTransferOnce()
}

/* 配置上载（协议 9.4.4，V1.31）：一次一张表，需先登录的 WS 连接。
 * onAttempt(attempt) 在每次发送时回调（含首次），用于界面显示重发次数。
 * resolve: { table, result, em, Data }；受理错误或超时失败 reject。 */
export function uploadConfig(table, interId, onAttempt) {
  return new Promise((resolve, reject) => {
    startTransfer('upload', table, interId, onAttempt, resolve, reject)
  })
}

/* 配置下载（协议 9.4.5，V1.32）：把库中配置经 center 查库组装后下发到信号机。
 * table 传上载口径的表类型（如 dev_info），内部自动加 set_ 前缀（set_dev_info）。
 * 重发/受理错误语义同上载；resolve: { table, result, em, Data }（Data 一般为 {"iid":N}）。 */
export function downloadConfig(table, interId, onAttempt) {
  return new Promise((resolve, reject) => {
    startTransfer('download', 'set_' + String(table), interId, onAttempt, resolve, reject)
  })
}

/* 下载链路原始消息（不加 set_ 前缀）：供方案参数批次的事务包裹消息使用——
 * table 传协议 Type 原文，如 'txn_begin'（3.6.1 开启交易跟踪）/ 'txn_commit'（3.6.2 校验提交）；
 * center 构造对应协议消息转发信号机，应答按 download_config 定向推送格式回给 web */
export function downloadConfigRaw(table, interId, onAttempt) {
  return new Promise((resolve, reject) => {
    startTransfer('download', String(table), interId, onAttempt, resolve, reject)
  })
}

/* 用户主动停止（上载/下载弹窗「停止」按钮）：立即终止当前表的在途传输——
 * 掐掉 5 秒超时重发定时器（不再重发）、reject 在途 Promise（调用方收到「已取消」立即收尾）；
 * 旧 SQ 的应答晚到时按未登记忽略（currentTransfer 已清空）。无在途传输时为无操作。 */
export function abortTransfer() {
  if (!currentTransfer) return
  settleTransfer(new Error('已取消'))
}

/* ================= 控制命令下发（协议 9.4.7，V1.39） =================
 * 八条命令白名单（=协议 3.4 的 Type）：ctrl_stage / ctrl_stage_cancel / ctrl_plan /
 * ctrl_plan_cancel / ctrl_step / ctrl_step_cancel / ctrl_mode / ctrl_mode_cancel。
 * 单次下发（无重发）：发送 {msgtype:'ctrl',cmd,inter_id,params}，center 按路口绑定定位
 * 在线 comm 原样转发信号机；受理 code:0 仅表示已下发 comm，最终成败看 ctrl 定向推送
 * （cmd+inter_id 匹配本人连接；信号机 result/em 原文）；受理 code:-1（未登录/参数非法/
 * 未绑定通信机/离线/发送失败等）立即失败；5 秒未收到推送按超时失败（界面展示与清空由
 * 调用方处理）。params 的 ctrl/role 由本模块填充（ctrl=本连接登录用户名、role=1——
 * 协议只校 ctrl 非空字符串 ≤32 字节、role 为数字）。 */
let currentCtrl = null   /* 未决控制命令（单槽：一次一条，等推送或超时） */
const CTRL_TIMEOUT = 5000

function settleCtrl(err, value) {
  const c = currentCtrl
  if (!c || c.settled) return
  currentCtrl = null
  clearTimeout(c.timer)
  c.settled = true
  if (err) c.reject(err)
  else c.resolve(value)
}

export function sendCtrl(cmd, interId, params) {
  return new Promise((resolve, reject) => {
    if (stopped || !ws || ws.readyState !== WebSocket.OPEN || !loggedIn) {
      reject(new Error('推送通道未就绪（请稍后重试）'))
      return
    }
    if (currentCtrl) {
      reject(new Error('已有控制命令执行中，请等待完成'))
      return
    }
    const cred = getWsCredential()
    const ctrlName = cred ? String(cred.username || '') : ''
    if (!ctrlName) {
      reject(new Error('缺少控制者用户名，无法下发'))
      return
    }
    const frame = {
      msgtype: 'ctrl',
      cmd: String(cmd),
      inter_id: String(interId),
      params: { ...(params || {}), ctrl: ctrlName, role: 1 },
    }
    const rec = { cmd: frame.cmd, interId: frame.inter_id, timer: null, settled: false, resolve, reject }
    rec.timer = setTimeout(() => settleCtrl(new Error('5 秒内未收到指令回复')), CTRL_TIMEOUT)
    currentCtrl = rec
    try {
      ws.send(JSON.stringify(frame))
    } catch (e) {
      settleCtrl(new Error('发送失败：' + (e.message || e)))
    }
  })
}

/* 手动全量查询（协议 9.4.3）：登录成功时已自动发送过一条（见 connect 登录应答分支），
 * 本接口保留给界面手动刷新触发。返回 true=已发出；false=通道未就绪或登录中。
 * 无在线 comm 时 center 直接应答缓存全量（inter_status 格式，同样合并进 onlineStore）；
 * 有在线 comm 时应答 ok、数据经推送下发。 */
export function requestAllInterStatus() {
  if (stopped || !ws || ws.readyState !== WebSocket.OPEN || !loggedIn) return false
  ws.send(JSON.stringify({ msgtype: 'get_all_inter_status' }))
  return true
}

/* 等待推送通道就绪（已连接且登录完成）；超时 resolve(false)，不抛异常 */
export function wsReady(timeoutMs = 4000) {
  return new Promise(resolve => {
    const t0 = Date.now()
    const timer = setInterval(() => {
      if (!stopped && ws && ws.readyState === WebSocket.OPEN && loggedIn) {
        clearInterval(timer)
        resolve(true)
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer)
        resolve(false)
      }
    }, 150)
  })
}

export function startInterStatusWs() {
  if (!stopped) return
  stopped = false
  attempts = 0
  connect()
}

export function stopInterStatusWs() {
  stopped = true
  clearTimeout(reconnectTimer)
  reconnectTimer = null
  closeSocket()
}

/* ---------- 路口实时状态订阅推送（9.4.1/9.4.2/9.4.6，V1.37） ----------
 * 打开/关闭路口监视窗口（渠化图子窗口）时发起：target_type=intersection、
 * target_id=12 位路口编号字符串；订阅后协议 3.5.4 status 上报经 center 定向推送
 * （msgtype=intersection_status，Data 18 字段原样透传）给本窗口（9.4.6）。 */

const interStatusPushListeners = new Set()

export function onIntersectionStatus(handler) {
  interStatusPushListeners.add(handler)
  return () => interStatusPushListeners.delete(handler)
}

/* 订阅（需 WS 已登录）；返回是否已发出 */
export function subscribeIntersectionStatus(interNo) {
  const no = String(interNo ?? '').trim()
  if (!no) return false
  if (stopped || !ws || ws.readyState !== WebSocket.OPEN || !loggedIn) return false
  try {
    ws.send(JSON.stringify({ msgtype: 'subscribe', target_type: 'intersection', target_id: no }))
  } catch { return false }
  return true
}

/* 退订（关闭监视窗口时发起；连接已断则无需发送，center 断线自动清理订阅） */
export function unsubscribeIntersectionStatus(interNo) {
  const no = String(interNo ?? '').trim()
  if (!no) return false
  if (stopped || !ws || ws.readyState !== WebSocket.OPEN) return false
  try {
    ws.send(JSON.stringify({ msgtype: 'unsubscribe', target_type: 'intersection', target_id: no }))
  } catch { return false }
  return true
}

/* 注销时清空权威在线表（避免残留上一账号视角的在线态），并清除跨窗口播种数据 */
export function resetOnlineStore() {
  onlineStore.clear()
  try { localStorage.removeItem(SEED_KEY) } catch { /* 忽略 */ }
}

export function subscribeInterStatus(cb) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
