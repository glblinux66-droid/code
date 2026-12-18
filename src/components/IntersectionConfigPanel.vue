<script setup>
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { dbList, dbAdd, dbUpdate, dbDelete, dbSync } from '../utils/request'
import { useUserStore } from '../store/user'
import { loadBaseStyle, readSavedStyleContent } from '../utils/mapStyles'
import { createPlaceSearch } from '../utils/mapPlaceSearch'

const userStore = useUserStore()

const props = defineProps({
  visible: { type: Boolean, default: false },
  intersection: { type: Object, default: null },
})
const emit = defineEmits(['close'])

const STEPS = [
  { key: 'signal', title: '信号机参数', desc: '配置规格型号、通信与安装位置参数（供应商与版本号为设备上报，只读展示）' },
  { key: 'basic', title: '路口基本信息', desc: '设置路口形状、等级、是否关键路口与位置坐标' },
  { key: 'channel', title: '路口渠化', desc: '绘制进口道、出口道与渠化方案' },
]
const ORDINALS = ['一', '二', '三', '四']

const activeStep = ref(0)
const currentStep = computed(() => STEPS[activeStep.value])
const isFirst = computed(() => activeStep.value === 0)
const isLast = computed(() => activeStep.value === STEPS.length - 1)

/* ===== 后端持久化状态（7.13 信号机 / 7.14 路口基本信息）===== */
const signalId = ref(null)      // 已存在信号机 signal_id；null = 新增模式
const siblingDeviceNo = ref('') // 共用信号机设备编号（仅展示）
const sharedCount = ref(0)      // 共用该信号机的路口数（含本路口）；>1 表示兄弟路口共用
const basicId = ref(null)       // 已存在基本信息 basic_id；null = 新增模式
const loadingData = ref(false)  // 打开时拉取已有配置
const savingSignal = ref(false)
const savingBasic = ref(false)
const savingChannel = ref(false)
const isSaving = computed(() => savingSignal.value || savingBasic.value || savingChannel.value)

/* 轻量提示（保存成功/失败反馈） */
const toastMsg = ref('')
const toastType = ref('success')
const toastVisible = ref(false)
let toastTimer = null
function toast(msg, type = 'success') {
  toastMsg.value = msg
  toastType.value = type
  toastVisible.value = true
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastVisible.value = false }, 2800)
}

/* ===== 第一步：信号机参数表单 ===== */
/* V1.30（协议 7.13 / dev_info）：supplier（协议 mfr）与 hw_ver/sw_ver/db_ver 为
   协议只读字段——前端只读展示（值由设备上报，后端接口照常可写）；comm_interface
   存数字编码 1=tcp 2=udp 3=RS232（存量文字值原样返回、不再接受写入）。 */
const form = reactive({
  supplier: '',
  spec_model: '',
  identify_code: '',
  comm_interface: '',
  has_cabinet_detect: '1',
  subnet_mask: '',
  gateway: '',
  longitude: '',
  latitude: '',
  /* —— V1.30 新增可编辑字段 —— */
  hw_ver: '',
  sw_ver: '',
  db_ver: '',
  fac_date: '',
  cfg_date: '',
  cip: '',
  cport: '',
  yft: '',
  art: '',
})

/* comm_interface 数字编码选项（1/2/3），加载时存量文字值原样展示于禁用项 */
const COMM_IFACE_CODES = [
  { value: '1', label: '1 · TCP' },
  { value: '2', label: '2 · UDP' },
  { value: '3', label: '3 · RS232' },
]
const commIfaceLegacy = computed(() => {
  const v = String(form.comm_interface ?? '')
  return v && !COMM_IFACE_CODES.some(c => c.value === v) ? v : ''
})

function resetForm() {
  form.supplier = ''
  form.spec_model = ''
  form.identify_code = ''
  form.comm_interface = ''
  form.has_cabinet_detect = '1'
  form.subnet_mask = ''
  form.gateway = ''
  form.longitude = ''
  form.latitude = ''
  form.hw_ver = ''
  form.sw_ver = ''
  form.db_ver = ''
  form.fac_date = ''
  form.cfg_date = ''
  form.cip = ''
  form.cport = ''
  form.yft = ''
  form.art = ''
}

/* ===== 第二步：路口基本信息表单 ===== */
const SHAPE_OPTIONS = [
  '十字形', 'T形/Y形', '行人过街', '2次行人过街', '五岔路口', '六岔路口', '多岔路口',
  '环形交叉口(环岛)', '匝道', '匝道-入口', '匝道出口', '快速路主路路段', '其他',
]
const LEVEL_OPTIONS = ['一级', '二级', '三级', '四级', '五级', '六级', '其他']

const basicForm = reactive({
  shape: '',
  level: '',
  is_key: '0',
  longitude: '',
  latitude: '',
  elevation: '',
})

function resetBasicForm() {
  basicForm.shape = ''
  basicForm.level = ''
  basicForm.is_key = '0'
  basicForm.longitude = ''
  basicForm.latitude = ''
  basicForm.elevation = ''
}

/* ===== 第三步：路口渠化（4 子步骤，箭头引导） ===== */
const CHANNEL_STEPS = [
  { key: 'roadseg', title: '路段配置', desc: '划分进口道 / 出口道与路段断面' },
  { key: 'lane', title: '车道配置', desc: '设置各路段车道数、转向与宽度' },
  { key: 'detector', title: '检测器配置', desc: '布设线圈 / 视频检测器点位' },
  { key: 'lightgroup', title: '灯组配置', desc: '布设机动车 / 行人信号灯并生成灯组编号' },
]
const channelStep = ref(0)

/* ===== 路口渠化统一数据结构 =====
 * 聚合五个子步骤（路段 / 车道 / 人行横道 / 检测器 / 灯组）的全部数据，
 * 字段名与后端协议 7.15 / 7.10.13~17 完全对齐，用于 loadChannelData / saveChannelData。
 *
 * @typedef {Object} ChannelizationData
 *
 * ── 3.1 路段配置 (biz_channel_roadseg) ──────────
 * @property {Array<RoadSegItem>} roadseg.roads
 *
 * @typedef {Object} RoadSegItem
 * @property {number|null} roadseg_id    路段配置 ID（新增时为 null）
 * @property {number}      roadseg_no    路段序号（1~99，路口内唯一）
 * @property {number}      direction     路段方向 1=北 2=东北 3=东 4=东南 5=南 6=西南 7=西 8=西北
 * @property {string}      roadseg_name  路段名称
 *
 * ── 3.2 车道配置 (biz_channel_lane) ─────────────
 * @property {Array<LaneItem>} lane.list
 *
 * @typedef {Object} LaneItem
 * @property {number|null} lane_id       车道配置 ID（新增时为 null）
 * @property {number}  lane_no           车道序号（1~99，北方向起、中心线起顺序编号，先进口后出口）
 * @property {number}  approach          所在进口方向 1~8（1=北 ... 8=西北）
 * @property {number}  attr              车道属性：0=路口进口  1=路口出口  9=其他（默认 0）
 * @property {number}  turn              车道转向编码（attr=1 时后端强制 99）：
 *   11=直行  12=左转  13=右转
 *   21=直左混行  22=直右混行  23=左右混行  24=直左右混行
 *   31=掉头  32=掉头+左转  33=掉头+直行  34=掉头+右转
 *   99=其他
 * @property {number}  feature           车道特性：1=机动车  2=非机动车  3=机非混合  4=行人便道  9=其他（attr=1 时后端强制 9）
 * @property {number}  azimuth           方位角（地理正北顺时针 0～359°）
 * @property {0|1}     wait_zone         待行区：0=无  1=有
 * @property {string}  functions         车道功能列表（默认空字符串；待行区标记：WL=左转待行 WS=直行待行，逗号分隔）
 *
 * ── 3.3 人行横道配置 (biz_channel_crosswalk) ────
 * @property {Array<CrosswalkItem>} crosswalk.list
 *
 * @typedef {Object} CrosswalkItem
 * @property {number|null} crosswalk_id  人行横道配置 ID（新增时为 null）
 * @property {number}    cross_no        人行横道序号（1~99，路口内唯一）
 * @property {number}    approach        所在进口方向 1~8
 * @property {number}    attr            1=一次过街  21=二次过街进口  22=二次过街出口
 *
 * ── 3.4 检测器配置 (biz_channel_detector) ───────
 * @property {Array<DetectorItem>} detector.list
 *
 * @typedef {Object} DetectorItem
 * @property {number|null} detector_id   检测器配置 ID（新增时为 null）
 * @property {number}    detector_no     检测器序号（路口内唯一）
 * @property {number}    detector_type   检测器类型（默认 6）
 * @property {number}    position        检测位置：1=进口  2=出口  3=其他
 * @property {string}    targets         检测对象（长度 3，'1'=支持 '0'=不支持，默认 '111'）
 * @property {number}    stop_dist       距停车线距离
 * @property {number[]}  lane_nos        检测车道序号列表（至少 1 个）
 * @property {number[]}  cross_nos       检测人行横道序号列表（可空）
 * @property {number}    flow_period     流量采集周期（整数秒，0~65535；前端新增/编辑默认 300）
 * @property {number}    occupancy_period 占有率采集周期（整数秒，0~65535；前端新增/编辑默认 300）
 * @property {number}    phase_no        关联相位号（V1.25 新增，0~999，0=未关联，缺省 0；不做存在性校验）
 *
 * ── 3.5 灯组配置 (biz_channel_lightgroup) ───────
 * @property {Array<LightItem>} lightgroup.list
 *
 * @typedef {Object} LightItem
 * @property {number|null} lightgroup_id 灯组配置 ID（新增时为 null）
 * @property {number}    group_no        信号灯组序号（路口内唯一）
 * @property {number}    approach        控制的进口方向 1~8
 * @property {number}    type            信号灯组类型：
 *   10=圆盘  21=直行  22=左转  23=右转
 *   30=非机动车  32=非机动车左转
 *   40=一次人行过街  41=二次人行过街-进口  42=二次人行过街-出口
 *   50=车道信号灯  61=有轨直行  62=有轨左转  63=有轨右转
 *   70=公交  80=掉头  99=其他
 * @property {number}    turn            灯组转向（V1.38 新增，1~15：1=直行 2=左转 3=右转
 *   4=掉头 5=直行左转 …15=直行左转右转掉头，与通信机协议 3.2.2 一致；add 必填，
 *   存量行回填默认 1；行人灯组落库固定 1）
 *   （lane_nos 由前端按 approach + 车道转向 / 人行横道属性推导）
 */
const channelData = reactive({
  roadseg: {
    roads: [],          /* RoadSegItem[] */
  },
  lane: {
    list: [],           /* LaneItem[] */
  },
  crosswalk: {
    list: [],           /* CrosswalkItem[] */
  },
  detector: {
    list: [],           /* DetectorItem[] */
  },
  lightgroup: {
    list: [],           /* LightItem[] */
  },
})
const channelCurrent = computed(() => CHANNEL_STEPS[channelStep.value])
const channelIsFirst = computed(() => channelStep.value === 0)
const channelIsLast = computed(() => channelStep.value === CHANNEL_STEPS.length - 1)

function goChannelStep(i) {
  if (i < 0 || i >= CHANNEL_STEPS.length) return
  channelStep.value = i
}
function prevChannelStep() { if (!channelIsFirst.value) goChannelStep(channelStep.value - 1) }
function nextChannelStep() {
  if (channelStep.value === 0 && selectedRoadCount.value < 2) {
    toast('至少选择 2 个路段以构成路口', 'error')
    return
  }
  if (!channelIsLast.value) goChannelStep(channelStep.value + 1)
}

/* ===== 渠化第一步：路段配置（八方向路段画布 + 路口组成面板） ===== */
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
const ROAD_W = 64

function buildRoads() {
  return ROAD_DIRS.map(d => ({ ...d, selected: false, name: d.label + '侧道路' }))
}
const roads = ref(buildRoads())
const selectedRoadCount = computed(() => roads.value.filter(r => r.selected).length)

