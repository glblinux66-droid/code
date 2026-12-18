<script setup>
/* 路口渠化图面板（路口监视窗口）—— 展示+控制组件，任何子系统传参可复用
 * props:
 *   iid        路口 id
 *   panelName  路口名称
 *   staticData 打开时主窗口可暂存名称等；路口图几何由本窗口读渠化表回显，不依赖此对象。
 * 实时监视（V1.37 9.4.6）：打开时从库表取静态值——渠化四张表（路段/车道/人行道/灯组）
 * 回显路口图（与基础数据管理系统画法对齐，不画检测器；无渠化则空白「暂无渠化配置」）；
 * 路口序号（路口表）+ 信号机厂家（信号机表 supplier）+ 阶段/相位/灯组对应关系存内存；
 * 阶段序列初始为空，等第一条每秒消息赋值。经 center WS 订阅该路口（subscribe），每秒
 * intersection_status 推送驱动控制方式/方案号/周期/协调阶段序号/相位差/倒计时/阶段序列
 * 覆盖与当前阶段高亮；关闭退订。
 * 控制命令（V1.39 协议 9.4.7）直接走本窗口已登录 WS（interStatus sendCtrl，单次下发
 * 无重发）：步进 ctrl_step / 阶段锁定 ctrl_stage（阶段序列点选）/ 指定方案 ctrl_plan /
 * 特殊控制 ctrl_mode 及各自 _cancel；页签内动态文本跟踪指令下发中/成功/失败。
 * 渠化图画法复刻基础数据管理系统（IntersectionConfigPanel）：
 * 八方向路段 / 进口道+出口道 / 转向箭头 / 待行区 / 一次·二次过街 / 机动车与行人灯组 / 路缘石。 */
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { onChildDynamic, openPlanConfigPanel } from '../utils/ws-adapter'
import { dbList } from '../utils/request'
import {
  isPedGroup, lightgroupTurnKeys, signalGroupMiniLanes, signalGroupViewBox,
  laneW, laneH, lanesTotalW, miniLaneOffset, miniLaneArrowPath,
} from '../utils/signalGroupGeometry'
import {
  buildChannelRoadsFromTables,
  laneWaitLeft, laneWaitStraight, straightWaitPath, leftWaitSides, leftWaitCap,
} from '../utils/channelGeometry'
import {
  startInterStatusWs, wsReady, getOnlineStore, sendCtrl,
  subscribeIntersectionStatus, unsubscribeIntersectionStatus, onIntersectionStatus,
} from '../utils/interStatus'

const props = defineProps({
  iid: { type: [String, Number], required: true },
  panelName: { type: String, default: '' },
  staticData: { type: Object, default: null },
})

/* ================= 渠化图画布几何（复刻基础数据管理系统） ================= */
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
const ROAD_CX = 360, ROAD_CY = 300
const ROAD_IN = 94, ROAD_LEN = 150
const LANE_W = 22
const LANE_Y0 = ROAD_CY - ROAD_IN - ROAD_LEN
const LANE_Y1 = ROAD_CY - ROAD_IN
const CROSS_Y0 = LANE_Y1 - 20
const CROSS_Y1 = LANE_Y1 - 4
const LANE_CORNER_MARGIN = 36

const channelRoads = ref([])
const roads = computed(() => {
  return channelRoads.value
    .map((r) => {
      const meta = ROAD_DIRS.find((d) => d.key === r.key) || {}
      return {
        inLanes: 0, outLanes: 0, ...r,
        label: r.label || meta.label || r.key,
        deg: r.deg ?? meta.deg ?? 0,
      }
    })
    .sort((a, b) => a.deg - b.deg)
})
const hasRoads = computed(() => roads.value.length > 0)

/* ---- 路段名：逐字全局正立，进口道实线外侧 ----
 * 末字止于停止线外 10 绘图单位（整体远离路口中心 10 单位），首字位置随名称长度自适应；
 * 名称过长装不下时按比例缩小字号与字距。
 * 排列方向按朝向区分：北/西南/西/西北沿车道正方向，东北/东/东南/南沿反方向 */
const ROAD_NAME_GAP = 14
const ROAD_NAME_FS = 12
const ROAD_NAME_MIN_FS = 8
const ROAD_NAME_FORWARD = new Set(['N', 'SW', 'W', 'NW'])
const ROAD_NAME_END_GAP = 36   /* 末字距 LANE_Y1（停止线 LANE_Y1-26 再往路口中心反方向 10 单位） */
function roadNameLetters(r) {
  if (!r.name) return []
  const lx = ROAD_CX - r.inLanes * LANE_W - 12
  const stopY = LANE_Y1 - ROAD_NAME_END_GAP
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

/* ---- 坐标换算 / 路缘石（移植） ---- */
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
function laneCurbs() {
  return laneLayout.value.segs.map((s) => s.path)
}
function laneOffset(r) {
  return laneLayout.value.offsets[r.key] ?? 0
}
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
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const x = Math.min(...xs) - 12
  const y = Math.min(...ys) - 12
  return { x, y, w: Math.max(...xs) - x + 12, h: Math.max(...ys) - y + 12 }
}
const laneVB = computed(() => computeLaneBounds(roads.value, laneLayout.value))
const laneVBStr = computed(() => {
  const v = laneVB.value
  return `${v.x.toFixed(0)} ${v.y.toFixed(0)} ${v.w.toFixed(0)} ${v.h.toFixed(0)}`
})

// 车道箭头复用灯组的连续实心轮廓，按车道纵向比例绘制。
const TURN_NAME = { uturn: '掉头', left: '左转', straight: '直行', right: '右转' }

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
/* ---- 车道转向箭头（细描边画法，与昨天版本一致） ---- */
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

/* ---- 斑马线：竖向等距条纹，铺满 [进口道左缘, 出口道右缘]（移植） ----
 * 二次过街（pedMode='two'）拆进口/出口两段，中央留安全岛 */
const CW_STRIPE_W = 4
const CW_STRIPE_GAP = 4
const CW_STRIPE_PERIOD = CW_STRIPE_W + CW_STRIPE_GAP
function crosswalkStripes(r) {
  const y = CROSS_Y0
  const h = CROSS_Y1 - CROSS_Y0
  const xL = ROAD_CX - r.inLanes * LANE_W
  const xR = ROAD_CX + r.outLanes * LANE_W
  /* 每条条纹带段号 seg（two：0=进口段 41 / 1=出口段 42；single 全 0），供灯色分段染色 */
  const seg = (a, b, segIdx) => {
    const w = b - a
    if (w <= 0) return []
    const n = Math.max(1, Math.floor((w + CW_STRIPE_GAP) / CW_STRIPE_PERIOD))
    const total = n * CW_STRIPE_W + (n - 1) * CW_STRIPE_GAP
    const s0 = a + (w - total) / 2
    return Array.from({ length: n }, (_, i) => ({ x: s0 + i * CW_STRIPE_PERIOD, y, w: CW_STRIPE_W, h, seg: segIdx }))
  }
  if (r.pedMode === 'two') return [...seg(xL, ROAD_CX, 0), ...seg(ROAD_CX, xR, 1)]
  return seg(xL, xR, 0)
}

/* ================= 实时监视（协议 3.5.4 / 9.4.6，V1.37） =================
 * 打开窗口时从库表取静态值：渠化图（staticData）+ 路口序号（路口表）+ 信号机厂家
 * （信号机表 supplier）+ 阶段/相位/灯组/车道方向对应关系（存内存供阶段方向示意）；
 * 阶段序列初始为空，等第一条每秒消息赋值。随后经 center WS 订阅该路口（subscribe，
 * 9.4.1），每秒 intersection_status 推送更新：控制方式（mode 附录E中文）/方案号(plid)/
 * 周期(cyc)/协调阶段序号(cidx)/相位差(ofs)/倒计时(当前阶段剩余=cur_stg_dur-cur_stg_elap)/
 * 当前阶段号(cur_sid 高亮)；推送的 stgs_info 阶段列表与界面阶段序列不同才覆盖刷新、
 * 相同不动。 */
const dyn = ref(null)

const countdown = computed(() => dyn.value?.countdown ?? '--')

/* 路口序号（intersection_seq）：取自路口表 biz_intersection（协议 V1.24 收归路口表，唯一来源；
   编辑入口在基础数据管理系统·路口列表弹窗）；
   此处只读展示——挂载时读取该路口行，取 intersection_seq 有效值（≥1），缺失/请求失败则显示 1。 */
const intersectionSeq = ref(1)
/* 路口编号（biz_intersection.intersection_no，12 位）：subscribe/unsubscribe 的 target_id */
const interNo = ref('')
/* 信号机厂家（biz_signal_machine.supplier）：挂载时按路口读信号机表，缺失/失败显示 '--' */
const manufacturer = ref('')

/* 控制方式（附录E，mode → 中文） */
const MODE_NAME = {
  0: '关机/初始化', 1: '定周期控制', 2: '干线协调控制', 3: '感应控制', 4: '自适应控制',
  5: '行人过街控制', 6: '本地自动黄闪', 7: '本地自动全红', 8: '本地自动关灯',
  9: '中心黄闪', 10: '中心全红', 11: '中心关灯', 12: '中心指定阶段', 13: '中心指定方案',
  14: '中心步进', 15: '中心阶段干预', 16: '本地手动黄闪', 17: '本地手动全红',
  18: '本地手动步进', 19: '临时方案控制',
}

/* 动态文本：路口序号 / 厂家 / 控制方式 / 方案号+周期时长 / 协调阶段序号+相位差 */
const dynRows = computed(() => {
  const d = dyn.value || {}
  return [
    [{ label: '路口序号', value: intersectionSeq.value }],
    [{ label: '信号机厂家', value: manufacturer.value || '--' }],
    [{ label: '控制方式', value: d.controlMode || '--' }],
    [
      { label: '方案号', value: d.planNo ?? '--' },
      { label: '周期时长', value: fmtCycle(d.cycleTime ?? d.cycleLen) },
    ],
    [
      { label: '协调阶段序号', value: d.coordStage ?? '--' },
      { label: '相位差', value: d.offset ?? '--' },
    ],
  ]
})
/* 周期时长：数字追加 s 后缀，字符串原样显示 */
function fmtCycle(v) {
  if (v == null || v === '') return '--'
  if (typeof v === 'number') return `${v}s`
  return String(v)
}

// 阶段→相位→灯组；转向取灯组 turn，与阶段配置共用绘制算法。
const APPROACH_DIR_DEFS = [
  { key: 'N', label: '北' }, { key: 'NE', label: '东北' }, { key: 'E', label: '东' },
  { key: 'SE', label: '东南' }, { key: 'S', label: '南' }, { key: 'SW', label: '西南' },
  { key: 'W', label: '西' }, { key: 'NW', label: '西北' },
]
const corr = {
  stagePhases: new Map(),
  phaseLightgroups: new Map(),
  lightgroups: new Map(),
}

function numArr(v) {
  if (Array.isArray(v)) return v.map(Number).filter(n => n >= 1)
  try {
    const a = JSON.parse(String(v ?? '[]'))
    return Array.isArray(a) ? a.map(Number).filter(n => n >= 1) : []
  } catch { return [] }
}

function applyChannelGeometry(segRows, laneRows, crossRows, lgRows) {
  channelRoads.value = buildChannelRoadsFromTables(segRows, laneRows, crossRows, lgRows)
}

