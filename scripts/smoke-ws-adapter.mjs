/* ws-adapter 冒烟测试：mock 浏览器环境，验证主↔子消息流转（per-iid ws 架构） */
const store = new Map()
globalThis.localStorage = {
  get length() { return store.size },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}

const opened = []
globalThis.window = {
  name: '',
  open: (url, name, feats) => {
    const win = { url, name, feats, closed: false, location: { href: '' }, focus() {} }
    opened.push(win)
    return win
  },
}

const wsInstances = new Map() /* url -> ws */
const WS = globalThis.WebSocket = class {
  constructor(url) {
    this.url = url
    this.sent = []
    this._closed = false
    wsInstances.set(url, this)
    setTimeout(() => this.onopen && this.onopen(), 0)
  }
  send(d) { this.sent.push(JSON.parse(d)) }
  close() { this._closed = true; this.onclose && this.onclose() }
}
WS.OPEN = 1

globalThis.location = { search: '?iid=12&tk=TK1' }
globalThis.document = { title: '' }

const wa = await import('../src/utils/ws-adapter.js')

const staticData = {
  manufacturer: '测试厂家',
  roads: [
    { key: 'N', label: '北', deg: 0, name: '北路段', inLanes: 2, outLanes: 1, lanesTurns: [['left', 'straight'], ['straight']], crosswalk: true, pedSignal: true },
    { key: 'E', label: '东', deg: 90, name: '东路段', inLanes: 1, outLanes: 1, lanesTurns: [['straight']], crosswalk: true, pedSignal: false },
  ],
  stages: [{ no: 1, moves: [{ dir: 'E', turn: 'straight' }], ped: ['N'], time: 30 }],
}

const results = []
const t = (name, ok) => { results.push([name, ok]); console.log((ok ? 'PASS' : 'FAIL') + ' ' + name) }

/* connectMaster 仅建 Channel，不建 ws */
wa.connectMaster()
await new Promise((r) => setTimeout(r, 20))
t('connectMaster 不建 ws（按需创建）', wsInstances.size === 0)

/* 打开子窗口 → 为该路口创建独立 ws */
wa.openIntersectionPanel({ iid: 12, name: '测试路口', staticData })
await new Promise((r) => setTimeout(r, 20))
t('window.open 弹出子窗口(popup 隐藏地址栏)', opened.length === 1 && /popup=yes/.test(opened[0].feats) && /location=no/.test(opened[0].feats))
t('URL 不暴露接口参数（iid/tk 走 window.name）', opened[0].url.indexOf('?') < 0 && /^isp-panel-12-\d{6,}$/.test(opened[0].name))
t('静态渠化已暂存 localStorage', [...store.keys()].some((k) => k.startsWith('isp:panel:12:')))

/* per-iid ws 验证 */
const ws12 = [...wsInstances.values()].find((w) => /\/12/.test(w.url))
t('为路口 12 创建独立 ws', !!ws12)
t('ws hello 携带 iid', ws12 && ws12.sent.some((m) => m.msgtype === 'hello' && m.iid === '12'))

/* 模拟子窗口加载 */
globalThis.window.name = opened[0].name
globalThis.location.search = ''
const init = wa.initChild()
t('子端回读 iid', init.iid === '12')
t('子端回读路口名称', init.name === '测试路口')
t('子端回读静态渠化', init.staticData?.manufacturer === '测试厂家' && init.staticData?.roads?.length === 2)
t('子窗口标题=路口名称', document.title === '测试路口')

/* 子→主 控制上行 + 主代发 ws + ack 回配 */
wa.bindChildAck()
const ackPromise = wa.childSendControl({ cmd: 'step' })
await new Promise((r) => setTimeout(r, 20))
const ctrl = ws12.sent.find((m) => m.msgtype === 'control')
t('控制命令经对应路口 ws 代发', !!ctrl && ctrl.cmd === 'step' && ctrl.iid === '12')
ws12.onmessage({ data: JSON.stringify({ msgtype: 'control-ack', seq: ctrl.seq, ok: true, data: { done: 1 } }) })
const ack = await ackPromise
t('ack 回配到子端 Promise', ack?.done === 1)