function toggleRoad(key) {
  const r = roads.value.find(x => x.key === key)
  if (r) r.selected = !r.selected
}
function resetRoads() {
  roads.value = buildRoads()
}
function roadPoint(deg, dist) {
  const rad = (deg * Math.PI) / 180
  return { x: ROAD_CX + Math.sin(rad) * dist, y: ROAD_CY - Math.cos(rad) * dist }
}
const octagonPoints = computed(() => {
  const pts = []
  for (let k = 0; k < 8; k++) {
    const p = roadPoint(22.5 + 45 * k, 100)
    pts.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`)
  }
  return pts.join(' ')
})
function roadLabelAttrs(r, dist) {
  const p = roadPoint(r.deg, dist)
  const x = p.x.toFixed(1)
  const y = p.y.toFixed(1)
  return {
    x,
    y,
    transform: `rotate(${r.labelRot} ${x} ${y})`,
    'text-anchor': 'middle',
    'dominant-baseline': 'middle',
  }
}

/* ===== 渠化第二步：车道配置（按已选路段生成进口道 / 出口道） ===== */
const LANE_W = 22
const LANE_Y0 = ROAD_CY - ROAD_IN - ROAD_LEN
const LANE_Y1 = ROAD_CY - ROAD_IN

const laneRoads = ref([])

function syncLaneRoads() {
  const prev = new Map(laneRoads.value.map(l => [l.key, l]))
  laneRoads.value = roads.value
    .filter(r => r.selected)
    .map(r => {
      const old = prev.get(r.key)
      return old
        ? { ...old, label: r.label, name: r.name, deg: r.deg }
        : { key: r.key, label: r.label, name: r.name, deg: r.deg, inLanes: 3, outLanes: 2 }
    })
}
function resetLaneRoads() {
  laneRoads.value = []
}
function adjustLanes(key, side, delta) {
  const r = laneRoads.value.find(x => x.key === key)
  if (!r) return
  const next = r[side] + delta
  if (next < 0 || next > 6) return
  const other = side === 'inLanes' ? r.outLanes : r.inLanes
  if (next === 0 && other === 0) return
  r[side] = next
}
function laneArrowType(i, n) {
  if (n === 1) return 'straight'
  if (i === 0) return 'right'
  if (i === n - 1) return 'left'
  return 'straight'
}
function laneButtons(r) {
  const xIn = ROAD_CX - Math.max(r.inLanes, 1) * LANE_W - 16
  const xOut = ROAD_CX + Math.max(r.outLanes, 1) * LANE_W + 16
  const y1 = LANE_Y0 + 30
  const y2 = LANE_Y0 + 58
  return [
    { id: 'in+', x: xIn, y: y1, side: 'inLanes', delta: 1 },
    { id: 'in-', x: xIn, y: y2, side: 'inLanes', delta: -1 },
    { id: 'out-', x: xOut, y: y1, side: 'outLanes', delta: -1 },
    { id: 'out+', x: xOut, y: y2, side: 'outLanes', delta: 1 },
  ]
}
/* 真实斑马线：竖向等距条纹矩形。按 pedMode 拆 1 段（一次）或 2 段（二次），
 * 每段内条纹宽 CW_STRIPE_W、间距 CW_STRIPE_GAP，水平居中铺满 [xL, xR]，
 * 纵向占满 [CROSS_Y0, CROSS_Y1]。 */
const CW_STRIPE_W = 4
const CW_STRIPE_GAP = 4
const CW_STRIPE_PERIOD = CW_STRIPE_W + CW_STRIPE_GAP
function crosswalkStripes(r) {
  const mode = pedModeOf(r)
  const y = CROSS_Y0
  const h = CROSS_Y1 - CROSS_Y0
  function segStripes(xL, xR) {
    const w = xR - xL
    if (w <= 0) return []
    const n = Math.max(1, Math.floor((w + CW_STRIPE_GAP) / CW_STRIPE_PERIOD))
    const total = n * CW_STRIPE_W + (n - 1) * CW_STRIPE_GAP
    const startX = xL + (w - total) / 2
    const out = []
    for (let i = 0; i < n; i++) {
      out.push({ x: startX + i * CW_STRIPE_PERIOD, y, w: CW_STRIPE_W, h })
    }
    return out
  }
  const xL = ROAD_CX - r.inLanes * LANE_W
  const xR = ROAD_CX + r.outLanes * LANE_W
  if (mode === 'two') {
    return [
      { seg: 'in', stripes: segStripes(xL, ROAD_CX) },
      { seg: 'out', stripes: segStripes(ROAD_CX, xR) },
    ]
  }
  return [{ seg: 'single', stripes: segStripes(xL, xR) }]
}

/* ===== 车道转向 / 待行区配置（点击进口道车道弹窗编辑）===== */
const TURN_TYPES = [
  { key: 'uturn', label: '掉头' },
  { key: 'left', label: '左转' },
  { key: 'straight', label: '直行' },
  { key: 'right', label: '右转' },
]
/* key: `${roadKey}#${进口道序号}` -> { turns:[], waitLeft, waitStraight } */
const laneCfg = ref({})

function laneCfgKey(roadKey, i) { return roadKey + '#' + i }
function laneTurnsOf(r, i) {
  const c = laneCfg.value[laneCfgKey(r.key, i)]
  if (c && Array.isArray(c.turns) && c.turns.length) return c.turns
  return [laneArrowType(i, r.inLanes)]
}
function laneWaitOf(r, i) {
  const c = laneCfg.value[laneCfgKey(r.key, i)]
  return { waitLeft: !!(c && c.waitLeft), waitStraight: !!(c && c.waitStraight) }
}
function laneWaitLeft(r, i) {
  const c = laneCfg.value[laneCfgKey(r.key, i)]
  return !!(c && c.waitLeft)
}
function laneWaitStraight(r, i) {
  const c = laneCfg.value[laneCfgKey(r.key, i)]
  return !!(c && c.waitStraight)
}

/* 画布车道箭头：城市交通标准组合画法
   规则1（单方向）：单方向箭头"头顶"统一对齐基准线 yb，同一进口道各车道距停止线等距
   规则2（多方向）：直行头顶保持 yb；转向头沿路段方向回退平移 GAP，互不覆盖 */
function laneTurnArrowPath(xi, types, ybMax) {
  const ya = LANE_Y0 + 44                       /* 箭尾（远离停止线端；整体向路段尾部平移，为流量检测器让位） */
  let yb = LANE_Y0 + 87                         /* 头顶基准线：距停止线固定，与停止线间留出检测器空间 */
  if (ybMax != null) yb = Math.min(yb, ybMax)
  yb = Math.max(yb, ya + 30)

  const has = t => types.indexOf(t) >= 0
  const L = has('left')
  const R = has('right')
  const U = has('uturn')
  const S = has('straight') || (!L && !R && !U)

  const GAP = 14                                /* 多方向时转向头沿路段回退量（平移避让，防覆盖） */
  const LAT = 9                                 /* 侧向偏移上限：车道半宽 11，留 2px 不压实线 */
  const rad = 4                                 /* 掉头回环半径 */
  const needGap = S && (L || R || U)            /* 仅当直行头顶会与转向头顶重叠时才回退 */
  const turnTop = needGap ? yb - GAP : yb       /* 转向头顶线：单方向 / 无直行时与 yb 齐平 */
  const yBr = turnTop - 4                       /* 左右转箭头中心：+4 臂端正好落在 turnTop */
  const ySplit = yBr - 10                       /* 左右转起弯点 */
  /* 掉头回环前缘对齐 turnTop；与左转同处 +x 侧时再后移，避免回环覆盖左转箭头 */
  const yUt = Math.max(turnTop - rad - (U && L ? 18 : 0), ya + 12)

  let shaftEnd = ya                             /* 主干末端覆盖所有支线起点，保证连通 */
  if (S) shaftEnd = Math.max(shaftEnd, yb)
  if (L || R) shaftEnd = Math.max(shaftEnd, ySplit)
  if (U) shaftEnd = Math.max(shaftEnd, yUt)

  const seg = [`M ${xi} ${ya} L ${xi} ${shaftEnd}`]
  if (S) seg.push(`M ${xi - 4} ${yb - 7} L ${xi} ${yb} L ${xi + 4} ${yb - 7}`)
  if (L) {
    seg.push(
      `M ${xi} ${ySplit} Q ${xi} ${yBr} ${xi + LAT} ${yBr}`,
      `M ${xi + LAT - 4} ${yBr - 4} L ${xi + LAT} ${yBr} L ${xi + LAT - 4} ${yBr + 4}`,
    )
  }
  if (R) {
    seg.push(
      `M ${xi} ${ySplit} Q ${xi} ${yBr} ${xi - LAT} ${yBr}`,
      `M ${xi - LAT + 4} ${yBr - 4} L ${xi - LAT} ${yBr} L ${xi - LAT + 4} ${yBr + 4}`,
    )
  }
  if (U) {
    const apex = yUt + rad
    seg.push(
      `M ${xi} ${yUt} Q ${xi} ${apex} ${xi + rad} ${apex} Q ${xi + 2 * rad} ${apex} ${xi + 2 * rad} ${yUt} L ${xi + 2 * rad} ${yUt - 10}`,
      `M ${xi + 2 * rad - 2.5} ${yUt - 6} L ${xi + 2 * rad} ${yUt - 10} L ${xi + 2 * rad + 2.5} ${yUt - 6}`,
    )
  }
  return seg.join(' ')
}

/* 弹窗内 24x24 转向图标 */
function turnIconPath(t) {
  if (t === 'uturn') return 'M15 20 L15 9 Q15 5 12 5 Q9 5 9 9 L9 15 M12 12 L9 15 L6 12'
  if (t === 'left') return 'M12 20 L12 9 Q12 6 9 6 L5 6 M8 3 L5 6 L8 9'
  if (t === 'right') return 'M12 20 L12 9 Q12 6 15 6 L19 6 M16 3 L19 6 L16 9'
  return 'M12 20 L12 5 M8 9 L12 5 L16 9'
}

/* ===== 待行区：从停止线向路口内延伸；仅直行 / 左转 ===== */
const WAIT_LEN = 80               /* 待行区前伸长度（停止线起算，已加倍） */
const WAIT_Y0 = LANE_Y1 - 26      /* 停止线（与 ln-stop 对齐） */
const WAIT_FRONT = WAIT_Y0 + WAIT_LEN
function laneXL(r, i) { return ROAD_CX - r.inLanes * LANE_W + i * LANE_W }

/* 直行待行区：停止线向前延伸的虚线方框 */
function straightWaitPath(r, i) {
  const xl = laneXL(r, i)
  const xr = xl + LANE_W
  return `M ${xl} ${WAIT_Y0} L ${xl} ${WAIT_FRONT} M ${xr} ${WAIT_Y0} L ${xr} ${WAIT_FRONT} M ${xl} ${WAIT_FRONT} L ${xr} ${WAIT_FRONT}`
}

/* 左转待行区两侧虚线：顶部直行，随后向行驶左侧（+x）平缓起弧 */
function leftWaitSides(r, i) {
  const xl = laneXL(r, i)
  const xr = xl + LANE_W
  const yStr = WAIT_Y0 + WAIT_LEN * 0.45   /* 顶部直行段终点 */
  const bend = LANE_W * 0.7                /* 前缘向左（+x）的横向偏移 */
  const c1y = yStr + (WAIT_FRONT - yStr) * 0.5
  const c2y = WAIT_FRONT - (WAIT_FRONT - yStr) * 0.5
  const side = x0 => `M ${x0} ${WAIT_Y0} L ${x0} ${yStr} C ${x0} ${c1y} ${x0 + bend * 0.3} ${c2y} ${x0 + bend} ${WAIT_FRONT}`
  return `${side(xl)} ${side(xr)}`
}

/* 左转待行区前缘停止线（实线） */
function leftWaitCap(r, i) {
  const xl = laneXL(r, i)
  const xr = xl + LANE_W
  const bend = LANE_W * 0.7
  return `M ${xl + bend} ${WAIT_FRONT} L ${xr + bend} ${WAIT_FRONT}`
}

/* ===== 渠化第三步：检测器配置 =====
   车辆检测器：流量（进口道停止线后方）/ 瓶颈（出口道行人过街后方）
   行人检测器：行人过街两侧；检测器号 1-999，路口内唯一 */
const STOP_Y = LANE_Y1 - 26          /* 停止线（与 ln-stop 对齐） */
const CROSS_Y0 = LANE_Y1 - 20        /* 行人过街带上缘（与 ln-cw 对齐） */
const CROSS_Y1 = LANE_Y1 - 4         /* 行人过街带下缘 */
const DET_TYPES = [
  { key: 'flow', label: '流量检测器', color: '#2fd68a', hint: '点击进口道车道（停止线后方）放置流量检测器' },
  { key: 'bottle', label: '瓶颈检测器', color: '#ff7a59', hint: '点击出口道（行人过街后方）放置瓶颈检测器' },
  { key: 'ped', label: '行人检测器', color: '#4dffd2', hint: '点击行人过街左侧 / 右侧放置行人检测器' },
]
const detectors = ref([])
let detUid = 0
/* 检测器设置弹窗：点击检测器图标打开，可修改编号 / 删除该检测器 */
const detModal = ref({ open: false, uid: null, no: '', flow: '300', occ: '300', phase: '0' })
const detModalDet = computed(() => detectors.value.find(d => d.uid === detModal.value.uid) || null)

function detType(key) { return DET_TYPES.find(t => t.key === key) || DET_TYPES[0] }
/* 编号放入图标框内：按位数缩放字号，保证 1-3 位都不溢出 */
function detNoSize(no) { return no > 99 ? 8 : no > 9 ? 10 : 11 }
function nextNo() {
  //共生路口（同一信号机）共用检测器编号空间：默认号取组内（本路口+兄弟路口）最大检测器号+1；
  //无兄弟路口时即本路口最大号+1。max+1 越界(999)时退回首空号，全满返回 0。
  const used = new Set(detectors.value.map(d => d.no))
  for (const n of siblingDetNos.value) used.add(n)
  let max = 0
  for (const n of used) if (n > max) max = n
  if (max + 1 <= 999) return max + 1
  for (let n = 1; n <= 999; n++) if (!used.has(n)) return n
  return 0
}
function roadOf(roadKey) { return laneRoads.value.find(r => r.key === roadKey) || null }

/* 检测器在路段局部坐标中的锚点 */
function detPos(d, r) {
  const xl = ROAD_CX - r.inLanes * LANE_W
  const total = (r.inLanes + r.outLanes) * LANE_W
  if (d.type === 'flow') return { x: xl + (d.lane + 0.5) * LANE_W, y: STOP_Y - 14 }
  if (d.type === 'bottle') return { x: ROAD_CX + (d.lane + 0.5) * LANE_W, y: CROSS_Y0 - 12 }
  /* 行人检测器：一段人行道两端各 1 个；二次过街进口/出口两段各自两端。
   * end 0=一次过街按 side 左右端；two 下 end 1=段内左端、end 2=段内右端（安全岛侧留 10 单位避让） */
  const y = (CROSS_Y0 + CROSS_Y1) / 2
  if (d.end === 1) return { x: d.side === 'L' ? xl + 5 : ROAD_CX + 10, y }
  if (d.end === 2) return { x: d.side === 'L' ? ROAD_CX - 10 : xl + total - 5, y }
  return d.side === 'L' ? { x: xl + 5, y } : { x: xl + total - 5, y }
}
function pedPosText(d) {
  const r = roadOf(d.roadKey)
  const two = r && pedModeOf(r) === 'two'
  if (!two) return `一次过街${d.side === 'L' ? '左端' : '右端'}`
  return `${d.side === 'L' ? '二次过街·进口' : '二次过街·出口'}${d.end === 2 ? '右端' : '左端'}`
}
function detPosLabel(d) {
  const r = roadOf(d.roadKey)
  const rn = r ? (r.name || r.label) : ''
  if (d.type === 'flow') return `${rn} · 进口道 第${d.lane + 1}车道 · 停止线后方`
  if (d.type === 'bottle') return `${rn} · 出口道 第${d.lane + 1}车道 · 过街后方`
  return `${rn} · ${pedPosText(d)}`
}

/* 每个路段的固定检测器槽位：类型由位置决定；空槽显示"+"，已布设显示图标+编号 */
function roadSlots(r) {
  const slots = []
  for (let i = 0; i < r.inLanes; i++) {
    slots.push({ key: 'f' + i, type: 'flow', lane: i })
  }
  for (let i = 0; i < r.outLanes; i++) slots.push({ key: 'b' + i, type: 'bottle', lane: i })
  if (pedModeOf(r) === 'two') {
    /* 二次过街：进口段（L）与出口段（R）各自两端布设，end 1=段内左端、end 2=段内右端 */
    slots.push({ key: 'pL1', type: 'ped', side: 'L', end: 1 })
    slots.push({ key: 'pL2', type: 'ped', side: 'L', end: 2 })
    slots.push({ key: 'pR1', type: 'ped', side: 'R', end: 1 })
    slots.push({ key: 'pR2', type: 'ped', side: 'R', end: 2 })
  } else {
    /* 一次过街：一段人行道两端各 1 个 */
    slots.push({ key: 'pL', type: 'ped', side: 'L', end: 0 })
    slots.push({ key: 'pR', type: 'ped', side: 'R', end: 0 })
  }
  return slots.map(s => ({ ...s, ...detPos({ type: s.type, lane: s.lane, side: s.side, end: s.end }, r) }))
}
function detAtSlot(r, s) {
  return detectors.value.find(d =>
    d.roadKey === r.key && d.type === s.type && d.lane === s.lane && d.side === s.side && (d.end ?? 0) === (s.end ?? 0),
  ) || null
}
/* 点击"+"：自动分配最小编号并显示到画布 */
function addAtSlot(r, s) {
  if (detAtSlot(r, s)) return
  addDet({ type: s.type, roadKey: r.key, lane: s.lane, side: s.side, end: s.end })
}
function addDet(spec) {
  const no = nextNo()
  if (!no) { toast('检测器数量已达上限 999', 'error'); return }
  const uid = ++detUid
  detectors.value.push({ uid, no, flow_period: 300, occupancy_period: 300, phase_no: 0, ...spec })
  toast(`已放置${detType(spec.type).label}，编号 ${no}`, 'success')
}
function detCategory(type) { return type === 'ped' ? '行人检测器' : '车辆检测器' }
function detPosShort(d) {
  if (d.type === 'flow') return '进口道停止线后方'
  if (d.type === 'bottle') return '出口道行人过街后方'
  return pedPosText(d)
}

/* 点击检测器图标：打开设置弹窗 */
function openDetModal(uid) {
  const d = detectors.value.find(x => x.uid === uid)
  if (!d) return
  detModal.value = {
    open: true, uid, no: String(d.no),
    flow: String(d.flow_period ?? 300), occ: String(d.occupancy_period ?? 300),
    phase: String(d.phase_no ?? 0),
  }
}
function onDetModalInput(e) {
  detModal.value.no = String(e.target.value).replace(/\D/g, '').slice(0, 3)
}
function onDetModalPeriodInput(e, key) {
  detModal.value[key] = String(e.target.value).replace(/\D/g, '').slice(0, 5)
}
function onDetModalPhaseInput(e) {
  detModal.value.phase = String(e.target.value).replace(/\D/g, '').slice(0, 3)
}
function confirmDetModal() {
  const m = detModal.value
  const d = detectors.value.find(x => x.uid === m.uid)
  if (!d) { m.open = false; return }
  const n = parseInt(m.no, 10)
  if (!n || n < 1 || n > 999) { toast('检测器号须为 1-999 的整数', 'error'); return }
  if (detectors.value.some(x => x.uid !== d.uid && x.no === n) || siblingDetNos.value.has(n)) {
    toast(`检测器号 ${n} 已被占用（共生路口组内唯一）`, 'error')
    return
  }
  /* 协议 7.15：flow_period / occupancy_period 整数秒 0~65535 */
  const flow = parseInt(m.flow, 10) || 0
  const occ = parseInt(m.occ, 10) || 0
  if (flow < 0 || flow > 65535) { toast('流量采集周期须为 0-65535 的整数秒', 'error'); return }
  if (occ < 0 || occ > 65535) { toast('占有率采集周期须为 0-65535 的整数秒', 'error'); return }
  /* 协议 V1.25：phase_no 关联相位号 0~999，0=未关联 */
  const phase = parseInt(m.phase, 10) || 0
  if (phase < 0 || phase > 999) { toast('关联相位号须为 0-999 的整数（0=未关联）', 'error'); return }
  d.no = n
  d.flow_period = flow
  d.occupancy_period = occ
  d.phase_no = phase
  m.open = false
  toast(`检测器号已更新为 ${n}`, 'success')
}
function deleteDetModal() {
  const m = detModal.value
  detectors.value = detectors.value.filter(x => x.uid !== m.uid)
  m.open = false
  toast('检测器已删除', 'success')
}
function cancelDetModal() { detModal.value.open = false }

/* 车道数变化 / 路段取消时，清理越界检测器与机动车灯 */
watch(() => laneRoads.value.map(r => `${r.key}:${r.inLanes}:${r.outLanes}`).join('|'), () => {
  detectors.value = detectors.value.filter(d => {
    const r = roadOf(d.roadKey)
    if (!r) return false
    if (d.type === 'flow') return d.lane < r.inLanes
    if (d.type === 'bottle') return d.lane < r.outLanes
    return true
  })
  lights.value = lights.value.filter(d => {
    const r = roadOf(d.roadKey)
    if (!r) return false
    if (d.kind === 'motor') return d.lane < r.inLanes
    return true
  })
})

/* ===== 渠化第四步：灯组配置 =====
   机动车信号灯：布在进口道人行道（过街带）前方，每个进口道车道 1 个槽位，可自由增删改；
   点击"+"弹窗选择灯类型（圆盘 / 左转 / 直行 / 右转）；灯头随路段旋转，转向以进口道视角为准；
   灯框内仅保留绿色灯位图标 + 灯组编号（编号占原红色灯位）。
   行人信号灯：一次过街 = 过街两端 2 灯头同编号；二次过街 = 进口半幅 2 灯头一组、
   出口半幅 2 灯头一组，组内两灯头同编号。沿用检测器槽位交互（"+"添加 / 弹窗改删）。 */
const LIGHT_Y = CROSS_Y1 + 10        /* 机动车灯头中心：过街带靠路口中间侧 */
const CROSS_MID = (CROSS_Y0 + CROSS_Y1) / 2
const PED_EDGE = 2                   /* 行人灯头距路缘内缩量（路口角落） */
const PED_MID = 11                   /* 二次过街中央两灯头距中线偏移（保证两框不重叠） */
const MAX_MOTOR_PER_DIR = 6          /* 每进口方向最多 6 个机动车信号灯 */
const MOTOR_TYPES = [
  { key: 'disc', label: '圆盘灯', color: '#ff4d4f' },
  { key: 'left', label: '左转灯', color: '#f5b800' },
  { key: 'straight', label: '直行灯', color: '#2fd68a' },
  { key: 'right', label: '右转灯', color: '#00c2ff' },
]
const PED_COLOR = '#4dffd2'
/* V1.38 灯组转向（turn，1~15，协议 7.15.5/通信机 3.2.2 一致）：add 必填 */
const LG_TURN_OPTIONS = [
  { code: 1, label: '直行' }, { code: 2, label: '左转' }, { code: 3, label: '右转' }, { code: 4, label: '掉头' },
  { code: 5, label: '直行左转' }, { code: 6, label: '直行右转' }, { code: 7, label: '直行掉头' }, { code: 8, label: '左转右转' },
  { code: 9, label: '左转掉头' }, { code: 10, label: '右转掉头' }, { code: 11, label: '直行左转右转' },
  { code: 12, label: '直行左转掉头' }, { code: 13, label: '直行右转掉头' }, { code: 14, label: '左转右转掉头' },
  { code: 15, label: '直行左转右转掉头' },
]
/* 转向组合（按 直行/左转/右转/掉头 顺序）→ 灯组转向编码 */
const TURN_COMBO_CODE = {
  straight: 1, left: 2, right: 3, uturn: 4,
  'straight+left': 5, 'straight+right': 6, 'straight+uturn': 7, 'left+right': 8,
  'left+uturn': 9, 'right+uturn': 10, 'straight+left+right': 11, 'straight+left+uturn': 12,
  'straight+right+uturn': 13, 'left+right+uturn': 14, 'straight+left+right+uturn': 15,
}
/* 灯组转向默认值：箭头灯按灯类型定值（直行灯→1 / 左转灯→2 / 右转灯→3）；
 * 圆盘灯按所选控制车道的转向并集推导；行人灯组转向无意义、落库 1 */
function deriveLightgroupTurn(roadKey, typeKey, laneNos) {
  if (typeKey === 'straight') return 1
  if (typeKey === 'left') return 2
  if (typeKey === 'right') return 3
  const set = new Set()
  for (const ln of lanesOfRoad(roadKey)) {
    if (laneNos.includes(ln.lane_no)) for (const t of ln.turns) set.add(t)
  }
  if (!set.size) return 1
  const key = ['straight', 'left', 'right', 'uturn'].filter(t => set.has(t)).join('+')
  return TURN_COMBO_CODE[key] ?? 1
}
const pedMode = ref({})              /* 按路段方向独立设置：{ roadKey: 'single' | 'two' }，默认 'single' */
function pedModeOf(r) { return pedMode.value[r.key] || 'single' }
const lights = ref([])
let lightUid = 0
const lightModal = ref({ open: false, uid: null, no: '', type: 'disc', turn: 1, pending: null, laneNos: [] })
const lightModalLight = computed(() => {
  const m = lightModal.value
  if (m.uid != null) return lights.value.find(d => d.uid === m.uid) || null
  if (!m.pending) return null
  return {
    uid: null, kind: m.pending.kind, roadKey: m.pending.roadKey,
    lane: m.pending.lane, group: m.pending.group, type: m.type, no: 0,
    laneNos: m.laneNos || [],
  }
})

/* 协议 7.15.5 控制车道：列出某方向（roadKey）所有车道（进口 + 出口），供弹窗多选。
   lane_no 与 buildLanePayloads 同算法（北方向起、中心线起、先进口后出口），保证前后端编号一致。 */
function lanesOfRoad(roadKey) {
  const out = []
  let cursor = 1
  for (const r of laneRoads.value) {
    const inList = []
    for (let i = 0; i < r.inLanes; i++) {
      inList.push({ lane_no: cursor + i, turns: laneTurnsOf(r, i), attr: 0, idx: i })
    }
    const outList = []
    for (let i = 0; i < r.outLanes; i++) {
      outList.push({ lane_no: cursor + r.inLanes + i, turns: ['straight'], attr: 1, idx: i })
    }
    if (r.key === roadKey) {
      return [...inList, ...outList]
    }
    cursor += r.inLanes + r.outLanes
  }
  return out
}

/* 协议 7.15.5 推导建议控制车道：按 approach + 信号灯类型筛选进口道 lane_no 集合。
   圆盘灯(type=10) 涵盖该方向全部进口道；箭头灯按转向匹配（含混行）；行人灯不涉及车道。 */
function suggestLaneNosForType(roadKey, typeKey) {
  const lanes = lanesOfRoad(roadKey)
  if (typeKey === 'disc') {
    return lanes.filter(l => l.attr === 0).map(l => l.lane_no)
  }
  const turnMatch = {
    straight: new Set(['straight']),
    left: new Set(['left']),
    right: new Set(['right']),
  }
  const target = turnMatch[typeKey]
  if (!target) return []
  return lanes.filter(l => l.attr === 0 && l.turns.some(t => target.has(t))).map(l => l.lane_no)
}

function toggleLaneNo(no) {
  const arr = lightModal.value.laneNos
  const idx = arr.indexOf(no)
  if (idx >= 0) arr.splice(idx, 1)
  else { arr.push(no); arr.sort((a, b) => a - b) }
}

function roadLabel(roadKey) {
  const r = laneRoads.value.find(x => x.key === roadKey) || roads.value.find(x => x.key === roadKey)
  if (!r) return '--'
  return r.name || (r.label ? r.label + '侧道路' : roadKey)
}

function motorType(key) { return MOTOR_TYPES.find(t => t.key === key) || MOTOR_TYPES[0] }
function lightColor(d) { return d.kind === 'ped' ? PED_COLOR : motorType(d.type).color }
function nextLightNo() {
  //共生路口（同一信号机）共用灯组编号空间：默认号取组内（本路口+兄弟路口）最大灯组号+1；
  //无兄弟路口时即本路口最大号+1。max+1 越界(99)时退回首空号，全满返回 0。
  const used = new Set(lights.value.map(d => d.no))
  for (const n of siblingLightNos.value) used.add(n)
  let max = 0
  for (const n of used) if (n > max) max = n
  if (max + 1 <= 99) return max + 1
  for (let n = 1; n <= 99; n++) if (!used.has(n)) return n
  return 0
}
/* 信号灯头外形：框内两位（上=灯组编号 / 下=绿色灯位图标），统一高 22 */
function lightHouseH() { return 22 }
/* 绿色箭头灯位（进口道视角）：局部坐标中进口车流朝 +y，驾驶员左侧为 +x */
function lightArrowPath(x, y, type) {
  if (type === 'left') return `M ${x - 3} ${y} L ${x + 3} ${y} M ${x + 1} ${y - 2} L ${x + 3} ${y} L ${x + 1} ${y + 2}`
  if (type === 'right') return `M ${x + 3} ${y} L ${x - 3} ${y} M ${x - 1} ${y - 2} L ${x - 3} ${y} L ${x - 1} ${y + 2}`
  return `M ${x} ${y - 3} L ${x} ${y + 3} M ${x - 2} ${y + 1} L ${x} ${y + 3} L ${x + 2} ${y + 1}`
}
/* 行人绿色行走人形躯干，头部圆点单独绘制 */
function pedWalkPath(x, y) {
  return `M ${x} ${y - 1.6} L ${x + 0.4} ${y + 1} M ${x} ${y - 1} L ${x - 1.8} ${y + 0.2} M ${x} ${y - 1} L ${x + 1.8} ${y + 0.6} M ${x + 0.4} ${y + 1} L ${x - 1.8} ${y + 3.4} M ${x + 0.4} ${y + 1} L ${x + 2.2} ${y + 3.2}`
}
/* 每个路段的灯组槽位：机动车每进口道 1 槽（单灯头，人行道前）；行人按过街方式分组（每组 2 灯头同编号） */
function lightSlots(r) {
  const xl = ROAD_CX - r.inLanes * LANE_W
  const xr = ROAD_CX + r.outLanes * LANE_W
  const slots = []
  for (let i = 0; i < r.inLanes; i++) {
    slots.push({ key: 'm' + i, kind: 'motor', lane: i, group: null, heads: [{ x: xl + (i + 0.5) * LANE_W, y: LIGHT_Y }] })
  }
  if (pedModeOf(r) === 'single') {
    slots.push({ key: 'pg', kind: 'ped', lane: null, group: 'single', heads: [{ x: xl + PED_EDGE, y: CROSS_MID }, { x: xr - PED_EDGE, y: CROSS_MID }] })
  } else {
    slots.push({ key: 'pgIn', kind: 'ped', lane: null, group: 'in', heads: [{ x: xl + PED_EDGE, y: CROSS_MID }, { x: ROAD_CX - PED_MID, y: CROSS_MID }] })
    slots.push({ key: 'pgOut', kind: 'ped', lane: null, group: 'out', heads: [{ x: ROAD_CX + PED_MID, y: CROSS_MID }, { x: xr - PED_EDGE, y: CROSS_MID }] })
  }
  return slots
}
function lightAtSlot(r, s) {
  return lights.value.find(d =>
    d.roadKey === r.key && d.kind === s.kind && d.lane === s.lane && d.group === s.group,
  ) || null
}
/* 点击"+"：弹窗新建（选灯类型 + 编号），确定后才落位回显 */
function addLightAtSlot(r, s) {
  if (lightAtSlot(r, s)) return
  if (s.kind === 'motor') {
    const motorCount = lights.value.filter(d => d.kind === 'motor' && d.roadKey === r.key).length
    if (motorCount >= MAX_MOTOR_PER_DIR) {
      toast(`每个方向最多 ${MAX_MOTOR_PER_DIR} 个机动车信号灯`, 'error')
      return
    }
  }
  const no = nextLightNo()
  if (!no) { toast('灯组数量已达上限 99', 'error'); return }
  const suggestedLanes = s.kind === 'motor' ? suggestLaneNosForType(r.key, 'disc') : []
  lightModal.value = {
    open: true, uid: null, no: String(no), type: 'disc',
    turn: s.kind === 'motor' ? deriveLightgroupTurn(r.key, 'disc', suggestedLanes) : 1,
    pending: { kind: s.kind, roadKey: r.key, lane: s.lane ?? null, group: s.group ?? null },
    laneNos: suggestedLanes,
  }
}
/* 灯头朝向：机动车灯随路段旋转（转向以进口道视角为准）；行人灯 / 空槽保持屏幕正立 */
function headTransform(r, s, h) {
  const d = lightAtSlot(r, s)
  if (d && d.kind === 'motor') return undefined
  return `rotate(${-r.deg} ${h.x} ${h.y})`
}
/* 框内编号反向旋转，保证任意路段朝向下数字正立 */
function numTransform(r, d, x, y) {
  return d && d.kind === 'motor' ? `rotate(${-r.deg} ${x} ${y})` : undefined
}
function lightKindLabel(d) { return d.kind === 'motor' ? '机动车信号灯' : '行人信号灯' }
function lightTypeLabel(d) { return d.kind === 'motor' ? motorType(d.type).label : '行人灯头' }
function lightPosLabel(d) {
  const r = roadOf(d.roadKey)
  const rn = r ? (r.name || r.label) : ''
  if (d.kind === 'motor') return `${rn} · 进口道 第${d.lane + 1}车道 · 人行道前`
  if (d.group === 'single') return `${rn} · 行人过街两端`
  return d.group === 'in' ? `${rn} · 进口道半幅过街两端` : `${rn} · 出口道半幅过街两端`
}
function lightSlotHint(s) {
  if (s.kind === 'motor') return `添加机动车信号灯 · 进口道 第${s.lane + 1}车道 · 人行道前 · 每方向最多${MAX_MOTOR_PER_DIR}个`
  if (s.group === 'single') return '添加行人一次过街信号灯 · 两端灯头同编号 · 自动编号'
  return s.group === 'in' ? '添加行人二次过街·进口半幅灯组 · 自动编号' : '添加行人二次过街·出口半幅灯组 · 自动编号'
}
function openLightModal(uid) {
  const d = lights.value.find(x => x.uid === uid)
  if (!d) return
  let laneNos = Array.isArray(d.laneNos) ? [...d.laneNos] : []
  /* 新增场景：车道未选时按当前类型自动推导建议（行人灯不涉及车道） */
  if (d.kind === 'motor' && !laneNos.length) {
    const suggested = suggestLaneNosForType(d.roadKey, d.type || 'disc')
    laneNos.push(...suggested)
  }
  /* 把所在槽对应的 lane_no 放首位，与 buildLightgroupPayloads 的落库顺序一致 */
  if (d.kind === 'motor' && d.lane != null) {
    const r = laneRoads.value.find(x => x.key === d.roadKey)
    const approach = r ? roadKeyToApproach(r.key) : null
    const inLaneNos = (approach != null ? channelData.lane.list : [])
      .filter(l => l.approach === approach && l.attr === 0)
      .sort((a, b) => a.lane_no - b.lane_no)
      .map(l => l.lane_no)
    const slotLane = inLaneNos[d.lane]
    if (slotLane != null) {
      const rest = laneNos.filter(n => n !== slotLane)
      laneNos = [slotLane, ...rest]
    }
  }
  lightModal.value = {
    open: true, uid, no: String(d.no), type: d.type || 'disc',
    turn: d.kind === 'motor' ? (Number(d.turn) || deriveLightgroupTurn(d.roadKey, d.type || 'disc', laneNos)) : 1,
    pending: null,
    laneNos,
  }
}
function setLightModalType(key) {
  lightModal.value.type = key
  /* 切换信号灯类型时：按新类型重新推导建议车道，同时把所在槽的 lane 放首位（保持位置稳定） */
  const light = lightModalLight.value
  if (light && light.kind === 'motor') {
    const suggested = suggestLaneNosForType(light.roadKey, key)
    const r = laneRoads.value.find(x => x.key === light.roadKey)
    const approach = r ? roadKeyToApproach(r.key) : null
    const inLaneNos = (approach != null ? channelData.lane.list : [])
      .filter(l => l.approach === approach && l.attr === 0)
      .sort((a, b) => a.lane_no - b.lane_no)
      .map(l => l.lane_no)
    const slotLane = light.lane != null ? inLaneNos[light.lane] : null
    if (slotLane != null) {
      const rest = suggested.filter(n => n !== slotLane)
      lightModal.value.laneNos = [slotLane, ...rest]
    } else {
      lightModal.value.laneNos = suggested
    }
    /* 灯组转向随灯类型重推导（直行灯→1 / 左转灯→2 / 右转灯→3 / 圆盘灯按车道转向并集） */
    lightModal.value.turn = deriveLightgroupTurn(light.roadKey, key, lightModal.value.laneNos)
  }
}
function onLightModalInput(e) { lightModal.value.no = String(e.target.value).replace(/\D/g, '').slice(0, 2) }
function confirmLightModal() {
  const m = lightModal.value
  const n = parseInt(m.no, 10)
  if (!n || n < 1 || n > 99) { toast('灯组编号须为 1-99 的整数', 'error'); return }
  const existing = m.uid != null ? lights.value.find(x => x.uid === m.uid) : null
  if (lights.value.some(x => x !== existing && x.no === n) || siblingLightNos.value.has(n)) {
    toast(`灯组编号 ${n} 已被占用（共生路口组内唯一）`, 'error')
    return
  }
  /* 协议 7.15.5：机动车灯须至少选择 1 条控制车道；灯组转向 1~15 必填（V1.38） */
  const isMotor = (existing && existing.kind === 'motor') || (m.pending && m.pending.kind === 'motor')
  if (isMotor && (!m.laneNos || !m.laneNos.length)) {
    toast('请至少选择 1 条控制车道', 'error')
    return
  }
  const turnNo = Number(m.turn) || 1
  if (isMotor && (turnNo < 1 || turnNo > 15)) {
    toast('灯组转向须为 1-15 的编码', 'error')
    return
  }
  if (existing) {
    existing.no = n
    if (existing.kind === 'motor') {
      existing.type = m.type
      existing.turn = turnNo
      existing.laneNos = [...m.laneNos]
      /* displayLane 仍在选中集合则保留；否则取 laneNos[0] */
      if (!existing.laneNos.includes(existing.displayLane)) {
        existing.displayLane = existing.laneNos[0] ?? null
      }
    }
    toast(`灯组编号已更新为 ${n}`, 'success')
  } else if (m.pending) {
    /* 新增：displayLane = 所在槽对应的 lane_no */
    const r = laneRoads.value.find(x => x.key === m.pending.roadKey)
    const approach = r ? roadKeyToApproach(r.key) : null
    const inLaneNos = (approach != null ? channelData.lane.list : [])
      .filter(l => l.approach === approach && l.attr === 0)
      .sort((a, b) => a.lane_no - b.lane_no)
      .map(l => l.lane_no)
    const slotLaneNo = m.pending.lane != null ? inLaneNos[m.pending.lane] : null
    lights.value.push({
      uid: ++lightUid, no: n, kind: m.pending.kind, roadKey: m.pending.roadKey,
      lane: m.pending.lane, group: m.pending.group,
      type: m.pending.kind === 'motor' ? m.type : null,
      turn: m.pending.kind === 'motor' ? turnNo : 1,
      laneNos: m.pending.kind === 'motor' ? [...m.laneNos] : [],
      displayLane: m.pending.kind === 'motor' ? (slotLaneNo ?? (m.laneNos[0] ?? null)) : null,
    })
    toast(`已放置${m.pending.kind === 'motor' ? '机动车信号灯' : '行人信号灯'}，灯组编号 ${n}`, 'success')
  }
  m.open = false
}
function deleteLightModal() {
  const m = lightModal.value
  if (m.uid == null) { m.open = false; return }
  lights.value = lights.value.filter(x => x.uid !== m.uid)
  m.open = false
  toast('信号灯已删除', 'success')
}
function cancelLightModal() { lightModal.value.open = false }
/* 切换过街方式（按路段方向独立）：一次 <-> 二次 时仅映射该路段的行人灯组 */
function setPedMode(roadKey, mode) {
  const cur = pedMode.value[roadKey] || 'single'
  if (mode === cur) return
  if (mode === 'two') {
    lights.value.forEach(d => { if (d.kind === 'ped' && d.roadKey === roadKey && d.group === 'single') d.group = 'in' })
    /* 行人检测器：一次→二次保持外缘端（L→进口段左端、R→出口段右端） */
    detectors.value.forEach(d => {
      if (d.type === 'ped' && d.roadKey === roadKey) d.end = d.side === 'R' ? 2 : 1
    })
  } else {
    lights.value.forEach(d => { if (d.kind === 'ped' && d.roadKey === roadKey && d.group === 'in') d.group = 'single' })
    lights.value = lights.value.filter(d => !(d.kind === 'ped' && d.roadKey === roadKey && d.group === 'out'))
    /* 行人检测器：二次→一次每侧仅保留编号最小 1 个（置于原左右端），其余删除 */
    for (const side of ['L', 'R']) {
      const group = detectors.value
        .filter(d => d.type === 'ped' && d.roadKey === roadKey && d.side === side)
        .sort((a, b) => a.no - b.no)
      group.forEach((d, i) => {
        if (i === 0) d.end = 0
        else detectors.value = detectors.value.filter(x => x.uid !== d.uid)
      })
    }
  }
  pedMode.value = { ...pedMode.value, [roadKey]: mode }
  const rn = roadOf(roadKey)
  const label = rn ? (rn.name || rn.label) : roadKey
  toast(`${label} ${mode === 'two' ? '已切换为行人二次过街（4 灯头 / 2 组）' : '已切换为行人一次过街（2 灯头 / 1 组）'}`, 'success')
}

const laneModal = ref({ open: false, roadKey: '', roadName: '', index: 0, turns: [], waitZone: false })
const laneModalSingleTurn = computed(() => laneModal.value.turns.length === 1)
const laneModalWaitType = computed(() => {
  const ts = laneModal.value.turns
  if (ts.length !== 1) return null
  if (ts[0] === 'left') return 'left'
  if (ts[0] === 'straight') return 'straight'
  return null
})
const laneModalCanWait = computed(() => laneModalWaitType.value !== null)
const laneModalWaitLabel = computed(() => {
  const t = laneModalWaitType.value
  if (t === 'left') return '左转待行区'
  if (t === 'straight') return '直行待行区'
  return '待行区'
})
const laneModalComboLabel = computed(() =>
  laneModal.value.turns
    .map(t => (TURN_TYPES.find(x => x.key === t) || {}).label || t)
    .join(' + ') || '未选择',
)

function openLaneModal(r, i) {
  const w = laneWaitOf(r, i)
  laneModal.value = {
    open: true,
    roadKey: r.key,
    roadName: r.name || r.label,
    index: i,
    turns: [...laneTurnsOf(r, i)],
    waitZone: !!(w.waitLeft || w.waitStraight),
  }
}
function toggleLaneTurn(key) {
  const m = laneModal.value
  const idx = m.turns.indexOf(key)
  if (idx >= 0) m.turns.splice(idx, 1)
  else m.turns.push(key)
  const ts = m.turns
  const onlyLeft = ts.length === 1 && ts[0] === 'left'
  const onlyStraight = ts.length === 1 && ts[0] === 'straight'
  if (!(onlyLeft || onlyStraight)) m.waitZone = false
}
function confirmLaneModal() {
  const m = laneModal.value
  if (!m.turns.length) return alert('请至少选择一种转向类型')
  const wt = laneModalWaitType.value
  laneCfg.value[laneCfgKey(m.roadKey, m.index)] = {
    turns: [...m.turns],
    waitLeft: !!(m.waitZone && wt === 'left'),
    waitStraight: !!(m.waitZone && wt === 'straight'),
  }
  m.open = false
}
function cancelLaneModal() { laneModal.value.open = false }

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
const LANE_CORNER_MARGIN = 36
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
const laneLayout = computed(() => solveLaneLayout(laneRoads.value))
function laneCurbs() {
  return laneLayout.value.segs.map(s => s.path)
}
function laneOffset(r) {
  return laneLayout.value.offsets[r.key] ?? 0
}
function computeLaneBounds(roads, layout) {
  const pts = []
  for (const r of roads) {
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
  for (const seg of layout.segs) pts.push(...seg.pts)
  if (!pts.length) return { x: 70, y: 10, w: 580, h: 580 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of pts) {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  const pad = 14
  return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 }
}
const laneVB = computed(() => computeLaneBounds(laneRoads.value, laneLayout.value))
const laneVBDefault = computed(() => {
  const dr = laneRoads.value.map(r => ({ ...r, inLanes: 3, outLanes: 2 }))
  return computeLaneBounds(dr, solveLaneLayout(dr))
})
const laneVBStr = computed(() => {
  const v = laneVB.value
  return `${v.x.toFixed(0)} ${v.y.toFixed(0)} ${v.w.toFixed(0)} ${v.h.toFixed(0)}`
})
const laneCanvasEl = ref(null)
const laneBox = reactive({ w: 0, h: 0 })
let laneRO = null
const laneBaseScale = computed(() => {
  const vd = laneVBDefault.value
  if (!laneBox.w || !laneBox.h) return 1.35
  const availW = Math.max(80, laneBox.w - 4)
  const availH = Math.max(80, laneBox.h - 4)
  return Math.min(availW / vd.w, availH / vd.h)
})
const laneSvgSize = computed(() => {
  const v = laneVB.value
  const s = laneBaseScale.value
  return { width: `${Math.round(v.w * s)}px`, height: `${Math.round(v.h * s)}px` }
})
onMounted(() => {
  if (typeof ResizeObserver === 'undefined') return
  laneRO = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect
    if (rect && rect.width > 0 && rect.height > 0) {
      laneBox.w = rect.width
      laneBox.h = rect.height
    }
  })
  if (laneCanvasEl.value) laneRO.observe(laneCanvasEl.value)
})
watch(laneCanvasEl, (el) => {
  if (el && laneRO) laneRO.observe(el)
})
watch(channelStep, (v) => {
  if (v >= 1) syncLaneRoads()
  if (v !== 2) { detModal.value.open = false }
  if (v !== 3) { lightModal.value.open = false }
})

/* ===== 校验 ===== */
function validQuad(v) {
  if (!v) return true
  const segs = String(v).split('.')
  return segs.length === 4 && segs.every(s => /^\d{1,3}$/.test(s) && Number(s) <= 255)
}
/* 协议日期 YYYY-MM-DD-hh:mm:ss → datetime-local 控件值（YYYY-MM-DDThh:mm:ss）；
   空值/非协议格式返回空串（清空不提交） */
function toDatetimeLocal(v) {
  const s = String(v ?? '').trim()
  const m = s.match(/^(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}:\d{2})$/)
  return m ? `${m[1]}T${m[2]}` : ''
}
function validLng(v) {
  if (v === '' || v == null) return true
  const n = Number(v)
  return !isNaN(n) && n >= -180 && n <= 180
}
function validLat(v) {
  if (v === '' || v == null) return true
  const n = Number(v)
  return !isNaN(n) && n >= -90 && n <= 90
}
function validateSignal() {
  if (!validQuad(form.subnet_mask)) { alert('子网掩码格式不正确，应为四段 0-255 的点分十进制，如 255.255.255.0'); return false }
  if (!validQuad(form.gateway)) { alert('网关格式不正确，应为四段 0-255 的点分十进制，如 192.168.10.1'); return false }
  if (!validLng(form.longitude)) { alert('安装位置经度范围为 -180 ~ 180'); return false }
  if (!validLat(form.latitude)) { alert('安装位置纬度范围为 -90 ~ 90'); return false }
  if ((form.longitude && !form.latitude) || (!form.longitude && form.latitude)) { alert('安装位置经度与纬度需同时填写'); return false }
  /* —— V1.30 新增字段校验（给出才校验，留空不传）—— */
  if (!validQuad(form.cip)) { alert('中心IP格式不正确，应为四段 0-255 的点分十进制'); return false }
  const cport = String(form.cport ?? '').trim()
  if (cport && (!/^\d+$/.test(cport) || Number(cport) < 1 || Number(cport) > 65535)) {
    alert('中心端口须为 1~65535 的整数'); return false
  }
  for (const [key, label] of [['yft', '开机黄闪时间'], ['art', '开机全红时间']]) {
    const v = String(form[key] ?? '').trim()
    if (v && (!/^\d+$/.test(v) || Number(v) > 255)) {
      alert(`${label}须为 0~255 的整数（秒）`); return false
    }
  }
  /* 日期为 datetime-local 控件值（YYYY-MM-DDThh:mm[:ss]），格式由控件保证，无需手输校验 */
  return true
}
function validElevation(v) {
  if (v === '' || v == null) return true
  const n = Number(v)
  return !isNaN(n) && n >= -500 && n <= 9000
}
function validateBasic() {
  if (!validLng(basicForm.longitude)) { alert('路口经度范围为 -180 ~ 180'); return false }
  if (!validLat(basicForm.latitude)) { alert('路口纬度范围为 -90 ~ 90'); return false }
  if ((basicForm.longitude && !basicForm.latitude) || (!basicForm.longitude && basicForm.latitude)) { alert('路口经度与纬度需同时填写'); return false }
  if (!validElevation(basicForm.elevation)) { alert('路口位置海拔高度应为 -500 ~ 9000 米之间的数值'); return false }
  return true
}

/* ===== 后端接口：7.13 信号机参数 / 7.14 路口基本信息 / 7.13.5 共用关系 ===== */
const SIGNAL_TABLE = 'biz_signal_machine'
const BASIC_TABLE = 'biz_intersection_basic'
const SHARE_TABLE = 'biz_signal_intersection'

function currentIntersectionId() {
  const it = props.intersection
  return it && it.intersection_id != null ? it.intersection_id : null
}

/* 前端字段 → 后端列名。空的 netmask/gateway 直接省略（避免后端对空串做 IPv4 校验）；
   经纬度必须成对给出，二者皆有才发送；elevation 非空才发送。
   V1.30：supplier/版本号为协议只读字段不提交；comm_interface 仅在为数字编码 1/2/3 时提交
   （存量文字值不再接受写入，留空不传=保持原值）；新字段给出才提交（update 未传保持原值）。 */
function buildSignalPayload() {
  const d = {
    model: form.spec_model || '',
    ident_code: form.identify_code || '',
    door_detect: String(form.has_cabinet_detect) === '1' ? '1' : '0',
  }
  if (COMM_IFACE_CODES.some(c => c.value === String(form.comm_interface))) {
    d.comm_interface = String(form.comm_interface)
  }
  if (form.subnet_mask) d.netmask = form.subnet_mask
  if (form.gateway) d.gateway = form.gateway
  const lng = String(form.longitude || '').trim()
  const lat = String(form.latitude || '').trim()
  if (lng && lat) { d.longitude = lng; d.latitude = lat }
  if (String(form.cip || '').trim()) d.cip = String(form.cip).trim()
  const cport = String(form.cport ?? '').trim()
  if (cport) d.cport = Number(cport)
  for (const key of ['yft', 'art']) {
    const v = String(form[key] ?? '').trim()
    if (v) d[key] = Number(v)
  }
  /* 日期控件（datetime-local）↔ 协议格式（YYYY-MM-DD-hh:mm:ss）互转 */
  for (const key of ['fac_date', 'cfg_date']) {
    const v = String(form[key] ?? '').trim()
    if (v) {
      /* 控件值 YYYY-MM-DDThh:mm[:ss] → 协议 - 分隔；秒位缺失补 :00 */
      d[key] = v.replace('T', '-').replace(/^(\d{4}-\d{2}-\d{2}-\d{2}:\d{2})$/, '$1:00')
    }
  }
  return d
}

function buildBasicPayload() {
  const d = {
    intersection_shape: basicForm.shape || '',
    intersection_level: basicForm.level || '',
    is_key: String(basicForm.is_key) === '1' ? '1' : '0',
  }
  const lng = String(basicForm.longitude || '').trim()
  const lat = String(basicForm.latitude || '').trim()
  if (lng && lat) { d.longitude = lng; d.latitude = lat }
  const ele = String(basicForm.elevation || '').trim()
  if (ele) d.elevation = ele
  return d
}

function applySignalRow(row) {
  form.supplier = row.supplier ?? ''
  form.spec_model = row.model ?? ''
  form.identify_code = row.ident_code ?? ''
  /* V1.30：comm_interface 存数字编码 1/2/3；存量文字值原样展示（禁用项）、不参与提交 */
  const ci = row.comm_interface
  form.comm_interface = ci == null ? '' : String(ci)
  form.has_cabinet_detect = String(row.door_detect ?? '0') === '1' ? '1' : '0'
  form.subnet_mask = row.netmask ?? ''
  form.gateway = row.gateway ?? ''
  form.longitude = row.longitude ?? ''
  form.latitude = row.latitude ?? ''
  /* V1.30 新增列（list 返回 22 列；cport/yft/art 为数字列，其余字符串）；
     日期列为协议格式 YYYY-MM-DD-hh:mm:ss，转为 datetime-local 控件值（T 分隔） */
  form.hw_ver = row.hw_ver ?? ''
  form.sw_ver = row.sw_ver ?? ''
  form.db_ver = row.db_ver ?? ''
  form.fac_date = toDatetimeLocal(row.fac_date)
  form.cfg_date = toDatetimeLocal(row.cfg_date)
  form.cip = row.cip ?? ''
  form.cport = row.cport == null ? '' : String(row.cport)
  form.yft = row.yft == null ? '' : String(row.yft)
  form.art = row.art == null ? '' : String(row.art)
  signalId.value = row.signal_id ?? signalId.value
}

function applyBasicRow(row) {
  basicForm.shape = row.intersection_shape ?? ''
  basicForm.level = row.intersection_level ?? ''
  basicForm.is_key = String(row.is_key ?? '0') === '1' ? '1' : '0'
  basicForm.longitude = row.longitude ?? ''
  basicForm.latitude = row.latitude ?? ''
  basicForm.elevation = row.elevation ?? ''
  basicId.value = row.basic_id ?? basicId.value
}

/* ===== 渠化编码映射（UI 状态 ↔ 协议 7.15 数值编码）===== */

const ROAD_KEY_APPROACH = { N: 1, NE: 2, E: 3, SE: 4, S: 5, SW: 6, W: 7, NW: 8 }
const APPROACH_ROAD_KEY = { 1: 'N', 2: 'NE', 3: 'E', 4: 'SE', 5: 'S', 6: 'SW', 7: 'W', 8: 'NW' }
function roadKeyToApproach(k) { return ROAD_KEY_APPROACH[k] ?? 9 }
function approachToRoadKey(n) { return APPROACH_ROAD_KEY[n] ?? null }

/* 转向 key 数组 → 协议 turn 编码 */
const TURN_SET_CODE = {
  'straight': 1, 'left': 2, 'right': 3, 'uturn': 4,
}
function turnsToCode(turns) {
  if (!Array.isArray(turns) || !turns.length) return 99
  const bits = new Set(turns.map(t => TURN_SET_CODE[t]).filter(Boolean))
  const has = (k) => bits.has(TURN_SET_CODE[k])
  const u = has('uturn'), l = has('left'), s = has('straight'), r = has('right')
  if (u && l && s) return 32   /* 掉头+左转 (32 最接近; 无掉头+直+左独立码, 取 32) */
  if (u && s && r) return 34
  if (u && s) return 33
  if (u && l) return 32
  if (u && r) return 34
  if (u) return 31
  if (s && l && r) return 24
  if (s && l) return 21
  if (s && r) return 22
  if (l && r) return 23
  if (s) return 11
  if (l) return 12
  if (r) return 13
  return 99
}

/* 协议 turn 编码 → 转向 key 数组 */
function codeToTurns(code) {
  const c = Number(code)
  switch (c) {
    case 11: return ['straight']
    case 12: return ['left']
    case 13: return ['right']
    case 21: return ['straight', 'left']
    case 22: return ['straight', 'right']
    case 23: return ['left', 'right']
    case 24: return ['straight', 'left', 'right']
    case 31: return ['uturn']
    case 32: return ['uturn', 'left']
    case 33: return ['uturn', 'straight']
    case 34: return ['uturn', 'right']
    default: return []
  }
}

/* 机动车灯 type key → 协议 lightgroup type 编码 */
const MOTOR_TYPE_CODE = { disc: 10, straight: 21, left: 22, right: 23 }
function motorTypeToCode(key) { return MOTOR_TYPE_CODE[key] ?? 99 }

/* 行人灯 group → 协议 lightgroup type 编码 */
function pedGroupToCode(group) {
  if (group === 'in') return 41
  if (group === 'out') return 42
  return 40
}

/* 协议 lightgroup type → { kind, type|group } */
function lightTypeToUI(type) {
  const t = Number(type)
  if (t === 10) return { kind: 'motor', type: 'disc' }
  if (t === 21) return { kind: 'motor', type: 'straight' }
  if (t === 22) return { kind: 'motor', type: 'left' }
  if (t === 23) return { kind: 'motor', type: 'right' }
  if (t === 40) return { kind: 'ped', group: 'single' }
  if (t === 41) return { kind: 'ped', group: 'in' }
  if (t === 42) return { kind: 'ped', group: 'out' }
  return { kind: 'motor', type: 'disc' }
}

/* 检测器 UI type key → 协议 position（1=进口 2=出口 3=其他） */
const DET_POS = { flow: 1, bottle: 2, ped: 3 }
function detTypeToPosition(key) { return DET_POS[key] ?? 3 }

/* 检测器 UI type key → 协议 detector_type（合法值 1~6 / 9；flow/bottle/ped 统一用 6=雷视一体机） */
const DET_TYPE_CODE = { flow: 6, bottle: 6, ped: 6 }
function detTypeCode(key) { return DET_TYPE_CODE[key] ?? 6 }

/* 检测器 UI type key → 协议 targets（flow/bottle='100' 机动车；ped='001' 行人） */
const DET_TARGETS = { flow: '100', bottle: '100', ped: '001' }
function detTargets(key) { return DET_TARGETS[key] ?? '100' }

/* 协议 position + detector_type + targets → 检测器 UI type key */
function positionToDetType(pos, detType, targets) {
  if (Number(pos) === 2) return 'bottle'
  if (Number(pos) === 3) {
    const t = (targets || '100').toString()
    return t === '001' ? 'ped' : 'flow'
  }
  return 'flow'
}

/* 共生路口组内已用的灯组号/检测器号：两个路口绑定同一信号机时共用编号空间，
   前端新增取默认号及手动改号校验须避开兄弟路口已用号（后端 add/sync 同步强校验） */
const siblingLightNos = ref(new Set())
const siblingDetNos = ref(new Set())
async function loadChannelSiblingNos(iidRaw) {
  /* 后端 list 列值为字符串，currentIntersectionId() 可能回传字符串 id；
     统一转 Number，否则下面 `n !== iid`  Number vs string 恒真，本路口 id 不会被排除，
     本路口已用号会混入兄弟占用集合，导致"不改号直接确定"误报已被占用。 */
  const iid = Number(iidRaw)
  siblingLightNos.value = new Set()
  siblingDetNos.value = new Set()
  if (!iid) return
  try {
    const linkRes = await dbList('biz_signal_intersection', { intersection_id: iid })
    const signalId = linkRes.rows?.[0]?.signal_id
    if (signalId == null) return
    const links = await dbList('biz_signal_intersection', { signal_id: signalId })
    const sibIds = [...new Set((links.rows || [])
      .map(r => Number(r.intersection_id)).filter(n => n && n !== iid))]
    if (!sibIds.length) return
    const resList = await Promise.all([
      ...sibIds.map(sid => dbList('biz_channel_lightgroup', { intersection_id: sid }).catch(() => ({ rows: [] }))),
      ...sibIds.map(sid => dbList('biz_channel_detector', { intersection_id: sid }).catch(() => ({ rows: [] }))),
    ])
    const lgSet = new Set()
    const detSet = new Set()
    for (let i = 0; i < sibIds.length; i++) {
      for (const r of (resList[i].rows || [])) { const v = Number(r.group_no); if (v > 0) lgSet.add(v) }
      for (const r of (resList[sibIds.length + i].rows || [])) { const v = Number(r.detector_no); if (v > 0) detSet.add(v) }
    }
    siblingLightNos.value = lgSet
    siblingDetNos.value = detSet
  } catch { /* 查询失败按无兄弟路口处理 */ }
}

/* ===== loadChannelData：从 5 张渠化表加载数据并回填 UI ===== */
async function loadChannelData(iid) {
  if (!iid) return
  loadChannelSiblingNos(iid)
  try {
    const [roadRes, laneRes, crossRes, detRes, lgRes] = await Promise.all([
      dbList('biz_channel_roadseg', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_lane', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_crosswalk', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_detector', { intersection_id: iid }).catch(() => ({ rows: [] })),
      dbList('biz_channel_lightgroup', { intersection_id: iid }).catch(() => ({ rows: [] })),
    ])

    /* ── 路段 → roads ── */
    const roadRows = roadRes.rows || []
    channelData.roadseg.roads = roadRows.map(r => ({
      roadseg_id: Number(r.roadseg_id),
      roadseg_no: Number(r.roadseg_no ?? 0),
      direction: r.direction != null
        ? Number(r.direction)
        : roadKeyToApproach(r.roadseg_key),   /* 兼容老字段 */
      roadseg_name: r.roadseg_name || '',
    }))
    const selectedDirections = new Set(channelData.roadseg.roads.map(r => r.direction))
    roads.value.forEach(r => {
      const dir = roadKeyToApproach(r.key)
      r.selected = selectedDirections.has(dir)
      const row = channelData.roadseg.roads.find(rr => rr.direction === dir)
      if (row && row.roadseg_name) r.name = row.roadseg_name
    })
    syncLaneRoads()

    /* ── 车道 → inLanes / outLanes + laneCfg ── */
    const laneRows = laneRes.rows || []
    channelData.lane.list = laneRows.map(l => ({
      lane_id: Number(l.lane_id),
      lane_no: Number(l.lane_no),
      approach: Number(l.approach),
      attr: Number(l.attr ?? 0),
      turn: Number(l.turn),
      feature: Number(l.feature ?? 1),
      azimuth: Number(l.azimuth ?? 0),
      wait_zone: Number(l.wait_zone ?? 0),
      functions: l.functions || '',
    }))
    /* 按 approach + attr 分组并按 lane_no 排序 */
    const lanesByApproach = {}
    for (const l of laneRows) {
      const app = Number(l.approach)
      if (!lanesByApproach[app]) lanesByApproach[app] = { inLanes: [], outLanes: [] }
      const attr = Number(l.attr ?? 0)
      if (attr === 1) lanesByApproach[app].outLanes.push(l)
      else lanesByApproach[app].inLanes.push(l)
    }
    for (const app of Object.keys(lanesByApproach)) {
      lanesByApproach[app].inLanes.sort((a, b) => Number(a.lane_no) - Number(b.lane_no))
      lanesByApproach[app].outLanes.sort((a, b) => Number(a.lane_no) - Number(b.lane_no))
    }
    /* 用实际进/出口车道数覆盖 laneRoads 默认值 */
    for (const r of laneRoads.value) {
      const dir = roadKeyToApproach(r.key)
      const group = lanesByApproach[dir]
      if (group) {
        r.inLanes = group.inLanes.length
        r.outLanes = group.outLanes.length
      }
    }
    /* 给 lane.list 预填 _matchKey，供 saveChannelData → diffTable 稳定匹配 */
    for (const app of Object.keys(lanesByApproach)) {
      lanesByApproach[app].inLanes.forEach((l, idx) => {
        const row = channelData.lane.list.find(x => x.lane_id === Number(l.lane_id))
        if (row) row._matchKey = `${app}|0|${idx}`
      })
      lanesByApproach[app].outLanes.forEach((l, idx) => {
        const row = channelData.lane.list.find(x => x.lane_id === Number(l.lane_id))
        if (row) row._matchKey = `${app}|1|${idx}`
      })
    }
    /* 构建 laneCfg：仅针对进口道（attr=0/9） */
    const newCfg = {}
    for (const app of Object.keys(lanesByApproach)) {
      const rk = approachToRoadKey(Number(app))
      if (!rk) continue
      const group = lanesByApproach[app].inLanes
      for (let idx = 0; idx < group.length; idx++) {
        const l = group[idx]
        const key = laneCfgKey(rk, idx)
        const turns = codeToTurns(l.turn)
        const w = Number(l.wait_zone ?? 0)
        const fns = l.functions || ''
        const tags = fns.split(',').map(s => s.trim())
        const hasWL = tags.includes('WL')
        const hasWS = tags.includes('WS')
        const legacyWait = w === 1 && !fns
        const legacyLeft = legacyWait && turns.length === 1 && turns[0] === 'left'
        const legacyStraight = legacyWait && turns.length === 1 && turns[0] === 'straight'
        newCfg[key] = {
          turns,
          waitLeft: hasWL || legacyLeft,
          waitStraight: hasWS || legacyStraight,
        }
      }
    }
    laneCfg.value = newCfg

    /* ── 人行横道 → channelData.crosswalk ── */
    const crossRows = crossRes.rows || []
    channelData.crosswalk.list = crossRows.map(c => ({
      crosswalk_id: Number(c.crosswalk_id),
      cross_no: Number(c.cross_no),
      approach: Number(c.approach),
      attr: Number(c.attr ?? 1),
    }))
    /* 从 crosswalk 反向回填 pedMode：attr=21/22 表示该 direction 为二次过街。
     * 先置默认 'single'，再由 crosswalk / lightgroup（后加载）逐级覆盖。 */
    pedMode.value = {}
    for (const c of crossRows) {
      const attr = Number(c.attr ?? 1)
      if (attr === 21 || attr === 22) {
        const rk = approachToRoadKey(Number(c.approach))
        if (rk) pedMode.value[rk] = 'two'
      }
    }

    /* ── 检测器 → detectors ── */
    const detRows = detRes.rows || []
    channelData.detector.list = detRows.map(d => ({
      detector_id: Number(d.detector_id),
      detector_no: Number(d.detector_no),
      detector_type: Number(d.detector_type ?? 6),
      position: Number(d.position),
      targets: d.targets || '100',
      stop_dist: Number(d.stop_dist ?? 0),
      lane_nos: parseJsonArray(d.lane_nos),
      cross_nos: parseJsonArray(d.cross_nos),
      flow_period: Number(d.flow_period ?? 0),
      occupancy_period: Number(d.occupancy_period ?? 0),
      phase_no: Number(d.phase_no ?? 0),
    }))
    detectors.value = detRows.map(d => {
      const typeKey = positionToDetType(d.position, d.detector_type, d.targets)
      const crossNos = parseJsonArray(d.cross_nos)
      const laneNos = parseJsonArray(d.lane_nos)
      /* 行人检测器：cross_nos 存实际 crosswalk 序号，反查 approach 和 side。
       * attr=21（二次进口）→ L 侧；attr=22（二次出口）→ R 侧；attr=1（一次过街）→ 默认 L。 */
      let rk = null
      let side = 'L'
      let cwAttr = 1
      if (typeKey === 'ped' && crossNos.length > 0) {
        const cw = channelData.crosswalk.list.find(c => c.cross_no === crossNos[0])
        if (cw) {
          rk = approachToRoadKey(cw.approach)
          cwAttr = Number(cw.attr)
          if (cw.attr === 22) side = 'R'
        }
      } else if (typeKey !== 'ped' && laneNos.length > 0) {
        /* 车辆检测器：lane_nos 存实际 lane_no，反查 approach 和 lane index。 */
        const ln = channelData.lane.list.find(l => l.lane_no === laneNos[0])
        if (ln) {
          rk = approachToRoadKey(ln.approach)
        }
      }
      /* 计算 lane index：flow 在进口道列表中找，bottle 在出口道列表中找。 */
      let laneIdx = 0
      if (typeKey !== 'ped' && rk && laneNos.length > 0) {
        const approach = roadKeyToApproach(rk)
        const laneList = typeKey === 'bottle'
          ? (lanesByApproach[approach]?.outLanes || [])
          : (lanesByApproach[approach]?.inLanes || [])
        const idx = laneList.findIndex(l => Number(l.lane_no) === laneNos[0])
        if (idx >= 0) laneIdx = idx
      }
      return {
        uid: ++detUid,
        no: Number(d.detector_no),
        type: typeKey,
        roadKey: rk,
        lane: typeKey === 'ped' ? undefined : laneIdx,
        side: typeKey === 'ped' ? side : undefined,
        end: typeKey === 'ped' ? 0 : undefined,
        _cwAttr: typeKey === 'ped' ? cwAttr : undefined,
        flow_period: Number(d.flow_period || 300),
        occupancy_period: Number(d.occupancy_period || 300),
        phase_no: Number(d.phase_no || 0),
        _db_id: Number(d.detector_id),
      }
    })

    /* 行人检测器端位回填：同 roadKey+过街段（_cwAttr）按编号升序分配——
     * 一次过街（attr=1）：第 1 条左端(side=L)、第 2 条右端(side=R)；
     * 二次过街（attr=21 进口 / 22 出口）：每段内第 1 条左端(end=1)、第 2 条右端(end=2)。
     * 与 pedMode 加载顺序无关（lightgroup 后加载可能再改模式，端位由 crosswalk attr 决定）。 */
    const pedGroups = new Map()
    detectors.value.forEach(d => {
      if (d.type !== 'ped' || !d.roadKey) return
      const key = d.roadKey + '|' + (d._cwAttr ?? 1)
      if (!pedGroups.has(key)) pedGroups.set(key, [])
      pedGroups.get(key).push(d)
    })
    for (const [key, group] of pedGroups) {
      const attr = Number(key.split('|')[1])
      group.sort((a, b) => a.no - b.no).forEach((d, i) => {
        if (attr === 1) { d.side = i % 2 === 0 ? 'L' : 'R'; d.end = 0 }
        else d.end = (i % 2) + 1
      })
    }
    detectors.value.forEach(d => { delete d._cwAttr })

    /* ── 灯组 → lights ── */
    const lgRows = lgRes.rows || []
    channelData.lightgroup.list = lgRows.map(g => ({
      lightgroup_id: Number(g.lightgroup_id),
      group_no: Number(g.group_no),
      approach: Number(g.approach),
      type: Number(g.type),
      turn: Number(g.turn) || 1,
      lane_nos: parseJsonArray(g.lane_nos),
    }))
    lights.value = []
    lightUid = 0
    const motorByApproach = {}
    const pedRows = []
    for (const g of lgRows) {
      const ui = lightTypeToUI(g.type)
      if (ui.kind === 'motor') {
        const rk = approachToRoadKey(Number(g.approach))
        if (!motorByApproach[rk]) motorByApproach[rk] = []
        motorByApproach[rk].push(g)
      } else {
        pedRows.push(g)
      }
    }
    /* 机动车灯：按 lane_nos（协议 7.15.5）归位到对应车道槽位，保证 reload 后灯组位置稳定。
     *   槽位 lane index 与 buildLanePayloads 的进口道编号顺序一致：approach 内第 idx 条进口道 = slot idx。
     *   lane_nos[0] 保存时已置为 displayLane，加载按 lane_nos[0] 归位即可定位到原槽。 */
    for (const rk of Object.keys(motorByApproach)) {
      const group = motorByApproach[rk]
      group.sort((a, b) => Number(a.group_no) - Number(b.group_no))
      const approach = roadKeyToApproach(rk)
      const inLaneNos = channelData.lane.list
        .filter(l => l.approach === approach && l.attr === 0)
        .sort((a, b) => a.lane_no - b.lane_no)
        .map(l => l.lane_no)
      const slotTaken = new Array(inLaneNos.length).fill(false)
      for (const g of group) {
        const ui = lightTypeToUI(g.type)
        const nos = parseJsonArray(g.lane_nos)
        const displayLane = nos.length ? nos[0] : null
        let slotIdx = -1
        if (displayLane != null) {
          const idx = inLaneNos.indexOf(displayLane)
          if (idx >= 0) slotIdx = idx
        }
        if (slotIdx < 0) {
          slotIdx = slotTaken.findIndex(t => !t)
          if (slotIdx < 0) slotIdx = slotTaken.length
        }
        slotTaken[slotIdx] = true
        lights.value.push({
          uid: ++lightUid,
          no: Number(g.group_no),
          kind: 'motor',
          type: ui.type,
          turn: Number(g.turn) || 1,
          roadKey: rk,
          lane: slotIdx,
          group: null,
          _db_id: Number(g.lightgroup_id),
          laneNos: nos,
          displayLane,
        })
      }
    }
    /* 行人灯：按 approach+group_no 分组，恢复 pedMode 和灯头 */
    const pedMap = new Map()
    for (const g of pedRows) {
      const rk = approachToRoadKey(Number(g.approach))
      const t = Number(g.type)
      if (t === 41 || t === 42) pedMode.value[rk] = 'two'
      const gk = `${rk}#${g.group_no}`
      if (!pedMap.has(gk)) pedMap.set(gk, [])
      const ui = lightTypeToUI(g.type)
      pedMap.get(gk).push({ ...ui, _db_id: Number(g.lightgroup_id), group_no: Number(g.group_no) })
    }
    for (const [gk, arr] of pedMap) {
      const rk = gk.split('#')[0]
      for (const p of arr) {
        lights.value.push({
          uid: ++lightUid,
          no: p.group_no,
          kind: 'ped',
          type: null,
          roadKey: rk,
          lane: null,
          group: p.group,
          side: 'L',
          _db_id: p._db_id,
        })
      }
    }
  } catch (err) {
    console.warn('[路口配置] 渠化数据加载失败:', err.message || err)
  }
}

function parseJsonArray(v) {
  if (Array.isArray(v)) return v.map(Number)
  if (typeof v === 'string' && v.trim()) {
    try { return JSON.parse(v).map(Number) } catch { return [] }
  }
  return []
}

/* ===== saveChannelData：将 UI 状态差异写入 5 张渠化表 ===== */
async function saveChannelData(iid) {
  if (!iid) return
  const errors = []

  /* ── 路段 ── */
  try {
    const oldRoads = channelData.roadseg.roads
    const curRoads = buildRoadsegPayloads()
    await diffTable('biz_channel_roadseg', 'roadseg_id', oldRoads, curRoads, iid)
    /* 保存成功后刷新内存中的路段列表，回填 roadseg_id 供下次保存使用 */
    try {
      const fresh = await dbList('biz_channel_roadseg', { intersection_id: iid }).catch(() => ({ rows: [] }))
      channelData.roadseg.roads = (fresh.rows || []).map(r => ({
        roadseg_id: Number(r.roadseg_id),
        roadseg_no: Number(r.roadseg_no ?? 0),
        direction: Number(r.direction ?? 0),
        roadseg_name: r.roadseg_name || '',
      }))
    } catch (_) { /* reload 失败不影响本次保存 */ }
  } catch (e) { errors.push('路段: ' + (e.message || e)) }

  /* ── 车道（进口 + 出口）：全量同步，避免车道重编号 / 路段取消选择 时 lane_no 漂移冲突
   *   与 crosswalk 同模式：先删该路口所有旧车道，再插当前 UI 生成的全部车道 ── */
  try {
    const curLanes = buildLanePayloads(iid)

    /* 第 1 步：查询后端当前存在的所有车道（不依赖内存快照，避免残留导致 duplicate） */
    const existing = await dbList('biz_channel_lane', { intersection_id: iid }).catch(() => ({ rows: [] }))
    const existingRows = existing.rows || []

    /* 第 2 步：按主键删除全部旧车道；幂等处理"已不存在"兼容并发 */
    for (const row of existingRows) {
      if (row.lane_id == null) continue
      try {
        await dbDelete('biz_channel_lane', { lane_id: Number(row.lane_id) })
      } catch (delErr) {
        const msg = delErr.message || ''
        if (!/no record matched|not found|no rows/i.test(msg)) throw delErr
      }
    }

    /* 第 3 步：按 lane_no 顺序插入当前 UI 的全部车道 */
    for (const payload of curLanes) {
      await dbAdd('biz_channel_lane', { ...payload, intersection_id: iid })
    }

    /* 第 4 步：reload 回填 lane_id 供下次保存使用 */
    try {
      const fresh = await dbList('biz_channel_lane', { intersection_id: iid }).catch(() => ({ rows: [] }))
      channelData.lane.list = (fresh.rows || []).map(l => ({
        lane_id: Number(l.lane_id),
        lane_no: Number(l.lane_no),
        approach: Number(l.approach),
        attr: Number(l.attr ?? 0),
        turn: Number(l.turn),
        feature: Number(l.feature ?? 1),
        azimuth: Number(l.azimuth ?? 0),
        wait_zone: Number(l.wait_zone ?? 0),
        functions: l.functions || '',
      }))
    } catch (_) { /* reload 失败不影响本次保存 */ }
  } catch (e) {
    errors.push('车道: ' + (e.message || e))
  }

  /* ── 人行横道（先删旧行再插新行；cross_no 路口内全局递增，重编号时不会冲突；
   *     删除按幂等处理：记录已不存在时忽略，兼容保存后未 reload 再次保存的场景） ── */
  try {
    const oldCross = channelData.crosswalk.list
    for (const old of oldCross) {
      if (old.crosswalk_id != null) {
        try {
          await dbDelete('biz_channel_crosswalk', { crosswalk_id: old.crosswalk_id })
        } catch (delErr) {
          const msg = delErr.message || ''
          if (!/no record matched|not found|no rows/i.test(msg)) throw delErr
        }
      }
    }
    const curCross = buildCrosswalkPayloads(iid)
    for (const payload of curCross) {
      await dbAdd('biz_channel_crosswalk', { ...payload, intersection_id: iid })
    }
    /* 保存成功后刷新内存中的 crosswalk 列表，下次保存时 oldCross 拿到真实 ID */
    try {
      const fresh = await dbList('biz_channel_crosswalk', { intersection_id: iid }).catch(() => ({ rows: [] }))
      channelData.crosswalk.list = (fresh.rows || []).map(c => ({
        crosswalk_id: Number(c.crosswalk_id),
        cross_no: Number(c.cross_no),
        approach: Number(c.approach),
        attr: Number(c.attr ?? 1),
      }))
    } catch (_) { /* reload 失败不影响本次保存 */ }
  } catch (e) { errors.push('人行横道: ' + (e.message || e)) }

  /* ── 检测器（sync 全量覆盖） ── */
  try {
    const curDets = buildDetectorPayloads(iid).map(d => {
      const { detector_id, _db_id, ...rest } = d
      return rest
    })
    await dbSync('biz_channel_detector', iid, curDets)
  } catch (e) { errors.push('检测器: ' + (e.message || e)) }

  /* ── 灯组 ── */
  try {
    const oldLgs = channelData.lightgroup.list
    const curLgs = buildLightgroupPayloads(iid)
    await diffTable('biz_channel_lightgroup', 'lightgroup_id', oldLgs, curLgs, iid)
    /* 保存成功后刷新内存中的灯组列表，回填 _db_id 供下次保存使用 */
    try {
      const fresh = await dbList('biz_channel_lightgroup', { intersection_id: iid }).catch(() => ({ rows: [] }))
      const freshRows = fresh.rows || []
      channelData.lightgroup.list = freshRows.map(g => ({
        lightgroup_id: Number(g.lightgroup_id),
        group_no: Number(g.group_no),
        approach: Number(g.approach),
        type: Number(g.type),
        lane_nos: parseJsonArray(g.lane_nos),
      }))
      /* 按 approach + group_no + type 回填 lights.value 的 _db_id */
      for (const l of lights.value) {
        if (l.kind === 'motor') {
          const approach = roadKeyToApproach(l.roadKey)
          const code = motorTypeToCode(l.type)
          const row = freshRows.find(g =>
            Number(g.approach) === approach && Number(g.group_no) === l.no && Number(g.type) === code
          )
          if (row) l._db_id = Number(row.lightgroup_id)
        }
      }
      /* 行人灯组按 approach + group_no + ped type 回填 */
      for (const l of lights.value) {
        if (l.kind === 'ped') {
          const approach = roadKeyToApproach(l.roadKey)
          const code = pedGroupToCode(l.group)
          const row = freshRows.find(g =>
            Number(g.approach) === approach && Number(g.group_no) === l.no && Number(g.type) === code
          )
          if (row) l._db_id = Number(row.lightgroup_id)
        }
      }
    } catch (_) { /* reload 失败不影响本次保存 */ }
  } catch (e) { errors.push('灯组: ' + (e.message || e)) }

  if (errors.length) {
    toast('渠化保存部分失败: ' + errors.join('; '), 'error')
  }
}

/* 从 UI roads（laneRoads）构建协议路段数据：direction 与 roadseg_no 取同一数值 1~8
 * （direction 在路口内唯一，直接复用作为 roadseg_no 可保证路段增删时序号稳定，
 *  避免"删除后再新增"因序号复用触发 `roadseg_no duplicate` 错误）。 */
function buildRoadsegPayloads() {
  const out = []
  for (const r of laneRoads.value) {
    const direction = roadKeyToApproach(r.key)
    const old = channelData.roadseg.roads.find(x => x.direction === direction)
    out.push({
      roadseg_id: old?.roadseg_id ?? null,
      roadseg_no: old?.roadseg_no ?? direction,
      direction,
      roadseg_name: r.name || r.label,
      _db_id: old?.roadseg_id ?? null,
    })
  }
  return out
}

/* 从 UI pedMode 推导人行横道数据：每个已选路段对应一条或两条 crosswalk；
 * 行人一次过街 → attr=1；行人二次过街 → 该方向两条（attr=21 进口 + attr=22 出口）。
 * cross_no 按"路口内全局递增"分配（1,2,3...），保证全路口唯一（含一次 + 二次进口/出口）。 */
function buildCrosswalkPayloads(iid) {
  const out = []
  let crossNo = 1
  for (const r of laneRoads.value) {
    const direction = roadKeyToApproach(r.key)
    const mode = pedMode.value[r.key] || 'single'
    if (mode === 'two') {
      out.push({ cross_no: crossNo++, approach: direction, attr: 21 })
      out.push({ cross_no: crossNo++, approach: direction, attr: 22 })
    } else {
      out.push({ cross_no: crossNo++, approach: direction, attr: 1 })
    }
  }
  return out
}

/* 通用 diff：oldRows (含 id 与可选 _matchKey) vs curRows (含可选 matchKey)，执行 add/update/delete。
 * 执行顺序：delete → add → update，避免新旧行共享唯一字段（如 cross_no / roadseg_no）时 add 先于 delete 触发 duplicate。
 * 当 curRow.matchKey 存在时按 matchKey 匹配旧行；否则按主键匹配。 */
async function diffTable(table, idField, oldRows, curRows, iid) {
  const byId = new Map()
  const byMatch = new Map()
  for (const r of oldRows) {
    const id = r[idField]
    if (id != null) byId.set(id, r)
    if (r._matchKey) byMatch.set(r._matchKey, r)
  }
  const adds = []
  const updates = []
  const usedIds = new Set()
  for (const cur of curRows) {
    const matchKey = cur.matchKey
    const old = matchKey ? byMatch.get(matchKey) : (byId.get(cur[idField]) || byId.get(cur._db_id))
    const payload = { ...cur }
    delete payload[idField]
    delete payload._db_id
    delete payload.create_time
    delete payload.matchKey
    if (old && old[idField] != null) {
      const changed = Object.keys(payload).some(k => JSON.stringify(payload[k]) !== JSON.stringify(old[k]))
      if (changed) {
        updates.push({ where: { [idField]: old[idField] }, payload })
      }
      usedIds.add(old[idField])
    } else {
      payload.intersection_id = iid
      adds.push(payload)
    }
  }
  for (const [id] of byId) {
    if (!usedIds.has(id)) {
      await dbDelete(table, { [idField]: id })
    }
  }
  for (const payload of adds) {
    await dbAdd(table, payload)
  }
  for (const { where, payload } of updates) {
    await dbUpdate(table, where, payload)
  }
}

/* 从 UI laneCfg + laneRoads 构建协议车道数据（含进口 + 出口行）
 * lane_no 规则：北方向起（approach 升序）、同方向从中心线起顺序编号、先进口后出口。
 * 每行附加 matchKey 'approach|attr|localIdx'，供 diffTable 做稳定匹配。 */
function buildLanePayloads(iid) {
  const out = []
  /* 按 direction 升序遍历 laneRoads（laneRoads 本身源自 roads.value，
     后者已是 ROAD_DIRS 顺序 N/NE/E/SE/S/SW/W/NW，等价于 direction 1~8 升序） */
  let globalNo = 1
  for (const r of laneRoads.value) {
    const approach = roadKeyToApproach(r.key)
    /* 进口道：从中心线起第 1 条 */
    for (let i = 0; i < r.inLanes; i++) {
      const turns = laneTurnsOf(r, i)
      const w = laneWaitOf(r, i)
      const waitZone = (w.waitLeft || w.waitStraight) ? 1 : 0
      const waitTags = [w.waitLeft && 'WL', w.waitStraight && 'WS'].filter(Boolean).join(',')
      out.push({
        lane_no: globalNo++,
        approach,
        attr: 0,
        turn: turnsToCode(turns),
        feature: 1,
        azimuth: r.deg,
        wait_zone: waitZone,
        functions: waitTags,
        matchKey: `${approach}|0|${i}`,
      })
    }
    /* 出口道：后端强制 turn=99 / feature=9；紧接进口道续编号 */
    for (let i = 0; i < r.outLanes; i++) {
      out.push({
        lane_no: globalNo++,
        approach,
        attr: 1,
        turn: 99,
        feature: 9,
        azimuth: r.deg,
        wait_zone: 0,
        functions: '',
        matchKey: `${approach}|1|${i}`,
      })
    }
  }
  return out
}

/* 从 UI detectors 构建协议检测器数据
 * lane_nos 与 cross_nos 互斥：车辆检测器只有 lane_nos，行人检测器只有 cross_nos。
 * 行人 cross_no 按 pedMode 和 side 选取：single→attr=1；two→L 取 attr=21、R 取 attr=22。 */
function buildDetectorPayloads(iid) {
  const crosswalks = buildCrosswalkPayloads(iid)
  const crossNoByApproachAttr = new Map()
  for (const cw of crosswalks) {
    crossNoByApproachAttr.set(`${cw.approach}|${cw.attr}`, cw.cross_no)
  }
  const lanes = buildLanePayloads(iid)
  const inLanesByApproach = new Map()
  const outLanesByApproach = new Map()
  for (const ln of lanes) {
    if (ln.attr === 0) {
      if (!inLanesByApproach.has(ln.approach)) inLanesByApproach.set(ln.approach, [])
      inLanesByApproach.get(ln.approach).push(ln)
    } else {
      if (!outLanesByApproach.has(ln.approach)) outLanesByApproach.set(ln.approach, [])
      outLanesByApproach.get(ln.approach).push(ln)
    }
  }
  return detectors.value.map(d => {
    const approach = roadKeyToApproach(d.roadKey)
    let laneNos = []
    let crossNos = []
    if (d.type === 'ped') {
      const pm = pedMode.value[d.roadKey] || 'single'
      const attr = pm === 'two' ? (d.side === 'R' ? 22 : 21) : 1
      const cn = crossNoByApproachAttr.get(`${approach}|${attr}`)
      if (cn != null) crossNos = [cn]
    } else if (d.type === 'bottle') {
      const outLanes = outLanesByApproach.get(approach) || []
      const target = outLanes[d.lane] || outLanes[0]
      if (target) laneNos = [target.lane_no]
    } else {
      const inLanes = inLanesByApproach.get(approach) || []
      const target = inLanes[d.lane] || inLanes[0]
      if (target) laneNos = [target.lane_no]
    }
    return {
      detector_id: d._db_id ?? null,
      detector_no: d.no,
      detector_type: detTypeCode(d.type),
      position: detTypeToPosition(d.type),
      targets: detTargets(d.type),
      stop_dist: 0,
      lane_nos: laneNos,
      cross_nos: crossNos,
      flow_period: Number(d.flow_period ?? 300),
      occupancy_period: Number(d.occupancy_period ?? 300),
      phase_no: Number(d.phase_no ?? 0),
      _db_id: d._db_id ?? null,
    }
  })
}

/* 从 UI lights 构建协议灯组数据 */
function buildLightgroupPayloads(iid) {
  const out = []
  const pedMap = new Map()
  for (const l of lights.value) {
    if (l.kind === 'motor') {
      const oldLg = channelData.lightgroup.list.find(g => g.lightgroup_id === l._db_id)
      /* 协议 7.15.5：lane_nos 首位 = displayLane（灯所在槽的 lane_no），保证 reload 归位稳定 */
      const base = Array.isArray(l.laneNos) ? l.laneNos : []
      let ordered = base
      if (l.displayLane != null) {
        const rest = base.filter(n => n !== l.displayLane)
        ordered = [l.displayLane, ...rest]
      }
      out.push({
        lightgroup_id: l._db_id ?? null,
        group_no: l.no,
        approach: roadKeyToApproach(l.roadKey),
        type: motorTypeToCode(l.type),
        turn: Number(l.turn) || 1,   /* V1.38 灯组转向（1~15，add 必填；存量行回填 1） */
        lane_nos: ordered,
        _db_id: l._db_id ?? null,
      })
    } else if (l.kind === 'ped') {
      const gk = `${l.roadKey}#${l.no}`
      if (!pedMap.has(gk)) pedMap.set(gk, { roadKey: l.roadKey, no: l.no, items: [] })
      pedMap.get(gk).items.push(l)
    }
  }
  for (const [, g] of pedMap) {
    const hasIn = g.items.some(i => i.group === 'in')
    const hasOut = g.items.some(i => i.group === 'out')
    const hasSingle = g.items.some(i => i.group === 'single')
    const oldLgs = channelData.lightgroup.list.filter(
      lg => approachToRoadKey(lg.approach) === g.roadKey && lg.group_no === g.no && lg.type >= 40 && lg.type <= 42
    )
    if (hasSingle) {
      const old = oldLgs.find(lg => lg.type === 40)
      out.push({
        lightgroup_id: old?.lightgroup_id ?? null,
        group_no: g.no,
        approach: roadKeyToApproach(g.roadKey),
        type: 40,
        turn: old?.turn ?? 1,   /* 行人灯组转向无意义，落库固定 1 */
        lane_nos: [],
        _db_id: old?.lightgroup_id ?? null,
      })
    }
    if (hasIn) {
      const old = oldLgs.find(lg => lg.type === 41)
      out.push({
        lightgroup_id: old?.lightgroup_id ?? null,
        group_no: g.no,
        approach: roadKeyToApproach(g.roadKey),
        type: 41,
        turn: old?.turn ?? 1,
        lane_nos: [],
        _db_id: old?.lightgroup_id ?? null,
      })
    }
    if (hasOut) {
      const old = oldLgs.find(lg => lg.type === 42)
      out.push({
        lightgroup_id: old?.lightgroup_id ?? null,
        group_no: g.no,
        approach: roadKeyToApproach(g.roadKey),
        type: 42,
        turn: old?.turn ?? 1,
        lane_nos: [],
        _db_id: old?.lightgroup_id ?? null,
      })
    }
  }
  return out
}

/* 打开时并行拉取该路口已有的信号机与基本信息，决定新增/修改模式并回填表单。
   兄弟路口：按 7.13.3，用 intersection_id 查 biz_signal_machine 会经共用关系表换算，
   任一共用路口都能命中同一台信号机；再查 biz_signal_intersection 统计共用该信号机的路口数。 */
async function loadExisting() {
  const iid = currentIntersectionId()
  if (!iid) return
  loadingData.value = true
  siblingDeviceNo.value = ''
  sharedCount.value = 0
  try {
    const [sigRes, basicRes] = await Promise.all([
      dbList(SIGNAL_TABLE, { intersection_id: iid }).catch(e => { console.warn('[路口配置] 信号机查询失败:', e.message || e); return null }),
      dbList(BASIC_TABLE, { intersection_id: iid }).catch(e => { console.warn('[路口配置] 基本信息查询失败:', e.message || e); return null }),
    ])
    const sigRow = (sigRes && sigRes.rows || [])[0]
    if (sigRow) {
      applySignalRow(sigRow)
      siblingDeviceNo.value = sigRow.device_no ? String(sigRow.device_no) : ''
      if (sigRow.signal_id != null) {
        const shareRes = await dbList(SHARE_TABLE, { signal_id: sigRow.signal_id }).catch(() => null)
        const shared = (shareRes && shareRes.rows) || []
        sharedCount.value = shared.length || 1
      }
    }
    const basicRow = (basicRes && basicRes.rows || [])[0]
    if (basicRow) applyBasicRow(basicRow)
    await loadChannelData(iid)
  } finally {
    loadingData.value = false
  }
}

async function saveSignal() {
  if (savingSignal.value || loadingData.value) return
  if (!validateSignal()) return
  const iid = currentIntersectionId()
  if (!iid) { toast('缺少路口 ID，无法保存信号机参数', 'error'); return }
  savingSignal.value = true
  try {
    if (signalId.value) {
      await dbUpdate(SIGNAL_TABLE, { signal_id: signalId.value }, buildSignalPayload())
      toast('信号机参数已保存', 'success')
    } else {
      const data = buildSignalPayload()
      data.intersection_id = iid
      try {
        const res = await dbAdd(SIGNAL_TABLE, data)
        if (res && res.signal_id != null) signalId.value = res.signal_id
        toast('信号机参数已新增', 'success')
      } catch (addErr) {
        /* V1.26：新增路口已自动创建信号机，再 add 应答 intersection already bound；
           回退为按共用关系查出该信号机、走 update 补录参数（协议 7.13.2） */
        const msg = String(addErr.msg || addErr.message || '')
        if (msg.includes('already bound')) {
          const res = await dbList(SIGNAL_TABLE, { intersection_id: iid }).catch(() => null)
          const sig = res && (res.rows || [])[0]
          if (sig && sig.signal_id != null) {
            signalId.value = sig.signal_id
            await dbUpdate(SIGNAL_TABLE, { signal_id: sig.signal_id }, buildSignalPayload())
            toast('信号机参数已保存（自动创建的信号机，补录完成）', 'success')
            return
          }
        }
        throw addErr
      }
    }
  } catch (err) {
    toast(err.message || '信号机参数保存失败', 'error')
  } finally {
    savingSignal.value = false
  }
}

async function saveBasic() {
  if (savingBasic.value || loadingData.value) return
  if (!validateBasic()) return
  const iid = currentIntersectionId()
  if (!iid) { toast('缺少路口 ID，无法保存路口基本信息', 'error'); return }
  savingBasic.value = true
  try {
    if (basicId.value) {
      await dbUpdate(BASIC_TABLE, { intersection_id: iid }, buildBasicPayload())
      toast('路口基本信息已保存', 'success')
    } else {
      const data = buildBasicPayload()
      data.intersection_id = iid
      try {
        const res = await dbAdd(BASIC_TABLE, data)
        if (res && res.basic_id != null) basicId.value = res.basic_id
        toast('路口基本信息已新增', 'success')
      } catch (addErr) {
        // 一对一：记录已存在时后端拒绝新增，回退为按 intersection_id 修改
        if (/exists/i.test(addErr.message || '')) {
          await dbUpdate(BASIC_TABLE, { intersection_id: iid }, buildBasicPayload())
          const res = await dbList(BASIC_TABLE, { intersection_id: iid }).catch(() => null)
          const row = (res && res.rows || [])[0]
          if (row) basicId.value = row.basic_id
          toast('路口基本信息已保存', 'success')
        } else {
          throw addErr
        }
      }
    }
  } catch (err) {
    toast(err.message || '路口基本信息保存失败', 'error')
  } finally {
    savingBasic.value = false
  }
}

function saveCurrentStep() {
  if (activeStep.value === 0) saveSignal()
  else if (activeStep.value === 1) saveBasic()
  else if (activeStep.value === 2) doSaveChannel()
}

async function doSaveChannel() {
  if (savingChannel.value || loadingData.value) return
  const iid = currentIntersectionId()
  if (!iid) { toast('缺少路口 ID，无法保存渠化配置', 'error'); return }
  savingChannel.value = true
  try {
    await saveChannelData(iid)
    toast('渠化配置已保存', 'success')
  } catch (err) {
    toast(err.message || '渠化配置保存失败', 'error')
  } finally {
    savingChannel.value = false
  }
}

/* ===== 嵌套地图（每步一个独立实例，标记经纬度点位） ===== */
const DEFAULT_CENTER = [103.848, 30.696]

/* 与首页同一条样式链路：优先用登录缓存的已保存样式，否则读底图再回落后台已保存记录 */
async function loadMapStyle() {
  const cached = userStore.state.mapStyle
  if (cached && typeof cached === 'object' && Array.isArray(cached.layers)) return cached
  const style = await loadBaseStyle()
  try {
    const saved = await readSavedStyleContent()
    if (saved && typeof saved === 'object' && Array.isArray(saved.layers)) {
      userStore.setMapStyle(saved)
      return saved
    }
  } catch (err) {
    console.warn('[路口配置] 读取已保存地图样式失败:', err.message || err)
  }
  return style
}

/* 地图控制器：绑定容器 elRef 与坐标表单 coordForm(longitude/latitude)。
   点击/拖拽标记回填经纬度，手填经纬度联动移动标记，默认聚焦地图中心。 */
function useLocationMap(elRef, coordForm) {
  let map = null
  let marker = null
  let suppressWatch = false
  let findSeq = 0
  let findTimer = null
  const placeSearch = createPlaceSearch()
  const find = reactive({ query: '', hits: [], open: false, busy: false, active: -1 })

  function readLngLat() {
    const lng = parseFloat(coordForm.longitude)
    const lat = parseFloat(coordForm.latitude)
    return !isNaN(lng) && !isNaN(lat) ? [lng, lat] : null
  }
  function writeLngLat(lng, lat) {
    suppressWatch = true
    coordForm.longitude = Number(lng).toFixed(6)
    coordForm.latitude = Number(lat).toFixed(6)
    nextTick(() => { suppressWatch = false })
  }

  function mapCenter() {
    if (map) {
      const c = map.getCenter()
      return [c.lng, c.lat]
    }
    return readLngLat() || DEFAULT_CENTER
  }

  async function runFind() {
    const q = find.query.trim()
    const token = ++findSeq
    if (!q) {
      find.hits = []
      find.open = false
      find.busy = false
      return
    }
    find.busy = true
    find.open = true
    try {
      const hits = await placeSearch.search(q, mapCenter())
      if (token !== findSeq) return
      find.hits = hits
      find.active = hits.length ? 0 : -1
    } catch {
      if (token !== findSeq) return
      find.hits = []
      find.active = -1
    } finally {
      if (token === findSeq) find.busy = false
    }
  }

  function onFindInput() {
    clearTimeout(findTimer)
    if (!find.query.trim()) {
      findSeq++
      find.hits = []
      find.open = false
      find.busy = false
      return
    }
    find.open = true
    find.busy = true
    findTimer = setTimeout(runFind, 280)
  }

  function onFindFocus() {
    if (find.query.trim() && find.hits.length) find.open = true
  }

  function onFindBlur() {
    setTimeout(() => { find.open = false }, 150)
  }

  function onFindKey(e) {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      find.open = false
      return
    }
    if (e.key === 'ArrowDown' && find.hits.length) {
      e.preventDefault()
      find.open = true
      find.active = Math.min(find.hits.length - 1, find.active + 1)
      return
    }
    if (e.key === 'ArrowUp' && find.hits.length) {
      e.preventDefault()
      find.open = true
      find.active = Math.max(0, find.active - 1)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const hit = find.hits[find.active] || find.hits[0]
      if (hit && find.open) pickFind(hit)
      else runFind()
    }
  }

  function pickFind(hit) {
    find.query = hit.name
    find.open = false
    if (!map || !marker || !hit) return
    const zoom = hit.kind === '地点' || hit.kind === '路口' ? 16 : hit.kind === '道路' ? 15 : 14
    marker.setLngLat([hit.lng, hit.lat])
    writeLngLat(hit.lng, hit.lat)
    map.flyTo({ center: [hit.lng, hit.lat], zoom, duration: 700 })
  }

  async function init() {
    if (!elRef.value || map) return
    const style = await loadMapStyle()
    if (!elRef.value) return
    const hadCoords = !!readLngLat()
    const center = readLngLat() || DEFAULT_CENTER
    map = new maplibregl.Map({
      container: elRef.value,
      style,
      center,
      zoom: hadCoords ? 15 : 12,
      attributionControl: false,
    })
    map.on('error', (e) => console.warn('[路口配置地图]', e.error?.message || e))
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 120 }), 'bottom-left')
    await new Promise(resolve => map.once('load', resolve))
    if (!map) return
    map.resize()
    marker = new maplibregl.Marker({ color: '#35b6ff', draggable: true }).setLngLat(center).addTo(map)
    if (!hadCoords) { const c = map.getCenter(); writeLngLat(c.lng, c.lat) }
    marker.on('dragend', () => { const ll = marker.getLngLat(); writeLngLat(ll.lng, ll.lat) })
    map.on('click', (e) => {
      find.open = false
      if (!marker) return
      marker.setLngLat(e.lngLat)
      writeLngLat(e.lngLat.lng, e.lngLat.lat)
    })
  }

  function resize() { if (map) map.resize() }
  function destroy() {
    clearTimeout(findTimer)
    findSeq++
    if (map) { map.remove(); map = null; marker = null }
  }

  const stopWatch = watch(() => [coordForm.longitude, coordForm.latitude], () => {
    if (suppressWatch || !map || !marker) return
    const ll = readLngLat()
    if (ll) marker.setLngLat(ll)
  })

  return {
    init, resize, destroy, stopWatch, isReady: () => !!map,
    find, onFindInput, onFindFocus, onFindBlur, onFindKey, pickFind,
  }
}