function applyCorrespondence(stRows, phRows, lgRows) {
  corr.stagePhases.clear()
  corr.phaseLightgroups.clear()
  corr.lightgroups.clear()
  for (const st of stRows) {
    const no = Number(st.stage_no)
    if (no >= 1) corr.stagePhases.set(no, numArr(st.phases?.map((p) => p?.phase_no)))
  }
  for (const ph of phRows) {
    corr.phaseLightgroups.set(Number(ph.phase_no), numArr(ph.lightgroups))
  }
  for (const lg of lgRows) {
    corr.lightgroups.set(Number(lg.group_no), {
      group_no: Number(lg.group_no),
      type: Number(lg.type),
      approach: Number(lg.approach),
      turn: Number(lg.turn) || 1,
      laneNos: numArr(lg.lane_nos),
    })
  }
  corrVersion.value++
}

async function loadChannelAndCorr(iid) {
  const [roadRes, laneRes, crossRes, lgRes, stRes, phRes] = await Promise.all([
    dbList('biz_channel_roadseg', { intersection_id: iid }).catch(() => ({ rows: [] })),
    dbList('biz_channel_lane', { intersection_id: iid }).catch(() => ({ rows: [] })),
    dbList('biz_channel_crosswalk', { intersection_id: iid }).catch(() => ({ rows: [] })),
    dbList('biz_channel_lightgroup', { intersection_id: iid }).catch(() => ({ rows: [] })),
    dbList('biz_signal_stage', { intersection_id: iid }).catch(() => ({ rows: [] })),
    dbList('biz_signal_phase', { intersection_id: iid }).catch(() => ({ rows: [] })),
  ])
  applyChannelGeometry(roadRes.rows || [], laneRes.rows || [], crossRes.rows || [], lgRes.rows || [])
  applyCorrespondence(stRes.rows || [], phRes.rows || [], lgRes.rows || [])
}

function stageChips(stageNo) {
  const chips = []
  for (const pn of (corr.stagePhases.get(Number(stageNo)) || [])) {
    for (const gn of (corr.phaseLightgroups.get(pn) || [])) {
      const lg = corr.lightgroups.get(gn)
      if (lg) chips.push(lg)
    }
  }
  return chips
}
function stageChipDeg(lg) {
  const key = APPROACH_DIR_DEFS[lg.approach - 1]?.key
  return roads.value.find(r => r.key === key)?.deg ?? ROAD_DIRS.find(r => r.key === key)?.deg ?? 0
}
function stageChipLabel(lg) {
  const dir = APPROACH_DIR_DEFS[lg.approach - 1]?.label || ''
  const pedNames = { 40: '一次过街', 41: '二次过街·进口', 42: '二次过街·出口' }
  const label = isPedGroup(lg.type)
    ? `${dir} ${pedNames[lg.type]}`
    : `${dir}进口 ${lightgroupTurnKeys(lg).map(t => TURN_NAME[t] || t).join(' ')}`
  return `灯组 ${lg.group_no}，${label}`
}

/* 阶段序列：初始为空，等第一条每秒消息赋值；之后仅在阶段列表（阶段号+时长）变化时覆盖刷新 */
const stageRows = ref([])
function buildStageRow(no, time) {
  return { no: Number(no), time, chips: stageChips(no) }
}

/* ================= 灯组灯头实时显示（基于渠化配置位置，监视口径微调） =================
 * 机动车灯头基于配置端位置（人行道靠路口中心侧）沿进口道轴向向外微移，不遮挡人行横道
 * （LIGHT_Y，见下方注释）；槽位车道号=lane_nos 首位——配置端落库时把所在槽车道号放
 * lane_nos 首位。行人灯头在过街带两端（40=两端 / 41=进口半幅两端 / 42=出口半幅两端），
 * 外侧灯头移到路侧边缘实线外面（远离路段黄线方向、不压路面），二次过街中央灯头
 * 仍在黄线两侧同配置（PED_MID）。
 * 灯头图形按 type 配置显示（圆盘/直行/左转/右转/掉头/非机动车/行人等）；机动车转向
 * 箭头以进口道驾驶员视角绘制并随路段旋转（与车道箭头同口径），行人灯保持屏幕正立。
 * 灯框内上=倒计时（取代灯组编号，灯组号见悬停 title）、下=灯位图形；灯头整体较配置端
 * 放大（17×28 框、灯位图形 1.3 倍、倒计时字号 12/10.5/7.5）以提升监视可读性。
 * 灯色与倒计时取实时 phs（pstat/cd）经 相位→灯组 映射：多相位共用灯组时后到相位
 * 覆盖（与车道染色同口径）；未被实时相位覆盖的灯组显示暗灰、倒计时 '--'。 */
const LIGHT_Y = CROSS_Y1 + 22   /* 机动车灯头中心：配置端 CROSS_Y1+10 基础上沿进口道轴向
                                    向外移出人行道覆盖区（灯框放大为 17×28 后：框顶与人行道
                                    带（止于 CROSS_Y1）留 8 单位间隙，与二次过街中央行人灯
                                    框（底 194+14）错开 2 单位，两者不再上下贴边） */
const CROSS_MID = (CROSS_Y0 + CROSS_Y1) / 2
const PED_OUT = 10                /* 行人外侧灯头中心距路侧边缘实线（框 17 宽半 8.5 → 框全在实线外，留 1.5 间隙） */
const PED_MID = 11                /* 二次过街中央两灯头距中线偏移（两框中心距 22，间隙 5） */
const LAMP_GS = 1.3               /* 灯位图形放大比例（17×28 灯框内；倒计时/圆盘以属性直接放大） */
const LAMP_TYPES = {
  10: { glyph: 'disc', label: '圆盘灯' },
  21: { glyph: 'straight', label: '直行灯' },
  22: { glyph: 'left', label: '左转灯' },
  23: { glyph: 'right', label: '右转灯' },
  80: { glyph: 'uturn', label: '掉头灯' },
  30: { glyph: 'bike', label: '非机动车灯' },
  32: { glyph: 'bikeLeft', label: '非机动车左转灯' },
  50: { glyph: 'lane', label: '车道信号灯' },
  61: { glyph: 'tram', label: '有轨直行灯' },
  62: { glyph: 'tramLeft', label: '有轨左转灯' },
  63: { glyph: 'tramRight', label: '有轨右转灯' },
  70: { glyph: 'bus', label: '公交信号灯' },
  99: { glyph: 'other', label: '其他' },
}
function lampTypeOf(type) { return LAMP_TYPES[type] || LAMP_TYPES[99] }
/* 附录D 灯色 → 灯头显示色（灭灯/无状态暗灰；闪态叠加 sig-flash 动画） */
const LAMP_STAT_COLOR = { 0: '#8ea0b5', 1: '#00e676', 2: '#00e676', 3: '#ffc107', 4: '#ffc107', 5: '#ff5252', 6: '#ff5252', 7: '#ff5252' }
function lampColor(lamp) { return lamp.pstat == null ? '#61748a' : (LAMP_STAT_COLOR[lamp.pstat] || '#61748a') }
function lampFlashClass(lamp) { return [2, 4, 6].includes(lamp.pstat) ? ['sig-flash'] : [] }
/* 灯组倒计时取值：灭灯（pstat=0）或未覆盖时无倒计时 */
function lampCd(lamp) {
  if (lamp.pstat == null || lamp.pstat === 0 || lamp.cd == null || lamp.cd < 0) return null
  return lamp.cd
}
/* 灯框内倒计时文本（取代灯组编号）：无倒计时显示 '--' */
function lampCdText(lamp) {
  const cd = lampCd(lamp)
  return cd == null ? '--' : cd
}
function lampCdSize(lamp) {
  const cd = lampCd(lamp)
  return cd == null ? 11 : cd > 99 ? 7.5 : cd > 9 ? 10.5 : 12
}
function lampGlyphPath(x, y, glyph) {
  if (glyph === 'straight') return `M ${x} ${y - 3} L ${x} ${y + 3} M ${x - 2} ${y + 1} L ${x} ${y + 3} L ${x + 2} ${y + 1}`
  if (glyph === 'left') return `M ${x - 3} ${y} L ${x + 3} ${y} M ${x + 1} ${y - 2} L ${x + 3} ${y} L ${x + 1} ${y + 2}`
  if (glyph === 'right') return `M ${x + 3} ${y} L ${x - 3} ${y} M ${x - 1} ${y - 2} L ${x - 3} ${y} L ${x - 1} ${y + 2}`
  if (glyph === 'uturn') return `M ${x - 2.6} ${y + 3.2} L ${x - 2.6} ${y - 0.8} Q ${x - 2.6} ${y - 3.2} ${x - 0.6} ${y - 3.2} Q ${x + 1.6} ${y - 3.2} ${x + 1.6} ${y - 0.4} M ${x + 0.4} ${y - 1.8} L ${x + 1.6} ${y - 0.4} L ${x + 2.8} ${y - 1.8}`
  if (glyph === 'bike') return `M ${x - 2.7} ${y + 2.4} a1.6 1.6 0 1 0 0.01 0 M ${x + 2.7} ${y + 2.4} a1.6 1.6 0 1 0 0.01 0 M ${x - 2.7} ${y + 2.4} L ${x - 0.7} ${y - 0.7} L ${x + 1} ${y - 0.7} L ${x + 2.7} ${y + 2.4} M ${x - 0.7} ${y - 0.7} L ${x + 0.5} ${y - 2.7}`
  if (glyph === 'bikeLeft') return `M ${x - 2.7} ${y + 2.4} a1.6 1.6 0 1 0 0.01 0 M ${x + 2.7} ${y + 2.4} a1.6 1.6 0 1 0 0.01 0 M ${x - 2.7} ${y + 2.4} L ${x - 0.7} ${y - 0.7} L ${x + 1} ${y - 0.7} L ${x + 2.7} ${y + 2.4} M ${x - 0.7} ${y - 0.7} L ${x + 0.5} ${y - 2.7} M ${x + 0.6} ${y - 2.9} L ${x + 3.1} ${y - 2.9} M ${x + 2.2} ${y - 3.7} L ${x + 3.1} ${y - 2.9} L ${x + 2.2} ${y - 2.1}`
  if (glyph === 'lane') return `M ${x - 2.2} ${y - 1.6} L ${x} ${y + 0.2} L ${x + 2.2} ${y - 1.6} M ${x - 2.2} ${y + 1.6} L ${x} ${y + 3.4} L ${x + 2.2} ${y + 1.6}`
  if (glyph === 'tram') return `M ${x - 2.8} ${y - 3.2} h5.6 v6 h-5.6 Z M ${x} ${y - 1.4} L ${x} ${y + 1.6} M ${x - 1} ${y + 0.6} L ${x} ${y + 1.6} L ${x + 1} ${y + 0.6}`
  if (glyph === 'tramLeft') return `M ${x - 2.8} ${y - 3.2} h5.6 v6 h-5.6 Z M ${x - 1.6} ${y + 0.2} L ${x + 1.6} ${y + 0.2} M ${x + 0.5} ${y - 0.7} L ${x + 1.6} ${y + 0.2} L ${x + 0.5} ${y + 1.1}`
  if (glyph === 'tramRight') return `M ${x - 2.8} ${y - 3.2} h5.6 v6 h-5.6 Z M ${x + 1.6} ${y + 0.2} L ${x - 1.6} ${y + 0.2} M ${x - 0.5} ${y - 0.7} L ${x - 1.6} ${y + 0.2} L ${x - 0.5} ${y + 1.1}`
  if (glyph === 'bus') return `M ${x - 3} ${y - 3.2} h6 v6.4 h-6 Z M ${x - 1.9} ${y - 1.8} h1.3 v1.7 h-1.3 Z M ${x + 0.6} ${y - 1.8} h1.3 v1.7 h-1.3 Z`
  return `M ${x} ${y - 3} a3 3 0 1 0 0.01 0`
}
/* 行人行走人形（同配置端 pedWalkPath）；头部圆点单独绘制 */
function pedWalkGlyph(x, y) {
  return `M ${x} ${y - 1.6} L ${x + 0.4} ${y + 1} M ${x} ${y - 1} L ${x - 1.8} ${y + 0.2} M ${x} ${y - 1} L ${x + 1.8} ${y + 0.6} M ${x + 0.4} ${y + 1} L ${x - 1.8} ${y + 3.4} M ${x + 0.4} ${y + 1} L ${x + 2.2} ${y + 3.2}`
}
/* 灯组 → 所在槽位车道下标：lane_nos 首位即配置端放置槽的车道号 */
function lampLaneSlot(r, lg) {
  const first = (lg.laneNos || [])[0]
  if (first != null && r.inLaneNos) {
    const i = r.inLaneNos.indexOf(first)
    if (i >= 0) return Math.min(i, Math.max(0, r.inLanes - 1))
    return 0
  }
  if (first != null && !r.inLaneNos && first >= 1 && first <= r.inLanes) return first - 1
  return 0
}

