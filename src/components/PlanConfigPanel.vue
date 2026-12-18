<script setup>
/* 方案配置面板 —— 路口信号配时参数 5 步配置向导
 * 协议 11.2~11.6：调度 / 日计划 / 方案 / 阶段 / 相位
 * props:
 *   iid        路口 id
 *   panelName  路口名称
 *   staticData 监视窗口传入的渠化几何（roads）；本页再读库四张表回显，与基础系统对齐 */
import { ref, computed, nextTick, onMounted, onUnmounted } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete, setTransitionItem } from '../utils/request'
import {
  isPedGroup, lightgroupTurnKeys, signalGroupMiniLanes, signalGroupViewBox,
  laneW, laneH, lanesTotalW, miniLaneOffset, miniLaneArrowPath, miniLanesRect,
} from '../utils/signalGroupGeometry'
import { startInterStatusWs, getOnlineStore } from '../utils/interStatus'
import {
  buildChannelRoadsFromTables,
  laneWaitLeft, laneWaitStraight, straightWaitPath, leftWaitSides, leftWaitCap,
} from '../utils/channelGeometry'
import TransferDialog from './TransferDialog.vue'

const props = defineProps({
  iid: { type: [String, Number], required: true },
  panelName: { type: String, default: '' },
  staticData: { type: Object, default: null },
})
const emit = defineEmits(['close'])

/* ==================== 常量 ==================== */
const STEPS = [
  { key: 'phase', label: '相位', icon: 'M12 2a3 3 0 013 3v4a3 3 0 01-6 0V5a3 3 0 013-3zM9 11a3 3 0 013 3v4a3 3 0 01-6 0v-4a3 3 0 013-3zM15 11a3 3 0 013 3v4a3 3 0 01-6 0v-4a3 3 0 013-3z' },
  { key: 'stage', label: '阶段', icon: 'M4 6h16M4 12h16M4 18h10' },
  { key: 'scheme', label: '方案', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2' },
  { key: 'dayplan', label: '日计划', icon: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z' },
  { key: 'schedule', label: '调度', icon: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z' },
]

/* 协议 11.3 V1.19：ctrl_mode 取值 1~19（旧编码 17~51 已作废，存量旧值 list 原样返回、界面原样显示）。
   界面与传参用数字字符串 1~9 / 10~19（无补零），协议接受数字或字符串并自动归一为 2 位存储。 */
const CTRL_MODES = [
  { code: '1', label: '定周期控制' },
  { code: '2', label: '干线协调控制' },
  { code: '3', label: '感应控制' },
  { code: '4', label: '自适应控制' },
  { code: '5', label: '行人过街控制' },
  { code: '6', label: '本地自动黄闪' },
  { code: '7', label: '本地自动全红' },
  { code: '8', label: '本地自动关灯' },
  { code: '9', label: '中心黄闪' },
  { code: '10', label: '中心全红' },
  { code: '11', label: '中心关灯' },
  { code: '12', label: '中心指定阶段' },
  { code: '13', label: '中心指定方案' },
  { code: '14', label: '中心步进' },
  { code: '15', label: '中心阶段干预' },
  { code: '16', label: '本地手动黄闪' },
  { code: '17', label: '本地手动全红' },
  { code: '18', label: '本地手动步进' },
  { code: '19', label: '临时方案控制' },
]
/* 界面下拉仅展示 1~8（定周期/干线协调/感应/自适应/行人过街/本地自动黄闪·全红·关灯）；
   其余模式不在界面提供选择，但已存储值仍按 CTRL_MODES 正常显示标签 */
const CTRL_MODE_SELECTABLE = CTRL_MODES.filter(m => Number(m.code) <= 8)

const SCHEDULE_TYPES = [
  { value: 1, label: '特殊日调度' },
  { value: 2, label: '时间段周调度' },
  { value: 3, label: '周调度' },
]

const WEEKDAYS = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 7, label: '周日' },
]

/* 附录D 灯色状态表（特殊相位 phase_status） */
const LAMP_COLORS = [
  { code: 0, label: '灭灯', color: '#8a9aaa' },
  { code: 1, label: '绿灯', color: '#2fd68a' },
  { code: 2, label: '绿闪', color: '#2fd68a' },
  { code: 3, label: '黄灯', color: '#f5b800' },
  { code: 4, label: '黄闪', color: '#f5b800' },
  { code: 5, label: '全红', color: '#ff4d5e' },
  { code: 6, label: '红闪', color: '#ff4d5e' },
  { code: 7, label: '红灯', color: '#ff4d5e' },
]
const MAX_SPECIAL_PHASES = 128

/* ==================== 状态 ==================== */
const loading = ref(false)
const saving = ref(false)

/* ==================== 数据 ==================== */
const phases = ref([])        /* biz_signal_phase rows */
const stages = ref([])        /* biz_signal_stage rows */
const schemes = ref([])       /* biz_signal_scheme rows (with stages[]) */
const dayplans = ref([])      /* biz_signal_dayplan rows (with periods[]) */
const schedules = ref([])     /* biz_signal_schedule rows */
const lightgroups = ref([])   /* biz_channel_lightgroup rows (渠化灯组，用于相位选灯) */
const transitions = ref([])   /* biz_signal_stage_transition rows (§11.8) */
const phaseConflicts = ref([]) /* biz_signal_phase_conflict rows (§11.7 相位冲突) */

/* 路口序号（intersection_seq）：取自路口表 biz_intersection（协议 V1.24 收归路口表，唯一来源）；
   此处仅在面板顶部只读展示——挂载时读取该路口行，取 intersection_seq 有效值（≥1），缺失/请求失败则显示 1。
   配时各表已不再持有该列，保存时无需透传（给出亦按未知列忽略）。
   同一行的 intersection_no（12 位编号）留作上载/下载方案入口（弹窗在线校验与 WS inter_id 均用它）。 */
const intersectionSeqDisplay = ref(1)
const intersectionRow = ref(null)
async function loadIntersectionSeq() {
  const iid = Number(props.iid)
  if (!iid) return
  try {
    const res = await dbList('biz_intersection', { intersection_id: iid })
    const row = (res.rows || [])[0]
    intersectionRow.value = row || null
    const v = Number(row?.intersection_seq || 0)
    intersectionSeqDisplay.value = v >= 1 ? v : 1
  } catch (err) {
    console.warn('[方案配置] 读取路口表(路口序号)失败:', err.message || err)
    intersectionSeqDisplay.value = 1
  }
}

/* ==================== 上载/下载方案（协议 9.4.4 / 9.4.5，与基础数据管理路口列表同路径） ====================
 * 头部右上角「上载方案 / 下载方案」按钮 → 共享 TransferDialog 弹窗：渠化参数 + 方案参数
 * 两组默认全选（可整组取消），逐表一问一答（5 秒重发×3）；上载完成可确认写入数据库
 * （渠化逐表 + 方案 9 表整组覆盖），落库后刷新本页配时数据；下载为库→信号机下发
 * （方案 9 表 txn_begin/txn_commit 事务包裹）。在线校验用 interStatus 权威在线表，
 * 与路口列表入口同规则（不在线/缺编号拦截，不向 center 下发）。 */
const transfer = ref({ open: false, mode: 'upload' })
const transferIntersection = computed(() => ({
  intersection_id: Number(props.iid),
  intersection_no: String(intersectionRow.value?.intersection_no ?? '').trim(),
  intersection_name: props.panelName,
}))
function intersectionOnline() {
  const no = String(intersectionRow.value?.intersection_no ?? '').trim()
  return Number(getOnlineStore().get(no) ?? 0) === 1
}
function openTransfer(mode) {
  const verb = mode === 'download' ? '下载' : '上载'
  if (!transferIntersection.value.intersection_no) {
    toast('该路口缺少路口编号，无法' + verb, 'error')
    return
  }
  if (!intersectionOnline()) {
    toast('路口不在线，无法' + verb, 'error')
    return
  }
  transfer.value = { open: true, mode }
}
async function onTransferPersisted() {
  /* 上载落库完成 → 重新拉取配时五表 + 灯组，界面立即反映信号机侧覆盖后的数据 */
  await loadAllData()
}

/* ==================== 渠化图绘制（与 IntersectionPanel 完全一致的几何参数） ==================== */
const ROAD_DIRS = [
  { key: 'N', label: '北', deg: 0, labelRot: 90 },
  { key: 'NE', label: '东北', deg: 45, labelRot: -45 },
  { key: 'E', label: '东', deg: 90, labelRot: 0 },
  { key: 'SE', label: '东南', deg: 135, labelRot: 45 },
  { key: 'S', label: '南', deg: 180, labelRot: 90 },
  { key: 'SW', label: '西南', deg: 225, labelRot: -45 },
  { key: 'W', label: '西', deg: 270, labelRot: 0 },
  { key: 'NW', label: '西北', deg: 315, labelRot: 45 },
]
const ROAD_CX = 360
const ROAD_CY = 300
const ROAD_IN = 94
const ROAD_LEN = 150
const LANE_W = 22
const LANE_Y0 = ROAD_CY - ROAD_IN - ROAD_LEN
const LANE_Y1 = ROAD_CY - ROAD_IN
const CROSS_Y0 = LANE_Y1 - 20
const CROSS_Y1 = LANE_Y1 - 4
const LANE_CORNER_MARGIN = 36
const CW_STRIPE_W = 4
const CW_STRIPE_GAP = 4
const CW_STRIPE_PERIOD = CW_STRIPE_W + CW_STRIPE_GAP

const channelRoads = ref([])
const roads = computed(() => {
  const list = channelRoads.value.length ? channelRoads.value : (props.staticData?.roads || [])
  return list
    .map(r => {
      const meta = ROAD_DIRS.find(d => d.key === r.key) || {}
      return { inLanes: 0, outLanes: 0, ...r, label: r.label || meta.label || r.key, deg: r.deg ?? meta.deg ?? 0 }
    })
    .sort((a, b) => a.deg - b.deg)
})
const hasRoads = computed(() => roads.value.length > 0)

/* ---- 路段名（逐字全局正立，与 IntersectionPanel 一致） ---- */
const ROAD_NAME_GAP = 14
const ROAD_NAME_FS = 12
const ROAD_NAME_MIN_FS = 8
const ROAD_NAME_FORWARD = new Set(['N', 'SW', 'W', 'NW'])
function roadNameLetters(r) {
  if (!r.name) return []
  const lx = ROAD_CX - r.inLanes * LANE_W - 12
  const stopY = LANE_Y1 - 26
  const maxSpan = stopY - LANE_Y0 - 6
  const chars = [...r.name]
  const n = chars.length
  let gap = ROAD_NAME_GAP
  let fs = ROAD_NAME_FS
  if (n > 1 && (n - 1) * gap > maxSpan) {
    const k = maxSpan / ((n - 1) * gap)
    gap = Math.max(8, gap * k)
    fs = Math.max(ROAD_NAME_MIN_FS, Math.round(fs * k))
  }
  const yLast = stopY
  const yFirst = yLast - (n - 1) * gap
  const forward = ROAD_NAME_FORWARD.has(r.key)
  return chars.map((ch, i) => {
    const ly = forward ? yFirst + i * gap : yLast - i * gap
    const p = laneLocalToGlobal(r, lx, ly, laneOffset(r))
    return { ch, fs, x: Number(p.x.toFixed(1)), y: Number(p.y.toFixed(1)) }
  })
}

/* ---- 坐标换算 / 路缘石（与 IntersectionPanel 一致） ---- */
function laneLocalToGlobal(r, lx, ly, off = 0) {
  const th = (r.deg * Math.PI) / 180
  const dx = lx - ROAD_CX
  const dy = ly - off - ROAD_CY
  return {
    x: ROAD_CX + dx * Math.cos(th) - dy * Math.sin(th),
    y: ROAD_CY + dx * Math.sin(th) + dy * Math.cos(th),
  }
}
function laneAxis(r) {
  const th = (r.deg * Math.PI) / 180
  return { x: -Math.sin(th), y: Math.cos(th) }
}
function laneCurbSeg(pa, c1, c2, pb) {
  return {
    pts: [pa, c1, c2, pb],
    path: `M ${pa.x.toFixed(1)} ${pa.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)} ${c2.x.toFixed(1)} ${c2.y.toFixed(1)} ${pb.x.toFixed(1)} ${pb.y.toFixed(1)}`,
  }
}
function solveLaneLayout(list) {
  const segs = []
  const offsets = {}
  if (list.length >= 2) {
    const sorted = [...list].sort((a, b) => a.deg - b.deg)
    const K = 46
    const req = {}
    const pairs = []
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i]
      const b = sorted[(i + 1) % sorted.length]
      const ua = laneAxis(a)
      const ub = laneAxis(b)
      const cross = ua.x * ub.y - ua.y * ub.x
      const paY0 = a.outLanes === 0 && a.inLanes > 0 ? LANE_Y1 - 26 : LANE_Y1
      const pa0 = laneLocalToGlobal(a, ROAD_CX + a.outLanes * LANE_W, paY0)
      const pb0 = laneLocalToGlobal(b, ROAD_CX - b.inLanes * LANE_W, LANE_Y1)
      let s = null
      let t = null
      if (Math.abs(cross) > 1e-6) {
        const dx = pb0.x - pa0.x
        const dy = pb0.y - pa0.y
        s = (dx * ub.y - dy * ub.x) / cross
        t = (dx * ua.y - dy * ua.x) / cross
        if (s < LANE_CORNER_MARGIN) req[a.key] = Math.max(req[a.key] ?? 0, LANE_CORNER_MARGIN - s)
        if (t < LANE_CORNER_MARGIN) req[b.key] = Math.max(req[b.key] ?? 0, LANE_CORNER_MARGIN - t)
      }
      pairs.push({ a, b, ua, ub, paY0, s, t })
    }
    for (const r of list) offsets[r.key] = req[r.key] ?? 0
    for (const p of pairs) {
      const oa = offsets[p.a.key]
      const ob = offsets[p.b.key]
      const pa = laneLocalToGlobal(p.a, ROAD_CX + p.a.outLanes * LANE_W, p.paY0, oa)
      const pb = laneLocalToGlobal(p.b, ROAD_CX - p.b.inLanes * LANE_W, LANE_Y1, ob)
      let t1 = K
      let t2 = K
      if (p.s != null) {
        t1 = Math.min(K, Math.max(8, (p.s + oa) * 0.92))
        t2 = Math.min(K, Math.max(8, (p.t + ob) * 0.92))
      }
      segs.push(
        laneCurbSeg(
          pa,
          { x: pa.x + p.ua.x * t1, y: pa.y + p.ua.y * t1 },
          { x: pb.x + p.ub.x * t2, y: pb.y + p.ub.y * t2 },
          pb
        )
      )
    }
  }
  return { segs, offsets }
}
const laneLayout = computed(() => solveLaneLayout(roads.value))
function laneOffset(r) { return laneLayout.value.offsets[r.key] ?? 0 }
function laneCurbs() { return laneLayout.value.segs.map(s => s.path) }

/* ---- 车道转向箭头（城市交通标准组合画法，与 IntersectionPanel 一致） ---- */
function laneArrowType(i, n) {
  if (n === 1) return 'straight'
  if (i === 0) return 'right'
  if (i === n - 1) return 'left'
  return 'straight'
}
function laneTurnsOf(r, i) {
  const t = r.lanesTurns?.[i]
  if (Array.isArray(t) && t.length) return t
  return [laneArrowType(i, r.inLanes)]
}
function laneTurnArrowPath(xi, types, ybMax) {
  const ya = LANE_Y0 + 44
  let yb = LANE_Y0 + 87
  if (ybMax != null) yb = Math.min(yb, ybMax)
  yb = Math.max(yb, ya + 30)
  const has = (t) => types.indexOf(t) >= 0
  const L = has('left')
  const R = has('right')
  const U = has('uturn')
  const S = has('straight') || (!L && !R && !U)
  const GAP = 14
  const LAT = 9
  const rad = 4
  const needGap = S && (L || R || U)
  const turnTop = needGap ? yb - GAP : yb
  const yBr = turnTop - 4
  const ySplit = yBr - 10
  const yUt = Math.max(turnTop - rad - (U && L ? 18 : 0), ya + 12)
  let shaftEnd = ya
  if (S) shaftEnd = Math.max(shaftEnd, yb)
  if (L || R) shaftEnd = Math.max(shaftEnd, ySplit)
  if (U) shaftEnd = Math.max(shaftEnd, yUt)
  const seg = [`M ${xi} ${ya} L ${xi} ${shaftEnd}`]
  if (S) seg.push(`M ${xi - 4} ${yb - 7} L ${xi} ${yb} L ${xi + 4} ${yb - 7}`)
  if (L) {
    seg.push(
      `M ${xi} ${ySplit} Q ${xi} ${yBr} ${xi + LAT} ${yBr}`,
      `M ${xi + LAT - 4} ${yBr - 4} L ${xi + LAT} ${yBr} L ${xi + LAT - 4} ${yBr + 4}`
    )
  }
  if (R) {
    seg.push(
      `M ${xi} ${ySplit} Q ${xi} ${yBr} ${xi - LAT} ${yBr}`,
      `M ${xi - LAT + 4} ${yBr - 4} L ${xi - LAT} ${yBr} L ${xi - LAT + 4} ${yBr + 4}`
    )
  }
  if (U) {
    const apex = yUt + rad
    seg.push(
      `M ${xi} ${yUt} Q ${xi} ${apex} ${xi + rad} ${apex} Q ${xi + 2 * rad} ${apex} ${xi + 2 * rad} ${yUt} L ${xi + 2 * rad} ${yUt - 10}`,
      `M ${xi + 2 * rad - 2.5} ${yUt - 6} L ${xi + 2 * rad} ${yUt - 10} L ${xi + 2 * rad + 2.5} ${yUt - 6}`
    )
  }
  return seg.join(' ')
}

/* ---- 灯组在渠化图上的位置（按 approach + lane index 定位到停止线处） ---- */
const LIGHT_CROSSWALK_GAP = 6
const APPROACH_LABELS = { 1: '北', 2: '东北', 3: '东', 4: '东南', 5: '南', 6: '西南', 7: '西', 8: '西北' }
const LIGHTGROUP_TYPES = {
  10: '圆盘灯', 21: '直行灯', 22: '左转灯', 23: '右转灯',
  30: '非机动车灯', 32: '非机动车左转灯',
  40: '一次过街人行灯', 41: '二次过街-进口', 42: '二次过街-出口',
  50: '车道信号灯', 61: '有轨直行', 62: '有轨左转', 63: '有轨右转',
  70: '公交信号灯', 80: '掉头信号灯', 99: '其他',
}

function lightgroupPositions() {
  const result = []
  for (const lg of lightgroups.value) {
    const rk = approachToRoadKey(lg.approach)
    const r = roads.value.find(rd => rd.key === rk)
    if (!r) continue
    const ped = isPedGroup(lg.type)
    let localX, localY
    if (ped) {
      const cwY = (CROSS_Y0 + CROSS_Y1) / 2
      if (lg.type === 40) {
        localX = ROAD_CX
      } else if (lg.type === 41) {
        localX = ROAD_CX - r.inLanes * LANE_W + LANE_W * 0.5
      } else {
        localX = ROAD_CX + r.outLanes * LANE_W - LANE_W * 0.5
      }
      localY = cwY
    } else {
      if (!r.inLanes) continue
      const inLaneNos = r.inLaneNos || []
      const firstLaneNo = lg.lane_nos?.[0]
      const laneIdx = firstLaneNo ? inLaneNos.indexOf(firstLaneNo) : -1
      const idx = laneIdx >= 0 ? laneIdx : 0
      const xl = ROAD_CX - r.inLanes * LANE_W
      localX = xl + (idx + 0.5) * LANE_W
      const bounds = miniLanesRect(signalGroupMiniLanes(lg))
      localY = CROSS_Y1 + LIGHT_CROSSWALK_GAP - bounds.y + 0.5
    }
    const p = laneLocalToGlobal(r, localX, localY, laneOffset(r))
    result.push({
      ...lg,
      roadKey: rk,
      x: p.x,
      y: p.y,
      deg: r.deg,
      turns: ped ? [] : (Math.cos(r.deg * Math.PI / 180) < 0 ? [...lightgroupTurnsOrdered(lg)].reverse() : lightgroupTurnsOrdered(lg)),
      pedType: ped ? lg.type : 0,
    })
  }
  return result
}

function approachToRoadKey(n) {
  const map = { 1: 'N', 2: 'NE', 3: 'E', 4: 'SE', 5: 'S', 6: 'SW', 7: 'W', 8: 'NW' }
  return map[n] || null
}

function lightgroupTurns(lg) {
  const rk = approachToRoadKey(lg.approach)
  const r = roads.value.find(rd => rd.key === rk)
  if (!r || !r.inLanes) return []
  const inLaneNos = r.inLaneNos || []
  const turnSet = new Set()
  const nos = lg.lane_nos || []
  for (const no of nos) {
    const idx = inLaneNos.indexOf(no)
    if (idx >= 0 && idx < r.inLanes) {
      for (const t of laneTurnsOf(r, idx)) turnSet.add(t)
    }
  }
  return [...turnSet]
}

function lightgroupTurnsOrdered(lg) {
  const rk = approachToRoadKey(lg.approach)
  const r = roads.value.find(rd => rd.key === rk)
  if (!r || !r.inLanes) return []
  const inLaneNos = r.inLaneNos || []
  const laneNos = [...(lg.lane_nos || [])].sort((a, b) => b - a)
  const seen = new Set()
  const ordered = []
  for (const no of laneNos) {
    const idx = inLaneNos.indexOf(no)
    if (idx >= 0 && idx < r.inLanes) {
      for (const t of laneTurnsOf(r, idx)) {
        if (!seen.has(t)) { seen.add(t); ordered.push(t) }
      }
    }
  }
  return ordered
}

/* ---- 斑马线 ---- */
function crosswalkStripes(r) {
  const y = CROSS_Y0
  const h = CROSS_Y1 - CROSS_Y0
  const xL = ROAD_CX - r.inLanes * LANE_W
  const xR = ROAD_CX + r.outLanes * LANE_W
  const seg = (a, b) => {
    const w = b - a
    if (w <= 0) return []
    const n = Math.max(1, Math.floor((w + CW_STRIPE_GAP) / CW_STRIPE_PERIOD))
    const total = n * CW_STRIPE_W + (n - 1) * CW_STRIPE_GAP
    const s0 = a + (w - total) / 2
    return Array.from({ length: n }, (_, i) => ({ x: s0 + i * CW_STRIPE_PERIOD, y, w: CW_STRIPE_W, h }))
  }
  if (r.pedMode === 'two') return [...seg(xL, ROAD_CX), ...seg(ROAD_CX, xR)]
  return seg(xL, xR)
}

/* ---- viewBox（与 IntersectionPanel 的 computeLaneBounds 一致） ---- */
function computeLaneBounds(list, layout) {
  const pts = []
  for (const r of list) {
    const off = layout.offsets[r.key] ?? 0
    const xIn = ROAD_CX - Math.max(r.inLanes, 1) * LANE_W
    const xOut = ROAD_CX + Math.max(r.outLanes, 1) * LANE_W
    const rects = [
      [xIn, LANE_Y0, xOut, LANE_Y1],
      [xIn - 27, LANE_Y0 + 19, xIn - 5, LANE_Y0 + 69],
      [xOut + 5, LANE_Y0 + 19, xOut + 27, LANE_Y0 + 69],
    ]
    for (const [x0, y0, x1, y1] of rects) {
      pts.push(
        laneLocalToGlobal(r, x0, y0, off),
        laneLocalToGlobal(r, x1, y0, off),
        laneLocalToGlobal(r, x0, y1, off),
        laneLocalToGlobal(r, x1, y1, off)
      )
    }
  }
  if (!pts.length) return { x: 0, y: 0, w: 720, h: 600 }
  const xs = pts.map(p => p.x)
  const ys = pts.map(p => p.y)
  const x = Math.min(...xs) - 12
  const y = Math.min(...ys) - 12
  return { x, y, w: Math.max(...xs) - x + 12, h: Math.max(...ys) - y + 12 }
}
const laneVB = computed(() => computeLaneBounds(roads.value, laneLayout.value))
const laneVBStr = computed(() => {
  const v = laneVB.value
  return `${v.x.toFixed(0)} ${v.y.toFixed(0)} ${v.w.toFixed(0)} ${v.h.toFixed(0)}`
})

/* ==================== Toast ==================== */
const toastMsg = ref('')
const toastType = ref('success')
const toastVisible = ref(false)
let toastTimer = null
function toast(msg, type = 'success') {
  toastMsg.value = msg
  toastType.value = type
  toastVisible.value = true
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastVisible.value = false }, 3000)
}

/* ==================== 删除引用阻断模态弹窗（协议 11.1）====================
 * 删除日计划 / 方案 / 阶段 / 相位时，若被同路口下游配置引用，后端返回
 * {code:-1, msg:"该...已被...引用，不能删除"}，前端以模态弹窗原样显示该 msg，
 * 需用户显式确认后才关闭（替代原生 alert，保持与设计系统一致）。 */
const blockModalVisible = ref(false)
const blockModalMsg = ref('')
const blockModalOkRef = ref(null)
function showBlockModal(msg) {
  blockModalMsg.value = String(msg == null ? '' : msg)
  blockModalVisible.value = true
  nextTick(() => { blockModalOkRef.value?.focus() })
}
function closeBlockModal() {
  blockModalVisible.value = false
}
function onBlockModalKeydown(e) {
  if (e.key === 'Escape') { e.stopPropagation(); closeBlockModal() }
}