/* 主→子 动态数据广播 */
let gotState = null
wa.onChildDynamic((d) => { gotState = d })
ws12.onmessage({ data: JSON.stringify({ msgtype: 'state', iid: 12, data: { countdown: 27, stage: { no: 1 } } }) })
await new Promise((r) => setTimeout(r, 20))
t('动态数据广播到子端', gotState?.countdown === 27)

/* 方案号列表 */
let gotPlans = null
wa.onChildPlans((list) => { gotPlans = list })
ws12.onmessage({ data: JSON.stringify({ msgtype: 'plan-list', iid: 12, plans: ['P-01', 'P-02', 'P-03'] }) })
await new Promise((r) => setTimeout(r, 20))
t('方案号列表经主端广播到子端', Array.isArray(gotPlans) && gotPlans.length === 3 && gotPlans[1] === 'P-02')

/* ws 连接状态：子端上线握手时补发当前状态 */
let gotWsStatus = null
wa.onChildWsStatus((status) => { gotWsStatus = status })
/* 模拟子窗口重新发送 child-hello（模拟子窗口加载完成后握手） */
const ch = new BroadcastChannel('isp-signal-link')
ch.postMessage({ msgtype: 'child-hello', iid: '12', tk: '' })
await new Promise((r) => setTimeout(r, 50))
ch.close()
t('子端握手时补发 ws 连接状态', gotWsStatus === 'connected')

/* 同路口再打开 → 复用单例 */
wa.openIntersectionPanel({ iid: 12, name: '测试路口', staticData })
await new Promise((r) => setTimeout(r, 20))
t('同路口复用窗口（不新开/不改地址）', opened.length === 1 && opened[0].location.href === '')

/* 打开第二个路口 → 新建第二条 ws */
wa.openIntersectionPanel({ iid: 34, name: '第二路口', staticData })
await new Promise((r) => setTimeout(r, 20))
t('第二路口新开窗口', opened.length === 2)
const ws34 = [...wsInstances.values()].find((w) => /\/34/.test(w.url))
t('为路口 34 创建第二条独立 ws', !!ws34)
t('两条 ws 各自 hello', ws12.sent.some((m) => m.iid === '12') && ws34.sent.some((m) => m.iid === '34'))

/* 应用模式 detached 启动（chrome --app） */
globalThis.location.search = '?iid=12'
globalThis.window.name = ''
document.title = ''
const waDetached = await import('../src/utils/ws-adapter.js?detached')
const dInit = waDetached.initChild()
t('应用模式子端仅有 iid（无 nonce）', dInit.iid === '12' && dInit.tk === '')
let dInitMsg = null
waDetached.onChildDynamic((d) => { if (d?.__init) dInitMsg = d })
await new Promise((r) => setTimeout(r, 50))
t('应用模式子端经 Channel 取回名称与静态渠化', dInitMsg?.name === '测试路口' && dInitMsg?.staticData?.manufacturer === '测试厂家')
t('应用模式子窗口标题=路口名称', document.title === '测试路口')
waDetached.bindChildAck()
const dAckPromise = waDetached.childSendControl({ cmd: 'step' })
await new Promise((r) => setTimeout(r, 50))
const dCtrl = ws12.sent.filter((m) => m.msgtype === 'control').pop()
t('应用模式控制命令按 tk 回配主窗口原生 iid', !!dCtrl && dCtrl.iid === '12')
ws12.onmessage({ data: JSON.stringify({ msgtype: 'control-ack', seq: dCtrl.seq, ok: true, data: { done: 2 } }) })
const dAck = await dAckPromise
t('应用模式 ack 回配子端 Promise', dAck?.done === 2)

wa.disconnectMaster()
const fails = results.filter(([, ok]) => !ok).length
console.log(`\n${results.length - fails}/${results.length} 通过`)
process.exit(fails ? 1 : 0)