/* ================= 相位灯色渲染（3.5.4 phs → 相位 → 灯组 → 车道/人行道） =================
 * phs 子数组 [pid, pstat, cd]，pstat 见附录D：0灭灯 1绿 2绿闪 3黄 4黄闪 5全红 6红闪 7红。
 * 相位→灯组（corr.phaseLightgroups）→ 灯组 lane_nos（机动车：进口道车道号）/类型 40~42
 * （人行：按 approach 方向，41/42 二次过街拆进口段/出口段）。灯色直接染在车道转向箭头
 * （stroke）与人行道斑马线条纹（fill）上，路面底图不变；同一车道被多个相位覆盖时后到的
 * 相位状态覆盖。 */
const phaseStates = ref(null)   /* Map<相位号, pstat>；仅 pstat 组合变化时整体替换 */
const phaseLive = ref(null)     /* Map<相位号, {pstat, cd}>；cd 逐秒递减 → 每秒替换（驱动灯头倒计时） */
const corrVersion = ref(0)      /* 对应关系加载版本（signalPaint 依赖） */

const signalPaint = computed(() => {
  corrVersion.value
  const stat = phaseStates.value
  const lanes = new Map()   /* `${roadKey}:${车道下标}` → pstat */
  const peds = new Map()    /* roadKey → { full?, in?, out? } */
  if (!stat) return { lanes, peds }
  for (const [pid, pstat] of stat) {
    for (const gn of (corr.phaseLightgroups.get(pid) || [])) {
      const lg = corr.lightgroups.get(gn)
      if (!lg) continue
      const rk = APPROACH_DIR_DEFS[lg.approach - 1]?.key
      if (!rk) continue
      if (isPedGroup(lg.type)) {
        const seg = peds.get(rk) || {}
        if (lg.type === 41) seg.in = pstat
        else if (lg.type === 42) seg.out = pstat
        else seg.full = pstat
        peds.set(rk, seg)
        continue
      }
      const road = roads.value.find(r => r.key === rk)
      if (!road) continue
      for (const ln of lg.laneNos) {
        const idx = road.inLaneNos?.indexOf(ln) ?? -1
        if (idx >= 0) lanes.set(`${rk}:${idx}`, pstat)
      }
    }
  }
  return { lanes, peds }
})

/* 附录D 灯色 → 染色 class（闪态叠加闪烁动画；无状态返回空数组保持原样） */
function statClasses(pstat) {
  switch (pstat) {
    case 1: return ['sig-green']
    case 2: return ['sig-green', 'sig-flash']
    case 3: return ['sig-yellow']
    case 4: return ['sig-yellow', 'sig-flash']
    case 5: case 7: return ['sig-red']
    case 6: return ['sig-red', 'sig-flash']
    case 0: return ['sig-off']
    default: return []
  }
}
function laneArrowClasses(r, idx) {
  const pstat = signalPaint.value.lanes.get(`${r.key}:${idx}`)
  return pstat == null ? [] : statClasses(pstat)
}
/* 人行道分段灯色：two 取对应段（41 进口/42 出口），single 兼容取 full→in→out
 * （容忍灯组类型 40~42 与人行横道 single/two 模式交叉不匹配的配置组合）。 */
function pedSegmentStat(r, segIdx) {
  const seg = signalPaint.value.peds.get(r.key)
  if (!seg) return null
  if (r.pedMode === 'two') {
    return segIdx === 0 ? (seg.in ?? seg.full ?? null) : (seg.out ?? seg.full ?? null)
  }
  return seg.full ?? seg.in ?? seg.out ?? null
}
function crosswalkStripeClasses(r, segIdx) {
  const pstat = pedSegmentStat(r, segIdx)
  return pstat == null ? [] : statClasses(pstat)
}

/* 灯组 → 实时 {pstat, cd}：按 phs 顺序迭代，后到相位覆盖（与 signalPaint 同口径） */
const groupLiveMap = computed(() => {
  corrVersion.value
  const out = new Map()
  const live = phaseLive.value
  if (!live) return out
  for (const [pid, v] of live) {
    for (const gn of (corr.phaseLightgroups.get(pid) || [])) {
      out.set(gn, v)
    }
  }
  return out
})

/* 渠化图灯组渲染列表（按路段）：机动车/行人灯头位置复刻配置端 */
function roadLamps(r) {
  corrVersion.value
  const list = groupLiveMap.value
  const xl = ROAD_CX - r.inLanes * LANE_W
  const xr = ROAD_CX + r.outLanes * LANE_W
  const groups = [...corr.lightgroups.values()]
    .filter(lg => APPROACH_DIR_DEFS[lg.approach - 1]?.key === r.key)
    .sort((a, b) => a.group_no - b.group_no)
  const out = []
  for (const lg of groups) {
    const live = list.get(lg.group_no)
    const def = lampTypeOf(lg.type)
    const lamp = {
      lg, kind: 'ped', glyph: 'ped', pstat: live?.pstat ?? null, cd: live?.cd ?? null,
    }
    if (isPedGroup(lg.type)) {
      if (!r.crosswalk) continue
      /* 外侧灯头移到路侧边缘实线外面（远离路段黄线方向），二次过街中央灯头不动 */
      lamp.heads = lg.type === 40
        ? [{ x: xl - PED_OUT, y: CROSS_MID }, { x: xr + PED_OUT, y: CROSS_MID }]
        : lg.type === 41
          ? [{ x: xl - PED_OUT, y: CROSS_MID }, { x: ROAD_CX - PED_MID, y: CROSS_MID }]
          : [{ x: ROAD_CX + PED_MID, y: CROSS_MID }, { x: xr + PED_OUT, y: CROSS_MID }]
    } else {
      lamp.kind = 'motor'
      lamp.glyph = def.glyph
      const x = xl + (lampLaneSlot(r, lg) + 0.5) * LANE_W
      lamp.heads = [{ x, y: LIGHT_Y }]
    }
    out.push(lamp)
  }
  return out
}
function lampTitle(lamp) {
  const dir = APPROACH_DIR_DEFS[lamp.lg.approach - 1]?.label || ''
  const state = lamp.pstat == null ? '未关联实时相位'
    : `pstat=${lamp.pstat}${lampCd(lamp) != null ? ` 剩余 ${lampCd(lamp)} 秒` : ''}`
  return `灯组 ${lamp.lg.group_no} · ${dir}进口 · ${lamp.kind === 'ped' ? '行人过街信号灯' : lampTypeOf(lamp.lg.type).label} · ${state}`
}

/* 每秒消息（3.5.4 status 18 字段）→ 界面 */
function applyStatusMessage(msg) {
  const d = msg?.Data || {}
  const modeName = MODE_NAME[Number(d.mode)] ?? (d.mode != null ? String(d.mode) : '')
  dyn.value = {
    controlMode: modeName,
    planNo: d.plid ?? null,
    cycleTime: d.cyc ?? null,
    coordStage: d.cidx ?? null,
    offset: d.ofs ?? null,
    stage: { no: d.cur_sid ?? null },
    countdown: Math.max(0, (Number(d.cur_stg_dur) || 0) - (Number(d.cur_stg_elap) || 0)),
  }
  /* 相位灯色：仅 pstat 组合变化时替换（车道/人行道染色不随 cd 逐秒重算） */
  const phs = (Array.isArray(d.phs) ? d.phs : []).filter(p => Array.isArray(p) && Number(p[0]) >= 1)
  const next = new Map()
  for (const p of phs) next.set(Number(p[0]), Number(p[1]))
  const prev = phaseStates.value
  const samePhs = prev && prev.size === next.size && [...next].every(([k, v]) => prev.get(k) === v)
  if (!samePhs) phaseStates.value = next
  /* 灯组实时（pstat+cd 成对）：cd 每秒递减 → 每秒替换，驱动渠化图灯头灯色与倒计时刷新 */
  const liveNext = new Map()
  for (const p of phs) liveNext.set(Number(p[0]), { pstat: Number(p[1]), cd: Number(p[2]) })
  const prevLive = phaseLive.value
  const sameLive = prevLive && prevLive.size === liveNext.size
    && [...liveNext].every(([k, v]) => {
      const o = prevLive.get(k)
      return o && o.pstat === v.pstat && o.cd === v.cd
    })
  if (!sameLive) phaseLive.value = liveNext
  /* 阶段列表比对：不同则覆盖（阶段号序列 + 时长），相同不动（方向示意复用内存对应关系） */
  const stgs = (Array.isArray(d.stgs_info) ? d.stgs_info : []).filter(Array.isArray)
  const same = stgs.length === stageRows.value.length
    && stgs.every((s, i) => Number(s[0]) === Number(stageRows.value[i].no)
      && Number(s[1]) === Number(stageRows.value[i].time))
  if (!same) {
    stageRows.value = stgs.map(s => buildStageRow(Number(s[0]), Number(s[1]) || 0))
  }
}

/* ================= 订阅生命周期（9.4.1/9.4.2：打开窗口订阅、关闭退订） ================= */
let subscribed = false
let unsubStatus = null
let unwatchOnline = null
let subRetryTimer = null
let subRetries = 0
const SUB_MAX_RETRIES = 10

async function trySubscribe() {
  if (subscribed || !interNo.value) return
  /* 路口在线时才发起订阅（9.4.1）；离线时等在线态变化后再试 */
  if (getOnlineStore().get(interNo.value) !== 1) return
  const ready = await wsReady(4000)
  if (!ready) return
  if (subscribeIntersectionStatus(interNo.value)) {
    subscribed = true
    subRetries = 0
    return
  }
  scheduleSubscribeRetry()
}
function scheduleSubscribeRetry() {
  if (subscribed || subRetryTimer || subRetries >= SUB_MAX_RETRIES) return
  subRetries++
  subRetryTimer = setTimeout(async () => {
    subRetryTimer = null
    await trySubscribe()
    if (!subscribed) scheduleSubscribeRetry()
  }, 3000)
}

async function initMonitor() {
  const iid = Number(props.iid)
  if (!iid) return
  /* 路口编号 + 路口序号（同一次查询） */
  try {
    const res = await dbList('biz_intersection', { intersection_id: iid })
    const row = (res.rows || [])[0]
    const v = Number(row?.intersection_seq || 0)
    intersectionSeq.value = v >= 1 ? v : 1
    interNo.value = String(row?.intersection_no ?? '').trim()
  } catch (err) {
    console.warn('[监视] 读取路口表失败:', err.message || err)
    intersectionSeq.value = 1
  }
  /* 渠化四张表回显路口图 + 阶段/相位/灯组对应关系（阶段序列等第一条每秒消息赋值） */
  await loadChannelAndCorr(iid)
  /* 信号机厂家：直接读库（biz_signal_machine.supplier，按路口绑定的信号机） */
  try {
    const res = await dbList('biz_signal_machine', { intersection_id: iid })
    manufacturer.value = String((res.rows || [])[0]?.supplier || '').trim()
  } catch (err) {
    console.warn('[监视] 读取信号机表失败:', err.message || err)
    manufacturer.value = ''
  }
  /* 订阅推送：路口在线（权威在线表）时发起；离线则监听在线变化再订阅 */
  startInterStatusWs()
  trySubscribe()
  scheduleSubscribeRetry()
  const onlineMap = getOnlineStore()
  const onlineNow = computed(() => interNo.value ? (onlineMap.get(interNo.value) === 1) : false)
  unwatchOnline = watch(onlineNow, (v) => { if (v) trySubscribe() })
  unsubStatus = onIntersectionStatus((msg) => {
    if (!interNo.value || String(msg.inter_id) !== interNo.value) return
    applyStatusMessage(msg)
  })
}