/* ==================== 数据加载 ==================== */
async function loadAllData() {
  loading.value = true
  try {
    const iid = Number(props.iid)
    const [phaseRes, stageRes, schemeRes, dayplanRes, scheduleRes, lgRes, transitionRes, pcRes, roadRes, laneRes, crossRes] = await Promise.all([
      dbList('biz_signal_phase', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_signal_stage', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_signal_scheme', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_signal_dayplan', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_signal_schedule', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_lightgroup', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_signal_stage_transition', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_signal_phase_conflict', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_roadseg', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_lane', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_crosswalk', { intersection_id: iid }).catch(() => ({ rows: [] })),
    ])
    // Fallback: if new table empty, try old table name
    let phaseRows = phaseRes.rows || []
    if (!phaseRows.length) {
      const fallbackRes = await dbList('biz_signal_group', { intersection_id: iid }).catch(() => ({ rows: [] }))
      phaseRows = fallbackRes.rows || []
    }
    phases.value = phaseRows.map(normalizePhase)
    stages.value = (stageRes.rows || []).map(normalizeStage)
    schemes.value = (schemeRes.rows || []).map(normalizeScheme)
    console.log('[方案配置] 加载方案数据:', { phases: phases.value.length, stages: stages.value.length, schemes: schemes.value.length, rawScheme: schemeRes.rows?.[0] })
    dayplans.value = (dayplanRes.rows || []).map(normalizeDayplan)
    schedules.value = (scheduleRes.rows || []).map(normalizeSchedule)
    lightgroups.value = (lgRes.rows || []).map(r => ({
      group_no: Number(r.group_no),
      approach: Number(r.approach),
      type: Number(r.type),
      turn: Number(r.turn) || 1,   /* V1.38 灯组转向 1~15，存量缺省 1=直行 */
      lane_nos: parseJsonArray(r.lane_nos),
    }))
    const built = buildChannelRoadsFromTables(
      roadRes.rows || [], laneRes.rows || [], crossRes.rows || [], lgRes.rows || [],
    )
    channelRoads.value = built.length ? built : (props.staticData?.roads || [])
    transitions.value = (transitionRes.rows || []).map(r => ({
      transition_id: Number(r.transition_id),
      stage_no: Number(r.stage_no),
      transitions: parseTransPairs(r.transitions),
    }))
    phaseConflicts.value = (pcRes.rows || []).map(r => ({
      conflict_id: Number(r.conflict_id),
      phase_id: Number(r.phase_id),
      phase_no: Number(r.phase_no),
      conflict_phases: parseJsonArray(r.conflict_phases),
    }))
    buildPcState()
    if (schemes.value.length && !activeSchemeId.value) {
      selectScheme(schemes.value[0])
    }
    if (dayplans.value.length && !activeDayplanId.value && !dayplanForm.value) {
      selectDayplan(dayplans.value[0])
    }
    if (schedules.value.length && !activeScheduleId.value && !scheduleForm.value) {
      selectSchedule(schedules.value[0])
    }
  } catch (err) {
    console.error('[方案配置] 数据加载失败:', err)
    toast('数据加载失败: ' + (err.message || err), 'error')
  }
  loading.value = false
}

function parseJsonArray(v) {
  if (Array.isArray(v)) return v.map(Number)
  if (typeof v === 'string' && v.trim()) {
    try { return JSON.parse(v).map(Number) } catch { return [] }
  }
  return []
}

/* 过渡约束子表为嵌套二元数组 [[dest,val],...]：不能复用 parseJsonArray 的 .map(Number)
 * （子数组经 Number([d,v]) 变 NaN，导致界面全部误显"直接跳转 0"）。
 * 按元素保留二元结构并逐值数字化；V1.35 对象形态仅作防御兼容。 */
function parseTransPairs(v) {
  let arr = v
  if (typeof v === 'string') {
    if (!v.trim()) return []
    try { arr = JSON.parse(v) } catch { return [] }
  }
  if (!Array.isArray(arr)) return []
  return arr.map(p => {
    if (Array.isArray(p) && p.length >= 2) return [Number(p[0]) || 0, Number(p[1]) || 0]
    if (p && typeof p === 'object') return [Number(p.target_stage_no) || 0, Number(p.constraint_value) || 0]
    return null
  }).filter(Boolean)
}

function normalizePhase(r) {
  return {
    phase_id: Number(r.phase_id ?? r.group_id),
    phase_no: Number(r.phase_no ?? r.group_no),
    phase_name: r.phase_name || r.group_name || '',
    green_flash_time: Number(r.green_flash_time || 0),
    max_green: Number(r.max_green || 0),
    min_green: Number(r.min_green || 0),
    yellow_time: Number(r.yellow_time || 0),
    allred_time: Number(r.allred_time || 0),
    red_flash_time: Number(r.red_flash_time || 0),
    max_green2: Number(r.max_green2 || 0),
    ext_green_time: Number(r.ext_green_time || 0),
    lightgroups: Array.isArray(r.lightgroups) ? r.lightgroups.map(Number) : [],
  }
}
function normalizeStage(r) {
  const rawPhases = Array.isArray(r.phases) ? r.phases
    : Array.isArray(r.lights) ? r.lights : []
  return {
    stage_id: Number(r.stage_id),
    stage_no: Number(r.stage_no),
    stage_name: r.stage_name || '',
    feature: Number(r.feature || 0),
    phases: rawPhases.map(p => ({
      phase_no: Number(p.phase_no ?? p.group_no),
      early_start: Number(p.early_start || 0),
      late_end: Number(p.late_end || 0),
    })),
  }
}
function normalizeScheme(r) {
  let rawStages = r.stages
  if (typeof rawStages === 'string') { try { rawStages = JSON.parse(rawStages) } catch { rawStages = [] } }
  if (!Array.isArray(rawStages)) rawStages = []
  let rawSpecial = r.special_phases
  if (typeof rawSpecial === 'string') { try { rawSpecial = JSON.parse(rawSpecial) } catch { rawSpecial = [] } }
  if (!Array.isArray(rawSpecial)) rawSpecial = []
  return {
    scheme_id: Number(r.scheme_id),
    scheme_no: Number(r.scheme_no),
    scheme_name: r.scheme_name || '',
    cycle_len: Number(r.cycle_len || 0),
    coord_stage_no: Number(r.coord_stage_no ?? r.coord_phase_no ?? 0),
    coord_phase_diff: Number(r.coord_phase_diff || 0),
    stages: rawStages.map(s => ({
      _sid: ++_schemeUid,
      scheme_stage_id: Number(s.scheme_stage_id),
      stage_no: Number(s.stage_no),
      stage_time: Number(s.stage_time ?? s.green_time ?? 0),
      stage_type: Number(s.stage_type || 16),
      ext_flag: Number(s.ext_flag || 0),
      green_flash_time: Number(s.green_flash_time || 0),
      yellow_time: Number(s.yellow_time || 0),
      allred_time: Number(s.allred_time || 0),
      red_flash_time: Number(s.red_flash_time || 0),
      min_green: Number(s.min_green || 0),
      max_green: Number(s.max_green || 0),
      max_green2: Number(s.max_green2 || 0),
      ext_green_time: Number(s.ext_green_time || 0),
    })),
    special_phases: rawSpecial.map(sp => ({
      phase_no: Number(sp.phase_no),
      phase_status: Number(sp.phase_status || 0),
    })),
  }
}
/* ctrl_mode 归一：后端存储为 2 位字符串（list 返回 "01"~"19" 或数字），
   界面统一用无补零数字字符串，选中/标签按该形态比较 */
function normCtrlMode(v) {
  if (v == null) return ''
  if (typeof v === 'number') return String(v)
  const s = String(v).trim()
  return /^\d{2}$/.test(s) ? String(Number(s)) : s
}
function normalizeDayplan(r) {
  return {
    dayplan_id: Number(r.dayplan_id),
    dayplan_no: Number(r.dayplan_no),
    dayplan_name: r.dayplan_name || '',
    periods: Array.isArray(r.periods) ? r.periods.map(p => ({
      start_time: p.start_time || '00:00',
      scheme_no: Number(p.scheme_no || 0),
      ctrl_mode: normCtrlMode(p.ctrl_mode) || '1',
    })) : [],
  }
}
function normalizeSchedule(r) {
  return {
    schedule_id: Number(r.schedule_id),
    schedule_no: Number(r.schedule_no),
    schedule_name: r.schedule_name || '',
    schedule_type: Number(r.schedule_type || 3),
    start_md: r.start_md || '01-01',
    end_md: r.end_md || '12-31',
    weekday: Number(r.weekday || 0),
    dayplan_no: Number(r.dayplan_no || 0),
  }
}

/* 共生路口（绑定同一信号机）编号空间：共生路口共用一张编号表且编号不重复，
   新增时默认号取组内已用号的下一个空号。挂载时读取同信号机的兄弟路口，
   汇总其相位/阶段/方案/日计划/调度已用号，供各 addX/batchGenerate 计算默认号。 */
const siblingNos = ref({ phase: [], stage: [], scheme: [], dayplan: [], schedule: [] })
let _siblingLoadedFor = 0
async function loadSiblingNos() {
  const iid = Number(props.iid)
  if (!iid || _siblingLoadedFor === iid) return
  _siblingLoadedFor = iid
  const empty = { phase: [], stage: [], scheme: [], dayplan: [], schedule: [] }
  try {
    const rel = await dbList('biz_signal_intersection', { intersection_id: iid })
    const signalId = Number((rel.rows || [])[0]?.signal_id || 0)
    if (!signalId) { siblingNos.value = empty; return }
    const grp = await dbList('biz_signal_intersection', { signal_id: signalId })
    const sibs = (grp.rows || []).map(r => Number(r.intersection_id)).filter(x => x > 0 && x !== iid)
    if (!sibs.length) { siblingNos.value = empty; return }
    const tables = [
      ['phase', 'biz_signal_phase', 'phase_no'],
      ['stage', 'biz_signal_stage', 'stage_no'],
      ['scheme', 'biz_signal_scheme', 'scheme_no'],
      ['dayplan', 'biz_signal_dayplan', 'dayplan_no'],
      ['schedule', 'biz_signal_schedule', 'schedule_no'],
    ]
    const acc = { phase: [], stage: [], scheme: [], dayplan: [], schedule: [] }
    const jobs = []
    for (const sid of sibs) {
      for (const [key, tbl, col] of tables) {
        jobs.push(dbList(tbl, { intersection_id: sid }).catch(() => ({ rows: [] })).then(r => {
          for (const row of (r.rows || [])) { const v = Number(row[col]); if (v > 0) acc[key].push(v) }
        }))
      }
    }
    await Promise.all(jobs)
    siblingNos.value = acc
  } catch (e) { siblingNos.value = empty }
}
function mergeSiblingNos(usedNos, kind) {
  for (const no of (siblingNos.value[kind] || [])) usedNos.add(no)
  return usedNos
}

onMounted(() => {
  /* 在线态 WS（本子窗口独立连接）：登录后自动全量查询，供上载/下载方案的在线校验；
     上载/下载传输复用同一条连接（弹窗内 startInterStatusWs 幂等） */
  startInterStatusWs()
  loadAllData(); loadIntersectionSeq(); loadSiblingNos()
})

/* ==================== 相位：从路口图拖拽灯组 ==================== */
const dragLightgroup = ref(null)
const dragOverGroupId = ref(null)
const dragGhost = ref({ show: false, x: 0, y: 0, label: '' })
const settingsPopupGroupId = ref(null)
const stageSettingsPopupId = ref(null)
const dragOverStageId = ref(null)
const dragSignalGroupNo = ref(null)
const dragStageNo = ref(null)
const dragOverScheme = ref(false)
const schemeSettingsStageId = ref(null)
let _schemeUid = 0

const assignedLightgroups = computed(() => {
  const s = new Set()
  for (const g of phases.value) for (const no of (g.lightgroups || [])) s.add(no)
  return s
})

const TURN_LABELS = { straight: '直行', left: '左转', right: '右转', uturn: '掉头' }

function lightgroupByNo(no) {
  return lightgroups.value.find(lg => lg.group_no === no)
}
function lightgroupTurnLabel(lg) {
  /* V1.38：灯组转向名（turn 1~15），不再按控制车道转向推导 */
  return lightgroupTurnKeys(lg).map(t => TURN_LABELS[t] || t).join(' ')
}
function lightgroupTurnLabelByNo(no) {
  const lg = lightgroupByNo(no)
  return lg ? lightgroupTurnLabel(lg) : '?'
}
function chipLaneData(lno) {
  const lg = lightgroupByNo(lno)
  if (!lg) return []
  return signalGroupMiniLanes(lg)
}
function phaseChipDeg(lno) {
  const key = approachToRoadKey(lightgroupByNo(lno)?.approach)
  return roads.value.find(r => r.key === key)?.deg ?? ROAD_DIRS.find(r => r.key === key)?.deg ?? 0
}
function phaseChipViewBox(lno) {
  return signalGroupViewBox(lightgroupByNo(lno))
}
function phaseChipLabel(lno) {
  const lg = lightgroupByNo(lno)
  if (!lg) return `灯组 ${lno}`
  return `灯组 ${lno}，${chipIsPed(lno) ? chipPedLabel(lno) : lightgroupApproachLabel(lg) + '进口 ' + lightgroupTurnLabel(lg)}`
}
function chipIsPed(lno) {
  const lg = lightgroupByNo(lno)
  return lg ? isPedGroup(lg.type) : false
}
function chipPedType(lno) {
  const lg = lightgroupByNo(lno)
  return lg ? lg.type : 40
}
function chipPedLabel(lno) {
  const lg = lightgroupByNo(lno)
  if (!lg) return ''
  const dir = lightgroupApproachLabel(lg)
  const types = { 40: '一次过街', 41: '二次过街·进口', 42: '二次过街·出口' }
  return dir + ' ' + (types[lg.type] || '行人')
}
function groupLgNos(groupNo) {
  const g = phases.value.find(g => g.phase_no === groupNo)
  return g ? (g.lightgroups || []) : []
}

/* 新增取号前实时取数（通用）：本路口指定表 + 共生路口（同信号机）兄弟路口同表，
   并集内存已用号（含未保存临时行）与挂载时兄弟快照兜底，避免缓存过期导致重号。 */
async function freshUsedNos(kind, table, col, memNos) {
  const iid = Number(props.iid)
  const used = mergeSiblingNos(new Set(memNos), kind)
  if (!iid) return used
  const pushRows = rows => {
    for (const r of (rows || [])) { const v = Number(r[col] || 0); if (v > 0) used.add(v) }
  }
  await Promise.allSettled([
    dbList(table, { intersection_id: iid }).then(r => pushRows(r.rows)).catch(() => {}),
    (async () => {
      const rel = await dbList('biz_signal_intersection', { intersection_id: iid })
      const signalId = Number((rel.rows || [])[0]?.signal_id || 0)
      if (!signalId) return
      const grp = await dbList('biz_signal_intersection', { signal_id: signalId })
      const sibs = (grp.rows || []).map(r => Number(r.intersection_id)).filter(x => x > 0 && x !== iid)
      await Promise.all(sibs.map(sid =>
        dbList(table, { intersection_id: sid }).then(r => pushRows(r.rows)).catch(() => {})
      ))
    })(),
  ])
  return used
}
async function freshPhaseUsedNos() {
  return freshUsedNos('phase', 'biz_signal_phase', 'phase_no', phases.value.map(g => g.phase_no))
}

/* ==================== 相位冲突配置（协议 11.7，V1.18） ====================
 * 相位冲突表与相位表一对一同步（后端：相位 add 同事务自动建空冲突行、delete 联动删
 * 并从其他相位集合移除该相位号），故前端仅需随 loadAllData 重载即可保持矩阵同步。
 * 冲突关系双向对称：按行提交全量集合，后端同事务自动镜像到对方集合。
 * 界面：N×N 矩阵（行=相位，列=冲突相位，按相位表顺序自左向右、自上而下）；
 * 交互：点击单元格直接切换冲突关系并即时落库（乐观更新，失败回滚提示）。 */
const sgTab = ref('phase')           /* 'phase' 相位配置 | 'pconflict' 相位冲突配置 */
const matrixPhases = computed(() => phases.value.filter(g => g.phase_id > 0))
const pcSets = ref({})               /* 当前集合：phase_no -> Set（与后端保持一致） */
let _pcSaveChain = Promise.resolve() /* 串行化落库，避免并发覆盖同一行的全量集合 */

function buildPcState() {
  const work = {}
  for (const p of matrixPhases.value) work[p.phase_no] = new Set()
  for (const r of phaseConflicts.value) {
    if (!work[r.phase_no]) work[r.phase_no] = new Set()
    for (const n of (r.conflict_phases || [])) work[r.phase_no].add(n)
  }
  pcSets.value = work
}
function pcIsOn(a, b) {
  const s = pcSets.value[a]
  return !!s && s.has(b)
}
function pcToggle(a, b) {
  if (a === b) return                 /* 协议：conflict_phase_no 不得等于自身 phase_no */
  const sa = pcSets.value[a]
  const sb = pcSets.value[b]
  if (!sa || !sb) return
  const on = !sa.has(b)
  /* 乐观更新（双向对称，本地同步镜像），落库失败时回滚 */
  if (on) { sa.add(b); sb.add(a) } else { sa.delete(b); sb.delete(a) }
  pcSets.value = { ...pcSets.value }  /* 整体替换触发响应式 */
  _pcSaveChain = _pcSaveChain.then(() => persistPcToggle(a, b, on)).catch(() => {})
}
async function persistPcToggle(a, b, on) {
  const iid = Number(props.iid)
  const set = [...(pcSets.value[a] || [])].sort((x, y) => x - y)
  const row = phaseConflicts.value.find(r => r.phase_no === a)
  try {
    if (row) {
      await dbUpdate('biz_signal_phase_conflict', { phase_id: row.phase_id }, {
        conflict_phases: set,
      })
    } else {
      /* 补建（协议 11.7 add 为补建语义；正常相位 add 已自动建行，此处兜底历史数据） */
      const res = await dbAdd('biz_signal_phase_conflict', {
        intersection_id: iid, phase_no: a,
        conflict_phases: set,
      })
      const ph = matrixPhases.value.find(p => p.phase_no === a)
      phaseConflicts.value.push({
        conflict_id: Number(res.conflict_id || 0),
        phase_id: ph ? ph.phase_id : 0,
        phase_no: a, conflict_phases: set,
      })
    }
  } catch (err) {
    /* 落库失败：回滚乐观更新 */
    const sa = pcSets.value[a]
    const sb = pcSets.value[b]
    if (sa && sb) { if (on) { sa.delete(b); sb.delete(a) } else { sa.add(b); sb.add(a) } }
    pcSets.value = { ...pcSets.value }
    toast('相位冲突保存失败: ' + (err.message || err), 'error')
  }
}

async function addPhase() {
  const usedNos = await freshPhaseUsedNos()
  let nextNo = 1
  while (usedNos.has(nextNo)) nextNo++
  const tempId = -Date.now()
  phases.value.push({
    phase_id: tempId, phase_no: nextNo, phase_name: '相位' + nextNo,
    green_flash_time: 3, max_green: 60, min_green: 15,
    yellow_time: 3, allred_time: 2, red_flash_time: 0, max_green2: 0, ext_green_time: 0,
    lightgroups: [],
  })
}

async function batchGeneratePhases() {
  if (!lightgroups.value.length) return
  const iid = Number(props.iid)
  const existingLgNos = new Set()
  for (const g of phases.value) for (const no of (g.lightgroups || [])) existingLgNos.add(no)
  const unassigned = lightgroups.value.filter(lg => !existingLgNos.has(lg.group_no))
  if (!unassigned.length) return toast('所有灯组已分配', 'error')
  const usedNos = mergeSiblingNos(new Set(phases.value.map(g => g.phase_no)), 'phase')
  let nextNo = 1
  const toAdd = []
  for (const lg of unassigned) {
    while (usedNos.has(nextNo)) nextNo++
    usedNos.add(nextNo)
    const dir = lightgroupApproachLabel(lg)
    const typeName = lightgroupTypeLabel(lg)
    toAdd.push({
      intersection_id: iid, phase_no: nextNo,
      phase_name: dir + typeName,
      green_flash_time: 3, max_green: 60, min_green: 15,
      yellow_time: 3, allred_time: 2, red_flash_time: 0, max_green2: 0, ext_green_time: 0,
      lightgroups: [lg.group_no],
    })
    nextNo++
  }
  try {
    for (const item of toAdd) {
      await dbAdd('biz_signal_phase', item)
    }
    toast(`已生成 ${toAdd.length} 个相位`)
    await loadAllData()
  } catch (err) {
    toast('批量生成失败: ' + (err.message || err), 'error')
  }
}

/* --- 自定义鼠标拖拽（SVG灯组 → 相位卡片） --- */
let _dragMoveH = null, _dragUpH = null
function onMarkerMouseDown(ev, lg) {
  ev.preventDefault()
  ev.stopPropagation()
  dragLightgroup.value = lg
  dragGhost.value = { show: true, x: ev.clientX, y: ev.clientY, label: '#' + lg.group_no + ' ' + lightgroupTurnLabel(lg) }
  _dragMoveH = (e) => {
    e.preventDefault()
    dragGhost.value.x = e.clientX
    dragGhost.value.y = e.clientY
    const ghostEl = document.querySelector('.sg-ghost')
    if (ghostEl) ghostEl.style.display = 'none'
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (ghostEl) ghostEl.style.display = ''
    const card = el?.closest?.('[data-group-id]')
    dragOverGroupId.value = card ? Number(card.dataset.groupId) : null
  }
  _dragUpH = async (e) => {
    document.removeEventListener('mousemove', _dragMoveH)
    document.removeEventListener('mouseup', _dragUpH)
    dragGhost.value.show = false
    const lg2 = dragLightgroup.value
    dragLightgroup.value = null
    const gid = dragOverGroupId.value
    dragOverGroupId.value = null
    if (!lg2 || gid == null) return
    const g = phases.value.find(g => g.phase_id === gid)
    if (!g || g.lightgroups.includes(lg2.group_no)) return
    g.lightgroups.push(lg2.group_no)
    await autoSavePhase(g)
  }
  document.addEventListener('mousemove', _dragMoveH)
  document.addEventListener('mouseup', _dragUpH)
}

/* --- 相位卡片拖拽到阶段卡片 --- */
let _sgDragMoveH = null, _sgDragUpH = null
function onPhaseCardMouseDown(ev, g) {
  if (ev.target.closest('.act-settings, .act-edit, .act-del, .sg-settings-popup, input, select, textarea')) return
  ev.preventDefault()
  dragSignalGroupNo.value = g.phase_no
  dragGhost.value = { show: true, x: ev.clientX, y: ev.clientY, label: g.phase_name || '相位#' + g.phase_no }
  _sgDragMoveH = (e) => {
    dragGhost.value.x = e.clientX
    dragGhost.value.y = e.clientY
    const el = document.elementFromPoint(e.clientX, e.clientY)
    const stageCard = el?.closest?.('[data-stage-id]')
    dragOverStageId.value = stageCard ? Number(stageCard.dataset.stageId) : null
  }
  _sgDragUpH = async (e) => {
    document.removeEventListener('mousemove', _sgDragMoveH)
    document.removeEventListener('mouseup', _sgDragUpH)
    dragGhost.value.show = false
    const gno = dragSignalGroupNo.value
    dragSignalGroupNo.value = null
    const sid = dragOverStageId.value
    dragOverStageId.value = null
    if (gno == null || sid == null) return
    await addPhaseToStage(sid, gno)
  }
  document.addEventListener('mousemove', _sgDragMoveH)
  document.addEventListener('mouseup', _sgDragUpH)
}

async function addPhaseToStage(stageId, phaseNo) {
  let stage = stages.value.find(s => s.stage_id === stageId)
  if (!stage) return
  if (stage.phases.find(p => p.phase_no === phaseNo)) {
    toast('该相位已在阶段中', 'error')
    return
  }
  const draggedPhase = phases.value.find(g => g.phase_no === phaseNo)
  if (draggedPhase && draggedPhase.lightgroups && draggedPhase.lightgroups.length) {
    const existingLgNos = new Set()
    for (const sp of stage.phases) {
      const sg = phases.value.find(g => g.phase_no === sp.phase_no)
      if (sg && sg.lightgroups) sg.lightgroups.forEach(no => existingLgNos.add(no))
    }
    const dupLgNos = draggedPhase.lightgroups.filter(no => existingLgNos.has(no))
    if (dupLgNos.length) {
      toast(`灯组 ${dupLgNos.join(', ')} 已在阶段的其他相位中，不允许重复添加`, 'error')
      return
    }
  }
  // Save temp stage to DB first if needed
  if (stage.stage_id < 0) {
    if (!stage.stage_name) stage.stage_name = '阶段' + stage.stage_no
    await autoSaveStage(stage)
    stage = stages.value.find(s => s.stage_no === stage.stage_no)
    if (!stage) return
  }
  stage.phases.push({ phase_no: phaseNo, early_start: 0, late_end: 0 })
  await autoSaveStage(stage)
  const g = phases.value.find(g => g.phase_no === phaseNo)
  toast(`相位「${g ? g.phase_name : '#' + phaseNo}」已添加到阶段「${stage.stage_name}」`)
}