const mapEl = ref(null)
const basicMapEl = ref(null)
const signalMap = useLocationMap(mapEl, form)
const basicMap = useLocationMap(basicMapEl, basicForm)
const STEP_MAPS = [signalMap, basicMap]

function syncStepMap(i) {
  const ctrl = STEP_MAPS[i]
  if (!ctrl) return
  nextTick(() => { if (ctrl.isReady()) ctrl.resize(); else ctrl.init() })
}

function goStep(i) {
  if (i < 0 || i >= STEPS.length) return
  activeStep.value = i
  if (props.visible) syncStepMap(i)
}
function prevStep() { if (!isFirst.value) goStep(activeStep.value - 1) }
function validateStep(i) {
  if (i === 0) return validateSignal()
  if (i === 1) return validateBasic()
  return true
}
function nextStep() {
  if (!validateStep(activeStep.value)) return
  if (!isLast.value) goStep(activeStep.value + 1)
}
async function finish() {
  if (!validateStep(activeStep.value)) return
  if (activeStep.value === 2) {
    const iid = currentIntersectionId()
    if (iid) await saveChannelData(iid)
  }
  emit('close')
}

function destroyAllMaps() {
  STEP_MAPS.forEach(m => m.destroy())
}
function stopAllWatchers() {
  STEP_MAPS.forEach(m => m.stopWatch())
}