function cleanupMonitor() {
  if (subscribed && interNo.value) unsubscribeIntersectionStatus(interNo.value)
  subscribed = false
  if (subRetryTimer) { clearTimeout(subRetryTimer); subRetryTimer = null }
  if (unsubStatus) { unsubStatus(); unsubStatus = null }
  if (unwatchOnline) { unwatchOnline(); unwatchOnline = null }
}

/* ================= 阶段图 ================= */
/* 当前执行阶段（每秒消息 cur_sid 匹配阶段序列行高亮） */
const stage = computed(() => dyn.value?.stage || null)

/* ================= 控制面板（协议 9.4.7，V1.39） =================
 * 页签：步进控制 / 阶段锁定 / 指定方案 / 特殊控制 / 临时方案。
 * 步进=ctrl_step（sid 0 顺序步进）；阶段锁定=ctrl_stage（sid=阶段序列点选阶段）；
 * 指定方案=ctrl_plan（plid+mode 1~4）；特殊控制=ctrl_mode（9 黄闪/10 全红/11 关灯）；
 * 恢复=各命令 _cancel；锁定时间=ctrltime（0 永久 / 1~65535 秒定时）。阶段干预页签已删
 * （协议 3.4.9~3.4.12 本轮未开放）；临时方案页签保留 UI 但暂不下发（白名单无该命令）。
 * 所有命令单次下发：页签内动态文本跟踪「指令下发中 → 收到回复且无误=指令下发成功」；
 * 5 秒未收到回复=指令下发失败，失败文字再 5 秒后自动清空。 */
const TABS = [
  { key: 'step', label: '步进控制' },
  { key: 'lock', label: '阶段锁定' },
  { key: 'assign', label: '指定方案' },
  { key: 'special', label: '特殊控制' },
  { key: 'temp', label: '临时方案' },
]
const activeTab = ref('step')

const stepTimed = ref(false)
const stepSeconds = ref(30)
const pickedStage = ref(null)   /* 阶段锁定：阶段序列点选的阶段号（再点取消） */
const lockTimed = ref(false)
const lockSeconds = ref(30)
const assignPlanNo = ref('')
const assignMode = ref('1')
const assignTimed = ref(false)
const assignSeconds = ref(30)
const specialMode = ref('11')   /* 协议 ctrl_mode：9 黄闪 / 10 全红 / 11 关灯 */
const specialTimed = ref(false)
const specialSeconds = ref(30)
const tempPlanNo = ref('')
const tempMinutes = ref(30)
const plans = ref([])
const plansLoading = ref(false)
const plansError = ref('')
const tempDraftStages = ref([])
let plansRequest = 0
const selectedTempPlan = computed(() => plans.value.find(p => String(p.scheme_no) === tempPlanNo.value))
const selectedAssignPlan = computed(() => plans.value.find(p => String(p.scheme_no) === assignPlanNo.value))
const tempStageRows = computed(() => {
  corrVersion.value
  return tempDraftStages.value.map(s => ({ ...s, chips: stageChips(s.no) }))
})
const tempDraftDirty = computed(() => tempDraftStages.value.some(s => s.time !== s.originalTime))
const tempDraftValid = computed(() => tempDraftStages.value.length > 0 && tempDraftStages.value.every(s =>
  typeof s.time === 'number' && Number.isInteger(s.time) && s.time > s.clearance
))
const tempCycle = computed(() => tempDraftValid.value
  ? tempDraftStages.value.reduce((sum, s) => sum + s.time, 0) : '--')
/* 指定方案运行模式（协议 ctrl_plan.mode 1~4） */
const ASSIGN_MODES = [
  { value: '1', label: '1 - 定周期控制' },
  { value: '2', label: '2 - 干线协调控制' },
  { value: '3', label: '3 - 感应控制' },
  { value: '4', label: '4 - 自适应控制' },
]

function schemeStages(value) {
  if (Array.isArray(value)) return value
  try {
    const parsed = JSON.parse(value || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}
function resetTempDraft() {
  tempDraftStages.value = schemeStages(selectedTempPlan.value?.stages)
    .filter(s => s && Number.isInteger(Number(s.stage_no)) && Number(s.stage_no) > 0)
    .map(s => {
      const clearance = Math.max(0, Number(s.yellow_time) || 0) + Math.max(0, Number(s.allred_time) || 0)
      const time = Math.max(0, Number(s.stage_time ?? s.green_time) || 0) + clearance
      return { no: Number(s.stage_no), time, originalTime: time, clearance }
    })
}
watch(selectedTempPlan, resetTempDraft, { flush: 'sync' })

async function loadTempPlans() {
  const requestId = ++plansRequest
  const iid = Number(props.iid)
  plansLoading.value = true
  plansError.value = ''
  try {
    if (!Number.isInteger(iid) || iid < 1) throw new Error('无效路口')
    const res = await dbList('biz_signal_scheme', { intersection_id: iid })
    if (requestId !== plansRequest) return
    plans.value = (Array.isArray(res.rows) ? res.rows : [])
      .filter(p => Number.isFinite(Number(p.cycle_len)) && Number(p.cycle_len) > 0
        && Number.isInteger(Number(p.scheme_no)) && Number(p.scheme_no) > 0)
      .sort((a, b) => Number(a.scheme_no) - Number(b.scheme_no))
    if (!selectedTempPlan.value) tempPlanNo.value = plans.value.length ? String(plans.value[0].scheme_no) : ''
    /* 指定方案页签与临时方案共用同一份有效方案列表 */
    if (!selectedAssignPlan.value) assignPlanNo.value = tempPlanNo.value
  } catch {
    if (requestId !== plansRequest) return
    plans.value = []
    tempPlanNo.value = ''
    assignPlanNo.value = ''
    plansError.value = '方案读取失败，请重试'
  } finally {
    if (requestId === plansRequest) plansLoading.value = false
  }
}
watch(() => props.iid, () => {
  plans.value = []
  tempPlanNo.value = ''
  assignPlanNo.value = ''
  loadTempPlans()
}, { immediate: true })

function activateControlTab(index, event) {
  const offsets = { ArrowRight: 1, ArrowLeft: -1, Home: -index, End: TABS.length - 1 - index }
  if (!(event.key in offsets)) return
  event.preventDefault()
  const next = (index + offsets[event.key] + TABS.length) % TABS.length
  activeTab.value = TABS[next].key
  event.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next]?.focus()
}

const busy = ref(false)
const toast = ref(null)
let toastTimer = null
function showToast(ok, msg) {
  toast.value = { ok, msg }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (toast.value = null), 2600)
}

/* ---- 指令动态文本（按页签跟踪：sending 下发中 / success 下发成功 / fail 下发失败） ----
 * 发出即显示「指令下发中」；收到 ctrl 推送 result=0 → 「指令下发成功」（保留至下一条指令）；
 * result≠0 / 受理错误 / 5 秒超时 → 「指令下发失败：原因」，失败文字再 5 秒后自动清空。 */
const CTRL_FAIL_CLEAR = 5000
const ctrlStatus = ref({})
const ctrlClearTimers = {}
function setCtrlStatus(tabKey, state, msg) {
  ctrlStatus.value = { ...ctrlStatus.value, [tabKey]: { state, msg: msg || '' } }
  if (ctrlClearTimers[tabKey]) { clearTimeout(ctrlClearTimers[tabKey]); delete ctrlClearTimers[tabKey] }
  if (state === 'fail') {
    ctrlClearTimers[tabKey] = setTimeout(() => {
      delete ctrlClearTimers[tabKey]
      if (ctrlStatus.value[tabKey]?.state === 'fail') {
        const next = { ...ctrlStatus.value }
        delete next[tabKey]
        ctrlStatus.value = next
      }
    }, CTRL_FAIL_CLEAR)
  }
}
function ctrlStatusText(tabKey) {
  const st = ctrlStatus.value[tabKey]
  if (!st) return ''
  if (st.state === 'sending') return '指令下发中…'
  if (st.state === 'success') return '指令下发成功'
  return st.msg ? `指令下发失败：${st.msg}` : '指令下发失败'
}
function ctrlStatusClass(tabKey) {
  const st = ctrlStatus.value[tabKey]
  return st ? `st-${st.state}` : ''
}

/* ---- 命令发送（协议 9.4.7 单次下发）：校验 → sendCtrl → 动态文本结算 ---- */
function lockSecondsOf(timed, seconds) {
  const v = Number(seconds)
  return timed ? (Number.isInteger(v) && v >= 1 ? Math.min(v, 65535) : null) : 0
}
async function runCtrl(tabKey, cmd, params) {
  if (busy.value) return
  busy.value = true
  setCtrlStatus(tabKey, 'sending', '')
  try {
    if (!interNo.value) throw new Error('缺少路口编号')
    const res = await sendCtrl(cmd, interNo.value, params)
    if (Number(res.result) !== 0) throw new Error(res.em || '信号机应答失败')
    setCtrlStatus(tabKey, 'success', '')
  } catch (err) {
    setCtrlStatus(tabKey, 'fail', err.message || String(err))
  } finally {
    busy.value = false
  }
}

/* 阶段序列点选（阶段锁定的 sid 来源）：点击选中（框选高亮），再次点击取消 */
function pickStage(no) {
  pickedStage.value = pickedStage.value === no ? null : no
}

const ctrl = {
  step: () => {
    const ctrltime = lockSecondsOf(stepTimed.value, stepSeconds.value)
    if (ctrltime == null) return showToast(false, '请输入有效的定时锁定时长（秒）')
    return runCtrl('step', 'ctrl_step', { sid: 0, ctrltime })
  },
  stepResume: () => runCtrl('step', 'ctrl_step_cancel', {}),
  lockOk: () => {
    const ctrltime = lockSecondsOf(lockTimed.value, lockSeconds.value)
    if (ctrltime == null) return showToast(false, '请输入有效的定时锁定时长（秒）')
    if (pickedStage.value == null) return showToast(false, '请先点击左侧「阶段序列」选择要锁定的阶段')
    return runCtrl('lock', 'ctrl_stage', { sid: Number(pickedStage.value), ctrltime })
  },
  lockResume: () => runCtrl('lock', 'ctrl_stage_cancel', {}),
  assignOk: () => {
    const ctrltime = lockSecondsOf(assignTimed.value, assignSeconds.value)
    if (ctrltime == null) return showToast(false, '请输入有效的定时锁定时长（秒）')
    if (!selectedAssignPlan.value) return showToast(false, '请选择有效方案')
    return runCtrl('assign', 'ctrl_plan', {
      plid: Number(assignPlanNo.value),
      mode: Number(assignMode.value),
      ctrltime,
    })
  },
  assignResume: () => runCtrl('assign', 'ctrl_plan_cancel', {}),
  specialOk: () => {
    const ctrltime = lockSecondsOf(specialTimed.value, specialSeconds.value)
    if (ctrltime == null) return showToast(false, '请输入有效的定时锁定时长（秒）')
    return runCtrl('special', 'ctrl_mode', { mode: Number(specialMode.value), ctrltime })
  },
  specialResume: () => runCtrl('special', 'ctrl_mode_cancel', {}),
  /* 临时方案（方案 B）：协议 9.4.7 白名单无该命令，暂不下发 */
  tempOk: () => showToast(false, '协议暂未开放临时方案命令'),
  tempResume: () => showToast(false, '协议暂未开放临时方案命令'),
}