async function handleStageDrop(stageId, lg) {
  let stage = stages.value.find(s => s.stage_id === stageId)
  if (!stage) return
  const iid = Number(props.iid)
  if (stage.stage_id < 0) {
    if (!stage.stage_name) stage.stage_name = '阶段' + stage.stage_no
    await autoSaveStage(stage)
    stage = stages.value.find(s => s.stage_no === stage.stage_no)
    if (!stage) return
  }
  const usedNos = mergeSiblingNos(new Set(phases.value.map(g => g.phase_no)), 'phase')
  let nextNo = 1
  while (usedNos.has(nextNo)) nextNo++
  const dir = lightgroupApproachLabel(lg)
  const typeName = lightgroupTypeLabel(lg)
  try {
    await dbAdd('biz_signal_phase', {
      intersection_id: iid, phase_no: nextNo,
      phase_name: dir + typeName,
      green_flash_time: 3, max_green: 60, min_green: 15,
      yellow_time: 3, allred_time: 2, red_flash_time: 0, max_green2: 0, ext_green_time: 0,
      lightgroups: [lg.group_no],
    })
    await loadAllData()
    stage = stages.value.find(s => s.stage_id === stage.stage_id)
    if (!stage) return
    const newPhase = phases.value.find(g => g.phase_no === nextNo)
    if (newPhase && !stage.phases.find(p => p.phase_no === newPhase.phase_no)) {
      stage.phases.push({ phase_no: newPhase.phase_no, early_start: 0, late_end: 0 })
      await autoSaveStage(stage)
    }
    toast(`灯组 #${lg.group_no} 已添加到阶段「${stage.stage_name}」`)
  } catch (err) {
    toast('添加失败: ' + (err.message || err), 'error')
  }
}

async function autoSavePhase(g) {
  if (!g.lightgroups.length) return
  const iid = Number(props.iid)
  try {
    if (g.phase_id < 0) {
      await dbAdd('biz_signal_phase', {
        intersection_id: iid, phase_no: g.phase_no, phase_name: g.phase_name,
        green_flash_time: g.green_flash_time, max_green: g.max_green, min_green: g.min_green,
        yellow_time: g.yellow_time, allred_time: g.allred_time, red_flash_time: g.red_flash_time,
        max_green2: g.max_green2, ext_green_time: g.ext_green_time,
        lightgroups: g.lightgroups,
      })
      await loadAllData()
    } else {
      await dbUpdate('biz_signal_phase', { phase_id: g.phase_id }, {
        phase_name: g.phase_name,
        green_flash_time: g.green_flash_time,
        max_green: g.max_green,
        min_green: g.min_green,
        yellow_time: g.yellow_time,
        allred_time: g.allred_time,
        red_flash_time: g.red_flash_time,
        max_green2: g.max_green2,
        ext_green_time: g.ext_green_time,
        lightgroups: g.lightgroups,
      })
    }
  } catch (err) {
    toast('保存失败: ' + (err.message || err), 'error')
  }
}

async function deletePhase(g) {
  if (!confirm(`确认删除相位「${g.phase_name || '#' + g.phase_no}」？`)) return
  if (g.phase_id < 0) {
    const i = phases.value.indexOf(g)
    if (i >= 0) phases.value.splice(i, 1)
    return
  }
  try {
    await dbDelete('biz_signal_phase', { phase_id: g.phase_id })
    toast('相位已删除')
    await loadAllData()
  } catch (err) {
    showBlockModal(err.msg || err.message || String(err))  //协议11.1 删除引用阻断：模态弹窗原样显示后端 msg
  }
}

/* ==================== Step 2: 阶段 ==================== */
const stageForm = ref(null)
const stageEditing = ref(false)

/* 阶段号 0=尚未分配可多行共存，取号仅统计 >0 的已用号 */
async function freshStageUsedNos() {
  return freshUsedNos('stage', 'biz_signal_stage', 'stage_no',
    stages.value.filter(s => s.stage_no > 0).map(s => s.stage_no))
}

async function addStage() {
  const usedNos = await freshStageUsedNos()
  let nextNo = 1
  while (usedNos.has(nextNo)) nextNo++
  stages.value.push({
    stage_id: -Date.now(), stage_no: nextNo, stage_name: '', feature: 0,
    phases: [],
  })
}
function editStage(s) {
  stageForm.value = JSON.parse(JSON.stringify(s))
  stageEditing.value = true
}
async function autoSaveStage(s) {
  if (!s.stage_id) return
  const iid = Number(props.iid)
  try {
    if (s.stage_id < 0) {
      await dbAdd('biz_signal_stage', {
        intersection_id: iid, stage_no: s.stage_no, stage_name: s.stage_name,
        feature: s.feature, phases: s.phases,
      })
      await loadAllData()
    } else {
      await dbUpdate('biz_signal_stage', { stage_id: s.stage_id }, {
        stage_name: s.stage_name, stage_no: s.stage_no, feature: s.feature, phases: s.phases,
      })
    }
  } catch (err) {
    toast('保存失败: ' + (err.message || err), 'error')
  }
}
function cancelStage() {
  if (stageForm.value && stageForm.value.stage_id < 0) {
    const idx = stages.value.indexOf(stageForm.value)
    if (idx >= 0) stages.value.splice(idx, 1)
  }
  stageEditing.value = false
  stageForm.value = null
}
function addStagePhase() {
  if (!stageForm.value) return
  const usedNos = new Set(stageForm.value.phases.map(p => p.phase_no))
  const nextPhase = phases.value.find(g => !usedNos.has(g.phase_no))
  if (nextPhase) {
    stageForm.value.phases.push({ phase_no: nextPhase.phase_no, early_start: 0, late_end: 0 })
  }
}
function removeStagePhase(idx) {
  if (stageForm.value) stageForm.value.phases.splice(idx, 1)
}
async function saveStage() {
  const f = stageForm.value
  if (!f) return
  if (!f.stage_name.trim()) return toast('请输入阶段名称', 'error')
  if (!f.phases.length) return toast('请至少添加 1 个相位', 'error')
  const iid = Number(props.iid)
  try {
    if (f.stage_id > 0) {
      await dbUpdate('biz_signal_stage', { stage_id: f.stage_id }, {
        stage_name: f.stage_name, stage_no: f.stage_no, feature: f.feature, phases: f.phases,
      })
      toast('阶段已更新')
    } else {
      await dbAdd('biz_signal_stage', {
        intersection_id: iid, stage_no: f.stage_no, stage_name: f.stage_name,
        feature: f.feature, phases: f.phases,
      })
      toast('阶段已新增')
    }
    stageEditing.value = false
    stageForm.value = null
    await loadAllData()
  } catch (err) {
    toast('保存失败: ' + (err.message || err), 'error')
  }
}
async function deleteStage(s) {
  if (!confirm(`确认删除阶段「${s.stage_name || 'S' + s.stage_no}」？`)) return
  if (s.stage_id < 0) {
    const i = stages.value.indexOf(s)
    if (i >= 0) stages.value.splice(i, 1)
    return
  }
  try {
    await dbDelete('biz_signal_stage', { stage_id: s.stage_id })
    toast('阶段已删除')
    await loadAllData()
  } catch (err) {
    showBlockModal(err.msg || err.message || String(err))  //协议11.1 删除引用阻断：模态弹窗原样显示后端 msg
  }
}

/* ==================== Step 3: 方案 ==================== */
const schemeForm = ref(null)
const schemeEditing = ref(false)
const activeSchemeId = ref(null)
let _schemeSnapshot = ''

function _takeSchemeSnapshot() {
  if (!schemeForm.value) { _schemeSnapshot = ''; return }
  const { _sid, ...rest } = { ...schemeForm.value }
  _schemeSnapshot = JSON.stringify(rest, (k, v) => k === '_sid' ? undefined : v)
}
const schemeDirty = computed(() => {
  if (!schemeForm.value) return false
  const cur = JSON.stringify(schemeForm.value, (k, v) => k === '_sid' ? undefined : v)
  return cur !== _schemeSnapshot
})

function selectScheme(s) {
  schemeForm.value = JSON.parse(JSON.stringify(s))
  for (const st of schemeForm.value.stages) if (!st._sid) st._sid = ++_schemeUid
  if (!Array.isArray(schemeForm.value.special_phases)) schemeForm.value.special_phases = []
  activeSchemeId.value = s.scheme_id
  schemeEditing.value = true
  _takeSchemeSnapshot()
}
async function addScheme() {
  const usedNos = await freshUsedNos('scheme', 'biz_signal_scheme', 'scheme_no', schemes.value.map(s => s.scheme_no))
  let nextNo = 1
  while (usedNos.has(nextNo)) nextNo++
  schemeForm.value = {
    scheme_id: null, scheme_no: nextNo, scheme_name: '',
    cycle_len: 0, coord_stage_no: 0, coord_phase_diff: 0,
    stages: [],
    special_phases: [],
  }
  schemeEditing.value = true
  _takeSchemeSnapshot()
}
function editScheme(s) {
  schemeForm.value = JSON.parse(JSON.stringify(s))
  for (const st of schemeForm.value.stages) if (!st._sid) st._sid = ++_schemeUid
  if (!Array.isArray(schemeForm.value.special_phases)) schemeForm.value.special_phases = []
  schemeEditing.value = true
}
function cancelScheme() {
  schemeEditing.value = false
  if (schemeForm.value?.scheme_id) {
    selectScheme(schemes.value.find(s => s.scheme_id === schemeForm.value.scheme_id) || {})
  } else {
    schemeForm.value = null
    activeSchemeId.value = null
  }
}

/* 周期自动计算（用户口径）：周期 = 该方案所有阶段时长之和，
 * 阶段时长 = stage_time（阶段时间，卡片显示值，不再叠加黄灯/全红）。
 * 周期不可编辑、由阶段派生：界面显示计算值，保存时写入该值。 */
const schemeStageSum = computed(() => {
  const f = schemeForm.value
  if (!f) return 0
  return f.stages.reduce((sum, s) => sum + s.stage_time, 0)
})
function schemeStageDuration(ss) { return ss.stage_time }
function stageNameByNo(no) { return stages.value.find(s => s.stage_no === no)?.stage_name || '' }
function stageLgNos(stageNo) {
  const stage = stages.value.find(s => s.stage_no === stageNo)
  if (!stage) return []
  const nos = []
  for (const p of stage.phases) for (const lno of groupLgNos(p.phase_no)) nos.push(lno)
  return nos
}
function stagePhaseNos(stageNo) {
  const stage = stages.value.find(s => s.stage_no === stageNo)
  if (!stage) return []
  return stage.phases.map(p => p.phase_no)
}

/* --- Drag stage from stage config → scheme card --- */
let _stgDragMoveH = null
let _stgDragUpH = null
function onStageCardDragStart(ev, s) {
  if (ev.target.closest('input, select, button, .sg-settings-popup, .sg-card-head')) return
  ev.preventDefault()
  dragStageNo.value = s.stage_no
  dragGhost.value = { show: true, x: ev.clientX, y: ev.clientY, label: s.stage_name || '阶段' + s.stage_no }
  _stgDragMoveH = (e) => {
    dragGhost.value.x = e.clientX
    dragGhost.value.y = e.clientY
    const ghost = document.querySelector('.sg-ghost')
    if (ghost) ghost.style.display = 'none'
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (ghost) ghost.style.display = ''
    dragOverScheme.value = !!el?.closest?.('[data-scheme-dropzone]')
  }
  _stgDragUpH = async () => {
    document.removeEventListener('mousemove', _stgDragMoveH)
    document.removeEventListener('mouseup', _stgDragUpH)
    dragGhost.value.show = false
    const sno = dragStageNo.value
    dragStageNo.value = null
    if (!dragOverScheme.value || sno == null || !schemeForm.value) { dragOverScheme.value = false; return }
    dragOverScheme.value = false
    if (schemeForm.value.stages.find(st => st.stage_no === sno)) { toast('该阶段已在方案中', 'error'); return }
    schemeForm.value.stages.push({
      _sid: ++_schemeUid, stage_no: sno,
      stage_time: 20, stage_type: 16, ext_flag: 0,
      green_flash_time: 0, yellow_time: 0, allred_time: 0, red_flash_time: 0,
      min_green: 10, max_green: 60, max_green2: 0, ext_green_time: 0,
    })
    const sn = stages.value.find(st => st.stage_no === sno)
    toast(`阶段「${sn?.stage_name || sno}」已添加到方案`)
  }
  document.addEventListener('mousemove', _stgDragMoveH)
  document.addEventListener('mouseup', _stgDragUpH)
}

/* --- Reorder stages within scheme by drag --- */
let _schReorderMoveH = null
let _schReorderUpH = null
function onSchemeStageDragStart(ev, idx) {
  ev.preventDefault(); ev.stopPropagation()
  const startX = ev.clientX
  let curIdx = idx
  _schReorderMoveH = (e) => {
    const dx = e.clientX - startX
    const blockW = 130
    const shift = Math.round(dx / blockW)
    const newIdx = Math.max(0, Math.min(schemeForm.value.stages.length - 1, idx + shift))
    if (newIdx !== curIdx) {
      const arr = schemeForm.value.stages
      const [item] = arr.splice(curIdx, 1)
      arr.splice(newIdx, 0, item)
      curIdx = newIdx
    }
  }
  _schReorderUpH = () => {
    document.removeEventListener('mousemove', _schReorderMoveH)
    document.removeEventListener('mouseup', _schReorderUpH)
  }
  document.addEventListener('mousemove', _schReorderMoveH)
  document.addEventListener('mouseup', _schReorderUpH)
}

/* --- Resize stage duration by dragging right edge --- */
let _schResizeMoveH = null
let _schResizeUpH = null
function onSchemeStageResizeStart(ev, ss) {
  ev.preventDefault(); ev.stopPropagation()
  const startX = ev.clientX
  const startTime = ss.stage_time
  const pxPerSec = 4
  _schResizeMoveH = (e) => {
    const dx = e.clientX - startX
    const delta = Math.round(dx / pxPerSec)
    ss.stage_time = Math.max(1, Math.min(999, startTime + delta))
  }
  _schResizeUpH = () => {
    document.removeEventListener('mousemove', _schResizeMoveH)
    document.removeEventListener('mouseup', _schResizeUpH)
  }
  document.addEventListener('mousemove', _schResizeMoveH)
  document.addEventListener('mouseup', _schResizeUpH)
}

function moveSchemeStage(idx, dir) {
  if (!schemeForm.value) return
  const arr = schemeForm.value.stages
  const newIdx = idx + dir
  if (newIdx < 0 || newIdx >= arr.length) return
  const temp = arr[idx]
  arr[idx] = arr[newIdx]
  arr[newIdx] = temp
}
function removeSchemeStage(idx) {
  if (schemeForm.value) { schemeForm.value.stages.splice(idx, 1) }
}
function lampColorOf(code) {
  return LAMP_COLORS.find(c => c.code === Number(code)) || LAMP_COLORS[0]
}
function addSpecialPhase() {
  const f = schemeForm.value
  if (!f) return
  if (!Array.isArray(f.special_phases)) f.special_phases = []
  if (f.special_phases.length >= MAX_SPECIAL_PHASES) return toast('特殊相位最多 128 项', 'error')
  if (!phases.value.length) return toast('请先配置相位', 'error')
  const used = new Set(f.special_phases.map(sp => Number(sp.phase_no)))
  const next = phases.value.find(p => !used.has(Number(p.phase_no)))
  f.special_phases.push({
    phase_no: next ? next.phase_no : phases.value[0].phase_no,
    phase_status: 1,
  })
}
function removeSpecialPhase(idx) {
  const f = schemeForm.value
  if (!f || !Array.isArray(f.special_phases)) return
  f.special_phases.splice(idx, 1)
}
async function saveScheme() {
  const f = schemeForm.value
  if (!f) return
  if (!f.scheme_name.trim()) return toast('请输入方案名称', 'error')
  if (!f.stages.length) return toast('请至少拖入 1 个阶段', 'error')
  /* 周期自动计算：= 所有阶段 stage_time 之和 */
  f.cycle_len = schemeStageSum.value
  for (const s of f.stages) {
    if (s.min_green > s.max_green) return toast(`阶段 ${s.stage_no}: 最小绿不能大于最大绿`, 'error')
    /* 扩展参数=使用时的约束：阶段时长 ≥ 黄灯+全红+最小绿；最小绿 ≥ 绿闪 */
    if (Number(s.ext_flag) === 1) {
      const needMin = s.yellow_time + s.allred_time + s.min_green
      if (s.stage_time < needMin) {
        return toast(`阶段 ${s.stage_no}: 使用扩展参数时阶段时长不能小于黄灯+全红+最小绿(${needMin}s)`, 'error')
      }
      if (s.min_green < s.green_flash_time) {
        return toast(`阶段 ${s.stage_no}: 使用扩展参数时最小绿不能小于绿闪(${s.green_flash_time}s)`, 'error')
      }
    }
  }
  const specials = (f.special_phases || []).filter(sp => Number(sp.phase_no) >= 1)
  if (specials.length > MAX_SPECIAL_PHASES) return toast('特殊相位最多 128 项', 'error')
  const seenPhase = new Set()
  for (const sp of specials) {
    const no = Number(sp.phase_no)
    const st = Number(sp.phase_status)
    if (no < 1 || no > 999) return toast('特殊相位相位号须为 1~999', 'error')
    if (st < 0 || st > 7) return toast('特殊相位灯色须为 0~7', 'error')
    if (seenPhase.has(no)) return toast(`特殊相位相位 ${no} 重复`, 'error')
    seenPhase.add(no)
  }
  const iid = Number(props.iid)
  try {
    const payload = {
      scheme_name: f.scheme_name, cycle_len: f.cycle_len,
      coord_stage_no: f.coord_stage_no, coord_phase_diff: f.coord_phase_diff,
      stages: f.stages.map(s => ({
        stage_no: s.stage_no, stage_time: s.stage_time, stage_type: s.stage_type, ext_flag: s.ext_flag,
        green_flash_time: s.green_flash_time, yellow_time: s.yellow_time, allred_time: s.allred_time,
        red_flash_time: s.red_flash_time, min_green: s.min_green, max_green: s.max_green,
        max_green2: s.max_green2, ext_green_time: s.ext_green_time,
      })),
      special_phases: specials.map(sp => ({ phase_no: Number(sp.phase_no), phase_status: Number(sp.phase_status) })),
    }
    if (f.scheme_id) {
      await dbUpdate('biz_signal_scheme', { scheme_id: f.scheme_id }, payload)
      toast('方案已更新')
    } else {
      await dbAdd('biz_signal_scheme', { intersection_id: iid, scheme_no: f.scheme_no, ...payload })
      toast('方案已新增')
    }
    schemeEditing.value = false
    await loadAllData()
    const saved = schemes.value.find(s => s.scheme_id === f.scheme_id) || schemes.value.find(s => s.scheme_no === f.scheme_no)
    if (saved) { selectScheme(saved) } else { _takeSchemeSnapshot() }
  } catch (err) {
    toast('保存失败: ' + (err.message || err), 'error')
  }
}
async function deleteScheme(s) {
  if (!confirm(`确认删除方案「${s.scheme_name}」？`)) return
  try {
    await dbDelete('biz_signal_scheme', { scheme_id: s.scheme_id })
    toast('方案已删除')
    if (activeSchemeId.value === s.scheme_id) { activeSchemeId.value = null; schemeForm.value = null; schemeEditing.value = false }
    await loadAllData()
  } catch (err) {
    showBlockModal(err.msg || err.message || String(err))  //协议11.1 删除引用阻断：模态弹窗原样显示后端 msg
  }
}

/* ==================== Step 4: 日计划（时间轴） ==================== */
const dayplanForm = ref(null)
const activeDayplanId = ref(null)
let _dayplanSnapshot = ''
const dpMenu = ref({ show: false, x: 0, y: 0, segIdx: null })
const dpCtrlEdit = ref(null)          /* index of segment whose popup is open */
const dragOverDpSeg = ref(null)       /* index of dayplan segment hovered by scheme drag */
const dragSchemeNo = ref(null)

function dpToMin(t) { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0) }
function dpToHHMM(min) {
  min = ((min % 1440) + 1440) % 1440
  return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0')
}
function dpSegStart(i) { return dpToMin(dayplanForm.value.periods[i].start_time) }
function dpSegEnd(i) {
  const arr = dayplanForm.value.periods
  return (i + 1 < arr.length) ? dpToMin(arr[i + 1].start_time) : 1440
}
function dpSegFlex(i) { return Math.max(1, dpSegEnd(i) - dpSegStart(i)) }

function _takeDayplanSnapshot() {
  _dayplanSnapshot = dayplanForm.value ? JSON.stringify(dayplanForm.value) : ''
}
const dayplanDirty = computed(() => {
  if (!dayplanForm.value) return false
  return JSON.stringify(dayplanForm.value) !== _dayplanSnapshot
})

function selectDayplan(d) {
  dayplanForm.value = JSON.parse(JSON.stringify(d))
  activeDayplanId.value = d.dayplan_id
  dpCtrlEdit.value = null
  _takeDayplanSnapshot()
}
async function addDayplan() {
  const usedNos = await freshUsedNos('dayplan', 'biz_signal_dayplan', 'dayplan_no', dayplans.value.map(d => d.dayplan_no))
  let nextNo = 1
  while (usedNos.has(nextNo)) nextNo++
  dayplanForm.value = {
    dayplan_id: null, dayplan_no: nextNo, dayplan_name: '',
    periods: [{ start_time: '00:00', scheme_no: 0, ctrl_mode: '1' }],
  }
  activeDayplanId.value = null
  dpCtrlEdit.value = null
  _takeDayplanSnapshot()
}
function cancelDayplan() {
  dayplanForm.value = null
  activeDayplanId.value = null
  dpCtrlEdit.value = null
}

/* --- 右键菜单：添加/删除时段 --- */
function openDpMenu(ev, i) { dpMenu.value = { show: true, x: ev.clientX, y: ev.clientY, segIdx: i } }
function closeDpMenu() { dpMenu.value.show = false }
function splitDpSegment(i) {
  closeDpMenu()
  if (!dayplanForm.value || i == null) return
  const arr = dayplanForm.value.periods
  const start = dpSegStart(i), end = dpSegEnd(i), dur = end - start
  if (dur < 2) return toast('时段过短，无法继续平分', 'error')
  const mid = Math.floor((start + end) / 2)
  arr.splice(i + 1, 0, { start_time: dpToHHMM(mid), scheme_no: 0, ctrl_mode: '1' })
}
function deleteDpSegment(i) {
  closeDpMenu()
  if (!dayplanForm.value || i == null) return
  const arr = dayplanForm.value.periods
  if (arr.length <= 1) return toast('至少保留一个时段', 'error')
  if (i < arr.length - 1) arr[i + 1].start_time = arr[i].start_time  /* 区域并入后一时段 */
  arr.splice(i, 1)
  if (dpCtrlEdit.value === i) dpCtrlEdit.value = null
}

/* --- 拖拽时段分界线调整时间范围 --- */
let _dpResizeMoveH = null
let _dpResizeUpH = null
function onDpSegResizeStart(ev, i) {
  ev.preventDefault(); ev.stopPropagation()
  if (!dayplanForm.value) return
  const tl = ev.target.closest('.dp-timeline')
  const width = tl ? tl.getBoundingClientRect().width : 1440
  const startX = ev.clientX
  const arr = dayplanForm.value.periods
  const origBoundary = dpToMin(arr[i + 1].start_time)
  const left = dpToMin(arr[i].start_time) + 1
  const right = (i + 2 < arr.length ? dpToMin(arr[i + 2].start_time) : 1440) - 1
  _dpResizeMoveH = (e) => {
    const dx = e.clientX - startX
    const deltaMin = Math.round(dx / width * 1440)
    const nb = Math.max(left, Math.min(right, origBoundary + deltaMin))
    arr[i + 1].start_time = dpToHHMM(nb)
  }
  _dpResizeUpH = () => {
    document.removeEventListener('mousemove', _dpResizeMoveH)
    document.removeEventListener('mouseup', _dpResizeUpH)
  }
  document.addEventListener('mousemove', _dpResizeMoveH)
  document.addEventListener('mouseup', _dpResizeUpH)
}

/* --- 从方案配置拖拽方案号到日计划时段 --- */
let _schTabMoveH = null
let _schTabUpH = null
function onSchemeTabDragStart(ev, s) {
  if (ev.button !== 0) return
  const startX = ev.clientX, startY = ev.clientY
  let dragging = false
  _schTabMoveH = (e) => {
    if (!dragging) {
      if (Math.abs(e.clientX - startX) < 5 && Math.abs(e.clientY - startY) < 5) return
      dragging = true
      dragSchemeNo.value = s.scheme_no
      dragGhost.value = { show: true, x: e.clientX, y: e.clientY, label: 'P' + s.scheme_no }
    }
    dragGhost.value.x = e.clientX
    dragGhost.value.y = e.clientY
    const ghost = document.querySelector('.sg-ghost')
    if (ghost) ghost.style.display = 'none'
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (ghost) ghost.style.display = ''
    const seg = el?.closest?.('[data-dayplan-seg]')
    dragOverDpSeg.value = seg ? Number(seg.getAttribute('data-dayplan-seg')) : null
  }
  _schTabUpH = () => {
    document.removeEventListener('mousemove', _schTabMoveH)
    document.removeEventListener('mouseup', _schTabUpH)
    dragGhost.value.show = false
    if (dragging) {
      if (dragOverDpSeg.value != null && dayplanForm.value) {
        const p = dayplanForm.value.periods[dragOverDpSeg.value]
        if (p) {
          p.scheme_no = s.scheme_no
          toast(`方案 P${s.scheme_no} 已应用到时段`)
        }
      }
      dragOverDpSeg.value = null
      dragSchemeNo.value = null
    }
  }
  document.addEventListener('mousemove', _schTabMoveH)
  document.addEventListener('mouseup', _schTabUpH)
}