watch(() => props.visible, async (v) => {
  if (v) {
    activeStep.value = 0
    channelStep.value = 0
    resetRoads()
    resetLaneRoads()
    detectors.value = []
    detModal.value = { open: false, uid: null, no: '', flow: '300', occ: '300', phase: '0' }
    lights.value = []
    lightModal.value = { open: false, uid: null, no: '', type: 'disc', pending: null, laneNos: [] }
    pedMode.value = {}
    resetForm()
    resetBasicForm()
    signalId.value = null
    basicId.value = null
    siblingDeviceNo.value = ''
    sharedCount.value = 0
    await loadExisting()
    syncStepMap(0)
  } else {
    destroyAllMaps()
  }
})

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
  if (laneRO) laneRO.disconnect()
  stopAllWatchers()
  destroyAllMaps()
})
</script>

<template>
  <Teleport to="body">
  <transition name="cfg-fade">
    <section v-if="visible" class="config-page" role="dialog" aria-label="路口配置">
      <header class="cfg-head">
        <div class="head-title">
          <h2>路口配置</h2>
          <span v-if="intersection" class="head-sub">{{ intersection.intersection_name }}</span>
        </div>
        <button class="btn-close" title="关闭" @click="emit('close')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </header>

      <nav class="cfg-steps" aria-label="配置步骤">
        <button
          v-for="(s, i) in STEPS"
          :key="s.key"
          class="step-tab"
          :class="{ active: i === activeStep, done: i < activeStep }"
          @click="goStep(i)"
        >
          <span class="step-index">
            <svg v-if="i < activeStep" class="tick" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg>
            <template v-else>{{ String(i + 1).padStart(2, '0') }}</template>
          </span>
          <span class="step-copy">
            <span class="step-kicker">第{{ ORDINALS[i] }}步</span>
            <span class="step-title">{{ s.title }}</span>
          </span>
        </button>
      </nav>

      <div class="cfg-body" :class="{ 'cfg-body-fill': activeStep === 2 }">
        <div class="step-panel">
          <div v-if="activeStep !== 2" class="step-panel-head">
            <h3>{{ currentStep.title }}</h3>
            <button
              class="btn-save"
              :disabled="isSaving || loadingData"
              @click="saveCurrentStep"
            >
              <svg v-if="!isSaving" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>
              <span v-else class="save-spin"></span>
              {{ isSaving ? '保存中…' : '保存' }}
            </button>
          </div>

          <!-- 第一步：信号机参数 -->
          <div v-show="activeStep === 0" class="step-content">
            <div class="signal-form">
              <div class="signal-layout">
                <div class="signal-fields">
                  <div v-if="sharedCount > 1" class="sibling-note" role="note">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.4"/><circle cx="18" cy="6" r="2.4"/><circle cx="18" cy="18" r="2.4"/><path d="M8.2 10.9l7.6-3.7M8.2 13.1l7.6 3.7"/></svg>
              <span>本路口与另外 {{ sharedCount - 1 }} 个兄弟路口共用同一台信号机（设备编号 <b>{{ siblingDeviceNo || '—' }}</b>）：本页所有字段对全部 {{ sharedCount }} 个共用路口同步生效</span>
            </div>
            <div class="form-grid">
                    <label class="field">
                      <span class="flabel">开机黄闪时间（秒）</span>
                      <input class="finput" v-model="form.yft" placeholder="0 ~ 255，缺省 10" inputmode="numeric" maxlength="3" />
                    </label>
                    <label class="field">
                      <span class="flabel">开机全红时间（秒）</span>
                      <input class="finput" v-model="form.art" placeholder="0 ~ 255，缺省 5" inputmode="numeric" maxlength="3" />
                    </label>

                    <label class="field">
                      <span class="flabel">安装位置经度</span>
                      <input class="finput" v-model="form.longitude" placeholder="-180 ~ 180，如 103.848000" inputmode="decimal" />
                    </label>
                    <label class="field">
                      <span class="flabel">安装位置纬度</span>
                      <input class="finput" v-model="form.latitude" placeholder="-90 ~ 90，如 30.696000" inputmode="decimal" />
                    </label>

                    <label class="field">
                      <span class="flabel">信号机子网掩码</span>
                      <input class="finput" v-model="form.subnet_mask" placeholder="如 255.255.255.0" inputmode="numeric" />
                    </label>
                    <label class="field">
                      <span class="flabel">信号机网关</span>
                      <input class="finput" v-model="form.gateway" placeholder="如 192.168.10.1" inputmode="numeric" />
                    </label>

                    <label class="field">
                      <span class="flabel">中心IP</span>
                      <input class="finput" v-model="form.cip" placeholder="如 192.168.10.100" inputmode="numeric" />
                    </label>
                    <label class="field">
                      <span class="flabel">中心端口</span>
                      <input class="finput" v-model="form.cport" placeholder="1 ~ 65535" inputmode="numeric" maxlength="5" />
                    </label>

                    <label class="field">
                      <span class="flabel">是否有柜门状态检测</span>
                      <select class="fselect" v-model="form.has_cabinet_detect">
                        <option value="1">是</option>
                        <option value="0">否</option>
                      </select>
                    </label>
                    <label class="field">
                      <span class="flabel">通信接口</span>
                      <select class="fselect" v-model="form.comm_interface">
                        <option v-for="c in COMM_IFACE_CODES" :key="c.value" :value="c.value">{{ c.label }}</option>
                        <option v-if="commIfaceLegacy" :value="commIfaceLegacy" disabled>存量值：{{ commIfaceLegacy }}（不再接受写入）</option>
                      </select>
                    </label>

                    <label class="field">
                      <span class="flabel">规格型号</span>
                      <input class="finput" v-model="form.spec_model" placeholder="请输入规格型号" />
                    </label>
                    <label class="field">
                      <span class="flabel">识别码</span>
                      <input class="finput" v-model="form.identify_code" placeholder="请输入识别码" />
                    </label>

                    <label class="field">
                      <span class="flabel">出厂日期</span>
                      <input class="finput" type="datetime-local" step="1" v-model="form.fac_date" />
                    </label>
                    <label class="field">
                      <span class="flabel">配置日期</span>
                      <input class="finput" type="datetime-local" step="1" v-model="form.cfg_date" />
                    </label>

                    <label class="field">
                      <span class="flabel">供应商名称（设备上报，只读）</span>
                      <input class="finput" :value="form.supplier || '—'" readonly disabled placeholder="—" />
                    </label>
                    <label class="field">
                      <span class="flabel">硬件版本（设备上报，只读）</span>
                      <input class="finput" :value="form.hw_ver || '—'" readonly disabled placeholder="—" />
                    </label>

                    <label class="field">
                      <span class="flabel">软件版本（设备上报，只读）</span>
                      <input class="finput" :value="form.sw_ver || '—'" readonly disabled placeholder="—" />
                    </label>
                    <label class="field">
                      <span class="flabel">数据库版本（设备上报，只读）</span>
                      <input class="finput" :value="form.db_ver || '—'" readonly disabled placeholder="—" />
                    </label>
                  </div>
                </div>

                <div class="signal-map">
                  <div class="map-block">
                    <div class="map-block-head">
                      <span class="mb-title">安装位置标记</span>
                      <span class="mb-tip">点击地图或拖动标记可自动填充经纬度</span>
                    </div>
                    <div class="map-stage">
                      <div ref="mapEl" class="nested-map"></div>
                      <div class="map-find">
                        <input
                          class="map-find-input"
                          v-model="signalMap.find.query"
                          placeholder="搜索路名、地名"
                          @input="signalMap.onFindInput"
                          @focus="signalMap.onFindFocus"
                          @blur="signalMap.onFindBlur"
                          @keydown="signalMap.onFindKey"
                        />
                        <ul v-if="signalMap.find.open && signalMap.find.hits.length" class="map-find-list">
                          <li
                            v-for="(hit, i) in signalMap.find.hits"
                            :key="hit.kind + hit.name + hit.lng"
                            :class="{ active: i === signalMap.find.active }"
                            @mousedown.prevent
                            @mouseenter="signalMap.find.active = i"
                            @click="signalMap.pickFind(hit)"
                          >
                            <span class="map-find-name">{{ hit.name }}</span>
                            <span class="map-find-kind">{{ hit.kind }}</span>
                          </li>
                        </ul>
                        <div v-else-if="signalMap.find.open && signalMap.find.busy" class="map-find-empty">查找中</div>
                        <div v-else-if="signalMap.find.open && signalMap.find.query.trim()" class="map-find-empty">无匹配</div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 第二步：路口基本信息 -->
          <div v-show="activeStep === 1" class="step-content">
            <div class="signal-form">
              <div class="signal-layout">
                <div class="signal-fields">
                  <div class="form-grid">
                    <label class="field">
                      <span class="flabel">路口形状</span>
                      <select class="fselect" v-model="basicForm.shape">
                        <option value="">请选择</option>
                        <option v-for="s in SHAPE_OPTIONS" :key="s" :value="s">{{ s }}</option>
                      </select>
                    </label>
                    <label class="field">
                      <span class="flabel">路口等级</span>
                      <select class="fselect" v-model="basicForm.level">
                        <option value="">请选择</option>
                        <option v-for="l in LEVEL_OPTIONS" :key="l" :value="l">{{ l }}</option>
                      </select>
                    </label>

                    <label class="field">
                      <span class="flabel">是否关键路口</span>
                      <select class="fselect" v-model="basicForm.is_key">
                        <option value="1">是</option>
                        <option value="0">否</option>
                      </select>
                    </label>
                    <label class="field">
                      <span class="flabel">路口序号（路口表维护，只读）</span>
                      <input class="finput" :value="intersection?.intersection_seq ?? ''" readonly disabled placeholder="—" />
                    </label>

                    <label class="field">
                      <span class="flabel">路口经度</span>
                      <input class="finput" v-model="basicForm.longitude" placeholder="-180 ~ 180，如 103.848000" inputmode="decimal" />
                    </label>
                    <label class="field">
                      <span class="flabel">路口纬度</span>
                      <input class="finput" v-model="basicForm.latitude" placeholder="-90 ~ 90，如 30.696000" inputmode="decimal" />
                    </label>

                    <label class="field span2">
                      <span class="flabel">路口位置海拔高度</span>
                      <input class="finput" v-model="basicForm.elevation" placeholder="单位：米，如 512.5" inputmode="decimal" />
                    </label>
                  </div>
                </div>

                <div class="signal-map">
                  <div class="map-block">
                    <div class="map-block-head">
                      <span class="mb-title">路口位置标记</span>
                      <span class="mb-tip">点击地图或拖动标记可自动填充经纬度</span>
                    </div>
                    <div class="map-stage">
                      <div ref="basicMapEl" class="nested-map"></div>
                      <div class="map-find">
                        <input
                          class="map-find-input"
                          v-model="basicMap.find.query"
                          placeholder="搜索路名、地名"
                          @input="basicMap.onFindInput"
                          @focus="basicMap.onFindFocus"
                          @blur="basicMap.onFindBlur"
                          @keydown="basicMap.onFindKey"
                        />
                        <ul v-if="basicMap.find.open && basicMap.find.hits.length" class="map-find-list">
                          <li
                            v-for="(hit, i) in basicMap.find.hits"
                            :key="hit.kind + hit.name + hit.lng"
                            :class="{ active: i === basicMap.find.active }"
                            @mousedown.prevent
                            @mouseenter="basicMap.find.active = i"
                            @click="basicMap.pickFind(hit)"
                          >
                            <span class="map-find-name">{{ hit.name }}</span>
                            <span class="map-find-kind">{{ hit.kind }}</span>
                          </li>
                        </ul>
                        <div v-else-if="basicMap.find.open && basicMap.find.busy" class="map-find-empty">查找中</div>
                        <div v-else-if="basicMap.find.open && basicMap.find.query.trim()" class="map-find-empty">无匹配</div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 第三步：路口渠化（4 子步骤，箭头引导） -->
          <div v-show="activeStep === 2" class="step-content step-fill">
            <div class="channel-wizard">
              <nav class="ch-steps" aria-label="路口渠化步骤">
                <div class="ch-rail">
                  <div class="ch-rail-line" aria-hidden="true">
                    <div
                      class="ch-rail-fill"
                      :style="{ width: (channelStep / (CHANNEL_STEPS.length - 1) * 100) + '%' }"
                    ></div>
                  </div>
                  <button
                    v-for="(s, i) in CHANNEL_STEPS"
                    :key="s.key"
                    class="ch-step"
                    :class="{ active: i === channelStep, done: i < channelStep }"
                    @click="goChannelStep(i)"
                  >
                    <span class="ch-index">
                      <svg v-if="i < channelStep" class="tick" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg>
                      <template v-else>{{ String(i + 1).padStart(2, '0') }}</template>
                    </span>
                    <span class="ch-title">{{ s.title }}</span>
                  </button>
                </div>
                <button
                  class="btn-save"
                  :disabled="savingChannel || loadingData"
                  @click="doSaveChannel"
                >
                  <svg v-if="!savingChannel" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>
                  <span v-else class="save-spin"></span>
                  {{ savingChannel ? '保存中…' : '保存' }}
                </button>
              </nav>

              <div class="ch-panel">
                <div class="ch-body">
                  <div v-if="channelStep === 0" class="roadseg">
                    <div class="roadseg-canvas">
                      <svg class="roadseg-svg" viewBox="70 10 580 580" role="img" aria-label="路口路段选择画布">
                        <polygon :points="octagonPoints" class="rs-octagon" />
                        <text :x="ROAD_CX" :y="ROAD_CY" class="rs-center-text" text-anchor="middle" dominant-baseline="middle">
                          {{ selectedRoadCount === 0 ? '点击任意方向路段，组成路口' : '已选 ' + selectedRoadCount + ' / ' + roads.length + ' 个路段' }}
                        </text>
                        <g
                          v-for="r in roads"
                          :key="r.key"
                          class="rs-road"
                          :class="{ selected: r.selected }"
                          :transform="`rotate(${r.deg} ${ROAD_CX} ${ROAD_CY})`"
                          @click="toggleRoad(r.key)"
                        >
                          <rect
                            class="rs-rect"
                            :x="ROAD_CX - ROAD_W / 2"
                            :y="ROAD_CY - ROAD_IN - ROAD_LEN"
                            :width="ROAD_W"
                            :height="ROAD_LEN"
                          />
                          <line
                            class="rs-center-line"
                            :x1="ROAD_CX"
                            :y1="ROAD_CY - ROAD_IN - ROAD_LEN"
                            :x2="ROAD_CX"
                            :y2="ROAD_CY - ROAD_IN"
                          />
                        </g>
                        <template v-for="r in roads" :key="'lb-' + r.key">
                          <text v-bind="roadLabelAttrs(r, ROAD_IN + ROAD_LEN + 26)" class="rs-dir-label">{{ r.label }}</text>
                          <text v-if="r.selected && r.name" v-bind="roadLabelAttrs(r, ROAD_IN + ROAD_LEN / 2)" class="rs-name-label">{{ r.name }}</text>
                        </template>
                      </svg>
                      <p class="roadseg-hint">提示：点击路段可切换选中 / 取消；路段名称实时显示在画布上</p>
                    </div>
                    <aside class="roadseg-side">
                      <div class="roadseg-side-head">
                        <h4>路口组成</h4>
                        <span class="rd-count">{{ selectedRoadCount }} / {{ roads.length }}</span>
                      </div>
                      <div class="rd-rows">
                        <div v-for="r in roads" :key="r.key" class="rd-row" :class="{ on: r.selected }">
                          <button
                            class="rd-switch"
                            :class="{ on: r.selected }"
                            role="switch"
                            :aria-checked="String(r.selected)"
                            :aria-label="'选择' + r.label + '侧路段'"
                            @click="toggleRoad(r.key)"
                          ><span class="rd-knob"></span></button>
                          <span class="rd-dir">{{ r.label }}</span>
                          <input v-model="r.name" class="rd-name" maxlength="20" :aria-label="r.label + '侧路段名称'" />
                        </div>
                      </div>
                      <p class="roadseg-side-tip">至少选择 2 个路段以构成路口；名称将用于画布标注与配置导出。</p>
                    </aside>
                  </div>
                  <div v-else-if="channelStep === 1 || channelStep === 2 || channelStep === 3" class="lane-wrap">
                    <div ref="laneCanvasEl" class="lane-canvas">
                      <svg class="lane-svg" :viewBox="laneVBStr" :style="laneSvgSize" role="img" aria-label="车道配置画布">
                        <path
                          v-for="(d, i) in laneCurbs()"
                          :key="'cb' + i"
                          class="ln-edge"
                          :d="d"
                          fill="none"
                        />
                        <g
                          v-for="r in laneRoads"
                          :key="r.key"
                          class="ln-road"
                          :transform="`rotate(${r.deg} ${ROAD_CX} ${ROAD_CY}) translate(0 ${-laneOffset(r)})`"
                        >
                          <line v-if="r.inLanes > 0" class="ln-edge" :x1="ROAD_CX - r.inLanes * LANE_W" :y1="LANE_Y0" :x2="ROAD_CX - r.inLanes * LANE_W" :y2="LANE_Y1" />
                          <line v-if="r.outLanes > 0" class="ln-edge" :x1="ROAD_CX + r.outLanes * LANE_W" :y1="LANE_Y0" :x2="ROAD_CX + r.outLanes * LANE_W" :y2="LANE_Y1" />
                          <line class="ln-yellow" :x1="ROAD_CX" :y1="LANE_Y0" :x2="ROAD_CX" :y2="LANE_Y1 - 26" />
                          <line
                            v-for="i in r.inLanes - 1"
                            :key="'si' + i"
                            class="ln-sep"
                            :x1="ROAD_CX - r.inLanes * LANE_W + i * LANE_W"
                            :y1="LANE_Y0"
                            :x2="ROAD_CX - r.inLanes * LANE_W + i * LANE_W"
                            :y2="LANE_Y1 - 26"
                          />
                          <line v-if="r.inLanes > 0" class="ln-stop" :x1="ROAD_CX - r.inLanes * LANE_W" :y1="LANE_Y1 - 26" :x2="ROAD_CX" :y2="LANE_Y1 - 26" />
                          <path
                            v-for="i in r.inLanes"
                            :key="'ar' + i"
                            class="ln-arrow"
                            :d="laneTurnArrowPath(ROAD_CX - r.inLanes * LANE_W + (i - 0.5) * LANE_W, laneTurnsOf(r, i - 1))"
                          />
                          <template v-for="i in r.inLanes" :key="'w' + i">
                            <path
                              v-if="laneWaitStraight(r, i - 1)"
                              class="ln-wait"
                              :d="straightWaitPath(r, i - 1)"
                            />
                            <path
                              v-if="laneWaitLeft(r, i - 1)"
                              class="ln-wait ln-wait-left"
                              :d="leftWaitSides(r, i - 1)"
                            />
                            <path
                              v-if="laneWaitLeft(r, i - 1)"
                              class="ln-wait-cap"
                              :d="leftWaitCap(r, i - 1)"
                            />
                          </template>
                          <template v-if="channelStep === 1">
                            <rect
                              v-for="i in r.inLanes"
                              :key="'hit' + i"
                              class="lane-hit"
                              :x="ROAD_CX - r.inLanes * LANE_W + (i - 1) * LANE_W"
                              :y="LANE_Y0"
                              :width="LANE_W"
                              :height="LANE_Y1 - LANE_Y0"
                              @click="openLaneModal(r, i - 1)"
                            >
                              <title>{{ r.name || r.label }} · 进口道 第 {{ i }} 条 · 点击设置转向</title>
                            </rect>
                          </template>
                          <line
                            v-for="i in r.outLanes - 1"
                            :key="'so' + i"
                            class="ln-sep-out"
                            :x1="ROAD_CX + i * LANE_W"
                            :y1="LANE_Y0"
                            :x2="ROAD_CX + i * LANE_W"
                            :y2="LANE_Y1"
                          />
                          <!-- 行人过街斑马线：竖向等距条纹；按 pedMode 渲染 1 段（一次）或 2 段（二次） -->
                          <template v-for="stripe in crosswalkStripes(r)" :key="'cw-' + stripe.seg">
                            <rect
                              v-for="(s, i) in stripe.stripes"
                              :key="'cw' + stripe.seg + '-' + i"
                              class="ln-cw-stripe"
                              :x="s.x" :y="s.y"
                              :width="s.w" :height="s.h"
                            />
                          </template>
                          <!-- 二次过街：中央安全岛分界（两段斑马线在路口中线处断开） -->
                          <g v-if="pedModeOf(r) === 'two'" class="ln-cw-island">
                            <line class="ln-cw-split"
                              :x1="ROAD_CX - 2" :y1="CROSS_Y0 - 3"
                              :x2="ROAD_CX - 2" :y2="CROSS_Y1 + 3" />
                            <line class="ln-cw-split"
                              :x1="ROAD_CX + 2" :y1="CROSS_Y0 - 3"
                              :x2="ROAD_CX + 2" :y2="CROSS_Y1 + 3" />
                            <rect class="ln-cw-island-dot"
                              :x="ROAD_CX - 3" :y="(CROSS_Y0 + CROSS_Y1) / 2 - 3"
                              width="6" height="6" rx="1" />
                          </g>
                          <template v-if="channelStep === 1 && (r.inLanes + r.outLanes) > 0">
                            <g
                              class="lane-btn cw-btn"
                              :class="{ plus: pedModeOf(r) === 'single', minus: pedModeOf(r) === 'two' }"
                              :transform="`rotate(${-r.deg} ${ROAD_CX} ${CROSS_Y1 + 14})`"
                              @click="setPedMode(r.key, pedModeOf(r) === 'single' ? 'two' : 'single')"
                            >
                              <rect :x="ROAD_CX - 11" :y="CROSS_Y1 + 14 - 11" width="22" height="22" rx="3" />
                              <text :x="ROAD_CX" :y="CROSS_Y1 + 15" text-anchor="middle" dominant-baseline="middle">{{ pedModeOf(r) === 'single' ? '+' : '−' }}</text>
                              <title>{{ pedModeOf(r) === 'single' ? '切换为二次过街（拆分为进 / 出口两段）' : '切回一次过街（铺满进 / 出口道）' }}</title>
                            </g>
                          </template>
                          <template v-if="channelStep === 1">
                            <g
                              v-for="b in laneButtons(r)"
                              :key="b.id"
                              class="lane-btn"
                              :class="{ plus: b.delta > 0, minus: b.delta < 0 }"
                              :transform="`rotate(${-r.deg} ${b.x} ${b.y})`"
                              @click="adjustLanes(r.key, b.side, b.delta)"
                            >
                              <rect :x="b.x - 11" :y="b.y - 11" width="22" height="22" rx="3" />
                              <text :x="b.x" :y="b.y + 1" text-anchor="middle" dominant-baseline="middle">{{ b.delta > 0 ? '+' : '−' }}</text>
                            </g>
                          </template>
                          <template v-if="channelStep === 2">
                            <g
                              v-for="s in roadSlots(r)"
                              :key="'sl' + s.key"
                              :transform="`rotate(${-r.deg} ${s.x} ${s.y})`"
                            >
                              <g
                                v-if="detAtSlot(r, s)"
                                class="det-ico"
                                @click.stop="openDetModal(detAtSlot(r, s).uid)"
                              >
                                <rect
                                  :x="s.x - 9"
                                  :y="s.y - 8"
                                  width="18"
                                  height="16"
                                  rx="3"
                                  :stroke="detType(s.type).color"
                                />
                                <text
                                  :x="s.x"
                                  :y="s.y"
                                  text-anchor="middle"
                                  dominant-baseline="central"
                                  class="det-ico-num"
                                  :font-size="detNoSize(detAtSlot(r, s).no)"
                                  :fill="detType(s.type).color"
                                >{{ detAtSlot(r, s).no }}</text>
                                <title>{{ detAtSlot(r, s).no }} 号 · {{ detType(s.type).label }} · {{ detPosLabel(detAtSlot(r, s)) }} · 点击设置</title>
                              </g>
                              <g v-else class="det-add" @click.stop="addAtSlot(r, s)">
                                <circle :cx="s.x" :cy="s.y" r="8" />
                                <path :d="`M ${s.x - 3.5} ${s.y} L ${s.x + 3.5} ${s.y} M ${s.x} ${s.y - 3.5} L ${s.x} ${s.y + 3.5}`" />
                                <title>添加{{ detType(s.type).label }} · {{ detPosShort({ type: s.type, side: s.side }) }} · 自动编号</title>
                              </g>
                            </g>
                          </template>
                          <template v-if="channelStep === 3">
                            <g v-for="s in lightSlots(r)" :key="'lt' + s.key">
                              <template v-for="(h, hi) in s.heads" :key="'lh' + hi">
                                <g :transform="headTransform(r, s, h)">
                                  <template v-for="d in [lightAtSlot(r, s)]" :key="'ld' + s.key">
                                    <g v-if="d" class="det-ico" @click.stop="openLightModal(d.uid)">
                                      <rect
                                        :x="h.x - 6.5"
                                        :y="h.y - lightHouseH() / 2"
                                        width="13"
                                        :height="lightHouseH()"
                                        rx="2"
                                        stroke="rgba(210,235,255,0.55)"
                                      />
                                      <g :transform="numTransform(r, d, h.x, h.y - 5.5)">
                                        <text
                                          :x="h.x"
                                          :y="h.y - 5.5"
                                          text-anchor="middle"
                                          dominant-baseline="central"
                                          class="det-ico-num"
                                          :font-size="detNoSize(d.no)"
                                          :fill="lightColor(d)"
                                        >{{ d.no }}</text>
                                      </g>
                                      <circle v-if="d.kind === 'motor' && d.type === 'disc'" :cx="h.x" :cy="h.y + 5.5" r="3.4" fill="#2fd68a" />
                                      <path v-else-if="d.kind === 'motor'" :d="lightArrowPath(h.x, h.y + 5.5, d.type)" stroke="#2fd68a" class="lg-lamp" />
                                      <template v-else>
                                        <circle :cx="h.x" :cy="h.y + 2.5" r="1.3" fill="#2fd68a" />
                                        <path :d="pedWalkPath(h.x, h.y + 5.5)" stroke="#2fd68a" class="lg-lamp" />
                                      </template>
                                      <title>{{ d.no }} 号 · {{ lightKindLabel(d) }} · {{ lightTypeLabel(d) }} · {{ lightPosLabel(d) }} · 点击设置</title>
                                    </g>
                                    <g v-else class="det-add" @click.stop="addLightAtSlot(r, s)">
                                      <circle :cx="h.x" :cy="h.y" r="8" />
                                      <path :d="`M ${h.x - 3.5} ${h.y} L ${h.x + 3.5} ${h.y} M ${h.x} ${h.y - 3.5} L ${h.x} ${h.y + 3.5}`" />
                                      <title>{{ lightSlotHint(s) }}</title>
                                    </g>
                                  </template>
                                </g>
                              </template>
                            </g>
                          </template>
                        </g>
                      </svg>
                    </div>
                    <p v-if="channelStep === 1" class="lane-hint">提示：进口道 / 出口道最外侧的 + / − 可增减该侧车道（0–6 条，每个路段至少保留 1 条车道）；车道过多时画布出现滚动条</p>
                    <p v-else-if="channelStep === 2" class="lane-hint">提示：点击车道内虚线"+"添加检测器并自动编号；点击检测器图标弹窗修改编号或删除；编号 1–999，路口内唯一</p>
                    <p v-else class="lane-hint">提示：点击进口道人行道前 / 行人过街端点虚线"+"弹窗选择灯类型并自动编号；点击灯头弹窗修改灯类型 / 编号或删除；灯组编号 1–99，路口内唯一</p>
                  </div>
                  <div v-else class="placeholder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></svg>
                    <span>「{{ channelCurrent.title }}」配置内容建设中</span>
                  </div>
                </div>
                <div class="ch-foot">
                  <button class="btn-step" :disabled="channelIsFirst" @click="prevChannelStep">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
                    上一步
                  </button>
                  <span class="ch-progress">{{ channelStep + 1 }} / {{ CHANNEL_STEPS.length }}</span>
                  <button v-if="!channelIsLast" class="btn-step primary" @click="nextChannelStep">
                    下一步
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
                  </button>
                  <span v-else class="ch-done-tip">渠化四步配置流程已完成</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <footer class="cfg-foot">
        <button class="btn-ghost" @click="emit('close')">关闭</button>
        <div class="foot-nav">
          <button class="btn-step" :disabled="isFirst" @click="prevStep">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
            上一步
          </button>
          <span class="foot-progress">{{ activeStep + 1 }} / {{ STEPS.length }}</span>
          <button v-if="!isLast" class="btn-step primary" @click="nextStep">
            下一步
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>
          </button>
          <button v-else class="btn-step primary" @click="finish">
            完成
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>
          </button>
        </div>
      </footer>

      <transition name="lane-modal-pop">
        <div v-if="laneModal.open" class="lane-modal-mask" @click.self="cancelLaneModal">
          <div class="lane-modal" role="dialog" aria-modal="true" aria-label="车道设置">
            <header class="lm-head">
              <div>
                <h3 class="lm-title">车道设置</h3>
                <p class="lm-sub">{{ laneModal.roadName }} · 进口道 第 {{ laneModal.index + 1 }} 条</p>
              </div>
              <button class="lm-close" title="关闭" @click="cancelLaneModal">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
            </header>

            <div class="lm-body">
              <fieldset class="lm-field">
                <legend>转向类型（可多选，组合后回显）</legend>
                <div class="lm-turns">
                  <label v-for="t in TURN_TYPES" :key="t.key" class="lm-turn" :class="{ on: laneModal.turns.indexOf(t.key) >= 0 }">
                    <span class="lm-turn-ico">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="turnIconPath(t.key)" /></svg>
                    </span>
                    <span class="lm-check">
                      <input type="checkbox" :checked="laneModal.turns.indexOf(t.key) >= 0" @change="toggleLaneTurn(t.key)" />
                      <span class="lm-box"></span>
                      <span class="lm-label">{{ t.label }}</span>
                    </span>
                  </label>
                </div>
                <div class="lm-combo">
                  <span class="lm-combo-ico">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <path v-for="t in laneModal.turns" :key="t" :d="turnIconPath(t)" />
                    </svg>
                  </span>
                  <span class="lm-combo-text">组合转向：{{ laneModalComboLabel }}</span>
                </div>
              </fieldset>

              <fieldset class="lm-field">
                <legend>待行区设置</legend>
                <div class="lm-waits">
                  <label class="lm-wait" :class="{ on: laneModal.waitZone, disabled: !laneModalCanWait }">
                    <span class="lm-wait-ico dashed">
                      <svg v-if="laneModalWaitType === 'left'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20 L12 9 Q12 6 9 6 L5 6 M8 3 L5 6 L8 9" /></svg>
                      <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20 L12 5 M8 9 L12 5 L16 9" /></svg>
                    </span>
                    <span class="lm-check">
                      <input type="checkbox" :disabled="!laneModalCanWait" v-model="laneModal.waitZone" />
                      <span class="lm-box"></span>
                      <span class="lm-label">{{ laneModalWaitLabel }}</span>
                    </span>
                  </label>
                </div>
                <p v-if="laneModalCanWait" class="lm-hint">已识别为{{ laneModalWaitLabel }}，勾选后启用待行区。</p>
                <p v-else class="lm-hint">仅单一左转或单一直行车道支持待行区；当前组合 / 掉头 / 右转不支持。</p>
              </fieldset>
            </div>

            <footer class="lm-foot">
              <button class="btn-step primary" @click="confirmLaneModal">确定</button>
              <button class="btn-step" @click="cancelLaneModal">取消</button>
            </footer>
          </div>
        </div>
      </transition>

      <transition name="lane-modal-pop">
        <div v-if="detModal.open" class="lane-modal-mask" @click.self="cancelDetModal">
          <div class="lane-modal dn-modal" role="dialog" aria-modal="true" aria-label="检测器设置">
            <header class="lm-head">
              <div>
                <h3 class="lm-title">检测器设置</h3>
                <p v-if="detModalDet" class="lm-sub">{{ detPosLabel(detModalDet) }}</p>
              </div>
              <button class="lm-close" title="关闭" @click="cancelDetModal">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
            </header>

            <div v-if="detModalDet" class="lm-body">
              <div class="dn-type-row">
                <span class="dn-badge" :style="{ background: detType(detModalDet.type).color }">
                  {{ detCategory(detModalDet.type) }} · {{ detType(detModalDet.type).label }}
                </span>
                <span class="dn-pos">{{ detPosShort(detModalDet) }}</span>
              </div>
              <label class="dn-field">
                <span class="flabel">检测器号（1–999，共生路口组内唯一，未占用可自行修改）</span>
                <input
                  class="finput dn-input"
                  :value="detModal.no"
                  inputmode="numeric"
                  maxlength="3"
                  aria-label="检测器号"
                  @input="onDetModalInput"
                  @keyup.enter="confirmDetModal"
                />
              </label>
              <label class="dn-field">
                <span class="flabel">流量采集周期（0–65535 秒）</span>
                <input
                  class="finput dn-input"
                  :value="detModal.flow"
                  inputmode="numeric"
                  maxlength="5"
                  aria-label="流量采集周期"
                  @input="onDetModalPeriodInput($event, 'flow')"
                  @keyup.enter="confirmDetModal"
                />
              </label>
              <label class="dn-field">
                <span class="flabel">占有率采集周期（0–65535 秒）</span>
                <input
                  class="finput dn-input"
                  :value="detModal.occ"
                  inputmode="numeric"
                  maxlength="5"
                  aria-label="占有率采集周期"
                  @input="onDetModalPeriodInput($event, 'occ')"
                  @keyup.enter="confirmDetModal"
                />
              </label>
              <label class="dn-field">
                <span class="flabel">关联相位号（0–999，0=未关联）</span>
                <input
                  class="finput dn-input"
                  :value="detModal.phase"
                  inputmode="numeric"
                  maxlength="3"
                  aria-label="关联相位号"
                  @input="onDetModalPhaseInput"
                  @keyup.enter="confirmDetModal"
                />
              </label>
            </div>

            <footer class="lm-foot">
              <button class="btn-step dn-del" @click="deleteDetModal">删除检测器</button>
              <span class="dn-foot-spacer"></span>
              <button class="btn-step" @click="cancelDetModal">取消</button>
              <button class="btn-step primary" @click="confirmDetModal">确定</button>
            </footer>
          </div>
        </div>
      </transition>

      <transition name="lane-modal-pop">
        <div v-if="lightModal.open" class="lane-modal-mask" @click.self="cancelLightModal">
          <div class="lane-modal dn-modal" role="dialog" aria-modal="true" :aria-label="lightModal.uid == null ? '添加信号灯' : '灯组设置'">
            <header class="lm-head">
              <div>
                <h3 class="lm-title">{{ lightModal.uid == null ? '添加信号灯' : '灯组设置' }}</h3>
                <p v-if="lightModalLight" class="lm-sub">{{ lightPosLabel(lightModalLight) }}</p>
              </div>
              <button class="lm-close" title="关闭" @click="cancelLightModal">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
            </header>

            <div v-if="lightModalLight" class="lm-body">
              <div class="dn-type-row">
                <span class="dn-badge" :style="{ background: lightModalLight.kind === 'ped' ? PED_COLOR : motorType(lightModal.type).color }">
                  {{ lightKindLabel(lightModalLight) }}
                </span>
                <span class="dn-pos">
                  {{ lightModalLight.kind === 'ped'
                    ? (lightModalLight.group === 'single' ? '一次过街 · 两端灯头同编号' : '二次过街 · 组内两灯头同编号')
                    : '进口道 · 人行道前' }}
                </span>
              </div>
              <fieldset v-if="lightModalLight.kind === 'motor'" class="lm-field">
                <legend>灯类型（车道转向）</legend>
                <div class="lg-types">
                  <button
                    v-for="t in MOTOR_TYPES"
                    :key="t.key"
                    type="button"
                    class="lg-type-btn"
                    :class="{ on: lightModal.type === t.key }"
                    @click="setLightModalType(t.key)"
                  >
                    <svg v-if="t.key === 'disc'" class="lg-type-ico" viewBox="0 0 24 24" aria-hidden="true">
                      <circle cx="12" cy="5.5" r="3" fill="#ff4d4f" />
                      <circle cx="12" cy="12" r="3" fill="#f5b800" />
                      <circle cx="12" cy="18.5" r="3" fill="#2fd68a" />
                    </svg>
                    <svg v-else class="lg-type-ico" viewBox="0 0 24 24" aria-hidden="true">
                      <path :d="turnIconPath(t.key)" fill="none" :stroke="t.color" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    {{ t.label }}
                  </button>
                </div>
              </fieldset>
              <fieldset v-if="lightModalLight.kind === 'motor'" class="lm-field lg-lanes">
                <legend>控制车道（多选）</legend>
                <p class="lg-lanes-hint">所在路段：{{ lightModalLight.roadKey ? roadLabel(lightModalLight.roadKey) : '--' }}；切换灯类型后会自动按规则预填</p>
                <div v-if="lanesOfRoad(lightModalLight.roadKey).length" class="lg-lanes-list">
                  <label
                    v-for="ln in lanesOfRoad(lightModalLight.roadKey)"
                    :key="ln.lane_no"
                    class="lg-lane"
                    :class="{ on: lightModal.laneNos.indexOf(ln.lane_no) >= 0, out: ln.attr === 1 }"
                  >
                    <span class="lg-lane-check">
                      <input
                        type="checkbox"
                        :checked="lightModal.laneNos.indexOf(ln.lane_no) >= 0"
                        @change="toggleLaneNo(ln.lane_no)"
                      />
                      <span class="lm-box"></span>
                    </span>
                    <span class="lg-lane-no">No.{{ ln.lane_no }}</span>
                    <span class="lg-lane-attr">{{ ln.attr === 1 ? '出口' : '进口' }}</span>
                    <span class="lg-lane-turns">
                      <svg v-for="t in ln.turns" :key="t" class="lg-lane-turn-ico" viewBox="0 0 24 24" aria-hidden="true">
                        <path :d="turnIconPath(t)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                      <span v-if="!ln.turns.length" class="lg-lane-turn-empty">—</span>
                    </span>
                  </label>
                </div>
                <p v-else class="lg-lanes-empty">该方向暂无车道，请先在「车道配置」步骤完成设置</p>
              </fieldset>
              <label v-if="lightModalLight.kind === 'motor'" class="dn-field">
                <span class="flabel">灯组转向（1–15，随灯类型/控制车道自动推导，可修改）</span>
                <select class="fselect" style="width: 100%;" v-model.number="lightModal.turn" aria-label="灯组转向">
                  <option v-for="o in LG_TURN_OPTIONS" :key="o.code" :value="o.code">{{ o.code }} · {{ o.label }}</option>
                </select>
              </label>
              <label class="dn-field">
                <span class="flabel">灯组编号（1–99，共生路口组内唯一，未占用可自行修改）</span>
                <input
                  class="finput dn-input"
                  :value="lightModal.no"
                  inputmode="numeric"
                  maxlength="2"
                  aria-label="灯组编号"
                  @input="onLightModalInput"
                  @keyup.enter="confirmLightModal"
                />
              </label>
            </div>

            <footer class="lm-foot">
              <button v-if="lightModal.uid != null" class="btn-step dn-del" @click="deleteLightModal">删除信号灯</button>
              <span class="dn-foot-spacer"></span>
              <button class="btn-step" @click="cancelLightModal">取消</button>
              <button class="btn-step primary" @click="confirmLightModal">确定</button>
            </footer>
          </div>
        </div>
      </transition>

      <transition name="toast-pop">
        <div v-if="toastVisible" class="cfg-toast" :class="toastType" role="status" aria-live="polite">
          <svg v-if="toastType === 'success'" class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
          <svg v-else class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>
          <span>{{ toastMsg }}</span>
        </div>
      </transition>
    </section>
  </transition>
  </Teleport>