/* ================= 方案配置 ================= */
function openPlanConfig() {
  openPlanConfigPanel({
    iid: props.iid,
    name: props.panelName,
    staticData: { roads: JSON.parse(JSON.stringify(channelRoads.value)) },
  })
}

/* ================= 生命周期 ================= */
const channelReady = ref(false)   /* 主窗口↔子窗口 BroadcastChannel 通信链路是否建立 */

/* 关闭窗口（标签关闭/路由卸载）时退订；WS 断线时 center 自动清理订阅，无需补发 */
function onBeforeUnload() {
  if (subscribed && interNo.value) unsubscribeIntersectionStatus(interNo.value)
  subscribed = false
}

onMounted(() => {
  initMonitor()
  /* Channel 仅承载主↔子窗口握手/静态数据热更新与控制命令；动态展示已切换为
     V1.37 真实订阅推送（intersection_status），Channel 的 state 演示流不再消费 */
  onChildDynamic((data) => {
    if (data && data.__init) {
      /* 收到 init-data 表示主窗口↔子窗口通信链路已建立 */
      channelReady.value = true
    }
  })
  window.addEventListener('beforeunload', onBeforeUnload)
})

onBeforeUnmount(() => {
  plansRequest++
  clearTimeout(toastTimer)
  window.removeEventListener('beforeunload', onBeforeUnload)
  cleanupMonitor()
})
</script>