async function saveDayplan() {
  const f = dayplanForm.value
  if (!f) return
  if (!f.dayplan_name.trim()) return toast('请输入日计划名称', 'error')
  if (!f.periods.length) return toast('请至少添加 1 个时段', 'error')
  const validSchemeNos = new Set(schemes.value.map(s => s.scheme_no))
  for (const p of f.periods) {
    const t = (p.start_time || '').trim()
    if (!/^\d{2}:\d{2}$/.test(t)) return toast(`时段开始时间格式不正确: ${p.start_time}`, 'error')
    if (!validSchemeNos.has(Number(p.scheme_no))) return toast(`方案号 P${p.scheme_no} 不存在，请先配置方案`, 'error')
    if (!CTRL_MODES.some(m => m.code === normCtrlMode(p.ctrl_mode))) return toast(`控制方式无效: ${p.ctrl_mode}`, 'error')
  }
  const iid = Number(props.iid)
  const cleanPeriods = f.periods
    .map(p => ({ start_time: (p.start_time || '').trim(), scheme_no: Number(p.scheme_no), ctrl_mode: normCtrlMode(p.ctrl_mode) }))
    .sort((a, b) => dpToMin(a.start_time) - dpToMin(b.start_time))
  try {
    if (f.dayplan_id) {
      await dbUpdate('biz_signal_dayplan', { dayplan_id: f.dayplan_id }, {
        dayplan_name: f.dayplan_name, periods: cleanPeriods,
      })
      toast('日计划已更新')
    } else {
      await dbAdd('biz_signal_dayplan', {
        intersection_id: iid, dayplan_no: f.dayplan_no, dayplan_name: f.dayplan_name,
        periods: cleanPeriods,
      })
      toast('日计划已新增')
    }
    await loadAllData()
    const saved = dayplans.value.find(d => d.dayplan_id === f.dayplan_id) || dayplans.value.find(d => d.dayplan_no === f.dayplan_no)
    if (saved) selectDayplan(saved); else { dayplanForm.value = null; activeDayplanId.value = null }
  } catch (err) {
    toast('保存失败: ' + (err.message || err), 'error')
  }
}
async function deleteDayplan(d) {
  if (!confirm(`确认删除日计划「${d.dayplan_name || 'D' + d.dayplan_no}」？`)) return
  try {
    await dbDelete('biz_signal_dayplan', { dayplan_id: d.dayplan_id })
    toast('日计划已删除')
    if (activeDayplanId.value === d.dayplan_id) { activeDayplanId.value = null; dayplanForm.value = null }
    await loadAllData()
  } catch (err) {
    showBlockModal(err.msg || err.message || String(err))  //协议11.1 删除引用阻断：模态弹窗原样显示后端 msg
  }
}

onMounted(() => { document.addEventListener('click', closeDpMenu); document.addEventListener('click', closeTransCell) })
onUnmounted(() => { document.removeEventListener('click', closeDpMenu); document.removeEventListener('click', closeTransCell) })
function closeTransCell() { transCellEdit.value = null }

/* ==================== Step 5: 调度（图形化卡片） ==================== */
const scheduleForm = ref(null)
const activeScheduleId = ref(null)
let _scheduleSnapshot = ''

/* --- 月日 ↔ 年内天序号(0~364) 换算，用于月份时间轴 --- */
const _MDAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
function mdToDoy(md) {
  const m = String(md || '').split('-').map(Number)
  if (m.length !== 2 || !m[0] || !m[1]) return null
  const mo = Math.min(12, Math.max(1, m[0]))
  const d = Math.min(_MDAYS[mo - 1], Math.max(1, m[1]))
  let doy = 0
  for (let i = 0; i < mo - 1; i++) doy += _MDAYS[i]
  return doy + d - 1
}
function doyToMd(doy) {
  doy = Math.min(364, Math.max(0, Math.round(doy)))
  let m = 0
  while (m < 11 && doy >= _MDAYS[m]) { doy -= _MDAYS[m]; m++ }
  return String(m + 1).padStart(2, '0') + '-' + String(doy + 1).padStart(2, '0')
}
const schRangeStyle = computed(() => {
  const f = scheduleForm.value
  if (!f || Number(f.schedule_type) === 3) return { left: '0%', width: '100%' }
  const a = mdToDoy(f.start_md), b = mdToDoy(f.end_md)
  if (a == null || b == null) return { left: '0%', width: '100%' }
  const lo = Math.min(a, b), hi = Math.max(a, b)
  return { left: (lo / 365 * 100) + '%', width: ((hi - lo + 1) / 365 * 100) + '%' }
})

function _takeScheduleSnapshot() {
  _scheduleSnapshot = scheduleForm.value ? JSON.stringify(scheduleForm.value) : ''
}
const scheduleDirty = computed(() => {
  if (!scheduleForm.value) return false
  return JSON.stringify(scheduleForm.value) !== _scheduleSnapshot
})

function scheduleSummary(s) {
  const t = Number(s.schedule_type)
  const parts = [scheduleTypeLabel(t)]
  if (t !== 3) parts.push(`${s.start_md} ~ ${s.end_md}`)
  if (t !== 1) parts.push(weekdayLabel(Number(s.weekday)))
  parts.push(`日计划 D${s.dayplan_no}`)
  return parts.join(' · ')
}

function selectSchedule(s) {
  const f = JSON.parse(JSON.stringify(s))
  f.schedule_no = Number(f.schedule_no)
  f.schedule_type = Number(f.schedule_type)
  f.weekday = Number(f.weekday) >= 1 && Number(f.weekday) <= 7 ? Number(f.weekday) : (f.schedule_type === 1 ? 0 : 1)
  f.dayplan_no = Number(f.dayplan_no)
  scheduleForm.value = f
  activeScheduleId.value = s.schedule_id
  _takeScheduleSnapshot()
}
async function addSchedule() {
  const usedNos = await freshUsedNos('schedule', 'biz_signal_schedule', 'schedule_no', schedules.value.map(s => Number(s.schedule_no)))
  let nextNo = 1
  while (usedNos.has(nextNo)) nextNo++
  if (nextNo > 999) return toast('调度号已用完（范围 1~999）', 'error')
  scheduleForm.value = {
    schedule_id: null, schedule_no: nextNo, schedule_name: '',
    schedule_type: 3, start_md: '01-01', end_md: '12-31',
    weekday: 1, dayplan_no: dayplans.value[0]?.dayplan_no || 1,
  }
  activeScheduleId.value = null
  _takeScheduleSnapshot()
}
function cancelSchedule() {
  scheduleForm.value = null
  activeScheduleId.value = null
}
/* 类型切换：按协议归一化隐藏字段（类型1 weekday=0；类型3 全年范围） */
function onSchTypeChange() {
  const f = scheduleForm.value
  if (!f) return
  if (f.schedule_type === 1) {
    f.weekday = 0
  } else if (!(f.weekday >= 1 && f.weekday <= 7)) {
    f.weekday = 1
  }
  if (f.schedule_type === 3) { f.start_md = '01-01'; f.end_md = '12-31' }
}
/* 拖动月份时间轴范围边界 */
let _schRangeMoveH = null
let _schRangeUpH = null
function onSchRangeDragStart(ev, edge) {
  if (!scheduleForm.value || Number(scheduleForm.value.schedule_type) === 3) return
  ev.preventDefault(); ev.stopPropagation()
  const track = ev.target.closest('.sch-month-track')
  if (!track) return
  const rect = track.getBoundingClientRect()
  const f = scheduleForm.value
  const doyAt = (e) => Math.min(364, Math.max(0, Math.round((e.clientX - rect.left) / rect.width * 365)))
  _schRangeMoveH = (e) => {
    const v = doyAt(e)
    if (edge === 'start') {
      const b = mdToDoy(f.end_md); f.start_md = doyToMd(b == null ? v : Math.min(v, b))
    } else {
      const a = mdToDoy(f.start_md); f.end_md = doyToMd(a == null ? v : Math.max(v, a))
    }
  }
  _schRangeUpH = () => {
    document.removeEventListener('mousemove', _schRangeMoveH)
    document.removeEventListener('mouseup', _schRangeUpH)
  }
  document.addEventListener('mousemove', _schRangeMoveH)
  document.addEventListener('mouseup', _schRangeUpH)
}
async function saveSchedule() {
  const f = scheduleForm.value
  if (!f) return
  const name = String(f.schedule_name || '').trim()
  if (!name) return toast('请输入调度名称', 'error')
  if (name.length > 50) return toast('调度名称最大长度 50 个字符', 'error')
  const no = Number(f.schedule_no)
  if (!Number.isInteger(no) || no < 1 || no > 999) return toast('调度号范围应为 1~999', 'error')
  if (schedules.value.some(s => Number(s.schedule_no) === no && s.schedule_id !== f.schedule_id)) {
    return toast(`调度号 ${no} 已存在，单个路口内必须唯一`, 'error')
  }
  const type = Number(f.schedule_type)
  /* 类型1/2 需要开始月日、结束月日；类型3 使用默认全年范围 */
  let startMd = '01-01', endMd = '12-31'
  if (type !== 3) {
    if (!/^\d{2}-\d{2}$/.test(f.start_md || '')) return toast('开始日期格式不正确，应为 MM-DD', 'error')
    if (!/^\d{2}-\d{2}$/.test(f.end_md || '')) return toast('结束日期格式不正确，应为 MM-DD', 'error')
    if (mdToDoy(f.start_md) == null) return toast('开始日期无效', 'error')
    if (mdToDoy(f.end_md) == null) return toast('结束日期无效', 'error')
    startMd = f.start_md; endMd = f.end_md
  }
  /* 类型2/3 需要周几(1~7)；类型1 固定为 0 */
  let weekday = 0
  if (type !== 1) {
    weekday = Number(f.weekday)
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) return toast('周几取值应为 1~7（周一至周日）', 'error')
  }
  if (!dayplans.value.some(d => Number(d.dayplan_no) === Number(f.dayplan_no))) {
    return toast('请选择有效的日计划号', 'error')
  }
  const payload = {
    schedule_name: name, schedule_type: type,
    start_md: startMd, end_md: endMd,
    weekday, dayplan_no: Number(f.dayplan_no),
  }
  const iid = Number(props.iid)
  try {
    if (f.schedule_id) {
      await dbUpdate('biz_signal_schedule', { schedule_id: f.schedule_id }, payload)
      toast('调度已更新')
    } else {
      await dbAdd('biz_signal_schedule', { intersection_id: iid, schedule_no: no, ...payload })
      toast('调度已新增')
    }
    await loadAllData()
    const saved = schedules.value.find(s => s.schedule_id === f.schedule_id) || schedules.value.find(s => Number(s.schedule_no) === no)
    if (saved) selectSchedule(saved)
  } catch (err) {
    toast('保存失败: ' + (err.message || err), 'error')
  }
}
async function deleteSchedule(s) {
  if (!confirm(`确认删除调度「${s.schedule_name || 'S' + s.schedule_no}」？`)) return
  try {
    await dbDelete('biz_signal_schedule', { schedule_id: s.schedule_id })
    toast('调度已删除')
    if (activeScheduleId.value === s.schedule_id) { activeScheduleId.value = null; scheduleForm.value = null }
    await loadAllData()
  } catch (err) {
    toast('删除失败: ' + (err.message || err), 'error')
  }
}

/* ==================== 阶段过渡约束配置（协议 §11.8 biz_signal_stage_transition） ==================== */
const stageTab = ref('stage')         /* 'stage' 阶段配置 | 'transition' 阶段过渡约束配置 */
const activeTransStageNo = ref(null)
const transCellEdit = ref(null)   /* { from, to } 当前打开约束编辑弹窗的单元格 */

const transStageList = computed(() =>
  stages.value.filter(s => Number(s.stage_no) > 0).sort((a, b) => a.stage_no - b.stage_no)
)
const transActiveNo = computed(() => {
  const list = transStageList.value
  if (!list.length) return null
  const cur = Number(activeTransStageNo.value)
  if (list.some(s => Number(s.stage_no) === cur)) return cur
  return Number(list[0].stage_no)
})
function transRecOf(no) {
  return transitions.value.find(t => Number(t.stage_no) === Number(no)) || null
}
function transVal(from, to) {
  const rec = transRecOf(from)
  if (!rec) return 0
  /* V1.35：list 返回 [目标阶段号, 约束值] 二元数组（按目标号查找，非按下标） */
  const pair = (rec.transitions || []).find(p => Array.isArray(p) && Number(p[0]) === Number(to))
  const v = pair ? Number(pair[1]) : 0
  return Number.isFinite(v) ? v : 0
}
function transMeta(from, to) {
  if (Number(from) === Number(to)) return { kind: 'self', label: '—', via: null }
  const v = transVal(from, to)
  if (v === 0) return { kind: 'direct', label: '直接', via: null }
  if (v === 255) return { kind: 'forbid', label: '禁止', via: null }
  return { kind: 'via', label: '经由 ' + v, via: v }
}
function transViaOptions(from, to) {
  return transStageList.value.filter(s => {
    const n = Number(s.stage_no)
    return n !== Number(from) && n !== Number(to)
  })
}
function transRowSummary(from) {
  const others = transStageList.value.filter(s => Number(s.stage_no) !== Number(from))
  let direct = 0, via = 0, forbid = 0
  for (const s of others) {
    const k = transMeta(from, s.stage_no).kind
    if (k === 'direct') direct++
    else if (k === 'via') via++
    else if (k === 'forbid') forbid++
  }
  return `可直接跳转 ${direct} · 需经由 ${via} · 禁止 ${forbid}`
}
function openTransCell(from, to, src) {
  if (Number(from) === Number(to)) return
  transCellEdit.value = (transCellEdit.value && transCellEdit.value.from === Number(from) && transCellEdit.value.to === Number(to) && transCellEdit.value.src === src)
    ? null : { from: Number(from), to: Number(to), src }
}
async function setTransVal(from, to, val) {
  /* V1.42⑤：单项接口 /set——非 0（1~64/255）upsert 该（源,目标）子行
   * （主表行不存在自动创建，应答含 transition_id，无需整组重载）；
   * 0=直接跳转：子行存在则删除恢复默认可跳、不存在丢弃，空壳主表行由后端一并清理。
   * 本地同步二元数组：非 0 替换/插入条目，0 移除条目且空壳记录同步移除。 */
  const v = Number(val)
  const iid = Number(props.iid)
  try {
    const res = await setTransitionItem({
      intersection_id: iid, stage_no: Number(from), dest_stage_no: Number(to), constraint_value: v,
    })
    const rec = transRecOf(from)
    if (rec) {
      const rest = (rec.transitions || []).filter(p => Number(p[0]) !== Number(to))
      if (v === 0) {
        /* V1.42⑤ 修订：0 值删除/丢弃后，空壳主表行由后端一并清理（affected=0/1/2），
         * 本地同步：剩余条目为空时移除该记录（含原本即空壳的丢弃分支），非空则保留 */
        rec.transitions = rest
        if (!rest.length) {
          const i = transitions.value.indexOf(rec)
          if (i >= 0) transitions.value.splice(i, 1)
        }
      } else {
        rec.transitions = [...rest, [Number(to), v]].sort((a, b) => a[0] - b[0])
      }
    } else if (v !== 0) {
      transitions.value.push({
        transition_id: res.transition_id, stage_no: Number(from), transitions: [[Number(to), v]],
      })
    }
    transCellEdit.value = null
    const m = transMeta(from, to)
    toast(`阶段 ${from} → 阶段 ${to}：${m.label === '—' ? '' : m.label}`)
  } catch (err) {
    toast('过渡约束保存失败: ' + (err.message || err), 'error')
  }
}
async function deleteTransRec(from) {
  const rec = transRecOf(from)
  if (!rec) return toast('该阶段暂无过渡约束记录', 'error')
  if (!confirm(`确认删除阶段 ${from} 的全部过渡约束（恢复为全部直接跳转）？`)) return
  try {
    await dbDelete('biz_signal_stage_transition', { transition_id: rec.transition_id })
    const i = transitions.value.indexOf(rec)
    if (i >= 0) transitions.value.splice(i, 1)
    toast('过渡约束已删除')
  } catch (err) {
    toast('删除失败: ' + (err.message || err), 'error')
  }
}

/* ==================== 辅助 ==================== */
function lightgroupApproachLabel(lg) {
  return APPROACH_LABELS[lg.approach] || ''
}
function lightgroupTypeLabel(lg) {
  return LIGHTGROUP_TYPES[lg.type] || '未知'
}
function turnLabelForApproach(approach, lg) {
  /* 根据灯组控制车道推导转向描述 */
  if (!lg.lane_nos || !lg.lane_nos.length) return ''
  return `控制车道: ${lg.lane_nos.join(',')}`
}
function scheduleTypeLabel(t) {
  return SCHEDULE_TYPES.find(s => s.value === t)?.label || ''
}
function ctrlModeLabel(code) {
  return CTRL_MODES.find(m => m.code === normCtrlMode(code))?.label || code
}
function weekdayLabel(n) {
  return WEEKDAYS.find(w => w.value === n)?.label || ''
}
</script>