</template>

<style scoped>
.config-page {
  position: fixed; inset: 0; z-index: 8000;
  display: flex; flex-direction: column;
  background:
    radial-gradient(720px 220px at 18% 0%, rgba(80, 206, 255, 0.16), transparent 68%),
    linear-gradient(180deg, #06344e 0%, #04283f 46%, #021c30 100%);
  font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif;
  color: #d7e6f0;
}

.cfg-fade-enter-active, .cfg-fade-leave-active { transition: opacity 0.28s ease; }
.cfg-fade-enter-from, .cfg-fade-leave-to { opacity: 0; }

/* === Head === */
.cfg-head {
  position: relative; display: flex; align-items: center; gap: 12px;
  height: 48px; padding: 0 16px; flex-shrink: 0;
  border-bottom: 1px solid rgba(148, 200, 235, 0.14);
  background: transparent;
}
.cfg-head::before {
  content: '';
  position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, rgba(53, 182, 255, 0), rgba(126, 220, 255, 0.9) 50%, rgba(53, 182, 255, 0));
  pointer-events: none;
}
.head-title { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.head-title h2 {
  margin: 0; font-size: 15px; font-weight: 600;
  color: #f2f7fb; letter-spacing: 0.4px;
}
.head-sub {
  font-size: 13px; color: #9ec4d8;
  padding-left: 10px;
  border-left: 1px solid rgba(148, 200, 235, 0.28);
}
.btn-close {
  position: relative; z-index: 2;
  margin-left: auto; background: transparent;
  border: 1px solid rgba(148, 200, 235, 0.35);
  color: #d5e6f0; cursor: pointer;
  width: 28px; height: 28px; border-radius: 2px;
  display: flex; align-items: center; justify-content: center;
}
.btn-close:hover { border-color: #8fd0ee; color: #fff; background: rgba(53, 182, 255, 0.08); }
.btn-close svg { width: 14px; height: 14px; }

/* === Step tabs：三站进程牌，完成段点亮连线 === */
.cfg-steps {
  display: flex; align-items: stretch; gap: 0;
  padding: 12px 20px 14px; flex-shrink: 0;
}
.step-tab {
  position: relative; flex: 1;
  display: flex; flex-direction: row; align-items: center; gap: 12px;
  min-width: 0; height: 52px; padding: 0 14px;
  background: rgba(2, 16, 30, 0.42);
  border: 1px solid rgba(111, 196, 230, 0.22);
  border-radius: 2px;
  cursor: pointer; font-family: inherit; text-align: left;
}
.step-tab + .step-tab { margin-left: 36px; }
.step-tab + .step-tab::before {
  content: '';
  position: absolute; left: -36px; top: 50%;
  width: 36px; height: 2px;
  background: rgba(111, 196, 230, 0.28);
}
.step-tab.done + .step-tab::before { background: #3aa4d4; }
.step-index {
  display: inline-flex; align-items: center; justify-content: center;
  width: 40px; height: 28px; flex-shrink: 0;
  font-family: Bahnschrift, 'DIN Alternate', Consolas, monospace;
  font-size: 15px; font-weight: 600; letter-spacing: 0;
  color: #8eacbf;
  background: rgba(4, 24, 40, 0.9);
  border: 1px solid rgba(111, 196, 230, 0.28);
  border-radius: 2px;
}
.step-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.step-kicker { font-size: 11px; color: #7f9eb3; line-height: 1.2; }
.step-title { font-size: 14px; color: #c5d7e4; line-height: 1.2; white-space: nowrap; }
.step-tab:hover { border-color: rgba(126, 220, 255, 0.45); }
.step-tab:hover .step-title { color: #f2f7fb; }
.step-tab.active {
  border-color: rgba(126, 220, 255, 0.75);
  background: rgba(16, 64, 96, 0.55);
}
.step-tab.active .step-index {
  background: #1a6fa8; border-color: #1a6fa8; color: #fff;
}
.step-tab.active .step-kicker { color: #9ed8f2; }
.step-tab.active .step-title { color: #f2f7fb; font-weight: 600; }
.step-tab.done .step-index {
  color: #d8fff0;
  background: #0d6a50;
  border-color: #1f8f6e;
}
.step-tab.done .step-title { color: #d5e6f0; }
.tick { width: 14px; height: 14px; }

/* === Body === */
.cfg-body { flex: 1; overflow: auto; padding: 0 16px 12px; }
.cfg-body:not(.cfg-body-fill) {
  display: flex; flex-direction: column; overflow: hidden;
}
.cfg-body-fill { display: flex; flex-direction: column; overflow: hidden; }
.cfg-body-fill .step-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; width: 100%; max-width: 1333px; }
.cfg-body-fill .step-fill { flex: 1; min-height: 0; height: auto; }
.step-panel {
  max-width: none; width: 100%; margin: 0 auto;
  border: none; border-radius: 0;
  background: transparent;
  box-shadow: none;
  overflow: hidden;
}
.cfg-body:not(.cfg-body-fill) .step-panel {
  flex: 1; min-height: 0; display: flex; flex-direction: column;
}
.step-panel-head {
  display: flex; align-items: center; gap: 12px;
  padding: 0 0 12px; border-bottom: none;
  background: none;
}
.step-panel-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: #f2f7fb; letter-spacing: 0.3px; }
.btn-save {
  margin-left: auto; display: flex; align-items: center; gap: 6px;
  height: 32px; background: #1a6fa8;
  border: 1px solid #1a6fa8; color: #fff; cursor: pointer;
  font-size: 13px; font-family: inherit; letter-spacing: 0.4px;
  padding: 0 14px; border-radius: 2px;
}
.btn-save:hover:not(:disabled) { background: #2a8bd0; }
.btn-save:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-save svg { width: 15px; height: 15px; }
.save-spin {
  width: 14px; height: 14px; border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35); border-top-color: #fff;
  animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.step-content { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 0; }

/* === Signal form === */
.sibling-note {
  display: flex; align-items: center; gap: 8px;
  margin-bottom: 14px; padding: 8px 12px;
  background: rgba(2, 14, 26, 0.35);
  border: 1px solid rgba(214, 168, 74, 0.35);
  border-left: 3px solid #d6a84a;
  border-radius: 2px;
  font-size: 12px; color: #f0d7a4; letter-spacing: 0;
}
.sibling-note svg { width: 16px; height: 16px; flex-shrink: 0; color: #ffcb57; }
.sibling-note b { color: #fff3d6; font-family: 'Courier New', monospace; letter-spacing: 1px; }
.signal-form { flex: 1; min-height: 0; width: 100%; display: flex; flex-direction: column; }
.signal-layout {
  flex: 1; min-height: 0;
  display: grid; grid-template-columns: 460px minmax(0, 1fr);
  gap: 14px; align-items: stretch;
}
.signal-fields {
  align-self: start;
  width: 100%;
  max-height: 100%;
  min-width: 0;
  overflow: auto;
  padding: 12px;
  border: 1px solid rgba(111, 196, 230, 0.18);
  border-radius: 2px;
  background: rgba(2, 14, 26, 0.28);
}
.signal-map { min-width: 0; min-height: 0; display: flex; }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; align-content: start; }
.field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.field.span2 { grid-column: 1 / -1; }
.flabel { font-size: 12px; color: #c5d7e4; letter-spacing: 0; line-height: 1.2; }
.finput, .fselect {
  box-sizing: border-box; width: 100%; height: 32px;
  background: rgba(2, 14, 26, 0.55);
  border: 1px solid rgba(130, 170, 198, 0.32);
  color: #e7f2f8; font-size: 13px; font-family: inherit;
  padding: 0 8px; outline: none; border-radius: 2px;
}
.finput:focus, .fselect:focus { border-color: #3aa4d4; box-shadow: none; }
/* 只读展示字段（V1.30 协议只读项：供应商 / 三个版本号 / 路口序号） */
.finput:disabled, .fselect:disabled { opacity: 0.55; cursor: not-allowed; color: rgba(216, 244, 255, 0.75); }
/* 日期时间控件：暗色配色，避免原生日历图标/面板刺白 */
input[type="datetime-local"].finput { color-scheme: dark; }
.finput::placeholder { color: rgba(255, 255, 255, 0.25); }
.fselect { appearance: none; cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236fd8ff' stroke-width='2'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: right 10px center; background-size: 12px; padding-right: 30px;
}
.fselect option { background: #06182e; color: #bfe2f5; }

/* === Nested map === */
.map-block {
  flex: 1; display: flex; flex-direction: column; min-height: 0; height: 100%;
  border: 1px solid rgba(111, 196, 230, 0.22); border-radius: 2px; overflow: hidden;
  background: rgba(2, 14, 26, 0.35);
}
.map-block-head {
  display: flex; align-items: baseline; gap: 12px; flex-shrink: 0;
  padding: 8px 12px; background: rgba(4, 24, 40, 0.65);
  border-bottom: 1px solid rgba(148, 200, 235, 0.12);
}
.mb-title { font-size: 13px; color: #d5e6f0; letter-spacing: 0; }
.mb-tip { font-size: 12px; color: #8eacbf; letter-spacing: 0; }
.map-stage { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.map-find {
  position: absolute; top: 8px; left: 8px; z-index: 5; width: 240px;
}
.map-find-input {
  box-sizing: border-box; width: 100%; height: 32px;
  background: rgba(2, 14, 26, 0.92);
  border: 1px solid rgba(130, 170, 198, 0.45);
  color: #e7f2f8; font-size: 13px; font-family: inherit;
  padding: 0 8px; outline: none; border-radius: 2px;
}
.map-find-input:focus { border-color: #3aa4d4; box-shadow: none; }
.map-find-input::placeholder { color: rgba(255, 255, 255, 0.35); }
.map-find-list {
  list-style: none; margin: 2px 0 0; padding: 2px 0;
  background: rgba(4, 22, 36, 0.96);
  border: 1px solid rgba(130, 170, 198, 0.4);
  border-radius: 2px; max-height: 248px; overflow: auto;
}
.map-find-list li {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 8px; cursor: pointer; min-width: 0;
}
.map-find-list li.active { background: rgba(53, 182, 255, 0.18); }
.map-find-name {
  flex: 1; min-width: 0; font-size: 13px; color: #e7f2f8;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.map-find-kind { flex-shrink: 0; font-size: 12px; color: #8eacbf; }
.map-find-empty {
  margin-top: 2px; padding: 7px 8px; font-size: 12px; color: #8eacbf;
  background: rgba(4, 22, 36, 0.96);
  border: 1px solid rgba(130, 170, 198, 0.4); border-radius: 2px;
}
.nested-map {
  width: 100%; flex: 1; min-height: 0;
  background:
    radial-gradient(1100px 620px at 28% 16%, rgba(64, 200, 255, 0.13), transparent 60%),
    radial-gradient(900px 560px at 86% 92%, rgba(24, 130, 220, 0.16), transparent 62%),
    linear-gradient(178deg, #021425 0%, #05293f 46%, #073a58 76%, #021a2e 100%);
}

/* === Placeholder (steps 2-4) === */
.placeholder {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px;
  min-height: 320px; color: rgba(53, 182, 255, 0.35); font-size: 13px; letter-spacing: 2px;
}
.placeholder svg { width: 56px; height: 56px; opacity: 0.5; }

/* === Channel wizard (step 3: 4 sub-steps, arrow guided) === */
.step-fill { display: flex; flex-direction: column; padding: 4px 0 0; }
.step-fill .channel-wizard { flex: 1; min-height: 0; }
.channel-wizard { display: flex; flex-direction: column; gap: 12px; }
.ch-steps {
  display: flex; align-items: center; gap: 16px;
  padding: 4px 4px 2px;
}
.ch-rail {
  position: relative;
  flex: 1; min-width: 0;
  display: flex; align-items: flex-start; justify-content: space-between;
  padding: 2px 6px 0;
}
.ch-rail-line {
  position: absolute;
  left: 48px; right: 48px; top: 17px;
  height: 2px;
  background: rgba(111, 196, 230, 0.28);
}
.ch-rail-fill { height: 100%; background: #3aa4d4; }
.ch-steps .btn-save { flex-shrink: 0; align-self: center; }
.ch-step {
  position: relative; z-index: 1;
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  min-width: 88px; padding: 0;
  background: transparent; border: none; border-radius: 0;
  color: #8eacbf; font-family: inherit; cursor: pointer;
}
.ch-step:hover { color: #d5e6f0; }
.ch-index {
  display: flex; align-items: center; justify-content: center;
  width: 32px; height: 32px; flex-shrink: 0; border-radius: 50%;
  border: 2px solid rgba(111, 196, 230, 0.4);
  background: #06344e;
  font-family: Bahnschrift, 'DIN Alternate', Consolas, monospace;
  font-size: 13px; font-weight: 600; letter-spacing: 0;
}
.ch-title { font-size: 13px; letter-spacing: 0; white-space: nowrap; }
.ch-step.active { color: #f2f7fb; }
.ch-step.active .ch-index {
  background: #1a6fa8;
  border-color: #8fd4f5;
  color: #fff;
  box-shadow: 0 0 0 4px rgba(58, 164, 212, 0.22);
}
.ch-step.active .ch-title { font-weight: 600; }
.ch-step.done { color: #d5e6f0; }
.ch-step.done .ch-index {
  background: #0d6a50;
  border-color: #3dcc9a;
  color: #fff;
}
.ch-step .tick { width: 14px; height: 14px; }

.ch-panel {
  display: flex; flex-direction: column; flex: 1; min-height: 0;
  border: 1px solid rgba(111, 196, 230, 0.22); border-radius: 2px;
  background: rgba(2, 14, 26, 0.28); overflow: hidden;
}
.ch-body { flex: 1; min-height: 0; display: flex; padding: 12px 16px; }
.ch-body .placeholder { min-height: 260px; width: 100%; }
.ch-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 14px;
  padding: 10px 16px; border-top: 1px solid rgba(53, 182, 255, 0.12); background: rgba(2, 10, 20, 0.40);
}
.ch-progress {
  font-size: 12px; color: rgba(53, 182, 255, 0.5);
  font-family: 'Courier New', monospace; letter-spacing: 1px;
}
.ch-done-tip { font-size: 12px; color: rgba(53, 182, 255, 0.7); letter-spacing: 1px; }

/* === Channel step 1: 路段配置 === */
.roadseg { display: grid; grid-template-columns: minmax(0, 1fr) 300px; grid-template-rows: minmax(0, 1fr); gap: 16px; align-items: stretch; width: 100%; min-height: 0; }
.roadseg-canvas {
  display: flex; flex-direction: column; min-height: 0; overflow: hidden; justify-content: center;
  border: 1px solid rgba(111, 196, 230, 0.18); border-radius: 2px;
  background: rgba(2, 14, 26, 0.35); padding: 8px 8px 4px;
}
.roadseg-svg { width: 100%; flex: 1 1 0; min-height: 0; }
.rs-octagon { fill: rgba(24, 94, 143, 0.18); stroke: rgba(53, 182, 255, 0.55); stroke-width: 1.5; }
.rs-center-text { fill: rgba(255, 255, 255, 0.45); font-size: 13px; letter-spacing: 2px; }
.rs-road { cursor: pointer; }
.rs-rect {
  fill: transparent; stroke: rgba(53, 182, 255, 0.35); stroke-width: 1.2; stroke-dasharray: 6 5;
  pointer-events: all; transition: fill 0.2s, stroke 0.2s;
}
.rs-road:hover .rs-rect { stroke: rgba(53, 182, 255, 0.7); fill: rgba(53, 182, 255, 0.06); }
.rs-road.selected .rs-rect {
  stroke: #35b6ff; stroke-dasharray: none; fill: rgba(53, 182, 255, 0.12);
  filter: none;
}
.rs-center-line { stroke: rgba(53, 182, 255, 0.3); stroke-width: 1; stroke-dasharray: 8 6; pointer-events: none; }
.rs-road.selected .rs-center-line { stroke: rgba(53, 182, 255, 0.6); }
.rs-dir-label { fill: rgba(255, 255, 255, 0.4); font-size: 12px; letter-spacing: 2px; pointer-events: none; }
.rs-name-label { fill: #7fc4e8; font-size: 12px; letter-spacing: 1px; pointer-events: none; }
.roadseg-hint { padding: 8px 6px 4px; font-size: 12px; color: #8eacbf; letter-spacing: 0; }
.roadseg-side {
  display: flex; flex-direction: column; min-height: 0; overflow-y: auto;
  border: 1px solid rgba(111, 196, 230, 0.18); border-radius: 2px; background: rgba(2, 14, 26, 0.35);
}
.roadseg-side-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 14px; border-bottom: 1px solid rgba(53, 182, 255, 0.12);
}
.roadseg-side-head h4 { font-size: 14px; font-weight: 600; color: #eaf6ff; letter-spacing: 1px; }
.rd-count {
  padding: 2px 10px; border-radius: 10px; background: rgba(30, 122, 196, 0.25);
  color: #7fc4e8; font-size: 11px; font-family: 'Courier New', monospace; letter-spacing: 1px;
}
.rd-rows { display: flex; flex-direction: column; gap: 6px; padding: 10px 14px; }
.rd-row { display: grid; grid-template-columns: auto auto 1fr; align-items: center; gap: 10px; }
.rd-switch {
  position: relative; width: 36px; height: 18px; padding: 0; flex-shrink: 0;
  border-radius: 9px; border: 1px solid rgba(255, 255, 255, 0.25); background: rgba(255, 255, 255, 0.12);
  cursor: pointer; transition: background 0.2s, border-color 0.2s;
}
.rd-knob {
  position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%;
  background: rgba(255, 255, 255, 0.6); transition: transform 0.2s, background 0.2s;
}
.rd-switch.on { border-color: #35b6ff; background: rgba(53, 182, 255, 0.35); }
.rd-switch.on .rd-knob { transform: translateX(18px); background: #fff; }
.rd-dir {
  min-width: 40px; text-align: center; padding: 3px 8px;
  border: 1px solid rgba(53, 182, 255, 0.25); border-radius: 2px;
  color: rgba(255, 255, 255, 0.65); font-size: 12px; letter-spacing: 1px; transition: color 0.2s, border-color 0.2s;
}
.rd-row.on .rd-dir { border-color: rgba(53, 182, 255, 0.6); color: #7fc4e8; }
.rd-name {
  width: 100%; background: rgba(2, 16, 32, 0.72);
  border: 1px solid rgba(53, 182, 255, 0.25); border-radius: 2px;
  color: #daf1ff; font-size: 12px; font-family: inherit; padding: 5px 10px; outline: none;
  transition: border-color 0.2s, box-shadow 0.2s;
}
.rd-name:focus { border-color: #3aa4d4; box-shadow: none; }
.roadseg-side-tip {
  margin-top: auto; padding: 10px 14px; border-top: 1px solid rgba(53, 182, 255, 0.12);
  font-size: 11px; line-height: 1.6; color: rgba(255, 255, 255, 0.4);
}

/* === Channel step 2: 车道配置 === */
.lane-wrap { position: relative; width: 100%; min-height: 0; display: flex; flex-direction: column; }
.lane-canvas {
  flex: 1; min-height: 480px; overflow: auto; display: flex;
  border: 1px solid rgba(111, 196, 230, 0.18); border-radius: 2px;
  background: rgba(2, 14, 26, 0.35); padding: 8px;
}
.lane-svg { flex: none; margin: auto; display: block; }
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
.lane-btn { cursor: pointer; }
.lane-btn rect { fill: rgba(2, 16, 32, 0.72); stroke: rgba(53, 182, 255, 0.35); stroke-width: 1; transition: stroke 0.2s; }
.lane-btn:hover rect { stroke: #35b6ff; }
.lane-btn text { font-size: 14px; font-weight: 600; font-family: 'Courier New', monospace; }
.lane-btn.plus text { fill: #2fd68a; }
.lane-btn.minus text { fill: #ff7a59; }
.lane-hint { padding: 8px 6px 4px; font-size: 12px; color: #8eacbf; letter-spacing: 0; }

.lane-hit { fill: transparent; cursor: pointer; }
.lane-hit:hover { fill: rgba(53, 182, 255, 0.1); }

/* === Channel step 3: 检测器配置 === */
/* 空槽"+"添加按钮 */
.det-add { cursor: pointer; }
.det-add circle { fill: transparent; stroke: rgba(255, 255, 255, 0.3); stroke-width: 1.2; stroke-dasharray: 3 3; transition: stroke 0.2s; }
.det-add path { stroke: rgba(255, 255, 255, 0.35); stroke-width: 1.4; stroke-linecap: round; transition: stroke 0.2s; }
.det-add:hover circle { stroke: #35b6ff; fill: rgba(53, 182, 255, 0.08); }
.det-add:hover path { stroke: #35b6ff; }
/* 已布设检测器图标：圆角矩形框内居中显示编号（无三横线） */
.det-ico { cursor: pointer; }
.det-ico rect { fill: rgba(2, 16, 32, 0.88); stroke-width: 1.6; transition: filter 0.15s; }
.det-ico:hover rect { filter: brightness(1.35) drop-shadow(0 0 4px currentColor); }
.det-ico-num { font-weight: 700; font-family: 'Courier New', monospace; pointer-events: none; }
.lg-lamp { fill: none; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
/* 检测器设置弹窗 */
.dn-modal { width: 540px; }
.dn-type-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.dn-badge {
  padding: 4px 12px; border-radius: 3px;
  color: #06121f; font-size: 12px; font-weight: 700; letter-spacing: 1px;
}
.dn-pos { font-size: 13px; color: rgba(230, 245, 255, 0.8); letter-spacing: 1px; }
.dn-field { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
.dn-input { width: 100%; font-size: 16px; font-family: 'Courier New', monospace; letter-spacing: 2px; padding: 10px 12px; }
.dn-del { border-color: rgba(255, 122, 89, 0.45); color: #ff9d84; }
.dn-del:hover { border-color: #ff7a59; color: #ff7a59; }
.dn-foot-spacer { flex: 1; }
/* 灯组配置：弹窗内灯类型选择 */
.lg-types { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.lg-type-btn {
  display: flex; align-items: center; justify-content: center; gap: 6px;
  background: rgba(2, 16, 32, 0.66); border: 1px solid rgba(53, 182, 255, 0.25); border-radius: 3px;
  color: rgba(255, 255, 255, 0.6); font-size: 12px; font-family: inherit; letter-spacing: 1px;
  padding: 8px 6px; cursor: pointer; transition: all 0.2s;
}
.lg-type-btn:hover { border-color: rgba(53, 182, 255, 0.5); color: #bfe2f5; }
.lg-type-btn.on { border-color: #35b6ff; color: #eaf6ff; background: rgba(53, 182, 255, 0.12); }
.lg-type-ico { width: 16px; height: 16px; flex-shrink: 0; }

/* ===== 灯组配置：弹窗内「控制车道」多选区（协议 7.15.5） ===== */
.lg-lanes { padding: 12px 14px 14px; }
.lg-lanes-hint {
  margin: 0 0 10px; font-size: 11px; line-height: 1.5;
  color: rgba(53, 182, 255, 0.55); letter-spacing: 0.5px;
}
.lg-lanes-list {
  display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px;
  max-height: 220px; overflow-y: auto; padding-right: 4px;
}
.lg-lanes-list::-webkit-scrollbar { width: 4px; }
.lg-lanes-list::-webkit-scrollbar-thumb { background: rgba(53, 182, 255, 0.2); border-radius: 2px; }
.lg-lane {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 9px; border-radius: 3px; cursor: pointer;
  border: 1px solid rgba(53, 182, 255, 0.18);
  background: rgba(2, 16, 32, 0.45);
  transition: all 0.18s;
}
.lg-lane:hover { border-color: rgba(53, 182, 255, 0.45); background: rgba(53, 182, 255, 0.06); }
.lg-lane.on {
  border-color: #35b6ff; background: rgba(53, 182, 255, 0.12);
  box-shadow: inset 0 0 0 1px rgba(53, 182, 255, 0.25);
}
.lg-lane.out { opacity: 0.6; }
.lg-lane.out.on { opacity: 1; border-color: rgba(245, 184, 0, 0.7); background: rgba(245, 184, 0, 0.08); }
.lg-lane-check { position: relative; flex-shrink: 0; }
.lg-lane-check input { position: absolute; inset: 0; opacity: 0; cursor: pointer; margin: 0; }
.lg-lane-no {
  font-family: 'Courier New', monospace; font-size: 12px; font-weight: 700;
  color: #e6f2fa; letter-spacing: 1px; min-width: 44px;
}
.lg-lane-attr {
  font-size: 10px; color: rgba(53, 182, 255, 0.65);
  padding: 1px 5px; border-radius: 2px;
  background: rgba(53, 182, 255, 0.08); letter-spacing: 1px;
}
.lg-lane.out .lg-lane-attr { color: rgba(245, 184, 0, 0.75); background: rgba(245, 184, 0, 0.08); }
.lg-lane-turns {
  display: flex; align-items: center; gap: 2px; margin-left: auto;
  color: rgba(230, 245, 255, 0.75);
}
.lg-lane-turn-ico { width: 14px; height: 14px; }
.lg-lane-turn-empty { color: rgba(255, 255, 255, 0.25); font-size: 12px; }
.lg-lanes-empty {
  margin: 8px 0 0; font-size: 12px; color: rgba(255, 255, 255, 0.35);
  text-align: center; padding: 14px 0; letter-spacing: 1px;
}

/* ===== 车道设置弹窗 ===== */
.lane-modal-mask {
  position: fixed; inset: 0; z-index: 300;
  background: rgba(1, 8, 18, 0.62); backdrop-filter: blur(2px);
  display: flex; align-items: center; justify-content: center;
}
.lane-modal {
  position: relative;
  width: 560px; max-width: calc(100vw - 48px); max-height: calc(100vh - 96px);
  display: flex; flex-direction: column;
  background:
    radial-gradient(420px 140px at 18% 0%, rgba(80, 206, 255, 0.16), transparent 68%),
    linear-gradient(180deg, #06344e 0%, #04283f 46%, #021c30 100%);
  border: 1px solid rgba(111, 196, 230, 0.32); border-radius: 2px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.46);
  overflow: hidden;
}
.lane-modal::before {
  content: '';
  position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, rgba(53, 182, 255, 0), rgba(126, 220, 255, 0.9) 50%, rgba(53, 182, 255, 0));
  pointer-events: none;
}
.lm-head { display: flex; align-items: flex-start; justify-content: space-between; padding: 14px 16px 12px; border-bottom: 1px solid rgba(148, 200, 235, 0.14); }
.lm-title { margin: 0; font-size: 15px; font-weight: 600; color: #f2f7fb; letter-spacing: 0.4px; }
.lm-sub { margin: 4px 0 0; font-size: 12px; color: #9ec4d8; letter-spacing: 0; }
.lm-close { background: transparent; border: none; color: rgba(255, 255, 255, 0.4); cursor: pointer; padding: 4px; border-radius: 3px; transition: all 0.2s; }
.lm-close:hover { color: #35b6ff; background: rgba(53, 182, 255, 0.08); }
.lm-close svg { width: 18px; height: 18px; display: block; }
.lm-body { padding: 16px 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px; }
.lm-field { border: 1px solid rgba(53, 182, 255, 0.15); border-radius: 4px; padding: 14px; margin: 0; }
.lm-field legend { padding: 0 8px; font-size: 12px; color: rgba(53, 182, 255, 0.6); letter-spacing: 1px; }
.lm-turns { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
.lm-turn { display: flex; flex-direction: column; align-items: center; gap: 8px; cursor: pointer; }
.lm-turn-ico { width: 56px; height: 56px; display: flex; align-items: center; justify-content: center; border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 6px; color: rgba(230, 245, 255, 0.75); background: rgba(255, 255, 255, 0.02); transition: all 0.2s; }
.lm-turn-ico svg { width: 30px; height: 30px; }
.lm-turn.on .lm-turn-ico { border-color: #35b6ff; color: #35b6ff; background: rgba(53, 182, 255, 0.08); box-shadow: none; }
.lm-check { display: flex; align-items: center; gap: 6px; position: relative; }
.lm-check input { position: absolute; left: 0; top: 0; width: 14px; height: 14px; margin: 0; opacity: 0; cursor: pointer; }
.lm-check input:disabled { cursor: not-allowed; }
.lm-box { width: 14px; height: 14px; border: 1px solid rgba(255, 255, 255, 0.3); border-radius: 2px; display: inline-block; position: relative; transition: all 0.2s; }
.lm-check input:checked + .lm-box { background: #35b6ff; border-color: #35b6ff; }
.lm-check input:checked + .lm-box::after { content: ''; position: absolute; left: 4px; top: 1px; width: 4px; height: 8px; border: solid #04101c; border-width: 0 2px 2px 0; transform: rotate(45deg); }
.lm-check input:disabled + .lm-box { opacity: 0.35; }
.lm-label { font-size: 12px; color: rgba(255, 255, 255, 0.6); }
.lm-turn.on .lm-label, .lm-wait.on .lm-label { color: #35b6ff; }
.lm-combo { margin-top: 12px; display: flex; align-items: center; gap: 14px; padding: 12px; border: 1px dashed rgba(53, 182, 255, 0.25); border-radius: 4px; background: rgba(53, 182, 255, 0.03); }
.lm-combo-ico { width: 64px; height: 56px; flex: none; display: flex; align-items: center; justify-content: center; border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 6px; color: #d3e4f0; background: rgba(255, 255, 255, 0.02); }
.lm-combo-ico svg { width: 34px; height: 34px; }
.lm-combo-text { font-size: 13px; color: rgba(230, 245, 255, 0.8); letter-spacing: 1px; }
.lm-waits { display: flex; gap: 18px; }
.lm-wait { display: flex; flex-direction: column; align-items: center; gap: 8px; cursor: pointer; }
.lm-wait.disabled { cursor: not-allowed; opacity: 0.45; }
.lm-wait-ico { width: 56px; height: 48px; display: flex; align-items: center; justify-content: center; border: 1px dashed rgba(255, 255, 255, 0.25); border-radius: 6px; color: rgba(230, 245, 255, 0.6); transition: all 0.2s; }
.lm-wait-ico svg { width: 26px; height: 26px; }
.lm-wait.on .lm-wait-ico { border-color: #35b6ff; border-style: solid; color: #35b6ff; background: rgba(53, 182, 255, 0.08); }
.lm-hint { margin: 10px 0 0; font-size: 12px; color: rgba(255, 255, 255, 0.35); letter-spacing: 0.5px; }
.lm-foot { display: flex; justify-content: flex-end; gap: 10px; padding: 14px 20px; border-top: 1px solid rgba(53, 182, 255, 0.12); }
.lane-modal-pop-enter-active, .lane-modal-pop-leave-active { transition: opacity 0.2s ease; }
.lane-modal-pop-enter-from, .lane-modal-pop-leave-to { opacity: 0; }
.lane-modal-pop-enter-active .lane-modal { animation: lmIn 0.16s ease-out; }
@keyframes lmIn { from { opacity: 0; } }

/* === Foot === */
.cfg-foot {
  display: flex; align-items: center; justify-content: space-between;
  padding: 14px 28px; flex-shrink: 0;
  border-top: 1px solid rgba(53, 182, 255, 0.12); background: rgba(2, 10, 20, 0.55);
}
.foot-nav { display: flex; align-items: center; gap: 14px; }
.foot-progress {
  font-size: 12px; color: #8eacbf;
  font-family: inherit; letter-spacing: 0; min-width: 40px; text-align: center;
}
.btn-ghost {
  background: transparent; border: 1px solid rgba(148, 200, 235, 0.28);
  color: #c5d7e4; cursor: pointer;
  font-size: 13px; font-family: inherit; letter-spacing: 0.4px;
  height: 32px; padding: 0 14px; border-radius: 2px;
}
.btn-ghost:hover { border-color: rgba(255, 255, 255, 0.5); color: #fff; }
.btn-step {
  display: flex; align-items: center; gap: 6px;
  background: rgba(2, 14, 26, 0.45); border: 1px solid rgba(148, 170, 190, 0.28);
  color: #c5d7e4; cursor: pointer;
  font-size: 13px; font-family: inherit; letter-spacing: 0.4px;
  height: 32px; padding: 0 14px; border-radius: 2px;
}
.btn-step:hover:not(:disabled) { border-color: #35b6ff; color: #35b6ff; }
.btn-step:disabled { opacity: 0.35; cursor: not-allowed; }
.btn-step.primary {
  background: #1a6fa8;
  border-color: #1a6fa8; color: #fff; box-shadow: none;
}
.btn-step.primary:hover { background: #2a8bd0; }
.btn-step svg { width: 14px; height: 14px; }

/* === Scrollbar === */
.cfg-body::-webkit-scrollbar { width: 6px; }
.cfg-body::-webkit-scrollbar-track { background: transparent; }
.cfg-body::-webkit-scrollbar-thumb { background: rgba(53, 182, 255, 0.15); border-radius: 3px; }

/* === MapLibre dark overrides === */
:deep(.maplibregl-ctrl-group) {
  background: rgba(4, 12, 28, 0.9) !important;
  border: 1px solid rgba(53, 182, 255, 0.15) !important;
  border-radius: 3px !important; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4) !important;
}
:deep(.maplibregl-ctrl-group button) { background-color: transparent !important; }
:deep(.maplibregl-ctrl-group button span) { filter: invert(0.8) sepia(1) hue-rotate(160deg) saturate(3); }
:deep(.maplibregl-ctrl-group button:hover) { background-color: rgba(53, 182, 255, 0.08) !important; }
:deep(.maplibregl-canvas) { outline: none !important; }

/* === Toast === */
.cfg-toast {
  position: fixed; top: 64px; left: 50%; transform: translateX(-50%);
  z-index: 20; display: flex; align-items: center; gap: 10px;
  max-width: min(560px, calc(100vw - 40px));
  padding: 11px 20px; border-radius: 3px;
  font-size: 13px; letter-spacing: 0.5px;
  background: rgba(6, 22, 42, 0.97);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(6px);
}
.cfg-toast .toast-ico { width: 17px; height: 17px; flex-shrink: 0; }
.cfg-toast.success {
  color: #bdf5df; border: 1px solid rgba(47, 214, 195, 0.4);
  border-left: 3px solid #3fd9b8;
}
.cfg-toast.success .toast-ico { color: #3fd9b8; }
.cfg-toast.error {
  color: #ffd9c2; border: 1px solid rgba(255, 122, 89, 0.4);
  border-left: 3px solid #ff7a59;
}
.cfg-toast.error .toast-ico { color: #ff7a59; }
.toast-pop-enter-active, .toast-pop-leave-active { transition: opacity 0.24s ease, transform 0.24s ease; }
.toast-pop-enter-from, .toast-pop-leave-to { opacity: 0; transform: translateX(-50%) translateY(-12px); }

@media (max-width: 768px) {
  .cfg-head, .cfg-steps, .cfg-body, .cfg-foot { padding-left: 16px; padding-right: 16px; }
  .step-tab { height: auto; padding: 8px 10px; }
  .step-tab + .step-tab { margin-left: 16px; }
  .step-tab + .step-tab::before { left: -16px; width: 16px; }
  .step-title { font-size: 12px; }
  .step-kicker { display: none; }
  .step-index { width: 32px; font-size: 13px; }
  .signal-layout { grid-template-columns: 1fr; }
  .form-grid { grid-template-columns: 1fr; }
  .map-block { min-height: 0; }
  .nested-map { height: 260px; min-height: 0; flex: none; }
  .roadseg { grid-template-columns: 1fr; grid-template-rows: auto; }
  .cfg-body-fill { display: block; overflow: auto; }
  .step-fill { height: auto; min-height: 0; }
  .roadseg-svg { flex: none; height: 300px; max-height: none; }
}
</style>