<template>
  <div class="isp-panel">
    <header class="isp-head">
      <span class="isp-head-dot" aria-hidden="true"></span>
      <h1 class="isp-head-title">{{ panelName || ('路口 ' + iid) }}</h1>
      <span class="isp-head-tag">监视</span>
    </header>
    <div class="isp-body">
      <!-- 左列：动态文本（左上）+ 阶段列表（动态文本下方，一行一个阶段） -->
      <aside class="isp-left">
        <section class="isp-dyn">
          <div v-for="(row, ri) in dynRows" :key="ri" class="dyn-row">
            <div v-for="(it, i) in row" :key="i" class="dyn-cell">
              <span class="dyn-label">{{ it.label }}</span>
              <span class="dyn-value">{{ it.value }}</span>
            </div>
          </div>
        </section>

        <section class="isp-stage">
          <div class="stage-title">阶段序列</div>
          <!-- 可点选（阶段锁定 sid 来源）：点击框选选中、再次点击取消；当前执行阶段仍另有高亮 -->
          <div v-for="s in stageRows" :key="s.no" class="stage-row" :class="{ on: stage && stage.no === s.no, picked: pickedStage === s.no }"
            role="button" tabindex="0" :aria-pressed="pickedStage === s.no"
            :title="`点击${pickedStage === s.no ? '取消' : ''}选中阶段 S${s.no}（阶段锁定用）`"
            @click="pickStage(s.no)" @keydown.enter.prevent="pickStage(s.no)" @keydown.space.prevent="pickStage(s.no)">
            <span class="stage-no">S{{ s.no }}</span>
            <span class="stage-moves">
              <span v-for="(lg, i) in s.chips" :key="i+'-'+lg.group_no" class="stage-signal-icon"
                :class="{ 'stage-signal-icon-ped': isPedGroup(lg.type) }" :title="stageChipLabel(lg)">
                <svg v-if="isPedGroup(lg.type)" class="stage-signal-svg" viewBox="-15 -15 30 30" role="img" :aria-label="stageChipLabel(lg)">
                  <g :transform="`rotate(${stageChipDeg(lg)})`">
                    <rect x="-9" y="-7" width="18" height="1.5" rx="0.5" class="lg-ped-stop" />
                    <rect v-for="n in 6" :key="'sc'+n"
                      :x="-8.5 + (n - 1) * 3" y="-3.5" width="2" height="10" rx="0.5"
                      :class="[
                        'lg-ped-stripe',
                        (lg.type === 41 && n > 3) || (lg.type === 42 && n <= 3) ? 'lg-ped-dim' : 'lg-ped-bright'
                      ]"
                    />
                  </g>
                </svg>
                <svg v-else class="stage-signal-svg" :viewBox="signalGroupViewBox(lg)" role="img" :aria-label="stageChipLabel(lg)">
                  <g :transform="`rotate(${stageChipDeg(lg)})`">
                    <path v-for="(ml, mi) in signalGroupMiniLanes(lg)" :key="'ca'+mi"
                      :d="miniLaneArrowPath(-lanesTotalW(signalGroupMiniLanes(lg)) / 2 + miniLaneOffset(signalGroupMiniLanes(lg), mi) + laneW(ml) / 2, ml.turns, 0, laneW(ml), laneH(ml))"
                      class="stage-signal-arrow"
                    />
                  </g>
                </svg>
              </span>
            </span>
            <span class="stage-time">{{ s.time === '--' ? '--' : `${s.time}s` }}</span>
          </div>
          <div v-if="!stageRows.length" class="stage-empty">等待实时数据…</div>
        </section>
      </aside>

      <!-- 右列：上路口渠化图（3/4 高，与加高前原尺寸一致），下控制面板（1/4 高） -->
      <div class="isp-right">
      <section class="isp-canvas">
        <!-- 方案配置浮动按钮 -->
        <button class="btn-plan-config" title="方案配置" @click="openPlanConfig">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/>
            <path d="M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/>
            <path d="M9 14l2 2 4-4"/>
          </svg>
          <span>方案配置</span>
        </button>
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
            <!-- 进口道车道转向箭头（组合画法；灯色染 stroke：phs → 相位 → 灯组 → 车道） -->
            <path
              v-for="i in r.inLanes" :key="'ar' + i"
              class="ln-arrow" :class="laneArrowClasses(r, i - 1)"
              :d="laneTurnArrowPath(ROAD_CX - r.inLanes * LANE_W + (i - 0.5) * LANE_W, laneTurnsOf(r, i - 1))"
            />
            <!-- 待行区（与基础系统同一画法：直行虚线框 / 左转弧线+前缘停止线） -->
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
            <!-- 人行道斑马线（竖向等距条纹；二次过街为进口段+出口段两段；灯色染 fill） -->
            <rect
              v-for="(s, i) in r.crosswalk ? crosswalkStripes(r) : []" :key="'cw' + i"
              class="ln-cw-stripe" :class="crosswalkStripeClasses(r, s.seg)"
              :x="s.x" :y="s.y" :width="s.w" :height="s.h"
            />
            <!-- 二次过街：中央安全岛（与基础系统同一画法） -->
            <g v-if="r.crosswalk && r.pedMode === 'two'" class="ln-cw-island">
              <line class="ln-cw-split" :x1="ROAD_CX - 2" :y1="CROSS_Y0 - 3" :x2="ROAD_CX - 2" :y2="CROSS_Y1 + 3" />
              <line class="ln-cw-split" :x1="ROAD_CX + 2" :y1="CROSS_Y0 - 3" :x2="ROAD_CX + 2" :y2="CROSS_Y1 + 3" />
              <rect class="ln-cw-island-dot" :x="ROAD_CX - 3" :y="(CROSS_Y0 + CROSS_Y1) / 2 - 3" width="6" height="6" rx="1" />
            </g>
            <!-- 灯组灯头：机动车基于配置位置沿进口道轴向向外微移（不遮人行道），行人外侧灯头在路侧实线外；
                 灯位图形按 type 配置（驾驶员视角随路段旋转），框内上=倒计时（取代编号）、下=灯位图形 -->
            <template v-for="lamp in roadLamps(r)" :key="'lg' + lamp.lg.group_no">
              <g v-for="(h, hi) in lamp.heads" :key="'lgh' + hi"
                :transform="lamp.kind === 'ped' ? `rotate(${-r.deg} ${h.x} ${h.y})` : undefined">
                <title>{{ lampTitle(lamp) }}</title>
                <rect class="lamp-frame" :x="h.x - 8.5" :y="h.y - 14" width="17" height="28" rx="2.5" />
                <text :transform="lamp.kind === 'motor' ? `rotate(${-r.deg} ${h.x} ${h.y - 7})` : undefined"
                  class="lamp-cd" :class="lampFlashClass(lamp)" :x="h.x" :y="h.y - 7"
                  text-anchor="middle" dominant-baseline="central"
                  :font-size="lampCdSize(lamp)" :fill="lampColor(lamp)">{{ lampCdText(lamp) }}</text>
                <circle v-if="lamp.glyph === 'disc'" class="lamp-g-fill" :class="lampFlashClass(lamp)"
                  :cx="h.x" :cy="h.y + 7" r="4.2" :fill="lampColor(lamp)" />
                <template v-else-if="lamp.glyph === 'ped'">
                  <circle class="lamp-g-fill" :class="lampFlashClass(lamp)" :cx="h.x" :cy="h.y + 3.2" r="1.7" :fill="lampColor(lamp)" />
                  <path class="lamp-g" :class="lampFlashClass(lamp)"
                    :transform="`translate(${h.x} ${h.y + 7}) scale(${LAMP_GS})`"
                    :d="pedWalkGlyph(0, 0)" :stroke="lampColor(lamp)" />
                </template>
                <path v-else class="lamp-g" :class="lampFlashClass(lamp)"
                  :transform="`translate(${h.x} ${h.y + 7}) scale(${LAMP_GS})`"
                  :d="lampGlyphPath(0, 0, lamp.glyph)" :stroke="lampColor(lamp)" />
              </g>
            </template>
          </g>

          <!-- 路段名：逐字正立，进口道实线外侧，末字止于停止线外 10 单位（远离路口中心），过长自动缩小字号 -->
          <template v-for="r in roads" :key="'rn-' + r.key">
            <text
              v-for="(L, i) in roadNameLetters(r)" :key="i"
              :x="L.x" :y="L.y" class="qz-roadname" :font-size="L.fs"
              text-anchor="middle" dominant-baseline="middle"
            >{{ L.ch }}</text>
          </template>

          <!-- 中心倒计时 -->
          <text v-if="hasRoads" :x="ROAD_CX" :y="ROAD_CY + 9" class="qz-count" text-anchor="middle" dominant-baseline="middle">{{ countdown }}</text>
        </svg>
      </section>

      <!-- 控制面板：横向 tab 页签（位于右列下方，1/4 高） -->
      <section class="isp-ctrl">
      <nav class="ctrl-tabs" role="tablist" aria-label="路口控制">
        <button v-for="(t, i) in TABS" :key="t.key" class="ctrl-tab" :class="{ on: activeTab === t.key }"
          :id="`control-tab-${t.key}`" role="tab" :aria-selected="activeTab === t.key"
          aria-controls="control-pane" :tabindex="activeTab === t.key ? 0 : -1"
          @click="activeTab = t.key" @keydown="activateControlTab(i, $event)">
          <svg class="ctrl-tab-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path v-if="t.key === 'step'" d="M5 12h10M12 7l5 5-5 5M4 19h16"/>
            <path v-else-if="t.key === 'lock'" d="M8 11V8a4 4 0 018 0v3M7 11h10v9H7z"/>
            <path v-else-if="t.key === 'assign'" d="M8 4h6l5 5v11H8zM14 4v5h5"/>
            <path v-else-if="t.key === 'special'" d="M12 3l9 16H3L12 3zM12 10v4M12 17h.01"/>
            <path v-else d="M8 5h8v3H8zM9 8l3 5 3-5M9 16l3 5 3-5M8 21h8"/>
          </svg>
          <span class="ctrl-tab-label">{{ t.label }}</span>
        </button>
      </nav>
      <div class="ctrl-body" role="tabpanel" id="control-pane" :aria-labelledby="`control-tab-${activeTab}`" tabindex="0">
        <!-- 01 步进控制：锁定时间 + 当前阶段 + 步进/恢复（ctrl_step，单次下发动态文本） -->
        <div v-if="activeTab === 'step'" class="ctrl-pane">
          <div class="grp">
            <div class="grp-title">锁定时间</div>
            <div class="seg">
              <label class="pill"><input type="radio" :value="false" v-model="stepTimed" name="step-time" /><span>永久锁</span></label>
              <label class="pill"><input type="radio" :value="true" v-model="stepTimed" name="step-time" /><span>定时锁</span></label>
              <label class="fld num" :class="{ off: !stepTimed }">
                时长 <input type="number" min="1" v-model.number="stepSeconds" class="inp" :disabled="!stepTimed" /> 秒
              </label>
            </div>
          </div>
          <div class="grp">
            <div class="grp-title">当前阶段</div>
            <div class="metric-row">
              <div class="metric"><span class="metric-k">阶段</span><strong class="metric-v">{{ stage?.no != null ? `S${stage.no}` : '--' }}</strong></div>
              <div class="metric"><span class="metric-k">剩余</span><strong class="metric-v accent">{{ countdown }}<em>s</em></strong></div>
            </div>
            <div class="ctrl-status" :class="ctrlStatusClass('step')" role="status" aria-live="polite">{{ ctrlStatusText('step') }}</div>
          </div>
          <div class="btn-col">
            <button class="btn primary" :disabled="busy" @click="ctrl.step">步进</button>
            <button class="btn" :disabled="busy" @click="ctrl.stepResume">恢复</button>
          </div>
        </div>

        <!-- 02 阶段锁定：阶段序列点选阶段 + 锁定时间 + 确定/恢复（ctrl_stage / ctrl_stage_cancel） -->
        <div v-else-if="activeTab === 'lock'" class="ctrl-pane">
          <div class="grp">
            <div class="grp-title">锁定时间</div>
            <div class="seg">
              <label class="pill"><input type="radio" :value="false" v-model="lockTimed" name="lock-time" /><span>永久锁</span></label>
              <label class="pill"><input type="radio" :value="true" v-model="lockTimed" name="lock-time" /><span>定时锁</span></label>
              <label class="fld num" :class="{ off: !lockTimed }">
                时长 <input type="number" min="1" v-model.number="lockSeconds" class="inp" :disabled="!lockTimed" /> 秒
              </label>
            </div>
          </div>
          <div class="grp">
            <div class="grp-title">锁定阶段</div>
            <div class="lock-picked" :class="{ picked: pickedStage != null }">
              <span v-if="pickedStage != null">已选 <strong>S{{ pickedStage }}</strong>，再点可取消</span>
              <span v-else>在左侧阶段序列中点选</span>
            </div>
            <div class="ctrl-status" :class="ctrlStatusClass('lock')" role="status" aria-live="polite">{{ ctrlStatusText('lock') }}</div>
          </div>
          <div class="btn-col">
            <button class="btn primary" :disabled="busy" @click="ctrl.lockOk">确定</button>
            <button class="btn" :disabled="busy" @click="ctrl.lockResume">恢复</button>
          </div>
        </div>

        <!-- 03 指定方案：方案号 + 运行模式 + 锁定时间 + 确定/恢复（ctrl_plan / ctrl_plan_cancel） -->
        <div v-else-if="activeTab === 'assign'" class="ctrl-pane">
          <div class="grp">
            <div class="grp-title">方案选择</div>
            <div class="plan-form">
              <label class="fld">
                <span class="fld-tag">方案号</span>
                <select v-model="assignPlanNo" class="inp" :disabled="plansLoading || !plans.length">
                  <option value="" disabled>{{ plansLoading ? '加载中' : '暂无方案' }}</option>
                  <option v-for="p in plans" :key="p.scheme_no" :value="String(p.scheme_no)">{{ p.scheme_no }}</option>
                </select>
              </label>
              <label class="fld">
                <span class="fld-tag">运行模式</span>
                <select v-model="assignMode" class="inp">
                  <option v-for="m in ASSIGN_MODES" :key="m.value" :value="m.value">{{ m.label }}</option>
                </select>
              </label>
            </div>
          </div>
          <div class="grp">
            <div class="grp-title">锁定时间</div>
            <div class="seg">
              <label class="pill"><input type="radio" :value="false" v-model="assignTimed" name="assign-time" /><span>永久锁</span></label>
              <label class="pill"><input type="radio" :value="true" v-model="assignTimed" name="assign-time" /><span>定时锁</span></label>
              <label class="fld num" :class="{ off: !assignTimed }">
                时长 <input type="number" min="1" v-model.number="assignSeconds" class="inp" :disabled="!assignTimed" /> 秒
              </label>
            </div>
            <div class="ctrl-status" :class="ctrlStatusClass('assign')" role="status" aria-live="polite">{{ ctrlStatusText('assign') }}</div>
          </div>
          <div class="btn-col">
            <button class="btn primary" :disabled="busy" @click="ctrl.assignOk">确定</button>
            <button class="btn" :disabled="busy" @click="ctrl.assignResume">恢复</button>
          </div>
        </div>

        <!-- 04 特殊控制：锁定方式 / 锁定时间（ctrl_mode / ctrl_mode_cancel，mode 9 黄闪 10 全红 11 关灯） -->
        <div v-else-if="activeTab === 'special'" class="ctrl-pane">
          <div class="grp">
            <div class="grp-title">锁定方式</div>
            <div class="seg modes">
              <label class="pill gray"><input type="radio" value="11" v-model="specialMode" name="special-mode" /><span>关灯</span></label>
              <label class="pill danger"><input type="radio" value="10" v-model="specialMode" name="special-mode" /><span>全红</span></label>
              <label class="pill warn"><input type="radio" value="9" v-model="specialMode" name="special-mode" /><span>黄闪</span></label>
            </div>
          </div>
          <div class="grp">
            <div class="grp-title">锁定时间</div>
            <div class="seg">
              <label class="pill"><input type="radio" :value="false" v-model="specialTimed" name="special-time" /><span>永久</span></label>
              <label class="pill"><input type="radio" :value="true" v-model="specialTimed" name="special-time" /><span>定时</span></label>
              <label class="fld num" :class="{ off: !specialTimed }">
                时长 <input type="number" min="1" v-model.number="specialSeconds" class="inp" :disabled="!specialTimed" /> 秒
              </label>
            </div>
            <div class="ctrl-status" :class="ctrlStatusClass('special')" role="status" aria-live="polite">{{ ctrlStatusText('special') }}</div>
          </div>
          <div class="btn-col">
            <button class="btn primary" :disabled="busy" @click="ctrl.specialOk">确定</button>
            <button class="btn" :disabled="busy" @click="ctrl.specialResume">恢复</button>
          </div>
        </div>

        <!-- 05 临时方案：保留 UI，协议 9.4.7 白名单无该命令，确定/恢复暂不下发（提示） -->
        <div v-else class="ctrl-pane temp-pane">
          <div class="grp plan-select">
            <div class="grp-title">方案选择</div>
            <div class="plan-form">
              <label class="fld">
                <span class="fld-tag">方案号</span>
                <select v-model="tempPlanNo" class="inp" :disabled="plansLoading || !plans.length">
                  <option value="" disabled>{{ plansLoading ? '加载中' : '暂无方案' }}</option>
                  <option v-for="p in plans" :key="p.scheme_no" :value="String(p.scheme_no)">{{ p.scheme_no }}</option>
                </select>
              </label>
              <label class="fld">
                <span class="fld-tag">时长</span>
                <input type="number" min="1" step="1" v-model.number="tempMinutes" class="inp sm" /> 分钟
              </label>
              <div class="plan-meta"><span>阶段合计 <strong>{{ tempCycle }}</strong> 秒</span><button class="text-btn" :disabled="plansLoading || tempDraftDirty" @click="loadTempPlans">{{ plansLoading ? '正在读取…' : '刷新方案' }}</button></div>
            </div>
          </div>
          <div class="grp grow temp-preview" :aria-busy="plansLoading" title="阶段时间含绿灯、黄灯与全红；编辑不写回方案表。">
            <div class="grp-title">阶段速览 <span class="stage-count">{{ tempStageRows.length }} 个阶段</span></div>
            <div v-if="plansLoading" class="stage-empty" role="status">正在读取当前路口方案…</div>
            <div v-else-if="plansError" class="stage-empty" role="alert">{{ plansError }}</div>
            <div v-else-if="tempStageRows.length" class="temp-stages">
              <article v-for="(s, si) in tempStageRows" :key="`${tempPlanNo}-${si}-${s.no}`" class="temp-stage">
                <header><span class="stage-no">S{{ s.no }}</span><span class="temp-stage-order">{{ String(si + 1).padStart(2, '0') }}</span></header>
                <div class="temp-stage-body">
                <div class="stage-moves">
                  <span v-for="(lg, i) in s.chips" :key="i+'-'+lg.group_no" class="stage-signal-icon"
                    :class="{ 'stage-signal-icon-ped': isPedGroup(lg.type) }" :title="stageChipLabel(lg)">
                    <svg v-if="isPedGroup(lg.type)" class="stage-signal-svg" viewBox="-15 -15 30 30" role="img" :aria-label="stageChipLabel(lg)">
                      <g :transform="`rotate(${stageChipDeg(lg)})`">
                        <rect x="-9" y="-7" width="18" height="1.5" rx="0.5" class="lg-ped-stop" />
                        <rect v-for="n in 6" :key="'tc'+n"
                          :x="-8.5 + (n - 1) * 3" y="-3.5" width="2" height="10" rx="0.5"
                          :class="(lg.type === 41 && n > 3) || (lg.type === 42 && n <= 3) ? 'lg-ped-dim' : 'lg-ped-bright'" />
                      </g>
                    </svg>
                    <svg v-else class="stage-signal-svg" :viewBox="signalGroupViewBox(lg)" role="img" :aria-label="stageChipLabel(lg)">
                      <g :transform="`rotate(${stageChipDeg(lg)})`">
                        <path v-for="(ml, mi) in signalGroupMiniLanes(lg)" :key="'ta'+mi"
                          :d="miniLaneArrowPath(-lanesTotalW(signalGroupMiniLanes(lg)) / 2 + miniLaneOffset(signalGroupMiniLanes(lg), mi) + laneW(ml) / 2, ml.turns, 0, laneW(ml), laneH(ml))"
                          class="stage-signal-arrow" />
                      </g>
                    </svg>
                  </span>
                  <span v-if="!s.chips.length" class="stage-empty">无方向配置</span>
                </div>
                <label class="temp-stage-time">
                  <span class="sr-only">阶段 {{ s.no }} 总时长（秒，含黄灯与全红）</span>
                  <input type="number" :min="s.clearance + 1" step="1" v-model.number="tempDraftStages[si].time"
                    class="inp" :aria-invalid="!Number.isInteger(s.time) || s.time <= s.clearance"
                    :title="`阶段总时长，包含黄灯与全红 ${s.clearance} 秒`" />
                  <span>秒</span>
                </label>
                </div>
              </article>
            </div>
            <div v-else class="stage-empty">{{ plans.length ? '所选方案暂无阶段配置' : '当前路口暂无周期大于 0 的有效方案' }}</div>
            <div v-if="tempDraftDirty || (tempStageRows.length && !tempDraftValid)" class="temp-note" role="status">
              <span v-if="tempDraftDirty">已编辑 · 仅本地草稿，暂不支持修改后时间下发。</span>
              <button v-if="tempDraftDirty" class="text-btn" @click="resetTempDraft">重置时间</button>
              <span v-if="tempStageRows.length && !tempDraftValid" class="temp-invalid">请输入大于黄灯与全红合计的整数秒数。</span>
            </div>
          </div>
          <div class="btn-col">
            <button class="btn primary" :disabled="busy" @click="ctrl.tempOk">确定</button>
            <button class="btn" :disabled="busy" @click="ctrl.tempResume">恢复</button>
          </div>
        </div>
      </div>
      </section>
      </div>
    </div>

    <transition name="fade">
      <div v-if="toast" class="isp-toast" :class="{ ok: toast.ok }">{{ toast.msg }}</div>
    </transition>
  </div>