<template>
  <div class="pc-panel">
    <!-- Header -->
    <header class="pc-head">
      <span class="pc-head-dot" aria-hidden="true"></span>
      <h1 class="pc-head-title">{{ panelName }}</h1>
      <span class="pc-head-tag">方案配置</span>
      <div class="head-actions">
        <button class="btn-transfer up" title="从信号机读取该路口配置（渠化参数 + 方案参数，默认全选）" @click="openTransfer('upload')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
          上载方案
        </button>
        <button class="btn-transfer down" title="将该路口库中配置下发到信号机（渠化参数 + 方案参数，默认全选）" @click="openTransfer('download')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7 7 7-7"/></svg>
          下载方案
        </button>
      </div>
      <div class="head-seq" title="所属路口序号（取自已加载的配时记录，只读）">
        <span class="head-seq-label">路口序号</span>
        <span class="head-seq-val">{{ intersectionSeqDisplay }}</span>
      </div>
    </header>

    <!-- Body -->
    <div class="pc-body" v-if="!loading">
      <!-- Left: Channelization Diagram -->
      <aside class="pc-left">
        <section class="isp-canvas">
          <div class="isp-canvas-frame">
          <svg class="qz-svg" :viewBox="laneVBStr" preserveAspectRatio="xMidYMid meet" role="img" aria-label="路口渠化图">
            <text v-if="!hasRoads" :x="ROAD_CX" :y="ROAD_CY" class="qz-empty" text-anchor="middle" dominant-baseline="middle">暂无渠化配置</text>

            <!-- 路缘石 -->
            <path v-for="(d, i) in laneCurbs()" :key="'cb' + i" class="ln-edge" :d="d" fill="none" />

            <!-- 各方向路段 -->
            <g
              v-for="r in roads"
              :key="r.key"
              :transform="`rotate(${r.deg} ${ROAD_CX} ${ROAD_CY}) translate(0 ${-laneOffset(r)})`"
            >
              <!-- 边线 -->
              <line v-if="r.inLanes > 0" class="ln-edge" :x1="ROAD_CX - r.inLanes * LANE_W" :y1="LANE_Y0" :x2="ROAD_CX - r.inLanes * LANE_W" :y2="LANE_Y1" />
              <line v-if="r.outLanes > 0" class="ln-edge" :x1="ROAD_CX + r.outLanes * LANE_W" :y1="LANE_Y0" :x2="ROAD_CX + r.outLanes * LANE_W" :y2="LANE_Y1" />
              <!-- 中心双黄线 -->
              <line class="ln-yellow" :x1="ROAD_CX" :y1="LANE_Y0" :x2="ROAD_CX" :y2="LANE_Y1 - 26" />
              <!-- 进口道分隔线（实线） -->
              <line
                v-for="i in r.inLanes - 1" :key="'si' + i"
                class="ln-sep"
                :x1="ROAD_CX - r.inLanes * LANE_W + i * LANE_W" :y1="LANE_Y0"
                :x2="ROAD_CX - r.inLanes * LANE_W + i * LANE_W" :y2="LANE_Y1 - 26"
              />
              <!-- 停止线 -->
              <line v-if="r.inLanes > 0" class="ln-stop" :x1="ROAD_CX - r.inLanes * LANE_W" :y1="LANE_Y1 - 26" :x2="ROAD_CX" :y2="LANE_Y1 - 26" />
              <!-- 进口道车道转向箭头（组合画法） -->
              <path
                v-for="i in r.inLanes" :key="'ar' + i"
                class="ln-arrow"
                :d="laneTurnArrowPath(ROAD_CX - r.inLanes * LANE_W + (i - 0.5) * LANE_W, laneTurnsOf(r, i - 1))"
              />
              <template v-for="i in r.inLanes" :key="'w' + i">
                <path v-if="laneWaitStraight(r, i - 1)" class="ln-wait" :d="straightWaitPath(r, i - 1)" />
                <path v-if="laneWaitLeft(r, i - 1)" class="ln-wait ln-wait-left" :d="leftWaitSides(r, i - 1)" />
                <path v-if="laneWaitLeft(r, i - 1)" class="ln-wait-cap" :d="leftWaitCap(r, i - 1)" />
              </template>
              <!-- 出口道分隔线（虚线） -->
              <line
                v-for="i in r.outLanes - 1" :key="'so' + i"
                class="ln-sep-out"
                :x1="ROAD_CX + i * LANE_W" :y1="LANE_Y0"
                :x2="ROAD_CX + i * LANE_W" :y2="LANE_Y1"
              />
              <!-- 人行道斑马线（竖向等距条纹；二次过街为进口段+出口段两段） -->
              <rect
                v-for="(s, i) in r.crosswalk ? crosswalkStripes(r) : []" :key="'cw' + i"
                class="ln-cw-stripe"
                :x="s.x" :y="s.y" :width="s.w" :height="s.h"
              />
              <g v-if="r.crosswalk && r.pedMode === 'two'" class="ln-cw-island">
                <line class="ln-cw-split" :x1="ROAD_CX - 2" :y1="CROSS_Y0 - 3" :x2="ROAD_CX - 2" :y2="CROSS_Y1 + 3" />
                <line class="ln-cw-split" :x1="ROAD_CX + 2" :y1="CROSS_Y0 - 3" :x2="ROAD_CX + 2" :y2="CROSS_Y1 + 3" />
                <rect class="ln-cw-island-dot" :x="ROAD_CX - 3" :y="(CROSS_Y0 + CROSS_Y1) / 2 - 3" width="6" height="6" rx="1" />
              </g>
            </g>

            <!-- 路段名：逐字正立，进口道实线外侧，末字止于停止线，过长自动缩小字号 -->
            <template v-for="r in roads" :key="'rn-' + r.key">
              <text
                v-for="(L, i) in roadNameLetters(r)" :key="i"
                :x="L.x" :y="L.y" class="qz-roadname" :font-size="L.fs"
                text-anchor="middle" dominant-baseline="middle"
              >{{ L.ch }}</text>
            </template>

            <!-- 信号灯组图标：缩小版车道（随路段方向旋转），行人灯→斑马线图案 -->
            <g v-for="lg in lightgroupPositions()" :key="'lg-'+lg.group_no" class="lg-marker lg-marker-draggable" :transform="`rotate(${lg.deg} ${lg.x} ${lg.y})`" @mousedown="onMarkerMouseDown($event, lg)">
              <!-- 信号灯组：一个框 + 缩小版车道箭头集合 -->
              <template v-if="!lg.pedType">
                <rect
                  :x="lg.x + miniLanesRect(signalGroupMiniLanes(lg)).x"
                  :y="lg.y + miniLanesRect(signalGroupMiniLanes(lg)).y"
                  :width="miniLanesRect(signalGroupMiniLanes(lg)).w"
                  :height="miniLanesRect(signalGroupMiniLanes(lg)).h"
                  rx="3" class="lg-marker-bg"
                />
                <path
                  v-for="(ml, mi) in signalGroupMiniLanes(lg)" :key="'ml'+mi"
                  :d="miniLaneArrowPath(
                    lg.x - lanesTotalW(signalGroupMiniLanes(lg)) / 2 + miniLaneOffset(signalGroupMiniLanes(lg), mi) + laneW(ml) / 2,
                    ml.turns, lg.y, laneW(ml), laneH(ml)
                  )"
                  class="lg-icon-arrow"
                />
              </template>
              <!-- 行人灯组：停止线+斑马线 亮/暗区分（本地路段坐标系，随路段旋转） -->
              <template v-else>
                <!-- 背景框 -->
                <rect :x="lg.x - 11" :y="lg.y - 9" width="22" height="18" rx="3"
                  :class="['lg-marker-bg', 'lg-marker-ped', { 'lg-ped-type41': lg.pedType === 41, 'lg-ped-type42': lg.pedType === 42 }]" />
                <!-- 停止线（横向，靠近路口侧） -->
                <rect :x="lg.x - 9" :y="lg.y - 7" width="18" height="1.5" rx="0.5" class="lg-ped-stop" />
                <!-- 斑马线条纹（6条，按类型区分亮暗） -->
                <rect v-for="n in 6" :key="'s'+n"
                  :x="lg.x - 8.5 + (n - 1) * 3" :y="lg.y - 3.5" width="2" height="10" rx="0.5"
                  :class="[
                    'lg-ped-stripe',
                    (lg.pedType === 41 && n > 3) || (lg.pedType === 42 && n <= 3) ? 'lg-ped-dim' : 'lg-ped-bright'
                  ]"
                />
              </template>
            </g>

          </svg>
          </div>
        </section>

        <!-- 相位配置（左栏，路口图下方） -->
        <div class="pc-section sg-config">
          <div class="pane-head">
            <div class="pane-kicker">
              <span class="pane-step">01</span>
              <div class="cfg-tabs">
                <button class="cfg-tab" :class="{ active: sgTab === 'phase' }" @click="sgTab = 'phase'">相位</button>
                <button class="cfg-tab" :class="{ active: sgTab === 'pconflict' }" @click="sgTab = 'pconflict'">冲突</button>
              </div>
            </div>
            <div v-if="sgTab === 'phase'" class="pane-head-actions">
              <button class="btn-add" @click="addPhase">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
                新增相位
              </button>
              <button class="btn-add btn-batch" @click="batchGeneratePhases" :disabled="!lightgroups.length">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
                一键生成
              </button>
            </div>
          </div>

          <div v-if="sgTab === 'phase'" class="sg-cards">
            <div
              v-for="g in phases" :key="g.phase_id"
              class="sg-card sg-card-draggable"
              :class="{ 'sg-card-dragover': dragOverGroupId === g.phase_id }"
              :data-group-id="g.phase_id"
              @mousedown="onPhaseCardMouseDown($event, g)"
            >
              <div class="sg-card-head">
                <div class="sg-card-col-name">
                  <span class="sg-card-no">P{{ g.phase_no }}</span>
                  <textarea class="sg-card-name" v-model="g.phase_name" placeholder="相位名称" rows="2" @change="autoSavePhase(g)"></textarea>
                  <button class="act-settings" title="参数设置" @click="settingsPopupGroupId = settingsPopupGroupId === g.phase_id ? null : g.phase_id">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 15a3 3 0 100-6 3 3 0 000 6z"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
                  </button>
                  <button class="act-del" title="删除相位" @click="deletePhase(g)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                  </button>
                </div>
                <div v-if="settingsPopupGroupId === g.phase_id" class="sg-settings-popup">
                  <label>绿闪 <input type="number" v-model.number="g.green_flash_time" min="0" @change="autoSavePhase(g)" /></label>
                  <label>最大绿 <input type="number" v-model.number="g.max_green" min="0" @change="autoSavePhase(g)" /></label>
                  <label>最小绿 <input type="number" v-model.number="g.min_green" min="0" @change="autoSavePhase(g)" /></label>
                  <label>黄灯 <input type="number" v-model.number="g.yellow_time" min="0" @change="autoSavePhase(g)" /></label>
                  <label>全红 <input type="number" v-model.number="g.allred_time" min="0" @change="autoSavePhase(g)" /></label>
                  <label>红闪 <input type="number" v-model.number="g.red_flash_time" min="0" @change="autoSavePhase(g)" /></label>
                  <label>最大绿2 <input type="number" v-model.number="g.max_green2" min="0" @change="autoSavePhase(g)" /></label>
                  <label>延长绿 <input type="number" v-model.number="g.ext_green_time" min="0" @change="autoSavePhase(g)" /><span class="sg-unit">s</span></label>
                </div>
              </div>

              <div class="sg-card-dropzone">
                <div v-for="lno in g.lightgroups" :key="lno" class="sg-phase-arrow" :class="{ 'sg-phase-arrow-ped': chipIsPed(lno) }" :title="phaseChipLabel(lno)">
                  <svg v-if="chipIsPed(lno)" class="sg-phase-arrow-svg" viewBox="-15 -15 30 30" role="img" :aria-label="phaseChipLabel(lno)">
                    <g :transform="`rotate(${phaseChipDeg(lno)})`">
                      <rect x="-9" y="-7" width="18" height="1.5" rx="0.5" class="lg-ped-stop" />
                      <rect v-for="n in 6" :key="'cs'+n"
                        :x="-8.5 + (n - 1) * 3" y="-3.5" width="2" height="10" rx="0.5"
                        :class="[
                          'lg-ped-stripe',
                          (chipPedType(lno) === 41 && n > 3) || (chipPedType(lno) === 42 && n <= 3) ? 'lg-ped-dim' : 'lg-ped-bright'
                        ]"
                      />
                    </g>
                  </svg>
                  <svg v-else class="sg-phase-arrow-svg" :viewBox="phaseChipViewBox(lno)" role="img" :aria-label="phaseChipLabel(lno)">
                    <g :transform="`rotate(${phaseChipDeg(lno)})`">
                      <path v-for="(ml, mi) in chipLaneData(lno)" :key="'ca'+mi"
                        :d="miniLaneArrowPath(-lanesTotalW(chipLaneData(lno)) / 2 + miniLaneOffset(chipLaneData(lno), mi) + laneW(ml) / 2, ml.turns, 0, laneW(ml), laneH(ml))"
                        class="sg-chip-lane-arrow"
                      />
                    </g>
                  </svg>
                </div>
                <span v-if="!g.lightgroups.length" class="sg-dropzone-hint">从上方路口图拖拽灯组到这里</span>
              </div>
            </div>

            <div v-if="!phases.length" class="sg-empty">暂无相位，点击「新增相位」开始</div>
          </div>

          <!-- 相位冲突配置（协议 11.7）：N×N 矩阵，行=相位，列=冲突相位 -->
          <div v-else class="pc-matrix-wrap">
            <div class="pc-matrix-title">相位冲突矩阵</div>
            <div v-if="matrixPhases.length" class="pc-matrix-scroll">
              <table class="tr-matrix pc-matrix">
                <thead>
                  <tr>
                    <th class="tr-mx-corner">行↘ 列→</th>
                    <th v-for="c in matrixPhases" :key="'pch' + c.phase_no" :title="c.phase_name || ('相位' + c.phase_no)">P{{ c.phase_no }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="r in matrixPhases" :key="'pcr' + r.phase_no">
                    <th :title="r.phase_name || ('相位' + r.phase_no)">P{{ r.phase_no }}</th>
                    <td
                      v-for="c in matrixPhases" :key="'pcc' + r.phase_no + '-' + c.phase_no"
                      class="tr-mx-cell"
                      :class="r.phase_no === c.phase_no
                        ? 'tr-kind-self'
                        : (pcIsOn(r.phase_no, c.phase_no) ? 'pc-mx-on' : 'pc-mx-off')"
                      :title="r.phase_no === c.phase_no
                        ? '自身不可配置为冲突相位'
                        : 'P' + r.phase_no + ' × P' + c.phase_no + '：' + (pcIsOn(r.phase_no, c.phase_no) ? '冲突（点击取消）' : '无冲突（点击标记）')"
                      @click="pcToggle(r.phase_no, c.phase_no)"
                    >
                      <span class="tr-mx-val">{{ r.phase_no === c.phase_no ? '—' : (pcIsOn(r.phase_no, c.phase_no) ? '●' : '') }}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-else class="sg-empty">暂无相位，请先在「相位配置」页签添加并保存相位</div>
            <div class="tr-legend">
              <span class="pc-lg-on"><i></i>冲突</span>
              <span class="pc-lg-off"><i></i>无冲突</span>
              <span>— 自身（不可配置）</span>
            </div>
          </div>

        </div>

        <!-- 拖拽幽灵（跟随鼠标） -->
        <div v-if="dragGhost.show" class="sg-ghost" :style="{ left: dragGhost.x + 12 + 'px', top: dragGhost.y + 12 + 'px' }">
          {{ dragGhost.label }}
        </div>
      </aside>

      <!-- Right: 阶段/方案/日计划/调度 -->
      <main class="pc-right">
        <!-- 阶段 / 阶段过渡约束 -->
        <div class="pc-section">
          <div class="pane-head">
            <div class="pane-kicker">
              <span class="pane-step">02</span>
              <div class="cfg-tabs">
                <button class="cfg-tab" :class="{ active: stageTab === 'stage' }" @click="stageTab = 'stage'">阶段</button>
                <button class="cfg-tab" :class="{ active: stageTab === 'transition' }" @click="stageTab = 'transition'">过渡约束</button>
              </div>
            </div>
            <button v-if="stageTab === 'stage'" class="btn-add" @click="addStage" :disabled="stageEditing || !phases.length">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
              新增阶段
            </button>
            <button v-else class="btn-add btn-danger" @click="deleteTransRec(transActiveNo)" :disabled="transActiveNo == null || !transRecOf(transActiveNo)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
              清除约束
            </button>
          </div>

          <div v-if="stageTab === 'stage'" class="stage-row">
            <!-- 阶段卡片 -->
            <div v-for="s in stages" :key="s.stage_id" class="stage-card"
              :class="{ 'stage-card-editing': stageForm && stageForm.stage_id === s.stage_id, 'sg-card-dragover': dragOverStageId === s.stage_id, 'stage-card-draggable': !stageForm || stageForm.stage_id !== s.stage_id }"
              :data-stage-id="s.stage_id"
              @mousedown="!stageForm || stageForm.stage_id !== s.stage_id ? onStageCardDragStart($event, s) : null">
              <!-- 列表模式 -->
              <template v-if="!stageForm || stageForm.stage_id !== s.stage_id">
                <div class="sg-card-head">
                  <div class="sg-card-col-name">
                    <span class="sg-card-no">S{{ s.stage_no }}</span>
                    <input class="sg-card-name" v-model="s.stage_name" placeholder="阶段名称" @change="autoSaveStage(s)" />
                    <button class="act-edit" title="阶段设置" @click="editStage(s)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5z"/></svg>
                    </button>
                    <button class="act-del" title="删除" @click="deleteStage(s)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                    </button>
                  </div>
                </div>
                <div class="stage-card-diagrams">
                  <template v-for="p in s.phases" :key="'sg'+p.phase_no">
                    <div v-for="lno in groupLgNos(p.phase_no)" :key="'d'+lno" class="sg-phase-arrow" :class="{ 'sg-phase-arrow-ped': chipIsPed(lno) }" :title="phaseChipLabel(lno)">
                      <svg v-if="chipIsPed(lno)" class="sg-phase-arrow-svg" viewBox="-15 -15 30 30" role="img" :aria-label="phaseChipLabel(lno)">
                        <g :transform="`rotate(${phaseChipDeg(lno)})`">
                          <rect x="-9" y="-7" width="18" height="1.5" rx="0.5" class="lg-ped-stop" />
                          <rect v-for="n in 6" :key="'sc'+n"
                            :x="-8.5 + (n - 1) * 3" y="-3.5" width="2" height="10" rx="0.5"
                            :class="[
                              'lg-ped-stripe',
                              (chipPedType(lno) === 41 && n > 3) || (chipPedType(lno) === 42 && n <= 3) ? 'lg-ped-dim' : 'lg-ped-bright'
                            ]"
                          />
                        </g>
                      </svg>
                      <svg v-else class="sg-phase-arrow-svg" :viewBox="phaseChipViewBox(lno)" role="img" :aria-label="phaseChipLabel(lno)">
                        <g :transform="`rotate(${phaseChipDeg(lno)})`">
                          <path v-for="(ml, mi) in chipLaneData(lno)" :key="'ca'+mi"
                            :d="miniLaneArrowPath(-lanesTotalW(chipLaneData(lno)) / 2 + miniLaneOffset(chipLaneData(lno), mi) + laneW(ml) / 2, ml.turns, 0, laneW(ml), laneH(ml))"
                            class="sg-chip-lane-arrow"
                          />
                        </g>
                      </svg>
                    </div>
                  </template>
                </div>
              </template>
              <!-- 编辑模式 -->
              <template v-else>
                <div class="stage-card-edit">
                  <div class="form-row">
                    <label>名称<input v-model="stageForm.stage_name" placeholder="如：东西直行" /></label>
                  </div>
                  <div class="form-section">
                    <div class="section-title">选择相位
                      <button class="btn-sm" @click="addStagePhase" :disabled="stageForm.phases.length >= phases.length">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
                        添加
                      </button>
                    </div>
                    <div v-for="(ph, li) in stageForm.phases" :key="li" class="light-row">
                      <select v-model.number="ph.phase_no" class="light-group-sel">
                        <option v-for="g in phases" :key="g.phase_no" :value="g.phase_no">{{ g.phase_name }}</option>
                      </select>
                      <label class="phase-time-field">晚启<input type="number" v-model.number="ph.early_start" min="0" class="phase-time-input" /></label>
                      <label class="phase-time-field">早断<input type="number" v-model.number="ph.late_end" min="0" class="phase-time-input" /></label>
                      <button class="act-del sm" @click="removeStagePhase(li)" :disabled="stageForm.phases.length <= 1">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                      </button>
                    </div>
                  </div>
                  <div class="form-actions">
                    <button class="btn-cancel" @click="cancelStage">取消</button>
                    <button class="btn-save" @click="saveStage">保存</button>
                  </div>
                </div>
              </template>
            </div>

            <div v-if="!stages.length" class="empty-hint">暂无阶段，点击「新增阶段」开始配置</div>
            <div v-if="!phases.length" class="empty-hint warn">请先完成相位配置</div>
          </div>

          <!-- Tab 2: 阶段过渡约束配置（图形化） -->
          <div v-else class="tr-panel">
            <div v-if="transStageList.length < 2" class="empty-hint warn">至少需要 2 个已分配阶段号的阶段才能配置过渡约束</div>
            <template v-else>
              <!-- 阶段选择 tab -->
              <div class="scheme-tabs tr-tabs">
                <button v-for="s in transStageList" :key="'trt'+s.stage_id" class="scheme-tab"
                  :class="{ active: transActiveNo === Number(s.stage_no) }"
                  :title="s.stage_name"
                  @click="activeTransStageNo = Number(s.stage_no)">
                  <i class="tr-tab-dot" :class="{ 'tr-tab-has': !!transRecOf(s.stage_no) }"></i>
                  S{{ s.stage_no }}
                </button>
              </div>

              <template v-if="transActiveNo != null">
                <!-- 当前阶段的过渡约束卡片 -->
                <div class="tr-card">
                  <div class="tr-card-head">
                    <span class="scheme-no">S{{ transActiveNo }}</span>
                    <span class="tr-card-name">{{ stageNameByNo(transActiveNo) || '未命名阶段' }}</span>
                    <span class="tr-card-summary">{{ transRowSummary(transActiveNo) }}</span>
                  </div>
                  <div class="tr-flow">
                    <div class="tr-flow-src">
                      <span class="tr-flow-src-no">S{{ transActiveNo }}</span>
                      <span class="tr-flow-src-name">{{ stageNameByNo(transActiveNo) || '当前阶段' }}</span>
                    </div>
                    <div class="tr-flow-targets">
                      <div v-for="t in transStageList" :key="'trf'+t.stage_no"
                        class="tr-target" :class="['tr-kind-' + transMeta(transActiveNo, t.stage_no).kind]"
                        @click.stop="openTransCell(transActiveNo, t.stage_no, 'card')">
                        <template v-if="Number(t.stage_no) !== Number(transActiveNo)">
                          <svg class="tr-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <template v-if="transMeta(transActiveNo, t.stage_no).kind === 'direct'"><path d="M4 12h15M14 6l6 6-6 6"/></template>
                            <template v-else-if="transMeta(transActiveNo, t.stage_no).kind === 'via'"><path d="M4 16h6a4 4 0 004-4V8M11 5l3 3-3 3"/><path d="M14 12h5M15 9l4 3-4 3" opacity="0.55"/></template>
                            <template v-else><circle cx="12" cy="12" r="8.5"/><path d="M8.5 8.5l7 7M15.5 8.5l-7 7"/></template>
                          </svg>
                          <span class="tr-target-no">S{{ t.stage_no }}</span>
                          <span class="tr-target-name">{{ t.stage_name || '阶段' + t.stage_no }}</span>
                          <span class="tr-target-val">{{ transMeta(transActiveNo, t.stage_no).label }}</span>
                          <!-- 编辑弹窗 -->
                          <div v-if="transCellEdit && transCellEdit.src === 'card' && transCellEdit.from === Number(transActiveNo) && transCellEdit.to === Number(t.stage_no)"
                            class="tr-popup" @click.stop>
                            <div class="tr-popup-title">S{{ transActiveNo }} → S{{ t.stage_no }}</div>
                            <button class="tr-popup-opt direct" :class="{ on: transVal(transActiveNo, t.stage_no) === 0 }"
                              @click.stop="setTransVal(transActiveNo, t.stage_no, 0)">
                              <i></i>直接跳转（0）
                            </button>
                            <button class="tr-popup-opt forbid" :class="{ on: transVal(transActiveNo, t.stage_no) === 255 }"
                              @click.stop="setTransVal(transActiveNo, t.stage_no, 255)">
                              <i></i>禁止跳转（255）
                            </button>
                            <div class="tr-popup-via-title">经由阶段过渡</div>
                            <div class="tr-popup-vias">
                              <button v-for="v in transViaOptions(transActiveNo, t.stage_no)" :key="'v'+v.stage_no"
                                class="tr-popup-via" :class="{ on: transVal(transActiveNo, t.stage_no) === Number(v.stage_no) }"
                                :title="v.stage_name"
                                @click.stop="setTransVal(transActiveNo, t.stage_no, Number(v.stage_no))">
                                S{{ v.stage_no }}
                              </button>
                            </div>
                          </div>
                        </template>
                        <template v-else>
                          <span class="tr-target-no">S{{ t.stage_no }}</span>
                          <span class="tr-target-name">当前阶段</span>
                        </template>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- 全阶段过渡约束矩阵总览 -->
                <div class="tr-matrix-wrap">
                  <div class="tr-matrix-title">全部阶段过渡总览</div>
                  <table class="tr-matrix">
                    <thead>
                      <tr><th class="tr-mx-corner">↓起 \ 目→</th><th v-for="t in transStageList" :key="'mh'+t.stage_no">S{{ t.stage_no }}</th></tr>
                    </thead>
                    <tbody>
                      <tr v-for="f in transStageList" :key="'mr'+f.stage_no"
                        :class="{ 'tr-mx-active': Number(f.stage_no) === Number(transActiveNo) }">
                        <th :title="f.stage_name" @click="activeTransStageNo = Number(f.stage_no)">S{{ f.stage_no }}</th>
                        <td v-for="t in transStageList" :key="'mc'+f.stage_no+'-'+t.stage_no"
                          class="tr-mx-cell" :class="['tr-kind-' + transMeta(f.stage_no, t.stage_no).kind]"
                          :title="'S' + f.stage_no + ' → S' + t.stage_no + '：' + transMeta(f.stage_no, t.stage_no).label"
                          @click.stop="activeTransStageNo = Number(f.stage_no); openTransCell(f.stage_no, t.stage_no, 'mx')">
                          <span class="tr-mx-val">{{ transMeta(f.stage_no, t.stage_no).kind === 'direct' ? '0' : transMeta(f.stage_no, t.stage_no).kind === 'forbid' ? '×' : transMeta(f.stage_no, t.stage_no).kind === 'via' ? transMeta(f.stage_no, t.stage_no).via : '—' }}</span>
                          <div v-if="transCellEdit && transCellEdit.src === 'mx' && transCellEdit.from === Number(f.stage_no) && transCellEdit.to === Number(t.stage_no)"
                            class="tr-popup tr-popup-mx" @click.stop>
                            <div class="tr-popup-title">S{{ f.stage_no }} → S{{ t.stage_no }}</div>
                            <button class="tr-popup-opt direct" :class="{ on: transVal(f.stage_no, t.stage_no) === 0 }"
                              @click.stop="setTransVal(f.stage_no, t.stage_no, 0)">
                              <i></i>直接跳转（0）
                            </button>
                            <button class="tr-popup-opt forbid" :class="{ on: transVal(f.stage_no, t.stage_no) === 255 }"
                              @click.stop="setTransVal(f.stage_no, t.stage_no, 255)">
                              <i></i>禁止跳转（255）
                            </button>
                            <div class="tr-popup-via-title">经由阶段过渡</div>
                            <div class="tr-popup-vias">
                              <button v-for="v in transViaOptions(f.stage_no, t.stage_no)" :key="'mv'+v.stage_no"
                                class="tr-popup-via" :class="{ on: transVal(f.stage_no, t.stage_no) === Number(v.stage_no) }"
                                :title="v.stage_name"
                                @click.stop="setTransVal(f.stage_no, t.stage_no, Number(v.stage_no))">
                                S{{ v.stage_no }}
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  <div class="tr-legend">
                    <span class="tr-kind-direct"><i></i>直接跳转（0）</span>
                    <span class="tr-kind-via"><i></i>经由阶段（1~254）</span>
                    <span class="tr-kind-forbid"><i></i>禁止跳转（255）</span>
                  </div>
                </div>
              </template>
            </template>
          </div>
        </div>

        <!-- Step 3: 方案 -->
        <div class="pc-section">
          <div class="pane-head">
            <div class="pane-kicker">
              <span class="pane-step">03</span>
              <h3>方案</h3>
            </div>
          </div>
          <div class="scheme-tabs">
            <button v-for="s in schemes" :key="s.scheme_id" class="scheme-tab"
              :class="{ active: activeSchemeId === s.scheme_id }"
              @mousedown="onSchemeTabDragStart($event, s)"
              @click="selectScheme(s)">
              P{{ s.scheme_no }}
            </button>
            <button class="scheme-tab scheme-tab-add" @click="addScheme" :disabled="!stages.length" title="新增方案">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
            </button>
            <button v-if="activeSchemeId && schemeForm?.scheme_id" class="scheme-tab-del" title="删除方案" @click="deleteScheme(schemeForm)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
            </button>
          </div>

          <!-- 编辑模式 (所有方案卡片均可直接修改) -->
          <div v-if="schemeEditing && schemeForm" class="scheme-card" :class="{ 'scheme-card-dragover': dragOverScheme }" data-scheme-dropzone>
            <div class="scheme-card-head">
              <div class="scheme-info-row">
                <span class="scheme-no">P{{ schemeForm.scheme_no }}</span>
                <input class="scheme-name-input" v-model="schemeForm.scheme_name" placeholder="方案名称" />
                <span class="scheme-cycle">周期 <strong>{{ schemeStageSum }}</strong>s</span>
                <label class="scheme-meta-field">协调阶段号<input type="number" v-model.number="schemeForm.coord_stage_no" min="0" /></label>
                <label class="scheme-meta-field">相位差<input type="number" v-model.number="schemeForm.coord_phase_diff" min="0" /></label>
              </div>
            </div>
            <div class="scheme-timeline-wrap">
              <div v-if="schemeForm.stages.length" class="scheme-timeline">
                <div v-for="(ss, si) in schemeForm.stages" :key="ss._sid" class="scheme-stage-block"
                  :style="{ flex: schemeStageDuration(ss) + ' 0 0px', minWidth: '80px' }"
                  :class="{ 'ssb-settings-open': schemeSettingsStageId === ss._sid }">
                  <div class="ssb-bar" @mousedown="onSchemeStageDragStart($event, si)">
                    <div class="ssb-bar-head">
                      <span class="ssb-idx">{{ si + 1 }}</span>
                      <span class="ssb-name">{{ stageNameByNo(ss.stage_no) || 'S' + ss.stage_no }}</span>
                      <button class="ssb-settings-btn" @click.stop="schemeSettingsStageId = schemeSettingsStageId === ss._sid ? null : ss._sid">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 15a3 3 0 100-6 3 3 0 000 6z"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
                      </button>
                      <button class="ssb-del-btn" @click.stop="removeSchemeStage(si)">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                      </button>
                    </div>
                    <div class="ssb-dur-row"><span class="ssb-dur">{{ schemeStageDuration(ss) }}s</span></div>
                    <div class="ssb-icons">
                      <div v-for="(lno, li) in stageLgNos(ss.stage_no)" :key="'ic'+li+'-'+lno" class="sg-phase-arrow" :class="{ 'sg-phase-arrow-ped': chipIsPed(lno) }" :title="phaseChipLabel(lno)">
                        <svg v-if="chipIsPed(lno)" class="sg-phase-arrow-svg" viewBox="-15 -15 30 30" role="img" :aria-label="phaseChipLabel(lno)">
                          <g :transform="`rotate(${phaseChipDeg(lno)})`">
                            <rect x="-9" y="-7" width="18" height="1.5" rx="0.5" class="lg-ped-stop" />
                            <rect v-for="n in 6" :key="'sc'+n"
                              :x="-8.5 + (n - 1) * 3" y="-3.5" width="2" height="10" rx="0.5"
                              :class="[
                                'lg-ped-stripe',
                                (chipPedType(lno) === 41 && n > 3) || (chipPedType(lno) === 42 && n <= 3) ? 'lg-ped-dim' : 'lg-ped-bright'
                              ]"
                            />
                          </g>
                        </svg>
                        <svg v-else class="sg-phase-arrow-svg" :viewBox="phaseChipViewBox(lno)" role="img" :aria-label="phaseChipLabel(lno)">
                          <g :transform="`rotate(${phaseChipDeg(lno)})`">
                            <path v-for="(ml, mi) in chipLaneData(lno)" :key="'ca'+mi"
                              :d="miniLaneArrowPath(-lanesTotalW(chipLaneData(lno)) / 2 + miniLaneOffset(chipLaneData(lno), mi) + laneW(ml) / 2, ml.turns, 0, laneW(ml), laneH(ml))"
                              class="sg-chip-lane-arrow"
                            />
                          </g>
                        </svg>
                      </div>
                    </div>
                    <div class="ssb-resize-handle" @mousedown="onSchemeStageResizeStart($event, ss)"></div>
                  </div>
                  <div v-if="schemeSettingsStageId === ss._sid" class="ssb-settings-popup" @mousedown.stop>
                    <div class="ssb-settings-grid">
                      <label>黄灯<input type="number" v-model.number="ss.yellow_time" min="0" /></label>
                      <label>全红<input type="number" v-model.number="ss.allred_time" min="0" /></label>
                      <label>绿闪<input type="number" v-model.number="ss.green_flash_time" min="0" /></label>
                      <label>红闪<input type="number" v-model.number="ss.red_flash_time" min="0" /></label>
                      <label>最大绿<input type="number" v-model.number="ss.max_green" min="0" /></label>
                      <label>最小绿<input type="number" v-model.number="ss.min_green" min="0" /></label>
                      <label>最大绿2<input type="number" v-model.number="ss.max_green2" min="0" /></label>
                      <label>延长绿(s)<input type="number" v-model.number="ss.ext_green_time" min="0" /></label>
                      <label>阶段类型
                        <select v-model.number="ss.stage_type">
                          <option :value="16">固定出现</option>
                          <option :value="32">按需出现</option>
                        </select>
                      </label>
                      <label>扩展参数
                        <select v-model.number="ss.ext_flag">
                          <option :value="0">不使用</option>
                          <option :value="1">使用</option>
                        </select>
                      </label>
                    </div>
                  </div>
                </div>
              </div>
              <div v-else class="scheme-timeline-empty">
                <span>拖拽上方阶段卡片到这里开始配置方案</span>
              </div>
            </div>
            <div class="scheme-special">
              <div class="scheme-special-head">
                <span class="scheme-special-title">特殊相位</span>
                <button class="btn-sm" type="button" @click="addSpecialPhase"
                  :disabled="!phases.length || (schemeForm.special_phases || []).length >= MAX_SPECIAL_PHASES">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
                  添加
                </button>
              </div>
              <div v-if="(schemeForm.special_phases || []).length" class="scheme-special-list">
                <div v-for="(sp, si) in schemeForm.special_phases" :key="'sph' + si" class="scheme-special-row">
                  <label class="scheme-special-field">相位
                    <select v-model.number="sp.phase_no">
                      <option v-for="g in phases" :key="g.phase_no" :value="g.phase_no">P{{ g.phase_no }} {{ g.phase_name }}</option>
                    </select>
                  </label>
                  <label class="scheme-special-field">灯色
                    <span class="scheme-lamp-sel">
                      <i class="scheme-lamp-dot" :style="{ background: lampColorOf(sp.phase_status).color }"></i>
                      <select v-model.number="sp.phase_status">
                        <option v-for="c in LAMP_COLORS" :key="c.code" :value="c.code">{{ c.code }} {{ c.label }}</option>
                      </select>
                    </span>
                  </label>
                  <button class="act-del sm" type="button" title="删除" @click="removeSpecialPhase(si)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                  </button>
                </div>
              </div>
              <div v-else class="scheme-special-empty">未设置特殊相位</div>
            </div>
            <div class="scheme-card-actions" v-if="schemeDirty || !schemeForm.scheme_id">
              <button v-if="!schemeForm.scheme_id" class="btn-cancel" @click="cancelScheme">取消</button>
              <button class="btn-save" @click="saveScheme">保存</button>
            </div>
          </div>

          <div v-else-if="!schemes.length" class="empty-hint" >暂无方案，点击「+」开始配置</div>
        </div>

        <!-- Step 4: 日计划 -->
        <div class="pc-section">
          <div class="pane-head">
            <div class="pane-kicker">
              <span class="pane-step">04</span>
              <h3>日计划</h3>
            </div>
          </div>
          <div class="scheme-tabs">
            <button v-for="d in dayplans" :key="d.dayplan_id" class="scheme-tab"
              :class="{ active: activeDayplanId === d.dayplan_id }"
              @click="selectDayplan(d)">
              D{{ d.dayplan_no }}
            </button>
            <button class="scheme-tab scheme-tab-add" @click="addDayplan" :disabled="!schemes.length" title="新增日计划">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
            </button>
            <button v-if="activeDayplanId && dayplanForm?.dayplan_id" class="scheme-tab-del" title="删除日计划" @click="deleteDayplan(dayplanForm)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
            </button>
          </div>

          <div v-if="dayplanForm" class="dp-card">
            <div class="dp-card-head">
              <span class="scheme-no">D{{ dayplanForm.dayplan_no }}</span>
              <input class="scheme-name-input" v-model="dayplanForm.dayplan_name" placeholder="日计划名称" />
              <span class="dp-segcount">共 {{ dayplanForm.periods.length }} 个时段</span>
              <span class="dp-hint">右键添加 / 删除时段</span>
            </div>

            <div class="dp-body">
              <div class="dp-timeline">
                <div v-for="(p, i) in dayplanForm.periods" :key="i"
                  class="dp-seg" :class="{ 'dp-seg-over': dragOverDpSeg === i }"
                  :style="{ flex: dpSegFlex(i) + ' 0 0px' }"
                  :data-dayplan-seg="i"
                  @contextmenu.prevent="openDpMenu($event, i)">
                  <span class="dp-seg-start">{{ p.start_time }}</span>
                  <div class="dp-seg-mid">
                    <div class="dp-chip" :class="{ 'dp-chip-editing': dpCtrlEdit === i }"
                      @click="dpCtrlEdit = dpCtrlEdit === i ? null : i">{{ p.scheme_no ? 'P' + p.scheme_no : '—' }}</div>
                    <span class="dp-ctrl-text">{{ ctrlModeLabel(p.ctrl_mode) }}</span>
                  </div>
                  <div v-if="dpCtrlEdit === i" class="dp-ctrl-popup" @mousedown.stop @contextmenu.stop.prevent>
                    <label>控制方式
                      <select v-model="p.ctrl_mode" @change="dpCtrlEdit = null">
                        <option v-for="m in CTRL_MODE_SELECTABLE" :key="m.code" :value="m.code">{{ m.code }} - {{ m.label }}</option>
                      </select>
                    </label>
                  </div>
                  <div v-if="i < dayplanForm.periods.length - 1" class="dp-resize-handle"
                    @mousedown="onDpSegResizeStart($event, i)"></div>
                </div>
                <span class="dp-seg-end">24:00</span>
              </div>
              <div class="dp-scale">
                <span v-for="h in 25" :key="h" class="dp-scale-tick" :style="{ left: ((h - 1) / 24 * 100) + '%' }">
                  <i></i><b>{{ h - 1 }}</b>
                </span>
              </div>
            </div>

            <div class="scheme-card-actions" v-if="dayplanDirty || !dayplanForm.dayplan_id">
              <button v-if="!dayplanForm.dayplan_id" class="btn-cancel" @click="cancelDayplan">取消</button>
              <button class="btn-save" @click="saveDayplan">保存</button>
            </div>
          </div>

          <div v-else-if="!dayplans.length" class="empty-hint" >暂无日计划，点击「+」开始配置</div>

          <div v-if="dpMenu.show" class="dp-menu" :style="{ left: dpMenu.x + 'px', top: dpMenu.y + 'px' }" @click.stop @contextmenu.prevent>
            <div class="dp-menu-item" @click="splitDpSegment(dpMenu.segIdx)">添加时段</div>
            <div class="dp-menu-item danger" @click="deleteDpSegment(dpMenu.segIdx)">删除时段</div>
          </div>
        </div>

        <!-- Step 5: 调度 -->
        <div class="pc-section">
          <div class="pane-head">
            <div class="pane-kicker">
              <span class="pane-step">05</span>
              <h3>调度</h3>
            </div>
          </div>
          <div class="scheme-tabs">
            <button v-for="s in schedules" :key="s.schedule_id" class="scheme-tab sch-tab"
              :class="{ active: activeScheduleId === s.schedule_id }"
              :title="scheduleSummary(s)"
              @click="selectSchedule(s)">
              <i class="sch-tab-type" :data-t="s.schedule_type"></i>
              S{{ s.schedule_no }}
            </button>
            <button class="scheme-tab scheme-tab-add" @click="addSchedule" :disabled="!dayplans.length" title="新增调度">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
            </button>
            <button v-if="activeScheduleId && scheduleForm?.schedule_id" class="scheme-tab-del" title="删除调度" @click="deleteSchedule(scheduleForm)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
            </button>
          </div>

          <div v-if="scheduleForm" class="dp-card sch-card">
            <div class="dp-card-head">
              <span class="scheme-no">S{{ scheduleForm.schedule_no }}</span>
              <input class="scheme-name-input" v-model="scheduleForm.schedule_name" placeholder="调度名称（≤50字符）" maxlength="50" />
              <span class="sch-summary">{{ scheduleSummary(scheduleForm) }}</span>
            </div>

            <div class="sch-body">
              <!-- 调度类型（图形化切换） -->
              <div class="sch-field">
                <span class="sch-label">调度类型</span>
                <div class="sch-type-pills">
                  <button v-for="t in SCHEDULE_TYPES" :key="t.value" class="sch-type-pill"
                    :class="{ active: scheduleForm.schedule_type === t.value }"
                    @click="scheduleForm.schedule_type = t.value; onSchTypeChange()">
                    <svg class="stp-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                      <template v-if="t.value === 1">
                        <rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/><circle cx="12" cy="15.5" r="1.6" fill="currentColor" stroke="none"/>
                      </template>
                      <template v-else-if="t.value === 2">
                        <rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/><path d="M7 15h10" stroke-dasharray="2 2"/>
                      </template>
                      <template v-else>
                        <rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18M7 14h2M11 14h2M15 14h2M7 18h2M11 18h2"/>
                      </template>
                    </svg>
                    {{ t.label }}
                  </button>
                </div>
              </div>

              <!-- 生效日期范围：12 个月时间轴（类型1/2） -->
              <div class="sch-field" v-if="scheduleForm.schedule_type !== 3">
                <span class="sch-label">生效日期</span>
                <div class="sch-month-wrap">
                  <div class="sch-month-track">
                    <div class="sch-month-cells">
                      <span v-for="m in 12" :key="m" class="sch-month-cell">{{ m }}月</span>
                    </div>
                    <div class="sch-range" :style="schRangeStyle">
                      <span class="sch-range-md start">{{ scheduleForm.start_md }}</span>
                      <span class="sch-range-md end">{{ scheduleForm.end_md }}</span>
                      <i class="sch-range-handle left" @mousedown="onSchRangeDragStart($event, 'start')"></i>
                      <i class="sch-range-handle right" @mousedown="onSchRangeDragStart($event, 'end')"></i>
                    </div>
                  </div>
                </div>
              </div>
              <div class="sch-field" v-else>
                <span class="sch-label">生效日期</span>
                <span class="sch-fullyear">全年生效（01-01 ~ 12-31）</span>
              </div>

              <!-- 周几（类型2/3）：点选 -->
              <div class="sch-field" v-if="scheduleForm.schedule_type !== 1">
                <span class="sch-label">周几</span>
                <div class="sch-week-strip">
                  <button v-for="w in WEEKDAYS" :key="w.value" class="sch-week-cell"
                    :class="{ active: scheduleForm.weekday === w.value }"
                    @click="scheduleForm.weekday = w.value">
                    {{ w.label }}
                  </button>
                </div>
              </div>

              <!-- 日计划号：点选 -->
              <div class="sch-field">
                <span class="sch-label">日计划</span>
                <div class="sch-dp-chips">
                  <button v-for="d in dayplans" :key="d.dayplan_no" class="sch-dp-chip"
                    :class="{ active: scheduleForm.dayplan_no === d.dayplan_no }"
                    :title="d.dayplan_name"
                    @click="scheduleForm.dayplan_no = d.dayplan_no">
                    <b>D{{ d.dayplan_no }}</b><span>{{ d.dayplan_name || '未命名' }}</span>
                  </button>
                </div>
              </div>
            </div>

            <div class="scheme-card-actions" v-if="scheduleDirty || !scheduleForm.schedule_id">
              <button v-if="!scheduleForm.schedule_id" class="btn-cancel" @click="cancelSchedule">取消</button>
              <button class="btn-save" @click="saveSchedule">保存</button>
            </div>
          </div>

          <div v-else-if="!schedules.length" class="empty-hint" >暂无调度，点击「+」开始配置</div>
          <div v-if="!dayplans.length" class="empty-hint warn">请先完成日计划配置</div>
        </div>
      </main>
    </div>

    <!-- Loading -->
    <div v-else class="pc-loading">
      <div class="loading-spin"></div>
      <span>加载中...</span>
    </div>

    <!-- 上载/下载方案弹窗（共享 TransferDialog，与基础数据管理路口列表同一条上载/下载路径）：
         渠化参数 + 方案参数两组默认全选，上载完成可确认写入数据库并刷新本页配时数据 -->
    <TransferDialog
      :open="transfer.open"
      :mode="transfer.mode"
      :intersection="transferIntersection"
      :default-check-all="true"
      @close="transfer.open = false"
      @toast="toast"
      @persisted="onTransferPersisted"
    />

    <!-- Toast -->
    <transition name="toast-pop">
      <div v-if="toastVisible" class="pc-toast" :class="toastType">
        <svg v-if="toastType === 'success'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"/></svg>
        <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
        <span>{{ toastMsg }}</span>
      </div>
    </transition>

    <!-- 删除引用阻断模态弹窗（协议 11.1）：原样显示后端拒绝删除的中文 msg -->
    <transition name="block-modal-fade">
      <div
        v-if="blockModalVisible"
        class="block-modal-mask"
        @click.self="closeBlockModal"
        @keydown="onBlockModalKeydown"
      >
        <div
          class="block-modal-box"
          role="dialog"
          aria-modal="true"
          aria-labelledby="block-modal-title"
          aria-describedby="block-modal-desc"
        >
          <div class="block-modal-head">
            <svg class="block-modal-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>
            <h3 id="block-modal-title">无法删除</h3>
          </div>
          <p id="block-modal-desc" class="block-modal-msg">{{ blockModalMsg }}</p>
          <div class="block-modal-foot">
            <button ref="blockModalOkRef" type="button" class="block-modal-ok" @click="closeBlockModal">知道了</button>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
/* ==================== Layout ==================== */
.pc-panel {
  position: relative;
  width: 100%; height: 100vh; overflow: hidden;
  display: flex; flex-direction: column;
  color: #dce6f2;
  font-family: 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif;
  user-select: none;
  background:
    linear-gradient(180deg, rgba(86, 200, 255, 0.08) 0 1px, transparent 1px),
    linear-gradient(180deg, #072238 0%, #041c32 42%, #031018 100%);
}
.pc-panel, .pc-panel * { box-sizing: border-box; }

/* ==================== Header ==================== */
.pc-head {
  flex: 0 0 40px; display: flex; align-items: center; gap: 8px;
  padding: 0 14px;
  border-bottom: 1px solid rgba(96, 216, 255, 0.18);
  background: linear-gradient(180deg, rgba(10, 48, 78, 0.92), rgba(6, 28, 48, 0.88));
}
.pc-head-dot {
  width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: #2fbf78;
}
.pc-head-title {
  margin: 0; min-width: 0;
  font-size: 15px; font-weight: 700; color: #f3fbff;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.pc-head-tag {
  flex-shrink: 0; height: 20px; padding: 0 8px;
  display: inline-flex; align-items: center;
  font-size: 11px; font-weight: 600; color: #8fd4ef;
  border: 1px solid rgba(96, 216, 255, 0.28); border-radius: 3px;
  background: rgba(8, 36, 58, 0.7);
}
.head-seq {
  display: flex; align-items: center; gap: 7px;
  height: 24px; padding: 0 10px; border-radius: 3px;
  background: rgba(8, 36, 58, 0.7);
  border: 1px solid rgba(96, 216, 255, 0.22);
  white-space: nowrap;
}
.head-seq-label { font-size: 11px; font-weight: 600; color: #8fd4ef; }
.head-seq-val {
  font-size: 13px; font-weight: 700; color: #e2c27a;
  font-family: 'Bahnschrift', 'Consolas', monospace;
}
.head-actions { display: flex; gap: 6px; margin-left: auto; }
.btn-transfer {
  display: flex; align-items: center; gap: 5px;
  height: 26px; padding: 0 10px;
  border: 1px solid rgba(96, 216, 255, 0.28); border-radius: 4px;
  cursor: pointer; font-size: 12px; font-weight: 600; font-family: inherit;
  color: #f2fbff;
}
.btn-transfer:hover { filter: brightness(1.08); }
.btn-transfer:focus-visible { outline: 2px solid #3aa4d4; outline-offset: 1px; }
.btn-transfer svg { width: 13px; height: 13px; flex-shrink: 0; }
.btn-transfer.up {
  background: linear-gradient(180deg, #1a8a58, #127048);
  border-color: rgba(47, 191, 120, 0.45);
}
.btn-transfer.down {
  background: linear-gradient(180deg, #c9a227, #9a7a12);
  border-color: rgba(226, 194, 122, 0.45); color: #1a1406;
}

/* ==================== Body ==================== */
.pc-body { flex: 1; display: flex; min-height: 0; }

/* ==================== Left Column (Diagram + Signal Groups) ==================== */
.pc-left {
  flex: 0 0 760px; display: flex; flex-direction: column;
  border-right: 1px solid rgba(96, 216, 255, 0.16);
  background: linear-gradient(180deg, rgba(6, 32, 52, 0.92), rgba(4, 20, 36, 0.94));
  min-height: 0;
}
.isp-canvas {
  flex: 1 1 52%; max-height: 58%; min-height: 240px; min-width: 0;
  display: flex; align-items: stretch; justify-content: stretch;
  position: relative; padding: 8px 10px 6px;
}
.isp-canvas-frame {
  flex: 1; min-height: 0; min-width: 0;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid rgba(96, 216, 255, 0.22);
  background:
    radial-gradient(ellipse at 50% 42%, rgba(20, 70, 100, 0.28), transparent 62%),
    rgba(4, 18, 32, 0.55);
  overflow: hidden;
}
.qz-svg { height: 100%; width: auto; max-width: 100%; display: block; }
.qz-empty { fill: rgba(255, 255, 255, 0.4); font-size: 13px; letter-spacing: 0; }

/* Diagram SVG styles — 与 IntersectionPanel 完全一致 */
.ln-edge { stroke: rgba(210, 235, 255, 0.75); stroke-width: 1.5; }
.ln-yellow { stroke: #f5b800; stroke-width: 2; }
.ln-sep { stroke: rgba(210, 235, 255, 0.6); stroke-width: 1; }
.ln-sep-out { stroke: rgba(210, 235, 255, 0.35); stroke-width: 1; stroke-dasharray: 5 5; }
.ln-stop { stroke: rgba(210, 235, 255, 0.85); stroke-width: 3; }
.ln-cw-stripe { fill: rgba(230, 245, 255, 0.9); }
.ln-cw-split { stroke: #f5b800; stroke-width: 1; stroke-dasharray: 3 2; }
.ln-cw-island-dot { fill: #f5b800; stroke: rgba(2, 16, 34, 0.8); stroke-width: 1; }
.ln-wait { fill: none; stroke: #35b6ff; stroke-width: 1.4; stroke-dasharray: 5 4; stroke-linecap: round; stroke-linejoin: round; opacity: 0.9; pointer-events: none; }
.ln-wait-left { stroke: #4dffd2; }
.ln-wait-cap { fill: none; stroke: #4dffd2; stroke-width: 2; stroke-linecap: round; pointer-events: none; }
.ln-arrow { stroke: rgba(210, 235, 255, 0.8); stroke-width: 1.5; fill: none; stroke-linecap: round; stroke-linejoin: round; }
.qz-roadname { fill: #8fd4ef; font-size: 12px; pointer-events: none; }

/* Signal group markers on diagram */
.lg-marker-bg {
  fill: rgba(2, 16, 34, 0.92);
  stroke: rgba(96, 216, 255, 0.5); stroke-width: 1;
}
.lg-icon-arrow {
  fill: #56c8ff; fill-rule: nonzero; stroke: none;
}
.lg-mini-lane {
  fill: rgba(0, 40, 80, 0.5);
  stroke: rgba(96, 216, 255, 0.25); stroke-width: 0.6;
}
.lg-marker-ped { stroke: rgba(255, 209, 102, 0.6); }
.lg-marker-ped.lg-ped-type41 { stroke: rgba(100, 200, 255, 0.7); }
.lg-marker-ped.lg-ped-type42 { stroke: rgba(150, 255, 150, 0.7); }
.lg-ped-stop { fill: rgba(255, 255, 255, 0.9); }
.lg-ped-stripe { /* base */ }
.lg-ped-bright { fill: rgba(255, 209, 102, 0.9); }
.lg-ped-dim { fill: rgba(255, 209, 102, 0.15); }

/* ==================== Right Column (Stages/Schemes/Dayplans/Schedules) ==================== */
.pc-right {
  flex: 1; min-width: 0; display: flex; flex-direction: column;
  overflow-y: auto; overflow-x: hidden; gap: 8px; padding: 8px 10px 8px 8px;
  background: linear-gradient(180deg, rgba(6, 32, 52, 0.55), rgba(4, 20, 36, 0.72));
}
.pc-right::-webkit-scrollbar { width: 5px; }
.pc-right::-webkit-scrollbar-thumb { background: rgba(86, 200, 255, 0.28); border-radius: 2px; }

.pc-section {
  display: flex; flex-direction: column;
  margin: 0; padding: 0; min-height: 0;
  border: 1px solid rgba(96, 216, 255, 0.16); border-radius: 5px;
  background: rgba(8, 32, 52, 0.55);
}
.pc-right > .pc-section { flex: 0 0 auto; }
.pc-left > .pc-section {
  flex: 1; min-height: 0; overflow: hidden; margin: 0; border-radius: 0;
  border: none; border-top: 1px solid rgba(96, 216, 255, 0.16);
  background: transparent; padding-bottom: 0;
}
.pc-left > .pc-section::-webkit-scrollbar { width: 4px; }
.pc-left > .pc-section::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.15); border-radius: 2px; }
.pane-head {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; padding: 6px 10px; flex-shrink: 0;
  border-bottom: 1px solid rgba(96, 216, 255, 0.14);
  background: linear-gradient(180deg, rgba(10, 44, 70, 0.55), rgba(6, 26, 44, 0.2));
}
.pane-kicker { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pane-step {
  flex-shrink: 0;
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 12px; font-weight: 700; color: #e2c27a;
}
.pane-head h3 {
  margin: 0; font-size: 13px; font-weight: 600; color: #8fd4ef;
}

/* ==================== Buttons ==================== */
.btn-add {
  display: flex; align-items: center; gap: 5px;
  background: linear-gradient(180deg, rgba(40, 120, 168, 0.95), rgba(16, 70, 110, 0.96));
  border: 1px solid rgba(86, 200, 255, 0.5); color: #f2fbff; cursor: pointer;
  font-size: 12px; font-weight: 600; font-family: inherit;
  padding: 4px 10px; border-radius: 4px;
}
.btn-add:hover:not(:disabled) { background: linear-gradient(180deg, rgba(48, 138, 188, 0.98), rgba(20, 82, 126, 0.98)); }
.btn-add:disabled { opacity: 0.4; cursor: not-allowed; }
.btn-add svg { width: 13px; height: 13px; }
.pane-head-actions { display: flex; gap: 6px; }
.btn-batch {
  background: linear-gradient(180deg, #c9a227, #9a7a12);
  border-color: rgba(226, 194, 122, 0.5); color: #1a1406;
}

.btn-sm {
  display: inline-flex; align-items: center; gap: 4px;
  background: rgba(96, 216, 255, 0.08); border: 1px solid rgba(96, 216, 255, 0.25);
  color: rgba(96, 216, 255, 0.8); cursor: pointer;
  font-size: 11px; font-family: inherit; padding: 3px 8px; border-radius: 2px;
}
.btn-sm:hover:not(:disabled) { border-color: #56c8ff; color: #56c8ff; }
.btn-sm:disabled { opacity: 0.35; cursor: not-allowed; }
.btn-sm svg { width: 12px; height: 12px; }

.btn-cancel {
  background: transparent; border: 1px solid rgba(255, 255, 255, 0.2);
  color: rgba(255, 255, 255, 0.6); cursor: pointer;
  font-size: 12px; font-family: inherit; padding: 6px 16px; border-radius: 2px;
}
.btn-cancel:hover { border-color: rgba(255, 255, 255, 0.5); color: #fff; }

.btn-save {
  background: linear-gradient(180deg, rgba(40, 120, 168, 0.95), rgba(16, 70, 110, 0.96));
  border: 1px solid rgba(86, 200, 255, 0.5); color: #f2fbff; cursor: pointer;
  font-size: 12px; font-family: inherit; letter-spacing: 0;
  padding: 6px 20px; border-radius: 2px;
}
.btn-save:hover { filter: brightness(1.2); }

/* ==================== Data List ==================== */
.data-list { max-height: 220px; overflow-y: auto; padding: 8px 16px; }
.data-list::-webkit-scrollbar { width: 4px; }
.data-list::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.15); border-radius: 2px; }

.data-row {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 12px; margin-bottom: 6px;
  border: 1px solid rgba(96, 216, 255, 0.1);
  border-radius: 3px;
  background: rgba(0, 40, 80, 0.15);
  transition: all 0.15s;
}
.data-row:hover { border-color: rgba(96, 216, 255, 0.3); background: rgba(96, 216, 255, 0.04); }
.row-main { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; flex-wrap: wrap; }
.row-no {
  font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 12px; font-weight: 700;
  color: #56c8ff; min-width: 36px;
}
.row-name { font-size: 13px; color: #e8f7ff; font-weight: 500; }
.row-meta { font-size: 11px; color: rgba(96, 216, 255, 0.55); letter-spacing: 0; }
.row-tags { display: flex; gap: 4px; flex-wrap: wrap; }
.tag {
  font-size: 10px; color: rgba(96, 216, 255, 0.7);
  background: rgba(96, 216, 255, 0.06); border: 1px solid rgba(96, 216, 255, 0.15);
  padding: 1px 6px; border-radius: 2px; letter-spacing: 0;
}
.feat-tag {
  font-style: normal; font-size: 10px; color: #f5b800;
  background: rgba(245, 184, 0, 0.08); border: 1px solid rgba(245, 184, 0, 0.25);
  padding: 1px 5px; border-radius: 2px;
}

.row-actions { display: flex; gap: 6px; flex-shrink: 0; }
.act-edit, .act-del {
  background: transparent; border: none; cursor: pointer;
  padding: 3px; border-radius: 2px;
}
.act-edit { color: #35b6ff; }
.act-edit:hover { color: #7fd8ff; }
.act-del { color: #ff4d5e; }
.act-del:hover:not(:disabled) { color: #ff8090; }
.act-del:disabled { opacity: 0.3; cursor: not-allowed; }
.act-edit svg, .act-del svg { width: 12px; height: 12px; }
.act-del.sm svg { width: 10px; height: 10px; }

.empty-hint {
  text-align: center; padding: 16px 0; font-size: 12px;
  color: rgba(143, 172, 191, 0.85);
}
.empty-hint.warn { color: rgba(245, 184, 0, 0.6); }

/* ==================== Edit Form ==================== */
.edit-form { max-height: 300px; overflow-y: auto; padding: 12px 16px; }
.edit-form::-webkit-scrollbar { width: 4px; }
.edit-form::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.15); border-radius: 2px; }

.form-row {
  display: flex; gap: 12px; margin-bottom: 12px; flex-wrap: wrap;
}
.form-row label {
  display: flex; flex-direction: column; gap: 4px;
  font-size: 11px; color: rgba(255, 255, 255, 0.55); letter-spacing: 0;
  flex: 1; min-width: 120px;
}
.form-row input, .form-row select {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.2);
  color: #d8f4ff; font-size: 12px; font-family: inherit;
  padding: 6px 8px; border-radius: 2px; outline: none;
}
.form-row input:focus, .form-row select:focus { border-color: #56c8ff; }
.form-row input::placeholder { color: rgba(255, 255, 255, 0.2); }
.form-row select option { background: #06122a; }
.form-row input:disabled, .form-row select:disabled { opacity: 0.4; cursor: not-allowed; }

.form-section {
  margin: 12px 0; padding: 12px;
  border: 1px solid rgba(96, 216, 255, 0.1);
  border-radius: 3px;
  background: rgba(0, 30, 60, 0.2);
}
.section-title {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 12px; color: rgba(96, 216, 255, 0.7); letter-spacing: 0;
  margin-bottom: 10px; padding-bottom: 6px;
  border-bottom: 1px solid rgba(96, 216, 255, 0.08);
}
.form-hint { font-size: 11px; color: rgba(255, 255, 255, 0.3); margin-top: 6px; }

.form-actions {
  display: flex; justify-content: flex-end; gap: 10px;
  margin-top: 16px; padding-top: 12px;
  border-top: 1px solid rgba(96, 216, 255, 0.08);
}


/* ==================== Stage: Light Color Config ==================== */
.light-row {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 0; border-bottom: 1px solid rgba(96, 216, 255, 0.05);
}
.light-group-sel {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.2);
  color: #d8f4ff; font-size: 11px; font-family: inherit;
  padding: 4px 6px; border-radius: 2px; outline: none;
  min-width: 140px;
}
.light-group-sel option { background: #06122a; }
.phase-time-field {
  display: flex; align-items: center; gap: 4px;
  font-size: 11px; color: rgba(255, 255, 255, 0.6);
}
.phase-time-input {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 11px; font-family: inherit;
  padding: 2px 4px; border-radius: 2px; outline: none;
  width: 48px; text-align: center;
}
.light-colors { display: flex; align-items: center; gap: 4px; }
.color-label { font-size: 10px; color: rgba(255, 255, 255, 0.4); }
.color-sel {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 10px; font-family: inherit;
  padding: 2px 4px; border-radius: 2px; outline: none;
  width: 56px;
}
.color-sel option { background: #06122a; }

.light-preview {
  display: flex; gap: 2px; margin-left: 4px;
}
.mini-lights { display: flex; gap: 2px; margin-left: 4px; }
.ml {
  width: 8px; height: 8px; border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.15);
}
.ml-0 { background: transparent; }
.ml-1 { background: rgba(255, 255, 255, 0.15); }
.ml-2 { box-shadow: 0 0 4px currentColor; }
.ml-3 { animation: blink 0.8s infinite; }
/* Red/Yellow/Green coloring by position */
.mini-lights .ml:nth-child(1).ml-2 { background: #ff4d4f; color: #ff4d4f; }
.mini-lights .ml:nth-child(1).ml-3 { background: #ff4d4f; color: #ff4d4f; }
.mini-lights .ml:nth-child(2).ml-2 { background: #f5b800; color: #f5b800; }
.mini-lights .ml:nth-child(2).ml-3 { background: #f5b800; color: #f5b800; }
.mini-lights .ml:nth-child(3).ml-2 { background: #2fd68a; color: #2fd68a; }
.mini-lights .ml:nth-child(3).ml-3 { background: #2fd68a; color: #2fd68a; }
@keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }

.light-tag {
  display: flex; align-items: center; gap: 4px;
  background: rgba(0, 40, 80, 0.2);
  border: 1px solid rgba(96, 216, 255, 0.12);
  padding: 2px 6px; border-radius: 2px;
}

/* ==================== Scheme: Timeline Card ==================== */
.scheme-tabs {
  display: flex; gap: 4px; padding: 6px 10px;
  overflow-x: auto; flex-wrap: nowrap; flex-shrink: 0;
}
.scheme-tabs::-webkit-scrollbar { height: 3px; }
.scheme-tabs::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.15); border-radius: 2px; }
.scheme-tab {
  flex-shrink: 0; min-width: 38px; height: 28px;
  display: flex; align-items: center; justify-content: center;
  background: rgba(8, 32, 52, 0.55);
  border: 1px solid rgba(96, 216, 255, 0.16);
  border-radius: 4px; cursor: pointer;
  font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 12px; font-weight: 700;
  color: rgba(158, 214, 246, 0.74);
  padding: 0 8px;
}
.scheme-tab:hover { border-color: rgba(96, 216, 255, 0.4); color: #d5e6f0; }
.scheme-tab.active {
  color: #8fecff; border-color: rgba(86, 200, 255, 0.5);
  background: linear-gradient(180deg, rgba(36, 110, 156, 0.55), rgba(14, 62, 98, 0.72));
}
.scheme-tab-add {
  background: rgba(8, 32, 52, 0.4); border: 1px solid rgba(96, 216, 255, 0.28);
  color: #8fd4ef; min-width: 28px;
}
.scheme-tab-add:hover:not(:disabled) { border-color: rgba(96, 216, 255, 0.4); color: rgba(96, 216, 255, 0.7); }
.scheme-tab-add:disabled { opacity: 0.3; cursor: not-allowed; }
.scheme-tab-add svg { width: 14px; height: 14px; }

.scheme-tab-del {
  flex-shrink: 0; min-width: 28px; height: 28px;
  display: flex; align-items: center; justify-content: center;
  background: transparent; border: 1px solid rgba(255, 80, 80, 0.2);
  border-radius: 3px; cursor: pointer;
  color: rgba(255, 80, 80, 0.45); padding: 0;
  margin-left: auto;
  transition: all 0.15s;
}
.scheme-tab-del:hover { border-color: #ff4d5e; color: #ff4d5e; }
.scheme-tab-del svg { width: 14px; height: 14px; }

.scheme-name-text { font-size: 13px; color: #e8f7ff; font-weight: 500; letter-spacing: 0; }
.scheme-meta-val { font-size: 11px; color: rgba(255, 255, 255, 0.45); white-space: nowrap; }
.ssb-bar-readonly { cursor: default; }
.ssb-bar-readonly:hover { background: linear-gradient(180deg, rgba(0, 50, 100, 0.3) 0%, rgba(0, 30, 60, 0.15) 100%); }
.scheme-timeline-readonly .ssb-bar { cursor: default; }

.scheme-card {
  margin: 6px 8px 8px; padding: 0;
  border: 1px solid rgba(96, 216, 255, 0.15);
  border-radius: 4px;
  background: rgba(4, 18, 32, 0.45);
}
.scheme-card-dragover { border-color: #56c8ff; }
.scheme-card-head { padding: 10px 14px; border-bottom: 1px solid rgba(96, 216, 255, 0.1); }
.scheme-info-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.scheme-no {
  font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 14px; font-weight: 700;
  color: #56c8ff; letter-spacing: 0;
}
.scheme-name-input {
  background: transparent; border: 1px solid transparent;
  border-bottom: 1px solid rgba(96, 216, 255, 0.2);
  color: #e8f7ff; font-size: 13px; font-family: inherit;
  padding: 3px 8px; outline: none; min-width: 100px; max-width: 160px;
}
.scheme-name-input:focus { border-bottom-color: #56c8ff; }
.scheme-name-input::placeholder { color: rgba(255, 255, 255, 0.2); }
.scheme-cycle {
  font-size: 14px; color: #fff;
  letter-spacing: 0; white-space: nowrap;
}
.scheme-cycle strong { color: #f5b800; font-size: 14px; font-weight: 700; }
.scheme-meta-field {
  display: flex; align-items: center; gap: 4px;
  font-size: 13px; color: #fff; white-space: nowrap;
}
.scheme-meta-field input {
  width: 52px; background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 11px; font-family: inherit;
  padding: 2px 5px; border-radius: 2px; outline: none; text-align: center;
}
.scheme-meta-field input:focus { border-color: #56c8ff; }

.scheme-timeline-wrap { padding: 10px 10px 6px; overflow: visible; }
.scheme-timeline-wrap::-webkit-scrollbar { height: 4px; }
.scheme-timeline-wrap::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.15); border-radius: 2px; }
.scheme-timeline { display: flex; gap: 0; min-height: 100px; overflow: visible; align-items: stretch; }
.scheme-timeline-empty {
  display: flex; align-items: center; justify-content: center;
  min-height: 72px; width: 100%;
  border: 2px dashed rgba(96, 216, 255, 0.15);
  border-radius: 3px;
}
.scheme-timeline-empty span { font-size: 12px; color: rgba(255, 255, 255, 0.25); letter-spacing: 0; }

.scheme-special {
  margin: 0 10px 8px; padding: 8px 10px 10px;
  border: 1px solid rgba(96, 216, 255, 0.12);
  border-radius: 3px;
  background: rgba(0, 24, 44, 0.35);
}
.scheme-special-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 8px;
}
.scheme-special-title {
  font-size: 12px; color: #8fd4ef; font-weight: 600;
}
.scheme-special-list { display: flex; flex-direction: column; gap: 6px; }
.scheme-special-row {
  display: flex; align-items: center; gap: 10px;
}
.scheme-special-field {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; color: #fff; white-space: nowrap;
}
.scheme-special-field select {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.18);
  color: #d8f4ff; font-size: 12px; font-family: inherit;
  padding: 3px 6px; border-radius: 2px; outline: none; min-width: 132px;
}
.scheme-special-field select:focus { border-color: #56c8ff; }
.scheme-special-field select option { background: #06122a; }
.scheme-lamp-sel { display: inline-flex; align-items: center; gap: 6px; }
.scheme-lamp-dot {
  width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35);
}
.scheme-special-empty {
  font-size: 12px; color: rgba(255, 255, 255, 0.28); padding: 2px 0 0;
}

.scheme-stage-block { position: relative; min-width: 80px; display: flex; }
.ssb-bar {
  position: relative; min-height: 96px; cursor: grab; flex: 1;
  border: 1px solid rgba(96, 216, 255, 0.18);
  border-right: none;
  background: linear-gradient(180deg, rgba(0, 50, 100, 0.3) 0%, rgba(0, 30, 60, 0.15) 100%);
  display: flex; flex-direction: column;
  padding: 5px 6px; user-select: none;
  transition: background 0.15s;
}
.scheme-stage-block:first-child .ssb-bar { border-radius: 3px 0 0 3px; }
.scheme-stage-block:last-child .ssb-bar { border-right: 1px solid rgba(96, 216, 255, 0.18); border-radius: 0 3px 3px 0; }
.scheme-stage-block:only-child .ssb-bar { border-radius: 3px; border-right: 1px solid rgba(96, 216, 255, 0.18); }
.ssb-bar:hover { background: linear-gradient(180deg, rgba(0, 60, 120, 0.35) 0%, rgba(0, 40, 80, 0.2) 100%); }
.ssb-bar-head { display: flex; align-items: center; gap: 3px; }
.ssb-idx {
  width: 16px; height: 16px; border-radius: 50%;
  background: rgba(96, 216, 255, 0.1); border: 1px solid rgba(96, 216, 255, 0.3);
  display: flex; align-items: center; justify-content: center;
  font-size: 9px; font-weight: 700; color: #56c8ff;
  font-family: 'Bahnschrift', 'Consolas', monospace; flex-shrink: 0;
}
.ssb-name {
  flex: 1; font-size: 11px; color: #e0f7ff; font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ssb-settings-btn, .ssb-del-btn {
  background: transparent; border: none; cursor: pointer;
  padding: 2px; color: rgba(96, 216, 255, 0.4); flex-shrink: 0;
}
.ssb-settings-btn:hover { color: #56c8ff; }
.ssb-del-btn { color: rgba(255, 80, 80, 0.4); }
.ssb-del-btn:hover { color: #ff4d5e; }
.ssb-settings-btn svg, .ssb-del-btn svg { width: 12px; height: 12px; }

.ssb-bar-info { display: flex; flex-direction: column; gap: 1px; }
.ssb-dur-row { display: flex; justify-content: center; padding: 2px 0; }
.ssb-dur { font-size: 15px; font-weight: 700; color: #2fd68a; font-family: 'Bahnschrift', 'Consolas', monospace; letter-spacing: 0; }
.ssb-detail { font-size: 9px; color: rgba(255, 255, 255, 0.4); letter-spacing: 0; }

.ssb-resize-handle {
  position: absolute; right: 0; top: 0; bottom: 0; width: 7px;
  cursor: col-resize; z-index: 2;
  background: linear-gradient(90deg, transparent 40%, rgba(96, 216, 255, 0.15) 100%);
  transition: background 0.15s;
}
.ssb-resize-handle:hover { background: linear-gradient(90deg, transparent 20%, rgba(96, 216, 255, 0.4) 100%); }

.ssb-settings-popup {
  position: absolute; top: 100%; left: 0; z-index: 100;
  min-width: 280px; padding: 10px 12px;
  background: rgba(6, 18, 38, 0.98);
  border: 1px solid rgba(96, 216, 255, 0.25);
  border-radius: 3px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);

}
.ssb-settings-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 8px; }
.ssb-settings-grid label {
  display: flex; flex-direction: column; gap: 3px;
  font-size: 12px; color: #fff; letter-spacing: 0;
}
.ssb-settings-grid input {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 11px; font-family: inherit;
  padding: 3px 5px; border-radius: 2px; outline: none; width: 100%;
}
.ssb-settings-grid input:focus { border-color: #56c8ff; }

.ssb-offsets { border-top: 1px solid rgba(96, 216, 255, 0.1); padding-top: 6px; }
.ssb-offset-head {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 10px; color: rgba(96, 216, 255, 0.6); margin-bottom: 4px;
}
.ssb-offset-row { display: flex; align-items: center; gap: 4px; padding: 3px 0; }
.ssb-offset-row select {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 10px; font-family: inherit;
  padding: 2px 4px; border-radius: 2px; outline: none;
}
.ssb-offset-row select option { background: #06122a; }
.ssb-off-time {
  width: 42px; background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 10px; font-family: inherit;
  padding: 2px 4px; border-radius: 2px; outline: none; text-align: center;
}
.ssb-off-unit { font-size: 10px; color: rgba(255, 255, 255, 0.35); }

.scheme-card-actions {
  display: flex; justify-content: flex-end; gap: 10px;
  padding: 8px 14px; border-top: 1px solid rgba(96, 216, 255, 0.08);
}

/* ==================== Dayplan timeline ==================== */
.dp-card {
  margin: 6px 8px 8px; padding: 0;
  border: 1px solid rgba(96, 216, 255, 0.15);
  border-radius: 4px;
  background: rgba(4, 18, 32, 0.45);
}
.dp-card-head {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 10px 14px; border-bottom: 1px solid rgba(96, 216, 255, 0.1);
}
.dp-segcount { font-size: 12px; color: rgba(255, 255, 255, 0.5); white-space: nowrap; }
.dp-hint { font-size: 11px; color: rgba(96, 216, 255, 0.35); margin-left: auto; white-space: nowrap; }

.dp-body { padding: 22px 16px 10px; }
.dp-timeline {
  position: relative; display: flex; gap: 0;
  height: 62px; width: 100%;
  border-radius: 3px; overflow: visible;
}
.dp-seg {
  position: relative; min-width: 0;
  border: 1px solid rgba(96, 216, 255, 0.22);
  border-right: none;
  background: linear-gradient(180deg, rgba(0, 50, 100, 0.28) 0%, rgba(0, 30, 60, 0.14) 100%);
  transition: background 0.15s, box-shadow 0.15s;
}
.dp-seg:first-child { border-radius: 3px 0 0 3px; }
.dp-seg:last-of-type { border-right: 1px solid rgba(96, 216, 255, 0.22); border-radius: 0 3px 3px 0; }
.dp-seg:only-of-type { border-radius: 3px; border-right: 1px solid rgba(96, 216, 255, 0.22); }
.dp-seg:nth-child(even) { background: linear-gradient(180deg, rgba(0, 60, 115, 0.3) 0%, rgba(0, 35, 70, 0.16) 100%); }
.dp-seg-over {
  background: rgba(96, 216, 255, 0.16) !important;
  border-color: #56c8ff;
}
.dp-seg-start {
  position: absolute; top: -18px; left: 0; transform: translateX(-50%);
  font-size: 10px; font-family: 'Bahnschrift', 'Consolas', monospace; font-weight: 700;
  color: rgba(96, 216, 255, 0.75); white-space: nowrap; pointer-events: none;
}
.dp-seg:first-child .dp-seg-start { transform: translateX(0); }
.dp-seg-end {
  position: absolute; top: -18px; right: 0; transform: translateX(50%);
  font-size: 10px; font-family: 'Bahnschrift', 'Consolas', monospace; font-weight: 700;
  color: rgba(96, 216, 255, 0.75); white-space: nowrap; pointer-events: none;
}
.dp-seg-mid {
  height: 100%; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 4px;
  overflow: hidden; padding: 0 2px;
}
.dp-chip {
  width: 34px; height: 34px; border-radius: 4px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: linear-gradient(180deg, #e2c27a, #c9a227);
  border: 1px solid rgba(226, 194, 122, 0.55);
  color: #1a1406; font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 12px; font-weight: 700;
  cursor: pointer; user-select: none;
}
.dp-chip:hover { border: 1px solid rgba(86, 200, 255, 0.55); }
.dp-chip-editing { outline: 2px solid #56c8ff; outline-offset: 1px; }
.dp-ctrl-text {
  font-size: 10px; color: #fff;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  text-align: center;
}

.dp-resize-handle {
  position: absolute; right: -5px; top: 0; bottom: 0; width: 10px;
  cursor: col-resize; z-index: 6;
}
.dp-resize-handle::after {
  content: ''; position: absolute; left: 4px; top: 0; bottom: 0; width: 2px;
  background: transparent; transition: background 0.15s, box-shadow 0.15s;
}
.dp-resize-handle:hover::after,
.dp-resize-handle:active::after {
  background: #56c8ff;
}

.dp-ctrl-popup {
  position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
  z-index: 120; min-width: 200px; padding: 10px 12px;
  display: flex; flex-direction: column; gap: 8px;
  background: rgba(6, 18, 38, 0.98);
  border: 1px solid rgba(96, 216, 255, 0.3);
  border-radius: 4px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);

}
.dp-ctrl-popup label {
  display: flex; flex-direction: column; gap: 3px;
  font-size: 12px; color: #fff; letter-spacing: 0;
}
.dp-ctrl-popup select {
  background: rgba(0, 40, 80, 0.5);
  border: 1px solid rgba(96, 216, 255, 0.2);
  color: #d8f4ff; font-size: 11px; font-family: inherit;
  padding: 3px 5px; border-radius: 2px; outline: none; width: 100%;
}
.dp-ctrl-popup select:focus { border-color: #56c8ff; }

.dp-scale { position: relative; height: 28px; width: 100%; margin-top: 4px; }
.dp-scale-tick { position: absolute; top: 0; transform: translateX(-50%); }
.dp-scale-tick i {
  display: block; width: 1px; height: 8px; margin: 0 auto;
  background: rgba(96, 216, 255, 0.45);
}
.dp-scale-tick b {
  display: block; margin-top: 2px; text-align: center;
  font-size: 12px; font-family: 'Bahnschrift', 'Consolas', monospace; font-weight: 700;
  color: rgba(96, 216, 255, 0.85); line-height: 1;
}
.dp-scale-tick:first-child { transform: translateX(0); }
.dp-scale-tick:last-child { transform: translateX(-100%); }

.dp-menu {
  position: fixed; z-index: 2000; min-width: 120px;
  padding: 4px 0;
  background: rgba(6, 18, 38, 0.98);
  border: 1px solid rgba(96, 216, 255, 0.3);
  border-radius: 4px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);

}
.dp-menu-item {
  padding: 7px 14px; font-size: 12px; color: #d8f4ff;
  cursor: pointer; letter-spacing: 0; transition: background 0.12s;
}
.dp-menu-item:hover { background: rgba(96, 216, 255, 0.12); color: #56c8ff; }
.dp-menu-item.danger { color: rgba(255, 120, 120, 0.85); }
.dp-menu-item.danger:hover { background: rgba(255, 77, 94, 0.14); color: #ff4d5e; }

/* ==================== Schedule (调度) graphical card ==================== */
.sch-tab { display: flex; align-items: center; gap: 5px; }
.sch-tab-type {
  width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: rgba(96, 216, 255, 0.45);
}
.sch-tab-type[data-t="1"] { background: #f5b800;  }
.sch-tab-type[data-t="2"] { background: #2fd68a;  }
.sch-tab-type[data-t="3"] { background: #56c8ff; }

.sch-summary {
  font-size: 12px; color: rgba(255, 255, 255, 0.55);
  margin-left: auto; white-space: nowrap; letter-spacing: 0;
}

.sch-body { padding: 12px 14px; display: flex; flex-direction: column; gap: 12px; }
.sch-field { display: flex; align-items: center; gap: 12px; }
.sch-label {
  flex-shrink: 0; width: 62px; font-size: 12px; color: #fff;
  letter-spacing: 0; text-align: right;
}

/* type pills */
.sch-type-pills { display: flex; gap: 8px; flex-wrap: wrap; }
.sch-type-pill {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 14px; cursor: pointer;
  background: rgba(0, 40, 80, 0.25);
  border: 1px solid rgba(96, 216, 255, 0.15); border-radius: 3px;
  color: rgba(255, 255, 255, 0.55); font-size: 12px; font-family: inherit;
  letter-spacing: 0; transition: all 0.15s;
}
.sch-type-pill:hover { border-color: rgba(96, 216, 255, 0.5); color: #d8f4ff; }
.sch-type-pill.active {
  background: rgba(96, 216, 255, 0.12); border-color: #56c8ff; color: #56c8ff;
}
.stp-icon { width: 16px; height: 16px; flex-shrink: 0; }

/* month timeline */
.sch-month-wrap { flex: 1; display: flex; align-items: center; gap: 12px; min-width: 0; padding-top: 18px; }
.sch-month-track {
  position: relative; flex: 1; height: 34px; min-width: 0;
  border: 1px solid rgba(96, 216, 255, 0.18); border-radius: 3px;
  background: rgba(0, 30, 60, 0.3); overflow: visible;
}
.sch-month-cells { display: flex; height: 100%; }
.sch-month-cell {
  flex: 1; display: flex; align-items: center; justify-content: center;
  font-size: 10px; color: rgba(255, 255, 255, 0.35);
  border-right: 1px solid rgba(96, 216, 255, 0.08);
  font-family: 'Bahnschrift', 'Consolas', monospace;
  user-select: none;
}
.sch-month-cell:last-child { border-right: none; }
.sch-range {
  position: absolute; top: 2px; bottom: 2px;
  background: linear-gradient(180deg, rgba(96, 216, 255, 0.3) 0%, rgba(0, 180, 255, 0.14) 100%);
  border: 1px solid rgba(96, 216, 255, 0.65); border-radius: 2px;
  pointer-events: none; min-width: 6px;
}
.sch-range-md {
  position: absolute; top: -19px;
  font-size: 11px; font-weight: 700; color: #56c8ff;
  font-family: 'Bahnschrift', 'Consolas', monospace; white-space: nowrap;

}
.sch-range-md.start { left: 0; transform: translateX(-50%); }
.sch-range-md.end { right: 0; transform: translateX(50%); }
.sch-range-handle {
  position: absolute; top: -4px; bottom: -4px; width: 10px;
  cursor: ew-resize; pointer-events: auto;
}
.sch-range-handle::after {
  content: ''; position: absolute; top: 50%; transform: translateY(-50%);
  width: 4px; height: 16px; border-radius: 2px;
  background: #56c8ff;
}
.sch-range-handle.left { left: -5px; }
.sch-range-handle.left::after { left: 3px; }
.sch-range-handle.right { right: -5px; }
.sch-range-handle.right::after { right: 3px; }
.sch-fullyear { font-size: 12px; color: rgba(47, 214, 138, 0.85); letter-spacing: 0; }

/* weekday strip */
.sch-week-strip { display: flex; gap: 6px; flex-wrap: wrap; }
.sch-week-cell {
  min-width: 52px; padding: 7px 10px; cursor: pointer;
  background: rgba(0, 40, 80, 0.25);
  border: 1px solid rgba(96, 216, 255, 0.15); border-radius: 3px;
  color: rgba(255, 255, 255, 0.55); font-size: 12px; font-family: inherit;
  letter-spacing: 0; transition: all 0.15s;
}
.sch-week-cell:hover { border-color: rgba(96, 216, 255, 0.5); color: #d8f4ff; }
.sch-week-cell.active {
  background: rgba(96, 216, 255, 0.14); border-color: #56c8ff; color: #56c8ff;
  font-weight: 700;
}

/* dayplan chips */
.sch-dp-chips { display: flex; gap: 8px; flex-wrap: wrap; }
.sch-dp-chip {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 12px; cursor: pointer;
  background: rgba(0, 40, 80, 0.25);
  border: 1px solid rgba(96, 216, 255, 0.15); border-radius: 3px;
  color: rgba(255, 255, 255, 0.5); font-size: 12px; font-family: inherit;
  transition: all 0.15s; max-width: 180px;
}
.sch-dp-chip b {
  font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 13px;
  color: rgba(96, 216, 255, 0.75);
}
.sch-dp-chip span {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sch-dp-chip:hover { border-color: rgba(96, 216, 255, 0.5); }
.sch-dp-chip.active {
  background: rgba(245, 184, 0, 0.1); border-color: #f5b800;
}
.sch-dp-chip.active b { color: #f5b800; }
.sch-dp-chip.active span { color: #ffe9a8; }

.sch-card .dp-card-head { align-items: center; }
.sch-card .scheme-name-input { max-width: 220px; }

/* Draggable stage cards */
.stage-card-draggable { cursor: grab; }
.stage-card-draggable:active { cursor: grabbing; }

/* Scheme preview chips */
.scheme-stage-preview {
  display: flex; gap: 4px; flex-wrap: wrap; margin-top: 4px;
}
.ssp-chip {
  display: flex; align-items: center; gap: 4px;
  font-size: 11px; color: rgba(96, 216, 255, 0.7);
  background: rgba(96, 216, 255, 0.05); border: 1px solid rgba(96, 216, 255, 0.12);
  padding: 2px 6px; border-radius: 2px;
  font-family: 'Bahnschrift', 'Consolas', monospace;
}
.ssp-chip em {
  font-style: normal; font-size: 10px; color: rgba(255, 255, 255, 0.4);
}

/* ==================== Dayplan: Period Rows ==================== */
.period-row {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 0; border-bottom: 1px solid rgba(96, 216, 255, 0.05);
}
.period-row label {
  display: flex; flex-direction: column; gap: 3px;
  font-size: 10px; color: rgba(255, 255, 255, 0.45);
}
.period-row input, .period-row select {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 11px; font-family: inherit;
  padding: 4px 6px; border-radius: 2px; outline: none;
}
.period-row input:focus, .period-row select:focus { border-color: #56c8ff; }
.period-row select option { background: #06122a; }
.period-time input[type="time"] { width: 100px; }

/* Period preview chips */
.period-preview { display: flex; gap: 4px; flex-wrap: wrap; }
.pp-chip {
  display: flex; align-items: center; gap: 4px;
  font-size: 10px; color: rgba(96, 216, 255, 0.6);
  background: rgba(96, 216, 255, 0.04); border: 1px solid rgba(96, 216, 255, 0.1);
  padding: 1px 5px; border-radius: 2px;
  font-family: 'Bahnschrift', 'Consolas', monospace;
}
.pp-chip em { font-style: normal; color: rgba(245, 184, 0, 0.7); }
.pp-chip small { font-size: 9px; color: rgba(255, 255, 255, 0.35); }

/* ==================== Loading ==================== */
.pc-loading {
  flex: 1; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 12px;
  color: rgba(255, 255, 255, 0.4); font-size: 13px;
}
.loading-spin {
  width: 24px; height: 24px; border: 2px solid rgba(96, 216, 255, 0.2);
  border-top-color: #56c8ff; border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* ==================== Toast ==================== */
.pc-toast {
  position: fixed; top: 20px; left: 50%; transform: translateX(-50%);
  z-index: 400; display: flex; align-items: center; gap: 8px;
  padding: 10px 18px; border-radius: 3px;
  font-size: 13px; letter-spacing: 0;
  background: rgba(6, 20, 40, 0.96);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5);

}
.pc-toast svg { width: 16px; height: 16px; flex-shrink: 0; }
.pc-toast.success {
  color: #b8ffe9; border: 1px solid rgba(47, 214, 195, 0.4);
  border-left: 3px solid #2fd6c3;
}
.pc-toast.success svg { color: #2fd6c3; }
.pc-toast.error {
  color: #ffd9c2; border: 1px solid rgba(255, 122, 89, 0.4);
  border-left: 3px solid #ff7a59;
}
.pc-toast.error svg { color: #ff7a59; }

.toast-pop-enter-active, .toast-pop-leave-active { transition: opacity 0.24s ease, transform 0.24s ease; }
.toast-pop-enter-from, .toast-pop-leave-to { opacity: 0; transform: translateX(-50%) translateY(-12px); }

/* ==================== 删除引用阻断模态弹窗（协议 11.1）==================== */
.block-modal-mask {
  position: fixed; inset: 0; z-index: 500;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  background: rgba(2, 8, 16, 0.72);

}
.block-modal-box {
  width: min(440px, 100%);
  padding: 22px 24px 18px;
  background: linear-gradient(180deg, #0a1730 0%, #060f1e 100%);
  border: 1px solid rgba(255, 122, 89, 0.32);
  border-top: 2px solid #ff7a59;
  border-radius: 4px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.6);
}
.block-modal-head { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
.block-modal-icon { width: 22px; height: 22px; flex-shrink: 0; color: #ff7a59; }
.block-modal-head h3 {
  margin: 0; font-size: 15px; font-weight: 600;
  letter-spacing: 0; color: #ffd9c2;
}
.block-modal-msg {
  margin: 0 0 20px; font-size: 13.5px; line-height: 1.75;
  letter-spacing: 0; color: #dce6f2; word-break: break-word;
}
.block-modal-foot { display: flex; justify-content: flex-end; }
.block-modal-ok {
  min-width: 88px; padding: 8px 22px; cursor: pointer;
  font-size: 13px; letter-spacing: 0; color: #fff;
  background: linear-gradient(180deg, rgba(40, 120, 168, 0.95), rgba(16, 70, 110, 0.96));
  border: none; border-radius: 3px;
  transition: filter 0.18s ease, box-shadow 0.18s ease;
}
.block-modal-ok:hover { filter: brightness(1.1); }
.block-modal-ok:focus-visible { outline: 2px solid #56c8ff; outline-offset: 2px; }

.block-modal-fade-enter-active, .block-modal-fade-leave-active { transition: opacity 0.2s ease; }
.block-modal-fade-enter-from, .block-modal-fade-leave-to { opacity: 0; }
.block-modal-fade-enter-active .block-modal-box,
.block-modal-fade-leave-active .block-modal-box { transition: transform 0.2s ease; }
.block-modal-fade-enter-from .block-modal-box,
.block-modal-fade-leave-to .block-modal-box { transform: translateY(-10px) scale(0.97); }

/* ==================== Signal Group: Drag from Diagram ==================== */
.sg-config { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }

/* --- Draggable markers on SVG diagram --- */
.lg-marker-draggable { cursor: grab; }
.lg-marker-draggable:hover .lg-marker-bg {
  stroke: #56c8ff; stroke-width: 1.5;
}

/* --- Drag ghost (follows cursor) --- */
.sg-ghost {
  position: fixed; z-index: 9999; pointer-events: none;
  padding: 4px 10px; border-radius: 3px;
  background: rgba(6, 28, 48, 0.96);
  border: 1px solid rgba(96, 216, 255, 0.45);
  color: #d8f4ff; font-size: 11px;
  font-family: 'Bahnschrift', 'Consolas', monospace;
  white-space: nowrap;
  transform: translate(0, -50%);
}

/* --- Signal group cards --- */
.sg-cards { flex: 1; overflow-y: auto; padding: 6px 8px; display: flex; flex-wrap: wrap; gap: 6px; align-content: flex-start; }
.sg-cards::-webkit-scrollbar { width: 3px; }
.sg-cards::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.15); border-radius: 2px; }
.sg-empty {
  text-align: center; padding: 20px; font-size: 12px;
  color: rgba(255, 255, 255, 0.25);
}

.sg-card, .stage-card {
  --config-card-border: rgba(96, 216, 255, 0.18);
}
.sg-card {
  flex: 0 0 calc(20% - 5px); min-width: 100px;
  border-radius: 4px;
  border: 1px solid var(--config-card-border);
  background: rgba(8, 32, 52, 0.55);
  cursor: grab;
}
.sg-card-dragover { border-color: #56c8ff; }
.sg-card-head {
  display: flex; flex-direction: column; gap: 2px;
  padding: 4px 6px;
  border-bottom: 1px solid rgba(96, 216, 255, 0.08);
  overflow: hidden;
}
.sg-card-col-name {
  display: flex; align-items: center; gap: 4px;
  overflow: hidden;
}
.act-settings {
  background: transparent; border: none; cursor: pointer;
  padding: 2px; border-radius: 2px; color: rgba(96, 216, 255, 0.5);
  margin-left: auto;
}
.act-settings:hover { color: #56c8ff; }
.act-settings svg { width: 12px; height: 12px; }
.sg-settings-popup {
  display: flex; flex-direction: column; gap: 3px; padding: 6px 0 2px;
}
.sg-settings-popup label {
  display: grid; grid-template-columns: 48px 1fr auto; align-items: center; gap: 6px;
  font-size: 10px; color: rgba(255, 255, 255, 0.85);
  letter-spacing: 0; white-space: nowrap;
}
.sg-settings-popup input {
  width: 100%; background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(96, 216, 255, 0.15);
  color: #d8f4ff; font-size: 10px; font-family: inherit;
  padding: 2px 4px; border-radius: 2px; outline: none;
  text-align: center; box-sizing: border-box;
}
.sg-settings-popup input:focus { border-color: #56c8ff; }
.sg-unit {
  font-size: 9px; color: rgba(96, 216, 255, 0.45);
  white-space: nowrap;
}
.sg-card-no {
  font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 10px; font-weight: 700;
  color: #56c8ff; min-width: 22px;
}
.sg-card-name {
  flex: 1; min-width: 0; background: transparent;
  border: 1px solid transparent; border-bottom: 1px solid rgba(96, 216, 255, 0.15);
  color: #e8f7ff; font-size: 10px; font-family: inherit;
  padding: 2px 4px; border-radius: 0; outline: none;
  transition: border-color 0.15s;
  resize: none;
  line-height: 1.3;
  overflow: hidden;
  word-break: break-all;
}
.sg-card-name:focus { border-bottom-color: #56c8ff; }
.sg-card-name::placeholder { color: rgba(255, 255, 255, 0.2); }
.act-settings, .act-del { flex-shrink: 0; }

/* --- Dropzone --- */
.sg-card-dropzone, .stage-card-diagrams, .ssb-icons {
  --phase-arrow-size: 60px;
  --phase-arrow-slot: 50px;
  --phase-arrow-gap: 2px;
  display: flex; flex-wrap: wrap;
  align-items: center; justify-content: center; align-content: center;
  gap: 4px var(--phase-arrow-gap);
  padding: 6px; min-height: 76px; box-sizing: border-box;
}
.ssb-icons { margin-top: auto; padding-inline: 0; }
.sg-dropzone-hint {
  font-size: 11px; color: rgba(255, 255, 255, 0.2);
  letter-spacing: 0;
}

.sg-phase-arrow {
  display: flex; align-items: center; justify-content: center;
  flex: 0 0 var(--phase-arrow-slot); min-width: 0;
}
.sg-phase-arrow-ped { --phase-arrow-size: 28px; --phase-arrow-slot: 28px; }
.sg-phase-arrow-svg {
  display: block; width: var(--phase-arrow-size); height: var(--phase-arrow-size); flex-shrink: 0;
}
.sg-chip-svg {
  height: 42px; width: auto; display: block;
}
.sg-chip-lane-bg {
  fill: rgba(0, 40, 80, 0.5);
  stroke: rgba(96, 216, 255, 0.25); stroke-width: 0.6;
}
.sg-chip-lane-arrow {
  fill: #56c8ff; fill-rule: nonzero; stroke: none;
}
.sg-chip-ped-bg {
  fill: rgba(2, 16, 34, 0.92);
  stroke: rgba(255, 209, 102, 0.6); stroke-width: 1;
}
.sg-chip-ped-stripe { fill: rgba(255, 209, 102, 0.85); }
.sg-chip-ped-stripe.sg-chip-ped-dim { fill: rgba(255, 209, 102, 0.2); }
.sg-chip-ped-divider { stroke: rgba(255, 209, 102, 0.7); stroke-width: 0.8; stroke-dasharray: 2 1.5; }
.sg-chip-svg-ped { height: 39px; width: 39px; flex-shrink: 0; }
.sg-chip-ped-label {
  color: rgba(255, 209, 102, 0.85); font-size: 10px; letter-spacing: 0;
  white-space: nowrap;
}

/* ==================== Stage Config: Card Grid (same as signal groups) ==================== */
.stage-row {
  display: flex; flex-wrap: wrap; gap: 6px;
  padding: 6px 8px; overflow-y: auto; align-content: flex-start;
  flex: 1; min-height: 0;
}
.stage-card {
  flex: 0 0 calc(20% - 5px); min-width: 100px;
  border-radius: 4px;
  border: 1px solid var(--config-card-border);
  background: rgba(8, 32, 52, 0.55);
}
.stage-card-editing {
  flex: 0 1 370px; max-width: 460px; min-width: 270px;
  border-color: rgba(96, 216, 255, 0.4);
  background: rgba(96, 216, 255, 0.03);
}
.stage-card-edit { padding: 5px 8px; }
.stage-card-edit .form-row { gap: 8px; margin-bottom: 6px; }
.stage-card-edit .form-row label { font-size: 10px; gap: 2px; min-width: 80px; }
.stage-card-edit .form-row input { font-size: 11px; padding: 3px 6px; }
.stage-card-edit .form-section { margin: 6px 0; padding: 6px 8px; }
.stage-card-edit .section-title { font-size: 11px; margin-bottom: 6px; padding-bottom: 4px; }
.stage-card-edit .light-row { padding: 3px 0; }
.stage-card-edit .form-actions { margin-top: 6px; gap: 6px; }
.stage-card-edit .phase-time-field { font-size: 10px; }
.stage-card-edit .phase-time-input { font-size: 10px; width: 40px; padding: 1px 3px; }

/* ==================== Config Tab Switcher ==================== */
.cfg-tabs {
  display: grid; grid-auto-flow: column; gap: 3px;
  padding: 3px; background: rgba(4, 18, 34, 0.72);
  border: 1px solid rgba(96, 216, 255, 0.16); border-radius: 6px;
}
.cfg-tab {
  position: relative;
  height: 28px; padding: 0 12px; margin: 0;
  background: none; border: none; border-radius: 4px;
  cursor: pointer; font: inherit; font-size: 13px; font-weight: 600;
  color: rgba(158, 214, 246, 0.74);
}
.cfg-tab:hover { color: #d5e6f0; background: rgba(96, 216, 255, 0.06); }
.cfg-tab.active {
  color: #8fecff;
  background: linear-gradient(180deg, rgba(36, 110, 156, 0.55), rgba(14, 62, 98, 0.72));
}
.cfg-tab.active::after {
  content: ''; position: absolute; left: 18%; right: 18%; bottom: 0; height: 2px;
  border-radius: 1px 1px 0 0; background: #56c8ff;
}
.btn-add.btn-danger {
  background: linear-gradient(180deg, #a33a48, #7a2834);
  border-color: rgba(212, 101, 112, 0.55);
}

/* ==================== 阶段过渡约束配置 ==================== */
.tr-panel { display: flex; flex-direction: column; gap: 8px; padding-bottom: 4px; flex: 1; min-height: 0; overflow: auto; }
.tr-tabs { padding: 6px 10px 0; }
.tr-tab-dot {
  width: 6px; height: 6px; border-radius: 50%; margin-right: 5px;
  background: rgba(255, 255, 255, 0.18); display: inline-block;
}
.tr-tab-dot.tr-tab-has { background: #f5b800;  }

.tr-card {
  margin: 0 10px; border-radius: 4px;
  border: 1px solid rgba(96, 216, 255, 0.15);
  background: rgba(0, 30, 60, 0.18);
  overflow: visible;
}
.tr-card-head {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 12px; border-bottom: 1px solid rgba(96, 216, 255, 0.08);
}
.tr-card-name { font-size: 13px; color: #e8f7ff; font-weight: 500; }
.tr-card-summary { margin-left: auto; font-size: 11px; color: rgba(96, 216, 255, 0.55); letter-spacing: 0; }

.tr-flow { display: flex; align-items: stretch; gap: 12px; padding: 10px 12px; }
.tr-flow-src {
  flex: 0 0 84px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  border-radius: 4px; padding: 8px 6px;
  border: 1px solid rgba(96, 216, 255, 0.45);
  background: linear-gradient(180deg, rgba(36, 110, 156, 0.45), rgba(14, 62, 98, 0.55));
}
.tr-flow-src-no { font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 18px; font-weight: 700; color: #56c8ff; }
.tr-flow-src-name { font-size: 10px; color: rgba(220, 240, 255, 0.65); text-align: center; letter-spacing: 0; }
.tr-flow-targets { flex: 1; display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }

.tr-target {
  position: relative; flex: 0 0 calc(25% - 6px); min-width: 120px;
  display: flex; flex-direction: column; align-items: center; gap: 2px;
  padding: 8px 6px 6px; border-radius: 4px; cursor: pointer;
  border: 1px solid transparent;
  transition: all 0.15s;
}
.tr-arrow { width: 22px; height: 22px; }
.tr-target-no { font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 13px; font-weight: 700; }
.tr-target-name { font-size: 10px; color: rgba(220, 240, 255, 0.6); letter-spacing: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tr-target-val { font-size: 11px; font-weight: 600; letter-spacing: 0; }

.tr-target.tr-kind-direct {
  border-color: rgba(47, 214, 138, 0.3); background: rgba(47, 214, 138, 0.06);
  color: #2fd68a;
}
.tr-target.tr-kind-direct:hover { border-color: #2fd68a;  }
.tr-target.tr-kind-direct .tr-target-val { color: #2fd68a; }
.tr-target.tr-kind-via {
  border-color: rgba(245, 184, 0, 0.4); background: rgba(245, 184, 0, 0.07);
  color: #f5b800;
}
.tr-target.tr-kind-via:hover { border-color: #f5b800;  }
.tr-target.tr-kind-via .tr-target-val { color: #f5b800; }
.tr-target.tr-kind-forbid {
  border-color: rgba(255, 77, 94, 0.4); background: rgba(255, 77, 94, 0.07);
  color: #ff4d5e;
}
.tr-target.tr-kind-forbid:hover { border-color: #ff4d5e;  }
.tr-target.tr-kind-forbid .tr-target-val { color: #ff4d5e; }
.tr-target.tr-kind-self {
  border-color: rgba(255, 255, 255, 0.08); background: rgba(255, 255, 255, 0.02);
  color: rgba(255, 255, 255, 0.3); cursor: default;
}
.tr-target.tr-kind-self .tr-target-no { color: rgba(96, 216, 255, 0.5); }

.tr-popup {
  position: absolute; z-index: 200; top: calc(100% + 6px); left: 50%; transform: translateX(-50%);
  width: 200px; padding: 8px;
  border: 1px solid rgba(96, 216, 255, 0.35); border-radius: 4px;
  background: #061426;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6), 0 0 12px rgba(96, 216, 255, 0.12);
  cursor: default;
  display: flex; flex-direction: column; gap: 4px;
}
.tr-popup-title {
  font-size: 11px; color: #56c8ff; letter-spacing: 0; font-weight: 700;
  padding-bottom: 4px; margin-bottom: 2px;
  border-bottom: 1px solid rgba(96, 216, 255, 0.15);
  text-align: center;
}
.tr-popup-opt {
  display: flex; align-items: center; gap: 6px;
  background: transparent; border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 3px; cursor: pointer;
  font-size: 11px; font-family: inherit; color: rgba(220, 240, 255, 0.8);
  padding: 5px 8px; text-align: left;
  transition: all 0.12s;
}
.tr-popup-opt i { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.tr-popup-opt.direct i { background: #2fd68a; }
.tr-popup-opt.forbid i { background: #ff4d5e; }
.tr-popup-opt:hover { border-color: rgba(96, 216, 255, 0.5); background: rgba(96, 216, 255, 0.06); }
.tr-popup-opt.on { border-color: #56c8ff; background: rgba(96, 216, 255, 0.12); color: #fff; }
.tr-popup-via-title { font-size: 10px; color: rgba(245, 184, 0, 0.75); letter-spacing: 0; margin-top: 4px; }
.tr-popup-vias { display: flex; flex-wrap: wrap; gap: 4px; }
.tr-popup-via {
  background: rgba(245, 184, 0, 0.06); border: 1px solid rgba(245, 184, 0, 0.3);
  border-radius: 3px; cursor: pointer;
  font-family: 'Bahnschrift', 'Consolas', monospace; font-size: 11px; font-weight: 700;
  color: rgba(245, 184, 0, 0.85); padding: 3px 8px;
  transition: all 0.12s;
}
.tr-popup-via:hover { border-color: #f5b800; background: rgba(245, 184, 0, 0.15); }
.tr-popup-via.on { background: #f5b800; color: #10161f; border-color: #f5b800;  }

.tr-matrix-wrap { margin: 0 10px 4px; }
.tr-matrix-title { font-size: 11px; color: rgba(96, 216, 255, 0.55); letter-spacing: 0; margin-bottom: 6px; }
.tr-matrix { border-collapse: collapse; width: fit-content; max-width: 100%; }
.tr-matrix th, .tr-matrix td {
  border: 1px solid rgba(96, 216, 255, 0.1);
  font-size: 11px; text-align: center; padding: 0;
}
.tr-matrix thead th {
  font-family: 'Bahnschrift', 'Consolas', monospace; color: rgba(96, 216, 255, 0.75);
  background: rgba(0, 40, 80, 0.3); padding: 4px 8px; font-weight: 700;
}
.tr-mx-corner { font-size: 9px !important; color: rgba(255, 255, 255, 0.3) !important; letter-spacing: 0; }
.tr-matrix tbody th {
  font-family: 'Bahnschrift', 'Consolas', monospace; color: rgba(96, 216, 255, 0.75);
  background: rgba(0, 40, 80, 0.3); padding: 4px 8px; font-weight: 700; cursor: pointer;
}
.tr-matrix tbody th:hover { color: #56c8ff; background: rgba(96, 216, 255, 0.1); }
.tr-mx-active th { background: rgba(96, 216, 255, 0.14) !important; color: #56c8ff !important; }
.tr-mx-cell {
  position: relative;
  width: 34px; height: 26px; cursor: pointer;
  font-family: 'Bahnschrift', 'Consolas', monospace; font-weight: 700;
}
.tr-mx-val { display: inline-block; transition: filter 0.12s; }
.tr-mx-cell:hover .tr-mx-val { filter: brightness(1.5); }
.tr-popup-mx { width: 180px; }
td.tr-mx-cell.tr-kind-direct { background: rgba(47, 214, 138, 0.12); color: #2fd68a; }
td.tr-mx-cell.tr-kind-via { background: rgba(245, 184, 0, 0.16); color: #f5b800; }
td.tr-mx-cell.tr-kind-forbid { background: rgba(255, 77, 94, 0.16); color: #ff6070; }
td.tr-mx-cell.tr-kind-self { background: rgba(255, 255, 255, 0.03); color: rgba(255, 255, 255, 0.2); cursor: default; }
.tr-legend { display: flex; gap: 14px; margin-top: 6px; }
.tr-legend span { display: flex; align-items: center; gap: 5px; font-size: 10px; color: rgba(220, 240, 255, 0.55); letter-spacing: 0; }
.tr-legend i { width: 8px; height: 8px; border-radius: 2px; }
.tr-legend .tr-kind-direct i { background: #2fd68a; }
.tr-legend .tr-kind-via i { background: #f5b800; }
.tr-legend .tr-kind-forbid i { background: #ff4d5e; }

/* ==================== 相位冲突矩阵（协议 11.7） ==================== */
.pc-matrix-wrap {
  flex: 1; min-height: 0; display: flex; flex-direction: column;
  align-items: flex-start;
  padding: 8px 10px 10px; gap: 8px;
}
.pc-matrix-title { flex-shrink: 0; font-size: 12px; color: #8fd4ef; font-weight: 600; }
.pc-matrix-scroll {
  flex: 0 0 auto; width: 33.33%; height: 180px;
  overflow: auto;
  border: 1px solid rgba(96, 216, 255, 0.16); border-radius: 4px;
  background: rgba(4, 18, 32, 0.45);
}
.pc-matrix {
  width: 100%; height: 100%;
  table-layout: fixed; max-width: none;
}
.pc-matrix th, .pc-matrix td { font-size: 11px; }
.pc-matrix thead th, .pc-matrix tbody th {
  padding: 4px 3px; font-size: 11px;
}
.pc-matrix .tr-mx-cell {
  width: auto; height: auto;
  min-width: 0; min-height: 0;
}
.pc-matrix .tr-mx-val { font-size: 11px; }
.pc-matrix-wrap .tr-legend { flex-shrink: 0; margin-top: 0; }
.pc-matrix-wrap .tr-legend span { font-size: 11px; }
td.tr-mx-cell.pc-mx-on { background: rgba(255, 77, 94, 0.18); color: #ff6070; }
td.tr-mx-cell.pc-mx-on:hover { background: rgba(255, 77, 94, 0.3); }
td.tr-mx-cell.pc-mx-off { background: rgba(255, 255, 255, 0.02); color: rgba(255, 255, 255, 0.25); }
td.tr-mx-cell.pc-mx-off:hover { background: rgba(96, 216, 255, 0.08); }
.tr-legend .pc-lg-on i { background: #ff6070; }
.tr-legend .pc-lg-off i { background: rgba(255, 255, 255, 0.15); }


/* ==================== Responsive ==================== */
@media (max-width: 1400px) {
  .pc-left { flex: 0 0 600px; }
}
@media (max-width: 1100px) {
  .pc-left { flex: 0 0 480px; }
}
@media (max-width: 900px) {
  .pc-body { flex-direction: column; }
  .pc-left { flex: 0 0 auto; max-height: 50vh; border-right: none; border-bottom: 1px solid rgba(96, 216, 255, 0.12); }
}
</style>