</template>

<style scoped>
.isp-panel {
  width: 100%; height: 100vh; overflow: hidden;
  display: flex; flex-direction: column;
  color: #dce6f2;
  font-family: 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif;
  user-select: none;
  background:
    linear-gradient(180deg, rgba(86, 200, 255, 0.08) 0 1px, transparent 1px),
    linear-gradient(180deg, #072238 0%, #041c32 42%, #031018 100%);
}
.isp-head {
  flex: 0 0 36px; display: flex; align-items: center; gap: 8px;
  padding: 0 12px;
  border-bottom: 1px solid rgba(96, 216, 255, 0.18);
  background: linear-gradient(180deg, rgba(10, 48, 78, 0.92), rgba(6, 28, 48, 0.88));
}
.isp-head-dot {
  width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: #2fbf78;
}
.isp-head-title {
  margin: 0; min-width: 0;
  font-size: 15px; font-weight: 700; color: #f3fbff;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.isp-head-tag {
  margin-left: auto; flex-shrink: 0;
  height: 20px; padding: 0 8px;
  display: inline-flex; align-items: center;
  font-size: 11px; font-weight: 600; color: #8fd4ef;
  border: 1px solid rgba(96, 216, 255, 0.28); border-radius: 3px;
  background: rgba(8, 36, 58, 0.7);
}

/* 左右布局 */
.isp-body { flex: 1 1 0; min-height: 0; display: flex; }

/* 渠化线条样式（与基础数据管理系统一致） */
.ln-edge { stroke: rgba(210, 235, 255, 0.75); stroke-width: 1.5; }
.ln-yellow { stroke: #f5b800; stroke-width: 2; }
.ln-sep { stroke: rgba(210, 235, 255, 0.6); stroke-width: 1; }
.ln-sep-out { stroke: rgba(210, 235, 255, 0.35); stroke-width: 1; stroke-dasharray: 5 5; }
.ln-stop { stroke: rgba(210, 235, 255, 0.85); stroke-width: 3; }
.ln-arrow { stroke: rgba(210, 235, 255, 0.8); stroke-width: 1.5; fill: none; stroke-linecap: round; stroke-linejoin: round; }
.ln-cw-stripe { fill: rgba(230, 245, 255, 0.9); }
.ln-cw-split { stroke: #f5b800; stroke-width: 1; stroke-dasharray: 3 2; }
.ln-cw-island-dot { fill: #f5b800; stroke: rgba(2, 16, 34, 0.8); stroke-width: 1; }
.ln-wait { fill: none; stroke: #35b6ff; stroke-width: 1.4; stroke-dasharray: 5 4; stroke-linecap: round; stroke-linejoin: round; opacity: 0.9; pointer-events: none; }
.ln-wait-left { stroke: #4dffd2; }
.ln-wait-cap { fill: none; stroke: #4dffd2; stroke-width: 2; stroke-linecap: round; pointer-events: none; }
/* 灯组灯头：框内上=倒计时（取代灯组编号）、下=灯位图形；灯色/倒计时取实时 pstat/cd */
.lamp-frame { fill: rgba(2, 16, 34, 0.88); stroke: rgba(210, 235, 255, 0.55); stroke-width: 1.8; }
.lamp-g { fill: none; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
.lamp-g-fill { pointer-events: none; }
.lamp-cd { font-weight: 700; font-family: 'Courier New', monospace; pointer-events: none; }
/* 相位灯色（附录D）：染车道转向箭头 stroke 与人行道条纹 fill；无状态保持原样 */
.ln-arrow.sig-green { stroke: #00e676; }
.ln-arrow.sig-yellow { stroke: #ffc107; }
.ln-arrow.sig-red { stroke: #ff5252; }
.ln-arrow.sig-off { stroke: #8ea0b5; }
.ln-cw-stripe.sig-green { fill: #00e676; }
.ln-cw-stripe.sig-yellow { fill: #ffc107; }
.ln-cw-stripe.sig-red { fill: #ff5252; }
.ln-cw-stripe.sig-off { fill: #8ea0b5; fill-opacity: 0.4; }
.sig-flash { animation: sigBlink 1s ease-in-out infinite; }
@keyframes sigBlink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.25; }
}
@media (prefers-reduced-motion: reduce) {
  .sig-flash, .stage-row.picked, .ctrl-status.st-sending { animation: none; }
}

/* ============ 左列 ============ */
.isp-left {
  flex: 0 0 280px; display: flex; flex-direction: column; min-height: 0;
  border-right: 1px solid rgba(96, 216, 255, 0.16);
  background: linear-gradient(180deg, rgba(6, 32, 52, 0.92), rgba(4, 20, 36, 0.94));
}

/* 右列：渠化图(3) + 控制面板(1)，配合加高后的弹窗使路口图保持原尺寸 */
.isp-right { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; }

.isp-dyn {
  flex: 0 0 auto; display: flex; flex-direction: column; gap: 1px;
  margin: 8px; border: 1px solid rgba(96, 216, 255, 0.22);
  background: rgba(8, 40, 64, 0.55);
}
.dyn-row { display: flex; gap: 1px; }
.dyn-cell { display: flex; gap: 1px; flex: 1; min-width: 0; }
.dyn-label {
  flex: 0 0 76px; display: flex; align-items: center;
  background: rgba(4, 18, 32, 0.72); color: #8fd4ef; font-size: 12px; font-weight: 600;
  padding: 8px; white-space: nowrap;
}
.dyn-value {
  flex: 1 1 0; display: flex; align-items: center; min-width: 0;
  background: rgba(4, 18, 32, 0.72); color: #f2fbff; font-size: 14px; font-weight: 700;
  padding: 8px 9px; overflow: hidden; line-height: 1.3;
}

/* 阶段序列：一行一个阶段 */
.isp-stage { flex: 1 1 0; min-height: 0; overflow-y: auto; padding: 8px; }
.isp-stage::-webkit-scrollbar { width: 4px; }
.isp-stage::-webkit-scrollbar-thumb { background: rgba(86, 200, 255, 0.28); }
.stage-title {
  font-size: 12px; font-weight: 600; color: #8fd4ef; margin-bottom: 7px;
}
.stage-row {
  display: flex; align-items: center; gap: 6px; margin-bottom: 6px; padding: 8px 10px;
  min-height: 56px; box-sizing: border-box;
  background: rgba(8, 32, 52, 0.55); border: 1px solid rgba(96, 216, 255, 0.16);
  cursor: pointer;
}
.stage-row:hover { border-color: rgba(96, 216, 255, 0.4); }
.stage-row:focus-visible { outline: 2px solid #3aa4d4; outline-offset: 2px; }
.stage-row.on {
  border-color: rgba(86, 200, 255, 0.55); background: rgba(20, 90, 120, 0.35);
}
.stage-row.picked {
  border: 1px dashed #e2c27a; background: rgba(226, 194, 122, 0.1);
}
.stage-row.picked .stage-no { color: #e2c27a; }
.stage-no {
  flex: 0 0 auto; font-size: 12px; font-weight: 700; color: #8fd4ef;
  font-family: 'Bahnschrift', 'Consolas', monospace;
}
.stage-row.on .stage-no { color: #8fecff; }
.stage-time {
  flex: 0 0 auto; margin-left: auto; font-size: 12px; color: #e2c27a;
  font-family: 'Bahnschrift', 'Consolas', monospace;
}
.stage-empty { color: #7f96b2; font-size: 12px; padding: 6px 2px; }
.stage-moves {
  --signal-icon-size: 60px;
  --signal-icon-slot: 50px;
  display: flex; flex: 1 1 0; flex-wrap: wrap; gap: 4px 2px;
  min-width: 0; align-items: center; justify-content: center; align-content: center;
}
.stage-signal-icon {
  display: flex; align-items: center; justify-content: center;
  flex: 0 0 var(--signal-icon-slot); min-width: 0;
}
.stage-signal-icon-ped { --signal-icon-size: 28px; --signal-icon-slot: 28px; }
.stage-signal-svg {
  display: block; width: var(--signal-icon-size); height: var(--signal-icon-size); flex-shrink: 0;
}
.stage-signal-arrow { fill: #00f0ff; fill-rule: nonzero; stroke: none; }
.lg-ped-stop { fill: rgba(255, 255, 255, 0.9); }
.lg-ped-bright { fill: rgba(255, 209, 102, 0.9); }
.lg-ped-dim { fill: rgba(255, 209, 102, 0.15); }

/* 渠化图（右列上方，占 3/4 高） */
.isp-canvas {
  flex: 3 1 0; min-height: 0; min-width: 0; display: flex; align-items: center; justify-content: center;
  position: relative;
  background: radial-gradient(ellipse at 50% 42%, rgba(20, 70, 100, 0.28), transparent 62%);
}
.btn-plan-config {
  position: absolute; top: 8px; right: 8px; z-index: 10;
  display: flex; align-items: center; gap: 5px;
  background: linear-gradient(180deg, rgba(14, 70, 112, 0.92), rgba(8, 40, 68, 0.94));
  border: 1px solid rgba(96, 216, 255, 0.35); border-radius: 4px;
  color: #dff3ff; cursor: pointer;
  font-size: 12px; font-family: inherit; letter-spacing: 0;
  padding: 5px 10px;
}
.btn-plan-config:hover {
  border-color: rgba(96, 216, 255, 0.55);
  background: linear-gradient(180deg, rgba(18, 88, 136, 0.96), rgba(10, 48, 80, 0.96));
}
.btn-plan-config svg { width: 14px; height: 14px; flex-shrink: 0; }
.btn-plan-config span { white-space: nowrap; }
/* 图幅随 viewBox 实际宽高比自适应，消除两侧留白 */
.qz-svg { height: 100%; width: auto; max-width: 100%; display: block; }
.qz-empty { fill: rgba(255, 255, 255, 0.4); font-size: 13px; }
.qz-roadname { fill: #8fd4ef; font-size: 12px; pointer-events: none; }
.qz-count {
  fill: #8af0b8; font-size: 44px; font-weight: 700;
  font-family: 'Bahnschrift', 'Consolas', monospace;
  pointer-events: none;
}

.isp-ctrl {
  flex: 1 1 0; min-height: 150px; display: flex; flex-direction: column;
  border-top: 1px solid rgba(96, 216, 255, 0.18);
  background: linear-gradient(180deg, rgba(6, 32, 52, 0.94), rgba(4, 20, 36, 0.96));
}
.ctrl-tabs {
  flex: 0 0 auto; display: grid; grid-template-columns: repeat(5, 1fr); gap: 3px;
  margin: 8px 10px 0; padding: 3px;
  background: rgba(4, 18, 34, 0.72);
  border: 1px solid rgba(96, 216, 255, 0.16);
  border-radius: 6px;
}
.ctrl-tab {
  position: relative;
  display: flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 34px; padding: 0 8px;
  cursor: pointer; font: inherit;
  color: rgba(158, 214, 246, 0.74);
  background: none; border: none; border-radius: 4px;
}
.ctrl-tab-ic { width: 14px; height: 14px; flex-shrink: 0; }
.ctrl-tab-label { font-size: 13px; font-weight: 600; letter-spacing: 0; }
.ctrl-tab:hover { color: #d5e6f0; background: rgba(96, 216, 255, 0.06); }
.ctrl-tab.on {
  color: #8fecff;
  background: linear-gradient(180deg, rgba(36, 110, 156, 0.55), rgba(14, 62, 98, 0.72));
}
.ctrl-tab.on::after {
  content: '';
  position: absolute; left: 18%; right: 18%; bottom: 0; height: 2px;
  border-radius: 1px 1px 0 0; background: #56c8ff;
}
.ctrl-body { flex: 1 1 0; min-width: 0; min-height: 0; padding: 8px 10px; overflow: auto; }
.ctrl-pane { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) 92px; gap: 8px; min-height: 100%; align-items: stretch; }
.metric-row { display: flex; align-items: stretch; gap: 10px; }
.metric {
  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
  padding: 6px 8px;
  background: rgba(4, 18, 32, 0.55); border: 1px solid rgba(96, 216, 255, 0.14); border-radius: 4px;
}
.metric-k { font-size: 11px; font-weight: 600; color: rgba(158, 214, 246, 0.74); }
.metric-v {
  font: 700 18px/1.1 'Bahnschrift', 'Consolas', monospace; color: #f2fbff;
}
.metric-v.accent { color: #8af0b8; }
.metric-v em { font-style: normal; font-size: 12px; margin-left: 2px; color: rgba(138, 240, 184, 0.75); }

/* 指令动态文本（协议 9.4.7 单次下发）：下发中 → 成功（保留）/ 失败（5 秒后清空） */
.ctrl-status { min-height: 20px; font-size: 12px; color: #8eacbf; }
.ctrl-status.st-sending { color: #8fd4ef; }
.ctrl-status.st-success { color: #8af0b8; }
.ctrl-status.st-fail { color: #ff8090; }
.lock-picked {
  padding: 6px 8px; border: 1px dashed rgba(96, 216, 255, 0.28); border-radius: 4px;
  font-size: 12px; color: #8eacbf; min-height: 28px; display: flex; align-items: center;
}
.lock-picked.picked { color: #f2d69a; border-color: rgba(226, 194, 122, 0.55); background: rgba(226, 194, 122, 0.08); }
.lock-picked strong { font-family: 'Bahnschrift', 'Consolas', monospace; color: #e2c27a; font-size: 15px; margin: 0 2px; }

/* 分组卡片：四页签统一紧凑规格（同 padding/边框/单行控件，高度一致不出滚动条） */
.grp {
  padding: 8px 10px; min-width: 0; display: flex; flex-direction: column; justify-content: flex-start; gap: 6px;
  background: rgba(8, 32, 52, 0.55); border: 1px solid rgba(96, 216, 255, 0.16); border-radius: 5px;
}
.grp.grow { justify-content: flex-start; }
.ctrl-pane.temp-pane { grid-template-columns: 168px minmax(0, 1fr) 92px; }
.grp-title {
  font-size: 12px; font-weight: 600; color: #8fd4ef;
}

/* 字段 */
.fld { display: flex; align-items: center; gap: 7px; font-size: 12px; color: #9db2ca; letter-spacing: 0; white-space: nowrap; }
.fld.num { margin-top: 8px; }
.fld.off { opacity: 0.45; }
.seg .fld.num { margin-top: 0; }
/* 临时方案-方案选择：两行纵向表单 */
.plan-form { display: flex; flex-direction: column; gap: 5px; }
.plan-form .fld { margin-top: 0; letter-spacing: 0; }
.plan-form .fld-tag { flex: 0 0 56px; color: #8fd4ef; font-weight: 600; }
.plan-form select.inp { flex: 1 1 0; width: auto; min-width: 0; padding-right: 22px; }
.plan-form .inp { padding: 4px 6px; }
.plan-form input.inp { width: 56px; }
.plan-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: #9db2ca; }
.plan-meta strong { color: #ffd166; font: bold 15px 'Courier New', monospace; }
.text-btn { align-self: flex-start; border: 0; background: none; color: #8fd4ef; font: inherit; font-size: 12px; cursor: pointer; padding: 4px 0; text-decoration: underline; text-underline-offset: 3px; }
.text-btn:disabled { opacity: 0.45; cursor: default; }
.inp.sm { width: 66px; }
.inp {
  background: rgba(4, 18, 32, 0.72); border: 1px solid rgba(96, 216, 255, 0.28); color: #eaf6ff;
  padding: 6px 8px; font-size: 13px; font-family: 'Bahnschrift', 'Consolas', monospace; min-width: 0;
  border-radius: 3px;
}
.inp:focus { outline: none; border-color: #56c8ff; }
.inp:disabled { opacity: 0.35; }
input.inp { width: 76px; }
select.inp {
  width: 100%; appearance: none; cursor: pointer;
  background-image: linear-gradient(45deg, transparent 50%, #8fd4ef 50%), linear-gradient(135deg, #8fd4ef 50%, transparent 50%);
  background-position: calc(100% - 15px) 55%, calc(100% - 10px) 55%;
  background-size: 5px 5px; background-repeat: no-repeat;
}

/* 分段药丸单选 */
.seg { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.pill { position: relative; cursor: pointer; }
.pill input { position: absolute; opacity: 0; pointer-events: none; }
.pill span {
  display: block; padding: 6px 12px; font-size: 12px; font-weight: 600; color: #c3d3e6;
  background: rgba(8, 28, 46, 0.7); border: 1px solid rgba(96, 216, 255, 0.2);
  border-radius: 4px;
}
.pill:hover span { border-color: rgba(96, 216, 255, 0.42); color: #d6ecff; }
.pill input:checked + span {
  color: #f2fbff; border-color: rgba(86, 200, 255, 0.55);
  background: rgba(36, 110, 156, 0.5);
}
.pill.danger input:checked + span {
  color: #ffd0d4; border-color: rgba(212, 101, 112, 0.7);
  background: rgba(138, 48, 64, 0.45);
}
.pill.warn input:checked + span {
  color: #f6e7b0; border-color: rgba(226, 194, 122, 0.7);
  background: rgba(138, 106, 40, 0.4);
}
.pill.gray input:checked + span {
  color: #d5e6f0; border-color: rgba(138, 148, 160, 0.55);
  background: rgba(90, 100, 112, 0.4);
}
.pill input:focus-visible + span { outline: 2px solid #3aa4d4; outline-offset: 1px; }

/* 按钮：直角微圆，主按钮深青蓝填充 */
.btn-col { display: flex; flex-direction: column; justify-content: center; gap: 8px; align-items: stretch; }
.btn {
  flex: 0 0 auto; min-height: 34px; padding: 0 16px; cursor: pointer; letter-spacing: 0; font-size: 13px; font-weight: 600;
  color: #c8dcec; background: rgba(12, 44, 70, 0.75); border: 1px solid rgba(96, 216, 255, 0.28);
  border-radius: 4px;
}
.btn-col .btn { min-height: 40px; width: 80px; padding: 0 12px; }
.btn.primary {
  color: #f2fbff; border-color: rgba(86, 200, 255, 0.5);
  background: linear-gradient(180deg, rgba(40, 120, 168, 0.95), rgba(16, 70, 110, 0.96));
}
.btn:hover:not(:disabled) { border-color: rgba(96, 216, 255, 0.5); }
.btn.primary:hover:not(:disabled) { background: linear-gradient(180deg, rgba(48, 138, 188, 0.98), rgba(20, 82, 126, 0.98)); }
.btn:disabled { opacity: 0.35; cursor: default; }

/* 临时方案阶段速览 */
.stage-count { margin-left: auto; color: #9db2ca; font-size: 11px; letter-spacing: 0; }
.temp-stages { display: grid; grid-template-columns: repeat(auto-fit, minmax(118px, 1fr)); gap: 6px; align-content: start; }
.temp-preview .temp-stages { flex: 1 1 auto; min-height: 0; overflow: auto; }
.temp-stage {
  min-width: 0; display: flex; flex-direction: column; gap: 4px; padding: 6px 8px;
  background: rgba(8, 32, 52, 0.55); border: 1px solid rgba(96, 216, 255, 0.18); border-radius: 4px;
}
.temp-stage header { display: flex; align-items: center; justify-content: space-between; }
.temp-stage-order { color: #8aa1bd; font: 10px 'Courier New', monospace; }
.temp-stage-body { display: flex; align-items: center; gap: 6px; min-width: 0; }
.temp-stage .stage-moves { --signal-icon-size: 30px; --signal-icon-slot: 26px; flex: 1 1 0; min-height: 32px; gap: 2px; }
.temp-stage .stage-signal-icon-ped { --signal-icon-size: 18px; --signal-icon-slot: 18px; }
.temp-stage-time { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; font-size: 11px; color: #9db2ca; }
.temp-stage-time .inp { width: 48px; padding: 3px 4px; text-align: center; color: #ffd166; }
.temp-stage-time .inp[aria-invalid='true'] { border-color: #ff8585; }
.temp-note { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; color: #a2b6cc; font-size: 11px; line-height: 1.5; }
.temp-invalid { flex-basis: 100%; color: #ffb3b3; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.isp-panel, .isp-panel * { box-sizing: border-box; }
.ctrl-tab:focus-visible, .btn:focus-visible, .text-btn:focus-visible, .ctrl-body:focus-visible, .btn-plan-config:focus-visible { outline: 2px solid #3aa4d4; outline-offset: 2px; }

@media (max-width: 1200px) {
  .isp-left { flex-basis: 248px; }
  .ctrl-pane { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; }
  .ctrl-pane.temp-pane { grid-template-columns: 150px minmax(0, 1fr) auto; }
  .grp { padding: 6px; }
  .ctrl-tab { padding-inline: 6px; }
}
@media (max-width: 800px) {
  .isp-panel { height: 100dvh; overflow-y: auto; }
  .isp-body { flex: 0 0 auto; flex-direction: column; }
  .isp-left { flex: 0 0 auto; flex-direction: row; border-right: 0; border-bottom: 1px solid rgba(96, 216, 255, 0.16); }
  .isp-dyn { flex: 1 1 0; }
  .isp-stage { flex: 1 1 0; max-height: 240px; }
  .isp-canvas { flex: 0 0 auto; height: 50vh; min-height: 280px; }
  .isp-ctrl { flex: 0 0 auto; min-height: 260px; }
  .ctrl-body { overflow: visible; }
}
@media (max-width: 520px) {
  .isp-left { flex-direction: column; }
  .isp-dyn, .isp-stage { flex: 0 0 auto; }
  .ctrl-pane, .ctrl-pane.temp-pane { grid-template-columns: minmax(0, 1fr); }
  .btn-col { flex-direction: row; justify-content: flex-end; }
  .plan-form { flex-direction: row; flex-wrap: wrap; align-items: center; }
  .plan-form select.inp { flex: 0 0 78px; }
  .plan-meta { flex-basis: 100%; }
  .temp-stages { grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); }
}
@media (prefers-reduced-motion: reduce) {
  .isp-panel *, .isp-panel *::after { transition: none; }
}

/* toast */
.isp-toast {
  position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%);
  background: rgba(255, 82, 82, 0.15); border: 1px solid #ff5252; color: #ffb3b3;
  padding: 7px 16px; border-radius: 4px; font-size: 12px; z-index: 10;
}
.isp-toast.ok { background: rgba(0, 230, 118, 0.12); border-color: #00e676; color: #b9ffd6; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.25s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
