<script setup>
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import {
  listSpecialRoutes,
  addSpecialRoute,
  updateSpecialRoute,
  deleteSpecialRoute,
} from '../utils/specialDutyApi'
import { dbList } from '../utils/request'
import { buildChannelGeoJSON, APPROACH_DIR_DEFS, TURN_CODE_MAP, laneTurnArrowPath } from '../utils/channelGeometry'
import * as maplibregl from 'maplibre-gl'

/* ── 特勤预案（协议第 12 章 特情路线 sig_special_route）──
   左侧：路线列表；整页编辑器：内嵌地图点选路口 + 右侧勤务路口节点配置 ── */

const props = defineProps({
  map: { type: Object, default: null },
  intersections: { type: Array, default: () => [] },
  coords: { type: Map, default: () => new Map() },
})
const emit = defineEmits(['toast'])

/* ===== 协议 12.3 枚举 ===== */
const DUTY_LEVELS = [
  { v: 1, label: '一级', color: '#ff5252' },
  { v: 2, label: '二级', color: '#ffd166' },
  { v: 3, label: '三级', color: '#4dabff' },
  { v: 0, label: '其他', color: '#5a6472' },
]
const FLOW_TYPES = [
  { v: 1, label: '机动车' },
  { v: 0, label: '行人' },
  { v: 2, label: '非机动车' },
]
const DIRS = [
  { v: 1, label: '北' }, { v: 2, label: '东北' }, { v: 3, label: '东' }, { v: 4, label: '东南' },
  { v: 5, label: '南' }, { v: 6, label: '西南' }, { v: 7, label: '西' }, { v: 8, label: '西北' },
  { v: 9, label: '其他' },
]
const LOCK_TYPES = [
  { v: 1, label: '阶段锁', title: '放行此流向的阶段锁' },
  { v: 2, label: '单进口锁', title: '单进口锁' },
  { v: 3, label: '只放本流向', title: '只放行选择的流向' },
  { v: 4, label: '锁定阶段', title: '锁定指定阶段（需填阶段号）' },
]

function dutyMeta(lv) { return DUTY_LEVELS.find(d => d.v === Number(lv)) || DUTY_LEVELS[3] }
function dirLabel(v) { return DIRS.find(d => d.v === Number(v))?.label || '—' }
function flowLabel(v) { return FLOW_TYPES.find(f => f.v === Number(v))?.label || '机动车' }
function lockMeta(v) { return LOCK_TYPES.find(l => l.v === Number(v)) || LOCK_TYPES[0] }
function pedTypeLabel(t) {
  return ({ 40: '一次过街', 41: '二次过街·进口', 42: '二次过街·出口' })[Number(t)] || '行人过街'
}

/* ===== 响应式状态 ===== */
const routes = ref([])
const searchQuery = ref('')
const loading = ref(false)
const selectedRouteNo = ref(null)
const confirmDelete = ref(null)

const filteredRoutes = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return routes.value
  return routes.value.filter(r => (r.route_name || '').toLowerCase().includes(q))
})
const selectedRoute = computed(() => routes.value.find(r => Number(r.route_no) === Number(selectedRouteNo.value)))

function toast(msg, type = 'success') { emit('toast', msg, type) }

/* ===== 路线数据（协议 12.2：route → nodes → releases 三层嵌套） ===== */
function normalizeRelease(r) {
  const inDir = Number(r.in_dir ?? 1)
  const outDir = Number(r.out_dir ?? 5)
  const isPed = Number(r.flow_type ?? 1) === 0
  const turns = Array.isArray(r.turns) && r.turns.length
    ? r.turns
    : (isPed ? ['straight'] : (inDir && outDir ? [
        OPPOSITE[inDir] === outDir ? 'straight' :
        ({1:7,2:8,3:1,4:2,5:3,6:4,7:5,8:6})[inDir] === outDir ? 'left' :
        ({1:3,2:4,3:5,4:6,5:7,6:8,7:1,8:2})[inDir] === outDir ? 'right' :
        inDir === outDir ? 'uturn' : 'straight'
      ] : ['straight']))
  const def = APPROACH_DIR_DEFS[(inDir || 1) - 1]
  return {
    flow_type: Number(r.flow_type ?? 1),
    in_dir: inDir,
    out_dir: outDir,
    lock_type: Number(r.lock_type ?? 3),
    lock_stage_no: Number(r.lock_stage_no ?? 0),
    lock_time: Number(r.lock_time ?? 500),
    /* 协议 V1.14：ped_type 0=无效缺省，仅 40/41/42 有效 */
    ped_type: [40, 41, 42].includes(Number(r.ped_type)) ? Number(r.ped_type) : undefined,
    turns,
    _deg: r._deg ?? (def ? def.deg : 0),
  }
}

function normalizeRoute(r) {
  return {
    route_no: Number(r.route_no),
    route_name: r.route_name || '',
    duty_level: Number(r.duty_level ?? 0),
    nodes: (Array.isArray(r.nodes) ? r.nodes : []).map(n => ({
      intersection_name: n.intersection_name || '',
      rot: Number(n.rot_angle ?? 0) || 0,
      releases: (Array.isArray(n.releases) ? n.releases : []).map(normalizeRelease),
    })),
  }
}

async function loadRoutes() {
  loading.value = true
  try {
    const res = await listSpecialRoutes()
    routes.value = (res.data || []).map(normalizeRoute)
  } catch (err) {
    console.warn('[特勤预案] 加载路线列表失败:', err.message || err)
    routes.value = []
  } finally {
    loading.value = false
  }
}

/* ===== 全量路口坐标（所有配置了经纬度的路口，编辑器地图用） ===== */
const allIntersections = ref([])
const allCoords = ref(new Map())

async function loadAllIntersections() {
  try {
    const [interRes, basicRes] = await Promise.all([
      dbList('biz_intersection', {}),
      dbList('biz_intersection_basic', {}),
    ])
    const cm = new Map()
    ;(basicRes.rows || []).forEach(r => {
      const lng = parseFloat(r.longitude)
      const lat = parseFloat(r.latitude)
      if (isFinite(lng) && isFinite(lat) && (lng !== 0 || lat !== 0)) cm.set(String(r.intersection_id), [lng, lat])
    })
    allCoords.value = cm
    allIntersections.value = (interRes.rows || [])
      .map(r => {
        const id = String(r.intersection_id)
        const c = cm.get(id)
        return c ? { id, name: r.intersection_name || '未命名路口', status: String(r.status ?? '1'), lng: c[0], lat: c[1] } : null
      })
      .filter(Boolean)
  } catch (err) {
    console.warn('[特勤预案] 路口坐标加载失败:', err.message || err)
  }
}

/* 按名称快照反查坐标（协议：intersection_name 无外键，用名称匹配地图路口） */
function coordByName(name) {
  const hit = allIntersections.value.find(i => i.name === name)
  if (hit) return [hit.lng, hit.lat]
  const arr = props.intersections.find(i => (i.intersection_name || '') === name)
  if (arr) return props.coords.get(String(arr.intersection_id)) || null
  return null
}

/* ===== 引流线动画 ===== */
const FLOW_DASHES = [
  [0.01, 2.0, 1.5, 2.0],
  [0.5,  1.5, 1.0, 2.0],
  [1.0,  1.0, 0.5, 2.0],
  [1.5,  0.5, 0.01, 2.0],
  [2.0,  0.01, 0.5, 1.5],
  [1.5,  0.5, 1.0, 1.0],
  [1.0,  1.0, 1.5, 0.5],
  [0.5,  1.5, 2.0, 0.01],
]
let flowAnimFrame = 0
let flowAnimTimer = null

function startFlowAnim() {
  if (flowAnimTimer) return
  flowAnimTimer = setInterval(() => {
    flowAnimFrame = (flowAnimFrame + 1) % FLOW_DASHES.length
    const dash = FLOW_DASHES[flowAnimFrame]
    const m = props.map
    if (!m) return
    if (m.getLayer(R_LINE)) {
      try { m.setPaintProperty(R_LINE, 'line-dasharray', dash) } catch {}
    }
    if (m.getLayer('sd-pm-line')) {
      try { m.setPaintProperty('sd-pm-line', 'line-dasharray', dash) } catch {}
    }
  }, 100)
}
function stopFlowAnim() {
  if (flowAnimTimer) { clearInterval(flowAnimTimer); flowAnimTimer = null }
}

/* ===== 父级地图：选中路线可视化 ===== */
const R_SRC = 'sd-r-line-src'
const R_LINE = 'sd-r-line'
const R_PT_SRC = 'sd-r-pt-src'
const R_PT = 'sd-r-pts'
const R_LBL = 'sd-r-labels'
let rPopup = null

function removeRouteLayers() {
  const m = props.map
  if (!m) return
  ;[R_LBL, 'sd-r-guide', R_LINE, 'sd-r-line-case'].forEach(id => { if (m.getLayer(id)) m.removeLayer(id) })
  ;[R_SRC, R_PT_SRC].forEach(id => { if (m.getSource(id)) m.removeSource(id) })
  if (rPopup) { rPopup.remove(); rPopup = null }
  if (!checkedRoutes.value.size) stopFlowAnim()
}

function selectRoute(route) {
  selectedRouteNo.value = route.route_no
  removeRouteLayers()
  const m = props.map
  if (!m) return
  ensureGuideImages(m)
  const pts = route.nodes
    .map((n, i) => { const c = coordByName(n.intersection_name); return c ? { seq: i + 1, n, c } : null })
    .filter(Boolean)
  if (!pts.length) { toast('路线路口均未配置经纬度，无法在地图显示', 'warn'); return }

  m.addSource(R_SRC, {
    type: 'geojson',
    data: { type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(p => p.c) }, properties: {} },
  })
  m.addLayer({
    id: 'sd-r-line-case', type: 'line', source: R_SRC,
    paint: { 'line-color': 'rgba(2, 16, 32, 0.8)', 'line-width': 7.5, 'line-opacity': 0.9 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  })
  m.addLayer({
    id: R_LINE, type: 'line', source: R_SRC,
    paint: { 'line-color': '#00f0ff', 'line-width': 3.5, 'line-opacity': 0.95 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  })
  /* 流向引导箭头：沿路口序号从小到大方向等距放置 */
  m.addLayer({
    id: 'sd-r-guide', type: 'symbol', source: R_SRC,
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 120,
      'icon-image': 'sd-guide-arrow-0',
      'icon-size': 0.8,
      'icon-rotation-alignment': 'map',
      'icon-keep-upright': false,
      'icon-allow-overlap': true,
    },
  })
  m.addSource(R_PT_SRC, {
    type: 'geojson',
    data: {
      type: 'FeatureCollection',
      features: pts.map(p => ({
        type: 'Feature', geometry: { type: 'Point', coordinates: p.c },
        properties: {
          seq: p.seq, name: p.n.intersection_name,
          releases: (p.n.releases || []).length,
          first_flow: flowLabel((p.n.releases?.[0] || {}).flow_type),
          first_dirs: p.n.releases?.[0] ? `${dirLabel(p.n.releases[0].in_dir)}进口 → ${dirLabel(p.n.releases[0].out_dir)}出口` : '',
          first_lock: p.n.releases?.[0] ? lockMeta(p.n.releases[0].lock_type).label + (Number(p.n.releases[0].lock_type) === 4 ? ` ${p.n.releases[0].lock_stage_no}` : '') : '',
          first_time: p.n.releases?.[0] ? (Number(p.n.releases[0].lock_time) === 0 ? '持续锁定' : `${p.n.releases[0].lock_time}s`) : '',
        },
      })),
    },
  })
  m.addLayer({
    id: R_LBL, type: 'symbol', source: R_PT_SRC,
    layout: { 'text-field': ['get', 'seq'], 'text-size': 12, 'text-allow-overlap': true },
    paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 2.5 },
  })

  rPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: 'sd-popup' })
  let popupOn = false
  m.on('mouseenter', R_LBL, (e) => {
    m.getCanvas().style.cursor = 'pointer'
    if (!e.features.length) return
    const p = e.features[0].properties
    const html = `<div class="sd-pop-title">${p.seq}. ${p.name}</div>
      <div class="sd-pop-lock">${p.releases}条放行 · ${p.first_flow} · ${p.first_dirs}</div>
      <div class="sd-pop-lock">锁定：${p.first_lock} · ${p.first_time}</div>`
    if (!popupOn) { rPopup.setLngLat(e.features[0].geometry.coordinates.slice()).setHTML(html).addTo(m); popupOn = true }
    else rPopup.setLngLat(e.features[0].geometry.coordinates.slice()).setHTML(html)
  })
  m.on('mouseleave', R_LBL, () => {
    m.getCanvas().style.cursor = ''
    if (popupOn && rPopup) { rPopup.remove(); popupOn = false }
  })

  if (pts.length === 1) {
    m.flyTo({ center: pts[0].c, zoom: 15, duration: 800 })
  } else {
    const bounds = pts.reduce((b, p) => b.extend(p.c), new maplibregl.LngLatBounds(pts[0].c, pts[0].c))
    m.fitBounds(bounds, { padding: 80, duration: 800, maxZoom: 16 })
  }
}

function clearSelection() {
  selectedRouteNo.value = null
  removeRouteLayers()
}

/* ===== 整页编辑器 ===== */
const showEditor = ref(false)
const isEditing = ref(false)
const saving = ref(false)
const editRouteNo = ref(null)
const editForm = ref({ route_name: '', duty_level: 1, nodes: [] })
const editorMapEl = ref(null)
const editorNodeListEl = ref(null)
let edMap = null
let edPickHandler = null
let edPtHandler = null
let edLanePickHandler = null
let edCwPickHandler = null
const ED_INT_SRC = 'sd-ed-int-src'
const ED_INT_PT = 'sd-ed-int-pts'
const ED_LINE_SRC = 'sd-ed-line-src'
const ED_LINE = 'sd-ed-line'
const ED_PT_SRC = 'sd-ed-pt-src'
const ED_PT = 'sd-ed-pts'
const ED_LBL = 'sd-ed-labels'

/* ===== 车道叠加图层（zoom >= 17） ===== */
const ED_LANE_SRC = 'sd-ed-lane-src'
const ED_LANE_FILL = 'sd-ed-lane-fill'
const ED_LANE_EDGE = 'sd-ed-lane-edge'
const ED_LANE_CENTER = 'sd-ed-lane-center'
const ED_LANE_DIVIDER = 'sd-ed-lane-divider'
const LANE_OVERLAY_ZOOM = 17
let laneOverlayLoading = false
let laneOverlayData = null /* 缓存车道叠加图层数据，避免 getData() 不可靠 */
const laneEchoSynced = new Set() /* 编辑已有路线时，已按路口完成 releases 回显同步的路口名集合 */

function newRelease() {
  return { flow_type: 1, in_dir: 1, out_dir: 5, lock_type: 3, lock_stage_no: 0, lock_time: 500, turns: ['straight'] }
}
function newNode(name) {
  /* 点选路口时不自动生成锁定方向，须在渠化图中选择车道/行人道后才添加 */
  return { intersection_name: name, releases: [], rot: 0 }
}

async function openAdd() {
  isEditing.value = false
  editRouteNo.value = null
  editForm.value = { route_name: '', duty_level: 1, nodes: [] }
  laneSelections.value = {}
  laneEchoSynced.clear()
  for (const k of Object.keys(edRoadsCache)) delete edRoadsCache[k]
  showEditor.value = true
  await initEditorMap()
}

async function openEdit(route) {
  isEditing.value = true
  editRouteNo.value = route.route_no
  editForm.value = {
    route_name: route.route_name,
    duty_level: Number(route.duty_level ?? 1),
    nodes: route.nodes.map(n => ({
      intersection_name: n.intersection_name,
      rot: Number(n.rot ?? 0) || 0,
      releases: (n.releases || []).map(normalizeRelease),
    })),
  }
  laneSelections.value = {}
  laneEchoSynced.clear()
  for (const k of Object.keys(edRoadsCache)) delete edRoadsCache[k]
  showEditor.value = true
  await initEditorMap()
}

function closeEditor() {
  stopRotateMode()
  showEditor.value = false
  destroyEditorMap()
}

/* —— 编辑器地图：样式加载与主窗口一致 —— */
async function loadMapStyle() {
  const fallbackStyle = {
    version: 8,
    sources: { osm: { type: 'vector', tiles: ['/map/tiles/{z}/{x}/{y}.pbf'], maxzoom: 14 } },
    glyphs: '/map/glyphs/{fontstack}/{range}.pbf',
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#0a1628' } }],
  }
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetch('/map/style.json', { signal: controller.signal })
    clearTimeout(timeout)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const style = await res.json()
    if (style.sources) {
      Object.values(style.sources).forEach(s => {
        if (s.tiles) s.tiles = s.tiles.map(u => u.replace(/^\//, '/map/'))
      })
    }
    if (style.glyphs) style.glyphs = style.glyphs.replace(/^\//, '/map/')
    if (style.sprite) style.sprite = style.sprite.replace(/^\//, '/map/')
    return style
  } catch (err) {
    console.warn('[特勤预案] 加载 style.json 失败，使用默认样式:', err.message || err)
    return fallbackStyle
  }
}

function makeEdIcon(core, glow) {
  const s = 64
  const c = document.createElement('canvas')
  c.width = s
  c.height = s
  const ctx = c.getContext('2d')
  const cx = s / 2
  const r = 16
  const cy = 24
  const tipY = 60
  const g = ctx.createRadialGradient(cx, cy, 4, cx, cy, 30)
  g.addColorStop(0, glow)
  g.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, s, s)
  ctx.beginPath()
  ctx.ellipse(cx, tipY + 1, 9, 3, 0, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(0,0,0,0.4)'
  ctx.fill()
  ctx.beginPath()
  ctx.moveTo(cx, tipY)
  ctx.bezierCurveTo(cx - 3, tipY - 10, cx - r, cy + r * 0.7, cx - r, cy)
  ctx.arc(cx, cy, r, Math.PI, 0, false)
  ctx.bezierCurveTo(cx + r, cy + r * 0.7, cx + 3, tipY - 10, cx, tipY)
  ctx.closePath()
  ctx.fillStyle = core
  ctx.fill()
  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgba(255,255,255,0.85)'
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(cx, cy, r * 0.42, 0, Math.PI * 2)
  ctx.fillStyle = '#ffffff'
  ctx.fill()
  return ctx.getImageData(0, 0, s, s)
}

async function initEditorMap() {
  await nextTick()
  if (!editorMapEl.value) return
  const style = await loadMapStyle()
  edMap = new maplibregl.Map({
    container: editorMapEl.value,
    style,
    center: [121.47, 31.23],
    zoom: 11,
    attributionControl: false,
  })
  edMap.on('error', (e) => console.warn('[特勤编辑器地图]', e.error?.message || e))
  edMap.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')
  edMap.doubleClickZoom.disable()

  edMap.on('load', () => {
    if (!edMap.hasImage('sd-icon-int')) edMap.addImage('sd-icon-int', makeEdIcon('#00f0ff', 'rgba(0,240,255,0.4)'), { pixelRatio: 2 })
    if (!edMap.hasImage('sd-icon-int-off')) edMap.addImage('sd-icon-int-off', makeEdIcon('#78828f', 'rgba(120,130,143,0.3)'), { pixelRatio: 2 })
    if (!edMap.hasImage('sd-icon-inroute')) edMap.addImage('sd-icon-inroute', makeEdIcon('#ffd166', 'rgba(255,209,102,0.45)'), { pixelRatio: 2 })
    if (!edMap.hasImage('sd-guide-arrow-ed')) edMap.addImage('sd-guide-arrow-ed', makeGuideArrowImage('#00f0ff'), { pixelRatio: 2 })
    edMap.addSource(ED_INT_SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    edMap.addLayer({
      id: ED_INT_PT, type: 'symbol', source: ED_INT_SRC,
      layout: {
        'icon-image': ['case',
          ['==', ['get', 'state'], 'in'], 'sd-icon-inroute',
          ['==', ['get', 'status'], '1'], 'sd-icon-int',
          'sd-icon-int-off'],
        'icon-size': 0.8, 'icon-allow-overlap': true, 'icon-anchor': 'bottom',
      },
    })
    /* 路线线 + 序号点位 */
    edMap.addSource(ED_LINE_SRC, { type: 'geojson', data: emptyFc() })
    edMap.addLayer({
      id: 'sd-ed-line-case', type: 'line', source: ED_LINE_SRC,
      paint: { 'line-color': 'rgba(2, 16, 32, 0.8)', 'line-width': 7.5, 'line-opacity': 0.9 },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    edMap.addLayer({
      id: ED_LINE, type: 'line', source: ED_LINE_SRC,
      paint: { 'line-color': '#00f0ff', 'line-width': 3.5, 'line-opacity': 0.95 },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    /* 流向引导箭头：沿节点顺序（序号从小到大）等距放置 */
    edMap.addLayer({
      id: 'sd-ed-guide', type: 'symbol', source: ED_LINE_SRC,
      layout: {
        'symbol-placement': 'line',
        'symbol-spacing': 120,
        'icon-image': 'sd-guide-arrow-ed',
        'icon-size': 0.8,
        'icon-rotation-alignment': 'map',
        'icon-keep-upright': false,
        'icon-allow-overlap': true,
      },
    })
    edMap.addSource(ED_PT_SRC, { type: 'geojson', data: emptyFc() })
    edMap.addLayer({
      id: ED_PT, type: 'circle', source: ED_PT_SRC,
      paint: {
        'circle-radius': 11, 'circle-color': '#0a1628',
        'circle-stroke-color': '#ffd166', 'circle-stroke-width': 2.5,
      },
    })
    edMap.addLayer({
      id: ED_LBL, type: 'symbol', source: ED_PT_SRC,
      layout: { 'text-field': ['get', 'seq'], 'text-size': 11, 'text-allow-overlap': true },
      paint: { 'text-color': '#ffd166', 'text-halo-color': 'rgba(0,0,0,0.8)', 'text-halo-width': 2 },
    })

    /* 车道叠加图层（zoom >= 17 时显示） */
    edMap.addSource(ED_LANE_SRC, { type: 'geojson', data: emptyFc() })
    /* 路缘石多边形（路口中心区域）—— 对标 PlanConfigPanel 背景深色 + 路缘描边 */
    edMap.addLayer({
      id: 'sd-ed-ch-curb', type: 'fill', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'curb'],
      paint: { 'fill-color': 'rgba(6, 15, 30, 0.78)', 'fill-outline-color': 'rgba(210,235,255,0.55)' },
    })
    /* 路段路面 */
    edMap.addLayer({
      id: ED_LANE_FILL, type: 'fill', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'road'],
      paint: { 'fill-color': 'rgba(6, 15, 30, 0.78)' },
    })
    /* 路缘白线 .ln-edge: rgba(210,235,255,0.75) stroke-width:1.5 */
    edMap.addLayer({
      id: ED_LANE_EDGE, type: 'line', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'edge'],
      paint: { 'line-color': 'rgba(210,235,255,0.75)', 'line-width': 1.5 },
    })
    /* 中央黄色分隔线 .ln-yellow: #f5b800 stroke-width:2 */
    edMap.addLayer({
      id: ED_LANE_CENTER, type: 'line', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'center'],
      paint: { 'line-color': '#f5b800', 'line-width': 2 },
    })
    /* 进口道分隔线 .ln-sep: rgba(210,235,255,0.6) stroke-width:1 实线 */
    edMap.addLayer({
      id: 'sd-ed-ch-div-in', type: 'line', source: ED_LANE_SRC,
      filter: ['all', ['==', ['get', 'type'], 'divider'], ['==', ['get', 'dir'], 'in']],
      paint: { 'line-color': 'rgba(210,235,255,0.6)', 'line-width': 1 },
    })
    /* 出口道分隔线 .ln-sep-out: rgba(210,235,255,0.35) stroke-width:1 dash 5,5 */
    edMap.addLayer({
      id: ED_LANE_DIVIDER, type: 'line', source: ED_LANE_SRC,
      filter: ['all', ['==', ['get', 'type'], 'divider'], ['==', ['get', 'dir'], 'out']],
      paint: { 'line-color': 'rgba(210,235,255,0.35)', 'line-width': 1, 'line-dasharray': [5, 5] },
    })
    /* 停车线 .ln-stop: rgba(210,235,255,0.85) stroke-width:3 */
    edMap.addLayer({
      id: 'sd-ed-ch-stop', type: 'line', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'stop'],
      paint: { 'line-color': 'rgba(210,235,255,0.85)', 'line-width': 3 },
    })
    /* 斑马线 .ln-cw-stripe: rgba(230,245,255,0.9) */
    edMap.addLayer({
      id: 'sd-ed-ch-crosswalk', type: 'fill', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'crosswalk'],
      paint: { 'fill-color': 'rgba(230,245,255,0.9)' },
    })
    /* 斑马线选择层：默认透明，选中时深绿色填充（行人过街可作为锁定方向） */
    edMap.addLayer({
      id: 'sd-ed-ch-cw-sel', type: 'fill', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'crosswalk'],
      paint: {
        'fill-color': ['case', ['==', ['get', 'selected'], 1], 'rgba(0,120,50,0.55)', 'rgba(0,0,0,0)'],
        'fill-outline-color': ['case', ['==', ['get', 'selected'], 1], 'rgba(0,160,70,0.8)', 'rgba(0,0,0,0)'],
      },
    })
    /* 转向箭头 .ln-arrow: rgba(210,235,255,0.8) stroke-width:1.5 */
    edMap.addLayer({
      id: 'sd-ed-ch-arrow', type: 'line', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'arrow'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': 'rgba(210,235,255,0.85)', 'line-width': 2.5 },
    })
    /* 车道选择层：默认透明，选中时深绿色填充 */
    edMap.addLayer({
      id: 'sd-ed-ch-lane-sel', type: 'fill', source: ED_LANE_SRC,
      filter: ['==', ['get', 'type'], 'lane'],
      paint: {
        'fill-color': ['case', ['==', ['get', 'selected'], 1], 'rgba(0,120,50,0.45)', 'rgba(0,0,0,0)'],
        'fill-outline-color': ['case', ['==', ['get', 'selected'], 1], 'rgba(0,160,70,0.7)', 'rgba(0,0,0,0)'],
      },
    })
    /* 灯组标记 - 已移除 */

    /* 点击路口点位：加入 / 移出路线 */
    edPickHandler = (e) => {
      if (rotMoved) { rotMoved = false; return }
      if (!e.features.length) return
      const p = e.features[0].properties
      toggleNodeByName(p.name)
    }
    edMap.on('click', ED_INT_PT, edPickHandler)
    edMap.on('mouseenter', ED_INT_PT, () => { edMap.getCanvas().style.cursor = 'pointer' })
    edMap.on('mouseleave', ED_INT_PT, () => { edMap.getCanvas().style.cursor = '' })

    /* 点击路线序号点位：滚动到对应节点卡片 */
    edPtHandler = (e) => {
      if (!e.features.length) return
      const seq = Number(e.features[0].properties.seq)
      const el = editorNodeListEl.value?.querySelector(`[data-node-idx="${seq - 1}"]`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('sd-node-flash')
        setTimeout(() => el.classList.remove('sd-node-flash'), 1200)
      }
    }
    edMap.on('click', ED_PT, edPtHandler)

    /* 点击渠化图车道：选择车道并自动计算进出口方向 */
    edLanePickHandler = (e) => {
      if (rotMoved) { rotMoved = false; return }
      if (!e.features.length) return
      const p = e.features[0].properties
      onLaneClick(p)
    }
    edMap.on('click', 'sd-ed-ch-lane-sel', edLanePickHandler)
    edMap.on('mouseenter', 'sd-ed-ch-lane-sel', () => { if (edMap.getZoom() >= LANE_OVERLAY_ZOOM) edMap.getCanvas().style.cursor = 'crosshair' })
    edMap.on('mouseleave', 'sd-ed-ch-lane-sel', () => { edMap.getCanvas().style.cursor = '' })

    /* 点击渠化图斑马线：选择行人过街作为锁定方向（进口道=出口道=所在路段方向） */
    edCwPickHandler = (e) => {
      if (rotMoved) { rotMoved = false; return }
      if (!e.features.length) return
      onCrosswalkClick(e.features[0].properties)
    }
    edMap.on('click', 'sd-ed-ch-cw-sel', edCwPickHandler)
    edMap.on('mouseenter', 'sd-ed-ch-cw-sel', () => { if (edMap.getZoom() >= LANE_OVERLAY_ZOOM) edMap.getCanvas().style.cursor = 'crosshair' })
    edMap.on('mouseleave', 'sd-ed-ch-cw-sel', () => { edMap.getCanvas().style.cursor = '' })

    /* 旋转模式：按住拖拽绕路口中心旋转渠化图（所有要素同步角度） */
    edMap.on('mousedown', (e) => {
      if (rotatingNodeIdx.value == null) return
      const node = editForm.value.nodes[rotatingNodeIdx.value]
      const center = node ? coordByName(node.intersection_name) : null
      if (!center) return
      rotMoved = false
      rotDrag = {
        startBearing: bearingDeg(center, [e.lngLat.lng, e.lngLat.lat]),
        startRot: Number(node.rot) || 0,
      }
      edMap.getCanvas().style.cursor = 'grabbing'
    })
    edMap.on('mousemove', (e) => {
      if (rotatingNodeIdx.value == null || !rotDrag) return
      const node = editForm.value.nodes[rotatingNodeIdx.value]
      const center = node ? coordByName(node.intersection_name) : null
      if (!center) return
      const b = bearingDeg(center, [e.lngLat.lng, e.lngLat.lat])
      rotMoved = true
      setNodeRot(rotatingNodeIdx.value, rotDrag.startRot + (b - rotDrag.startBearing))
    })
    edMap.on('mouseup', () => {
      if (!rotDrag) return
      rotDrag = null
      edMap.getCanvas().style.cursor = rotatingNodeIdx.value != null ? 'grab' : ''
    })

    refreshEditorMap()
    fitEditorToAll()

    /* 编辑已有路线时，飞到第一个路口以触发渠化图层加载（zoom >= 17） */
    if (isEditing.value && editForm.value.nodes.length) {
      const firstName = editForm.value.nodes[0].intersection_name
      const coord = coordByName(firstName)
      if (coord) {
        setTimeout(() => {
          if (edMap) edMap.flyTo({ center: coord, zoom: 17.5, duration: 900 })
        }, 700)
      }
    }

    /* 车道叠加：缩放级别 >= 17 时加载并绘制车道 */
    edMap.on('zoomend', onEditorMapZoom)
    edMap.on('moveend', () => { if (edMap.getZoom() >= LANE_OVERLAY_ZOOM) refreshLaneOverlay() })
    if (edMap.getZoom() >= LANE_OVERLAY_ZOOM) refreshLaneOverlay()
  })
}

function emptyFc() { return { type: 'FeatureCollection', features: [] } }

function destroyEditorMap() {
  if (edMap) {
    if (edPickHandler) edMap.off('click', ED_INT_PT, edPickHandler)
    if (edPtHandler) edMap.off('click', ED_PT, edPtHandler)
    if (edLanePickHandler) edMap.off('click', 'sd-ed-ch-lane-sel', edLanePickHandler)
    if (edCwPickHandler) edMap.off('click', 'sd-ed-ch-cw-sel', edCwPickHandler)
    edMap.remove()
    edMap = null
  }
  edPickHandler = null
  edPtHandler = null
  edLanePickHandler = null
  edCwPickHandler = null
}

/* 编辑器地图刷新：路口点位状态 + 路线线/序号 */
function refreshEditorMap() {
  if (!edMap || !edMap.getSource(ED_INT_SRC)) return
  const names = new Set(editForm.value.nodes.map(n => n.intersection_name))
  edMap.getSource(ED_INT_SRC).setData({
    type: 'FeatureCollection',
    features: allIntersections.value.map(i => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [i.lng, i.lat] },
      properties: { name: i.name, status: i.status === '1' ? '1' : '0', state: names.has(i.name) ? 'in' : 'out' },
    })),
  })

  const pts = editForm.value.nodes
    .map((n, i) => { const c = coordByName(n.intersection_name); return c ? { seq: i + 1, name: n.intersection_name, c } : null })
    .filter(Boolean)
  if (pts.length >= 2) {
    edMap.getSource(ED_LINE_SRC).setData({
      type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(p => p.c) }, properties: {},
    })
  } else {
    edMap.getSource(ED_LINE_SRC).setData(emptyFc())
  }
  edMap.getSource(ED_PT_SRC).setData({
    type: 'FeatureCollection',
    features: pts.map(p => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: p.c },
      properties: { seq: p.seq, name: p.name },
    })),
  })
}

function fitEditorToAll() {
  if (!edMap) return
  const list = allIntersections.value
  if (!list.length) return
  if (list.length === 1) { edMap.flyTo({ center: [list[0].lng, list[0].lat], zoom: 14, duration: 600 }); return }
  const bounds = list.reduce(
    (b, i) => b.extend([i.lng, i.lat]),
    new maplibregl.LngLatBounds([list[0].lng, list[0].lat], [list[0].lng, list[0].lat]),
  )
  edMap.fitBounds(bounds, { padding: 60, duration: 600, maxZoom: 15 })
}

/* ===== 车道叠加图层：zoom >= 17 时使用共享渠化几何绘制 ===== */
const dirOf = (code) => APPROACH_DIR_DEFS[(Number(code) || 1) - 1] || APPROACH_DIR_DEFS[0]
const numList = (v) => {
  if (Array.isArray(v)) return v.map(Number).filter(n => !isNaN(n))
  try { return JSON.parse(v || '[]').map(Number).filter(n => !isNaN(n)) } catch { return [] }
}

async function refreshLaneOverlay() {
  if (!edMap || !edMap.getSource(ED_LANE_SRC)) return
  const zoom = edMap.getZoom()
  if (zoom < LANE_OVERLAY_ZOOM) {
    edMap.getSource(ED_LANE_SRC).setData({ type: 'FeatureCollection', features: [] })
    return
  }
  if (laneOverlayLoading) return
  laneOverlayLoading = true
  try {
    const bounds = edMap.getBounds()
    const visible = allIntersections.value.filter(i => bounds.contains([i.lng, i.lat]))
    if (!visible.length) {
      edMap.getSource(ED_LANE_SRC).setData({ type: 'FeatureCollection', features: [] })
      return
    }
    const ids = visible.map(i => i.id)
    const [rsRes, laneRes, cwRes] = await Promise.all([
      dbList('biz_channel_roadseg', {}).catch(() => ({ rows: [] })),
      dbList('biz_channel_lane', {}).catch(() => ({ rows: [] })),
      dbList('biz_channel_crosswalk', {}).catch(() => ({ rows: [] })),
    ])
    const segRows = (rsRes.rows || []).filter(r => ids.includes(String(r.intersection_id)))
    const laneRows = (laneRes.rows || []).filter(r => ids.includes(String(r.intersection_id)))
    const cwRows = (cwRes.rows || []).filter(r => ids.includes(String(r.intersection_id)))

    const grouped = {}
    const ensureGroup = (iid) => { if (!grouped[iid]) grouped[iid] = { segs: [], lanes: [], cws: [] } }
    for (const seg of segRows) { ensureGroup(String(seg.intersection_id)); grouped[String(seg.intersection_id)].segs.push(seg) }
    for (const lane of laneRows) { ensureGroup(String(lane.intersection_id)); grouped[String(lane.intersection_id)].lanes.push(lane) }
    for (const cw of cwRows) { ensureGroup(String(cw.intersection_id)); grouped[String(cw.intersection_id)].cws.push(cw) }

    const allFeatures = []
    const scale = 0.15

    for (const inter of visible) {
      const iid = inter.id
      const g = grouped[iid]
      if (!g || !g.segs.length) continue

      const roadsRaw = g.segs.map(seg => {
        const dir = dirOf(seg.direction)
        const segLanes = g.lanes.filter(l => Number(l.approach) === Number(seg.direction))
        const inLanesArr = segLanes.filter(l => Number(l.attr) === 0).sort((a, b) => a.lane_no - b.lane_no)
        const outLanesArr = segLanes.filter(l => Number(l.attr) === 1).sort((a, b) => a.lane_no - b.lane_no)
        const cws = g.cws.filter(c => Number(c.approach) === Number(seg.direction))
        return {
          ...dir,
          name: seg.roadseg_name || '',
          inLanes: inLanesArr.length || 1,
          outLanes: outLanesArr.length || 1,
          lanesTurns: inLanesArr.map(l => TURN_CODE_MAP[l.turn] || ['straight']),
          crosswalk: cws.length > 0,
          pedMode: cws.some(c => Number(c.attr) === 21 || Number(c.attr) === 22) ? 'two' : 'single',
          inLaneNos: inLanesArr.map(l => Number(l.lane_no)),
          outLaneNos: outLanesArr.map(l => Number(l.lane_no)),
        }
      })

      /* 缓存未旋转基础数据（旋转模式实时重建用） */
      edRoadsCache[inter.name] = { lng: inter.lng, lat: inter.lat, roadsRaw }
      const rot = nodeRotOf(inter.name)
      const roads = rot ? roadsRaw.map(r => ({ ...r, deg: r.deg + rot })) : roadsRaw
      const features = buildChannelGeoJSON(inter.lng, inter.lat, roads, [], scale)
      for (const f of features) f.properties.name = inter.name
      allFeatures.push(...features)
    }

    if (edMap.getSource(ED_LANE_SRC)) {
      /* 缓存原始数据（不含 selected 状态） */
      laneOverlayData = { type: 'FeatureCollection', features: allFeatures }

      /* 编辑已有路线时，从 releases 回显车道选中状态（按路口增量同步：
         渠化要素按视口分批加载，一次性全局标志会导致后进入视口的路口无法回显） */
      const visibleNames = new Set(visible.map(i => i.name))
      for (const node of editForm.value.nodes) {
        const name = node.intersection_name
        if (!name || !node.releases?.length) continue
        if (!visibleNames.has(name) || laneEchoSynced.has(name)) continue
        /* 该路口在当前视口无渠化要素（未配置或加载失败）时不标记，等待下次加载重试 */
        if (!allFeatures.some(f => f.properties?.name === name)) continue
        laneEchoSynced.add(name)
        if (!laneSelections.value[name]) laneSelections.value[name] = new Map()
        const sel = laneSelections.value[name]

          for (const rel of node.releases) {
            /* 行人放行（斑马线）：按路口 + 方向 + 过街类型匹配 crosswalk 要素 */
            if (Number(rel.flow_type) === 0) {
              const cws = allFeatures.filter(f =>
                f.properties?.type === 'crosswalk' &&
                f.properties.name === name &&
                Number(f.properties.approach) === Number(rel.in_dir))
              if (!cws.length) {
                rel._pedType = Number(rel.ped_type) || 40
                rel._deg = APPROACH_DIR_DEFS[(rel.in_dir || 1) - 1]?.deg ?? 0
                continue
              }
              const pedType = Number(rel.ped_type) || (cws[0].properties.ped_mode === 'two' ? 41 : 40)
              /* 目标要素：41 → 进口段，42 → 出口段，40/未知 → 全部段（二次过街补建另一段的放行） */
              const targets = cws.filter(f => {
                const pt = pedTypeOf(f.properties)
                return pedType === 40 ? true : pt === pedType
              })
              let first = true
              for (const cw of targets) {
                const cwKey = featureSelKey(cw.properties)
                const pt = pedTypeOf(cw.properties)
                if (!sel.has(cwKey)) {
                  sel.set(cwKey, { approach: Number(rel.in_dir), flow_type: 0, outDir: Number(rel.in_dir), pedType: pt })
                  if (first) {
                    rel._laneKey = cwKey
                    rel._pedType = pt
                    rel._deg = cw.properties.deg ?? (APPROACH_DIR_DEFS[(rel.in_dir || 1) - 1]?.deg ?? 0)
                    first = false
                  } else {
                    /* 二次过街另一段：补建一条行人放行 */
                    node.releases.push({
                      flow_type: 0,
                      in_dir: Number(rel.in_dir),
                      out_dir: Number(rel.in_dir),
                      lock_type: Number(rel.lock_type ?? 3),
                      lock_stage_no: 0,
                      lock_time: Number(rel.lock_time ?? 500),
                      turns: ['straight'],
                      _laneKey: cwKey,
                      _pedType: pt,
                      _deg: cw.properties.deg ?? (APPROACH_DIR_DEFS[(rel.in_dir || 1) - 1]?.deg ?? 0),
                    })
                  }
                }
              }
              continue
            }
            const relTurnsArr = rel.turns || ['straight']
            const relTurns = [...relTurnsArr].sort().join(',')
            let matched = false
            let fallback = null
            for (const f of allFeatures) {
              if (f.properties?.type !== 'lane') continue
              if (f.properties.name !== name) continue
              if (Number(f.properties.approach) !== rel.in_dir) continue
              const laneKey = `${f.properties.road_key}:${f.properties.lane_index}`
              if (sel.has(laneKey)) continue
              const laneTurnsArr = (f.properties.turns || '').split(',').filter(Boolean)
              if ([...laneTurnsArr].sort().join(',') !== relTurns) {
                /* 精确匹配失败兜底：流向有交集的首条车道作为回显目标 */
                if (!fallback && relTurnsArr.some(t => laneTurnsArr.includes(t))) fallback = f
                continue
              }
              sel.set(laneKey, {
                approach: rel.in_dir,
                turns: relTurnsArr,
                outDir: rel.out_dir,
              })
              rel._laneKey = laneKey
              rel._deg = f.properties.deg ?? (APPROACH_DIR_DEFS[(rel.in_dir || 1) - 1]?.deg ?? 0)
              matched = true
              break
            }
            if (!matched && fallback) {
              const laneKey = `${fallback.properties.road_key}:${fallback.properties.lane_index}`
              sel.set(laneKey, {
                approach: rel.in_dir,
                turns: relTurnsArr,
                outDir: rel.out_dir,
              })
              rel._laneKey = laneKey
              rel._deg = fallback.properties.deg ?? (APPROACH_DIR_DEFS[(rel.in_dir || 1) - 1]?.deg ?? 0)
              matched = true
            }
            if (!matched) {
              rel._deg = APPROACH_DIR_DEFS[(rel.in_dir || 1) - 1]?.deg ?? 0
            }
          }
      }

      /* 应用当前选择状态（车道 + 斑马线） */
      const featuresWithSel = allFeatures.map(f => {
        if (f.properties?.type !== 'lane' && f.properties?.type !== 'crosswalk') return f
        const selKey = featureSelKey(f.properties)
        const name = f.properties.name
        const sel = laneSelections.value[name]
        if (sel && sel.has(selKey)) {
          return { ...f, properties: { ...f.properties, selected: 1 } }
        }
        return f
      })
      edMap.getSource(ED_LANE_SRC).setData({ type: 'FeatureCollection', features: featuresWithSel })
    }
  } catch (err) {
    console.warn('[特勤预案] 车道叠加图层加载失败:', err.message || err)
  } finally {
    laneOverlayLoading = false
  }
}

function onEditorMapZoom() {
  if (!edMap) return
  if (edMap.getZoom() >= LANE_OVERLAY_ZOOM) {
    refreshLaneOverlay()
  } else if (edMap.getSource(ED_LANE_SRC)) {
    edMap.getSource(ED_LANE_SRC).setData({ type: 'FeatureCollection', features: [] })
  }
}

/* 地图点选 / 列表移除 共用：按名称切换节点 */
function toggleNodeByName(name) {
  const nodes = editForm.value.nodes
  const idx = nodes.findIndex(n => n.intersection_name === name)
  if (idx >= 0) {
    nodes.splice(idx, 1)
    /* 同步清除该路口的车道/斑马线选中状态 */
    if (laneSelections.value[name]) {
      delete laneSelections.value[name]
      laneSelections.value = { ...laneSelections.value }
      updateLaneSelectionOverlay()
    }
    toast(`已移出「${name}」`)
  } else {
    if (nodes.length >= 128) { toast('勤务路口至多 128 个', 'warn'); return }
    nodes.push(newNode(name))
    toast(`已添加「${name}」`)
  }
  refreshEditorMap()
}

/* ===== 车道选择：自动计算进出口方向 ===== */
const OPPOSITE = { 1: 5, 2: 6, 3: 7, 4: 8, 5: 1, 6: 2, 7: 3, 8: 4 }
const DIR_LABEL = { 1: '北', 2: '东北', 3: '东', 4: '东南', 5: '南', 6: '西南', 7: '西', 8: '西北' }

function turnToOutDir(turns, approach) {
  if (turns.includes('straight')) return OPPOSITE[approach] || approach
  if (turns.includes('left')) {
    const leftMap = { 1: 7, 2: 8, 3: 1, 4: 2, 5: 3, 6: 4, 7: 5, 8: 6 }
    return leftMap[approach] || approach
  }
  if (turns.includes('right')) {
    const rightMap = { 1: 3, 2: 4, 3: 5, 4: 6, 5: 7, 6: 8, 7: 1, 8: 2 }
    return rightMap[approach] || approach
  }
  return OPPOSITE[approach] || approach
}

function dirsToTurns(inDir, outDir) {
  const a = Number(inDir), b = Number(outDir)
  if (OPPOSITE[a] === b) return ['straight']
  const leftMap = { 1: 7, 2: 8, 3: 1, 4: 2, 5: 3, 6: 4, 7: 5, 8: 6 }
  if (leftMap[a] === b) return ['left']
  const rightMap = { 1: 3, 2: 4, 3: 5, 4: 6, 5: 7, 6: 8, 7: 1, 8: 2 }
  if (rightMap[a] === b) return ['right']
  if (a === b) return ['uturn']
  return ['straight']
}

const laneSelections = ref({})

function onLaneClick(props) {
  const name = props.name
  if (!name) return
  const approach = Number(props.approach)
  const laneIndex = Number(props.lane_index)
  const roadKey = props.road_key
  const turns = (props.turns || '').split(',').filter(Boolean)
  const laneKey = `${roadKey}:${laneIndex}`
  const nodes = editForm.value.nodes

  /* 初始化该路口的车道选择 */
  if (!laneSelections.value[name]) laneSelections.value[name] = new Map()
  const sel = laneSelections.value[name]

  /* 判断当前是选中还是取消 */
  const isSelecting = !sel.has(laneKey)

  if (isSelecting) {
    /* === 选中车道 === */
    const outDir = turnToOutDir(turns, approach)
    console.log('[laneClick] SELECT:', { name, laneKey, approach, turns, outDir, deg: props.deg })
    sel.set(laneKey, { approach, turns, outDir })

    /* 若路口不在勤务路口列表中，先添加 */
    let node = nodes.find(n => n.intersection_name === name)
    if (!node) {
      if (nodes.length >= 128) { toast('勤务路口至多 128 个', 'warn'); sel.delete(laneKey); return }
      node = { intersection_name: name, releases: [], rot: 0 }
      nodes.push(node)
    }
    /* 添加该车道的放行规则 */
    node.releases.push({
      flow_type: 1,
      in_dir: approach,
      out_dir: outDir,
      lock_type: 3,
      lock_stage_no: 0,
      lock_time: nodeLockTime(node) || 500,
      turns: [...turns],
      _laneKey: laneKey,
      _deg: Number(props.deg ?? 0),
    })
  } else {
    /* === 取消选中 === */
    sel.delete(laneKey)

    const node = nodes.find(n => n.intersection_name === name)
    if (node) {
      /* 按 laneKey 精确匹配删除对应的放行 */
      const relIdx = node.releases.findIndex(r => r._laneKey === laneKey)
      if (relIdx >= 0) node.releases.splice(relIdx, 1)

      /* 若该路口无选中车道了，从勤务路口中删除 */
      if (sel.size === 0) {
        const nodeIdx = nodes.findIndex(n => n.intersection_name === name)
        if (nodeIdx >= 0) nodes.splice(nodeIdx, 1)
        delete laneSelections.value[name]
      }
    }
  }

  laneSelections.value = { ...laneSelections.value }
  updateLaneSelectionOverlay()
  refreshEditorMap()
}

/* 斑马线选择键：一次过街整条为一个单位；二次过街进/出口段分别可选 */
function featureSelKey(p) {
  if (p?.type === 'crosswalk') return `cw:${p.road_key}:${p.ped_mode === 'two' ? (p.half || 'in') : 'all'}`
  return `${p.road_key}:${p.lane_index}`
}

/* 行人过街类型（与方案配置行人灯组一致）：40 一次过街 / 41 二次过街·进口 / 42 二次过街·出口 */
function pedTypeOf(props) {
  if (props.ped_mode !== 'two') return 40
  return props.half === 'out' ? 42 : 41
}

/* 点击斑马线：行人过街作为锁定方向，进口道与出口道均取所在路段方向值 */
function onCrosswalkClick(props) {
  const name = props.name
  if (!name) return
  const approach = Number(props.approach)
  const cwKey = featureSelKey(props)
  const pedType = pedTypeOf(props)
  const nodes = editForm.value.nodes

  if (!laneSelections.value[name]) laneSelections.value[name] = new Map()
  const sel = laneSelections.value[name]
  const isSelecting = !sel.has(cwKey)

  if (isSelecting) {
    sel.set(cwKey, { approach, flow_type: 0, outDir: approach, pedType })
    let node = nodes.find(n => n.intersection_name === name)
    if (!node) {
      if (nodes.length >= 128) { toast('勤务路口至多 128 个', 'warn'); sel.delete(cwKey); return }
      node = { intersection_name: name, releases: [], rot: 0 }
      nodes.push(node)
    }
    node.releases.push({
      flow_type: 0,
      in_dir: approach,
      out_dir: approach,
      lock_type: 3,
      lock_stage_no: 0,
      lock_time: nodeLockTime(node) || 500,
      turns: ['straight'],
      _laneKey: cwKey,
      _pedType: pedType,
      _deg: Number(props.deg ?? 0),
    })
  } else {
    sel.delete(cwKey)
    const node = nodes.find(n => n.intersection_name === name)
    if (node) {
      const relIdx = node.releases.findIndex(r => r._laneKey === cwKey)
      if (relIdx >= 0) node.releases.splice(relIdx, 1)
      if (sel.size === 0) {
        const nodeIdx = nodes.findIndex(n => n.intersection_name === name)
        if (nodeIdx >= 0) nodes.splice(nodeIdx, 1)
        delete laneSelections.value[name]
      }
    }
  }

  laneSelections.value = { ...laneSelections.value }
  updateLaneSelectionOverlay()
  refreshEditorMap()
}

function updateLaneSelectionOverlay() {
  if (!edMap || !edMap.getSource(ED_LANE_SRC) || !laneOverlayData?.features) return
  const updated = {
    type: 'FeatureCollection',
    features: laneOverlayData.features.map(f => {
      if (!f.properties) return f
      if (f.properties.type !== 'lane' && f.properties.type !== 'crosswalk') return f
      const selKey = featureSelKey(f.properties)
      const interName = f.properties.name
      const sel = laneSelections.value[interName]
      const isSelected = sel && sel.has(selKey) ? 1 : 0
      return { ...f, properties: { ...f.properties, selected: isSelected } }
    }),
  }
  edMap.getSource(ED_LANE_SRC).setData(updated)
  /* 强制立即重绘，不等下次交互触发 */
  if (edMap.triggerRepaint) edMap.triggerRepaint()
}

/* ===== 渠化图旋转（协议 V1.15 rot_angle） ===== */
const rotatingNodeIdx = ref(null)
const edRoadsCache = {} /* name -> { lng, lat, roadsRaw } 未旋转基础数据，旋转实时重建用 */
let rotDrag = null      /* { startBearing, startRot } */
let rotMoved = false    /* 旋转拖拽已产生位移：抑制紧随其后的 click 误选车道 */

function nodeRotOf(name) {
  const n = editForm.value.nodes.find(x => x.intersection_name === name)
  return n ? (Number(n.rot) || 0) : 0
}

function bearingDeg(from, to) {
  const d2r = Math.PI / 180
  const dLng = (to[0] - from[0]) * d2r
  const f1 = from[1] * d2r
  const f2 = to[1] * d2r
  const y = Math.sin(dLng) * Math.cos(f2)
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dLng)
  return (Math.atan2(y, x) / d2r + 360) % 360
}

/* 按当前旋转角重建单个路口的渠化要素（实时预览，不重新请求后台） */
function rebuildIntersectionFeatures(name) {
  const c = edRoadsCache[name]
  if (!c || !laneOverlayData) return
  const rot = nodeRotOf(name)
  const roads = rot ? c.roadsRaw.map(r => ({ ...r, deg: r.deg + rot })) : c.roadsRaw
  const features = buildChannelGeoJSON(c.lng, c.lat, roads, [], 0.15)
  for (const f of features) f.properties.name = name
  laneOverlayData.features = [
    ...laneOverlayData.features.filter(f => f.properties?.name !== name),
    ...features,
  ]
  updateLaneSelectionOverlay()
}

function setNodeRot(idx, v) {
  const node = editForm.value.nodes[idx]
  if (!node) return
  const rot = ((Math.round(Number(v) || 0) % 360) + 360) % 360
  node.rot = rot
  /* 放行图标角度随旋转同步 */
  for (const r of node.releases) {
    r._deg = (APPROACH_DIR_DEFS[(Number(r.in_dir) || 1) - 1]?.deg ?? 0) + rot
  }
  rebuildIntersectionFeatures(node.intersection_name)
}

function onRotEsc(e) {
  if (e.key === 'Escape') stopRotateMode()
}

function stopRotateMode() {
  rotatingNodeIdx.value = null
  rotDrag = null
  document.removeEventListener('keydown', onRotEsc)
  if (edMap) {
    edMap.dragPan.enable()
    edMap.getCanvas().style.cursor = ''
  }
}

function toggleRotateMode(idx) {
  if (rotatingNodeIdx.value === idx) { stopRotateMode(); return }
  rotatingNodeIdx.value = idx
  rotDrag = null
  document.addEventListener('keydown', onRotEsc)
  if (edMap) {
    edMap.dragPan.disable()
    edMap.getCanvas().style.cursor = 'grab'
  }
  const node = editForm.value.nodes[idx]
  if (node) toast(`旋转模式：在地图上按住拖拽，绕「${node.intersection_name}」中心旋转渠化图`, 'success')
}

function removeNode(idx) {
  const node = editForm.value.nodes[idx]
  editForm.value.nodes.splice(idx, 1)
  if (node && laneSelections.value[node.intersection_name]) {
    delete laneSelections.value[node.intersection_name]
    laneSelections.value = { ...laneSelections.value }
    updateLaneSelectionOverlay()
  }
  refreshEditorMap()
}
function moveNode(idx, dir) {
  const arr = editForm.value.nodes
  const t = idx + dir
  if (t < 0 || t >= arr.length) return
  const tmp = arr[idx]; arr[idx] = arr[t]; arr[t] = tmp
  refreshEditorMap()
}
function onLockTypeChange(rel, v) {
  rel.lock_type = v
  if (v !== 4) rel.lock_stage_no = 0
}

function addRelease(node) {
  if (node.releases.length >= 32) return
  node.releases.push(newRelease())
}

function removeRelease(node, idx) {
  if (!node.releases.length) return
  node.releases.splice(idx, 1)
}

/* 节点共享锁定时长：取第一条放行的 lock_time */
function nodeLockTime(node) {
  return node.releases?.[0]?.lock_time ?? 0
}
function setNodeLockTime(node, v) {
  for (const r of node.releases) r.lock_time = v
}

/* 放行规则转向箭头（直接复用 channelGeometry 的 laneTurnArrowPath，保证与路口图完全一致） */
function releaseArrowD(rel) {
  const turns = rel.turns || ['straight']
  console.log('[arrowD] turns:', turns, 'deg:', rel._deg, 'd:', laneTurnArrowPath(24, turns).substring(0, 60))
  return laneTurnArrowPath(24, turns)
}

watch(() => editForm.value.nodes.length, () => { if (showEditor.value) refreshEditorMap() })

/* ===== 保存（协议 12.3 / 12.4） ===== */
function validateForm() {
  const name = editForm.value.route_name.trim()
  if (!name) return '请输入路线名称'
  if (name.length > 50) return '路线名称不能超过 50 字符'
  const nodes = editForm.value.nodes
  if (!nodes.length) return '请从地图选取至少 1 个路口'
  if (nodes.length > 128) return '勤务路口至多 128 个'
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (!n.intersection_name) return `第 ${i + 1} 个路口名称为空`
    const rotV = Number(n.rot) || 0
    if (rotV < 0 || rotV > 359) return `第 ${i + 1} 个路口「${n.intersection_name}」旋转角度须在 0~359 度之间`
    if (!n.releases?.length) return `第 ${i + 1} 个路口「${n.intersection_name}」未选择锁定方向，请在渠化图中选择车道或行人道`
    if (n.releases.length > 32) return `第 ${i + 1} 个路口放行规则至多 32 条`
    for (let j = 0; j < n.releases.length; j++) {
      const r = n.releases[j]
      if (Number(r.lock_type) === 4 && !(Number(r.lock_stage_no) > 0)) return `第 ${i + 1} 个路口第 ${j + 1} 条放行：锁定指定阶段时阶段号必须大于 0`
      const lt = Number(r.lock_time)
      if (!(lt >= 0 && lt <= 3600)) return `第 ${i + 1} 个路口第 ${j + 1} 条放行：锁定时长须在 0~3600 秒之间`
      /* 协议 V1.14：行人流 ped_type 取值须为 0/40/41/42 */
      if (Number(r.flow_type) === 0) {
        const pt = Number(r._pedType || r.ped_type || 0)
        if (![0, 40, 41, 42].includes(pt)) return `第 ${i + 1} 个路口第 ${j + 1} 条放行：行人过街类型无效（须为 40/41/42）`
      }
    }
  }
  return null
}

function buildNodesPayload() {
  return editForm.value.nodes.map(n => ({
    intersection_name: n.intersection_name,
    rot_angle: ((Math.round(Number(n.rot) || 0) % 360) + 360) % 360,
    releases: (n.releases || []).map(r => {
      const lt = Number(r.lock_type)
      const isPed = Number(r.flow_type) === 0
      /* 协议 V1.14：ped_type 仅 flow_type=0 时有效，取值须为 40/41/42（0=无效缺省）；非行人流不传，后端强制落 0 */
      const pedType = Number(r._pedType || r.ped_type)
      return {
        flow_type: Number(r.flow_type),
        in_dir: Number(r.in_dir),
        out_dir: Number(r.out_dir),
        lock_type: lt,
        lock_stage_no: lt === 4 ? Number(r.lock_stage_no) : 0,
        lock_time: Number(r.lock_time) || 0,
        ...(isPed ? { ped_type: [40, 41, 42].includes(pedType) ? pedType : 40 } : {}),
      }
    }),
  }))
}

async function saveRoute() {
  const verr = validateForm()
  if (verr) { toast(verr, 'warn'); return }
  saving.value = true
  try {
    const data = {
      route_name: editForm.value.route_name.trim(),
      duty_level: Number(editForm.value.duty_level),
      nodes: buildNodesPayload(),
    }
    if (isEditing.value) {
      await updateSpecialRoute(editRouteNo.value, data)
      toast('路线已更新')
    } else {
      await addSpecialRoute(data)
      toast('路线已创建')
    }
    closeEditor()
    await loadRoutes()
    if (selectedRouteNo.value) {
      const cur = routes.value.find(r => Number(r.route_no) === Number(selectedRouteNo.value))
      if (cur) selectRoute(cur)
      else clearSelection()
    }
  } catch (err) {
    toast(err.message || '保存失败', 'warn')
  } finally {
    saving.value = false
  }
}

/* ===== 删除 ===== */
function askDelete(route) { confirmDelete.value = route }

async function doDelete() {
  if (!confirmDelete.value) return
  try {
    await deleteSpecialRoute(confirmDelete.value.route_no)
    toast('路线已删除')
    if (Number(selectedRouteNo.value) === Number(confirmDelete.value.route_no)) clearSelection()
    await loadRoutes()
  } catch (err) {
    toast(err.message || '删除失败', 'warn')
  } finally {
    confirmDelete.value = null
  }
}

/* ===== 多路线勾选 & 地图显示 ===== */
const ROUTE_COLORS = ['#00f0ff', '#ff6b9d', '#ffd166', '#06d6a0', '#c77dff', '#ff9f43']
const checkedRoutes = ref(new Set())

/* 城市交通诱导式流向箭头：实心箭杆 + 三角箭头、深色描边（朝右基准，沿线放置时随路线方向旋转） */
function makeGuideArrowImage(color) {
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  const trace = () => {
    ctx.beginPath()
    ctx.moveTo(4, 25)
    ctx.lineTo(34, 25)
    ctx.lineTo(34, 12)
    ctx.lineTo(60, 32)
    ctx.lineTo(34, 52)
    ctx.lineTo(34, 39)
    ctx.lineTo(4, 39)
    ctx.closePath()
  }
  trace()
  ctx.strokeStyle = 'rgba(2, 16, 32, 0.9)'
  ctx.lineWidth = 6
  ctx.stroke()
  trace()
  ctx.fillStyle = color
  ctx.fill()
  /* MapLibre addImage 接受 ImageData（与 makeEdIcon 一致），不接受 canvas 元素 */
  return ctx.getImageData(0, 0, size, size)
}

function ensureGuideImages(m) {
  ROUTE_COLORS.forEach((c, i) => {
    if (!m.hasImage(`sd-guide-arrow-${i}`)) m.addImage(`sd-guide-arrow-${i}`, makeGuideArrowImage(c), { pixelRatio: 2 })
  })
}

function toggleRouteCheck(routeNo) {
  const s = new Set(checkedRoutes.value)
  if (s.has(routeNo)) s.delete(routeNo)
  else s.add(routeNo)
  checkedRoutes.value = s
  refreshParentMapRoutes()
}

const checkedRouteList = computed(() =>
  routes.value.filter(r => checkedRoutes.value.has(r.route_no))
)

/* 父级地图：多路线可视化 */
const PM_LANE_SRC = 'sd-pm-lane-src'
const PM_LANE_ZOOM = 17
let pmLaneOverlayData = null
let pmLaneLoading = false

function removeParentRouteLayers() {
  const m = props.map
  if (!m) return
  const ids = ['sd-pm-lbl', 'sd-pm-guide', 'sd-pm-line', 'sd-pm-line-case',
    'sd-pm-lane-sel', 'sd-pm-arrow', 'sd-pm-crosswalk', 'sd-pm-stop',
    'sd-pm-divider', 'sd-pm-div-in', 'sd-pm-center', 'sd-pm-edge',
    'sd-pm-lane-fill', 'sd-pm-curb']
  ids.forEach(id => { if (m.getLayer(id)) m.removeLayer(id) })
  ;[PM_LANE_SRC, 'sd-pm-route-src', 'sd-pm-route-line-src'].forEach(id => {
    if (m.getSource(id)) m.removeSource(id)
  })
}

function ensureParentRouteLayers() {
  const m = props.map
  if (!m || m.getLayer('sd-pm-line')) return
  ensureGuideImages(m)
  m.addSource('sd-pm-route-line-src', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  /* 路线底线：深色描边 + 实线主线（导航诱导风格） */
  m.addLayer({
    id: 'sd-pm-line-case', type: 'line', source: 'sd-pm-route-line-src',
    paint: { 'line-color': 'rgba(2, 16, 32, 0.8)', 'line-width': 7.5, 'line-opacity': 0.9 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  })
  m.addLayer({
    id: 'sd-pm-line', type: 'line', source: 'sd-pm-route-line-src',
    paint: { 'line-color': ['get', 'color'], 'line-width': 3.5, 'line-opacity': 0.95 },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  })
  /* 流向引导箭头：沿路线数字化方向（路口序号从小到大）等距放置，随线旋转 */
  m.addLayer({
    id: 'sd-pm-guide', type: 'symbol', source: 'sd-pm-route-line-src',
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 120,
      'icon-image': ['get', 'arrow_img'],
      'icon-size': 0.8,
      'icon-rotation-alignment': 'map',
      'icon-keep-upright': false,
      'icon-allow-overlap': true,
    },
  })
  m.addSource('sd-pm-route-src', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  m.addLayer({
    id: 'sd-pm-lbl', type: 'symbol', source: 'sd-pm-route-src',
    layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-allow-overlap': true },
    paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 2.5 },
  })
}

function ensureParentLaneLayers() {
  const m = props.map
  if (!m || m.getLayer('sd-pm-curb')) return
  m.addSource(PM_LANE_SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  m.addLayer({ id: 'sd-pm-curb', type: 'fill', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'curb'], paint: { 'fill-color': 'rgba(6,15,30,0.78)', 'fill-outline-color': 'rgba(210,235,255,0.55)' } })
  m.addLayer({ id: 'sd-pm-lane-fill', type: 'fill', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'road'], paint: { 'fill-color': 'rgba(6,15,30,0.78)' } })
  m.addLayer({ id: 'sd-pm-edge', type: 'line', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'edge'], paint: { 'line-color': 'rgba(210,235,255,0.75)', 'line-width': 1.5 } })
  m.addLayer({ id: 'sd-pm-center', type: 'line', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'center'], paint: { 'line-color': '#f5b800', 'line-width': 2 } })
  m.addLayer({ id: 'sd-pm-div-in', type: 'line', source: PM_LANE_SRC, filter: ['all', ['==', ['get', 'type'], 'divider'], ['==', ['get', 'dir'], 'in']], paint: { 'line-color': 'rgba(210,235,255,0.6)', 'line-width': 1 } })
  m.addLayer({ id: 'sd-pm-divider', type: 'line', source: PM_LANE_SRC, filter: ['all', ['==', ['get', 'type'], 'divider'], ['==', ['get', 'dir'], 'out']], paint: { 'line-color': 'rgba(210,235,255,0.35)', 'line-width': 1, 'line-dasharray': [5, 5] } })
  m.addLayer({ id: 'sd-pm-stop', type: 'line', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'stop'], paint: { 'line-color': 'rgba(210,235,255,0.85)', 'line-width': 3 } })
  m.addLayer({ id: 'sd-pm-crosswalk', type: 'fill', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'crosswalk'], paint: { 'fill-color': 'rgba(230,245,255,0.9)' } })
  m.addLayer({ id: 'sd-pm-arrow', type: 'line', source: PM_LANE_SRC, filter: ['==', ['get', 'type'], 'arrow'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': 'rgba(210,235,255,0.85)', 'line-width': 2.5 } })
  m.addLayer({
    id: 'sd-pm-lane-sel', type: 'fill', source: PM_LANE_SRC,
    filter: ['==', ['get', 'type'], 'lane'],
    paint: {
      'fill-color': ['case', ['==', ['get', 'selected'], 1], 'rgba(0,120,50,0.45)', 'rgba(0,0,0,0)'],
      'fill-outline-color': ['case', ['==', ['get', 'selected'], 1], 'rgba(0,160,70,0.7)', 'rgba(0,0,0,0)'],
    },
  })
}

function refreshParentMapRoutes() {
  try {
    const m = props.map
    if (!m) return
    removeParentRouteLayers()
    const list = checkedRouteList.value
    if (!list.length) {
      if (m.getSource(PM_LANE_SRC)) m.getSource(PM_LANE_SRC).setData({ type: 'FeatureCollection', features: [] })
      if (!selectedRouteNo.value) stopFlowAnim()
      return
    }
    ensureParentRouteLayers()
    ensureParentLaneLayers()

  const lineFeatures = []
  const ptFeatures = []
  list.forEach((route, ci) => {
    const color = ROUTE_COLORS[ci % ROUTE_COLORS.length]
    const pts = route.nodes
      .map((n, i) => { const c = coordByName(n.intersection_name); return c ? { seq: i + 1, n, c } : null })
      .filter(Boolean)
    if (!pts.length) return
    if (pts.length >= 2) {
      lineFeatures.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: pts.map(p => p.c) },
        properties: { color, arrow_img: `sd-guide-arrow-${ci % ROUTE_COLORS.length}` },
      })
    }
    pts.forEach(p => {
      ptFeatures.push({
        type: 'Feature', geometry: { type: 'Point', coordinates: p.c },
        properties: { color, label: `${route.route_name} #${p.seq}`, seq: p.seq, name: p.n.intersection_name },
      })
    })
  })
  if (m.getSource('sd-pm-route-line-src')) m.getSource('sd-pm-route-line-src').setData({ type: 'FeatureCollection', features: lineFeatures })
  if (m.getSource('sd-pm-route-src')) m.getSource('sd-pm-route-src').setData({ type: 'FeatureCollection', features: ptFeatures })

  refreshParentLaneOverlay()
  } catch (err) {
    console.warn('[特勤预案] 刷新父地图路线失败:', err.message || err)
  }
}

async function refreshParentLaneOverlay() {
  const m = props.map
  if (!m || !m.getSource(PM_LANE_SRC)) return
  if (m.getZoom() < PM_LANE_ZOOM) {
    m.getSource(PM_LANE_SRC).setData({ type: 'FeatureCollection', features: [] })
    return
  }
  if (pmLaneLoading) return
  pmLaneLoading = true
  try {
    const list = checkedRouteList.value
    if (!list.length) return

    const nameSet = new Set()
    list.forEach(r => r.nodes.forEach(n => nameSet.add(n.intersection_name)))
    /* 路口渠化图旋转角（协议 V1.15 rot_angle）：同名路口取首个勾选路线的角度 */
    const rotMap = new Map()
    list.forEach(r => r.nodes.forEach(n => {
      if (!rotMap.has(n.intersection_name)) rotMap.set(n.intersection_name, Number(n.rot) || 0)
    }))
    const releaseMap = new Map()
    list.forEach(r => {
      r.nodes.forEach(n => {
        const key = n.intersection_name
        if (!releaseMap.has(key)) releaseMap.set(key, [])
        releaseMap.get(key).push(...(n.releases || []))
      })
    })

    const bounds = m.getBounds()
    const visible = allIntersections.value.filter(i => nameSet.has(i.name) && bounds.contains([i.lng, i.lat]))
    if (!visible.length) {
      m.getSource(PM_LANE_SRC).setData({ type: 'FeatureCollection', features: [] })
      return
    }

    const ids = visible.map(i => i.id)
    const [rsRes, laneRes, cwRes] = await Promise.all([
      dbList('biz_channel_roadseg', {}).catch(() => ({ rows: [] })),
      dbList('biz_channel_lane', {}).catch(() => ({ rows: [] })),
      dbList('biz_channel_crosswalk', {}).catch(() => ({ rows: [] })),
    ])
    const segRows = (rsRes.rows || []).filter(r => ids.includes(String(r.intersection_id)))
    const laneRows = (laneRes.rows || []).filter(r => ids.includes(String(r.intersection_id)))
    const cwRows = (cwRes.rows || []).filter(r => ids.includes(String(r.intersection_id)))

    const grouped = {}
    const ensureGroup = (iid) => { if (!grouped[iid]) grouped[iid] = { segs: [], lanes: [], cws: [] } }
    for (const seg of segRows) { ensureGroup(String(seg.intersection_id)); grouped[String(seg.intersection_id)].segs.push(seg) }
    for (const lane of laneRows) { ensureGroup(String(lane.intersection_id)); grouped[String(lane.intersection_id)].lanes.push(lane) }
    for (const cw of cwRows) { ensureGroup(String(cw.intersection_id)); grouped[String(cw.intersection_id)].cws.push(cw) }

    const allFeatures = []
    const scale = 0.15
    const dirOf2 = (code) => APPROACH_DIR_DEFS[(Number(code) || 1) - 1] || APPROACH_DIR_DEFS[0]

    for (const inter of visible) {
      const iid = inter.id
      const g = grouped[iid]
      if (!g || !g.segs.length) continue
      const roadsRaw = g.segs.map(seg => {
        const dir = dirOf2(seg.direction)
        const segLanes = g.lanes.filter(l => Number(l.approach) === Number(seg.direction))
        const inLanesArr = segLanes.filter(l => Number(l.attr) === 0).sort((a, b) => a.lane_no - b.lane_no)
        const outLanesArr = segLanes.filter(l => Number(l.attr) === 1).sort((a, b) => a.lane_no - b.lane_no)
        const cws = g.cws.filter(c => Number(c.approach) === Number(seg.direction))
        return {
          ...dir,
          deg: dir.deg + (rotMap.get(inter.name) || 0),
          name: seg.roadseg_name || '',
          inLanes: inLanesArr.length || 1,
          outLanes: outLanesArr.length || 1,
          lanesTurns: inLanesArr.map(l => TURN_CODE_MAP[l.turn] || ['straight']),
          crosswalk: cws.length > 0,
          pedMode: cws.some(c => Number(c.attr) === 21 || Number(c.attr) === 22) ? 'two' : 'single',
        }
      })
      const features = buildChannelGeoJSON(inter.lng, inter.lat, roadsRaw, [], scale)
      for (const f of features) f.properties.name = inter.name
      allFeatures.push(...features)
    }

    const featuresWithSel = allFeatures.map(f => {
      if (f.properties?.type !== 'lane') return f
      const laneKey = `${f.properties.road_key}:${f.properties.lane_index}`
      const name = f.properties.name
      const rels = releaseMap.get(name) || []
      const approach = Number(f.properties.approach)
      const laneTurns = (f.properties.turns || '').split(',').filter(Boolean).sort().join(',')
      const matched = rels.some(rel => {
        if (Number(rel.in_dir) !== approach) return false
        const relTurnsArr = rel.turns || ['straight']
        const relTurns = [...relTurnsArr].sort().join(',')
        if (relTurns === laneTurns) return true
        /* 精确匹配失败兜底：流向有交集即视为匹配（路线保存后车道转向被调整的场景） */
        const laneTurnsArr = (f.properties.turns || '').split(',').filter(Boolean)
        return relTurnsArr.some(t => laneTurnsArr.includes(t))
      })
      if (matched) return { ...f, properties: { ...f.properties, selected: 1 } }
      return f
    })
    if (m.getSource(PM_LANE_SRC)) m.getSource(PM_LANE_SRC).setData({ type: 'FeatureCollection', features: featuresWithSel })
  } catch (err) {
    console.warn('[特勤预案] 父地图车道叠加失败:', err.message || err)
  } finally {
    pmLaneLoading = false
  }
}

/* 控制面板 —— 每个路口独立 */
const interControls = reactive({})
let cdGlobalTimer = null

function cdTick() {
  let anyRunning = false
  for (const name in interControls) {
    const c = interControls[name]
    if (!c.running) continue
    anyRunning = true
    c.remaining = Math.max(0, c.remaining - 1)
    if (c.remaining <= 0) {
      c.running = false
      c.remaining = 0
    }
  }
  if (!anyRunning && cdGlobalTimer) {
    clearInterval(cdGlobalTimer)
    cdGlobalTimer = null
  }
}

function cdExecute(name) {
  if (!interControls[name]) interControls[name] = { duration: 500, running: false, remaining: 500 }
  const c = interControls[name]
  if (c.running) return
  c.remaining = c.duration
  c.running = true
  if (!cdGlobalTimer) cdGlobalTimer = setInterval(cdTick, 1000)
}
function cdCancel(name) {
  const c = interControls[name]
  if (!c) return
  c.running = false
  c.remaining = c.duration
}
function cdSetDuration(name, v) {
  if (!interControls[name]) interControls[name] = { duration: 500, running: false, remaining: 500 }
  interControls[name].duration = Math.max(1, Number(v) || 500)
  if (!interControls[name].running) interControls[name].remaining = interControls[name].duration
}

const checkedRouteGroups = computed(() => {
  return checkedRouteList.value.map((route, ci) => ({
    route_no: route.route_no,
    route_name: route.route_name,
    duty_level: route.duty_level,
    colorIdx: ci,
    nodes: route.nodes.map((node, ni) => ({
      seq: ni + 1,
      name: node.intersection_name,
      releases: node.releases,
    })),
  }))
})

function ctrlKey(routeNo, name) { return `${routeNo}::${name}` }

function approachDeg(inDir) {
  const def = APPROACH_DIR_DEFS[(Number(inDir) || 1) - 1]
  return def ? def.deg : 0
}

function getCtrl(name) {
  if (!interControls[name]) interControls[name] = { duration: 500, running: false, remaining: 500 }
  return interControls[name]
}

watch(checkedRouteList, () => {
  if (!checkedRouteList.value.length) {
    for (const name in interControls) {
      interControls[name].running = false
    }
    if (cdGlobalTimer) { clearInterval(cdGlobalTimer); cdGlobalTimer = null }
  }
})

/* ===== 生命周期 ===== */
function onParentMapZoom() {
  if (checkedRoutes.value.size && props.map) {
    refreshParentLaneOverlay()
  }
}
function onParentMapMove() {
  if (checkedRoutes.value.size && props.map) {
    refreshParentLaneOverlay()
  }
}

onMounted(() => {
  loadRoutes()
  loadAllIntersections()
  if (props.map) {
    props.map.on('zoomend', onParentMapZoom)
    props.map.on('moveend', onParentMapMove)
  }
})

onUnmounted(() => {
  removeRouteLayers()
  removeParentRouteLayers()
  destroyEditorMap()
  stopFlowAnim()
  if (cdGlobalTimer) { clearInterval(cdGlobalTimer); cdGlobalTimer = null }
  if (props.map) {
    props.map.off('zoomend', onParentMapZoom)
    props.map.off('moveend', onParentMapMove)
  }
})
</script>

<template>
  <div class="sd-panel">
    <!-- ===== 左侧：路线列表 ===== -->
    <aside class="sd-sidebar">
      <div class="sd-sidebar-glow"></div>
      <div class="sd-sidebar-head">
        <span class="sd-sidebar-label">特勤预案</span>
        <span class="sd-sidebar-sub">SPECIAL DUTY PLAN</span>
      </div>

      <div class="sd-search">
        <svg class="sd-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="7" /><path d="M21 21l-4.35-4.35" />
        </svg>
        <input v-model="searchQuery" type="text" placeholder="搜索路线名称..." class="sd-search-input" />
      </div>

      <div class="sd-list" role="listbox" aria-label="特勤路线列表">
        <div v-if="loading" class="sd-list-loading">
          <div class="sd-loading-ring"></div>
          <span>加载中...</span>
        </div>
        <template v-else-if="filteredRoutes.length">
          <div
            v-for="(route, idx) in filteredRoutes"
            :key="route.route_no"
            class="sd-route-card"
            :class="{ active: Number(selectedRouteNo) === Number(route.route_no), 'sd-card-checked': checkedRoutes.has(route.route_no) }"
            role="option"
            :aria-selected="Number(selectedRouteNo) === Number(route.route_no)"
            @click="selectRoute(route)"
          >
            <div class="sd-card-top">
              <label class="sd-card-check" @click.stop>
                <input
                  type="checkbox"
                  :checked="checkedRoutes.has(route.route_no)"
                  @change="toggleRouteCheck(route.route_no)"
                />
                <span class="sd-check-box"></span>
              </label>
              <span class="sd-card-seq">{{ String(idx + 1).padStart(2, '0') }}</span>
              <span class="sd-card-name">{{ route.route_name }}</span>
              <span
                class="sd-card-level"
                :style="{ background: dutyMeta(route.duty_level).color + '22', color: dutyMeta(route.duty_level).color, borderColor: dutyMeta(route.duty_level).color + '55' }"
              >{{ dutyMeta(route.duty_level).label }}</span>
            </div>
            <div class="sd-card-bottom">
              <span class="sd-card-remark">{{ route.nodes.length }} 个勤务路口</span>
              <div class="sd-card-btns">
                <button class="sd-card-btn sd-card-btn-edit" title="编辑" @click.stop="openEdit(route)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" />
                    <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
                  </svg>
                </button>
                <button class="sd-card-btn sd-card-btn-del" title="删除" @click.stop="askDelete(route)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </template>
        <div v-else class="sd-list-empty">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2" />
            <rect x="9" y="3" width="6" height="4" rx="1" />
          </svg>
          <span>{{ searchQuery ? '未找到匹配路线' : '暂无特勤路线' }}</span>
        </div>
      </div>

      <div class="sd-sidebar-foot">
        <span class="sd-foot-count">共 {{ filteredRoutes.length }} 条路线</span>
        <button class="sd-btn-add" type="button" @click="openAdd">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 5v14M5 12h14" />
          </svg>
          新建路线
        </button>
      </div>
    </aside>

    <!-- ===== 选中路线信息条 ===== -->
    <div v-if="selectedRoute" class="sd-route-info-bar">
      <span class="sd-rib-name">{{ selectedRoute.route_name }}</span>
      <span class="sd-rib-level" :style="{ color: dutyMeta(selectedRoute.duty_level).color }">{{ dutyMeta(selectedRoute.duty_level).label }}</span>
      <span class="sd-rib-nodes">{{ selectedRoute.nodes.length }} 个勤务路口</span>
      <button class="sd-rib-action" @click="openEdit(selectedRoute)" title="编辑路线">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" />
          <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
        </svg>
        编辑
      </button>
      <button class="sd-rib-close" @click="clearSelection" title="取消选中">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12" /></svg>
      </button>
    </div>

    <!-- ===== 特勤控制面板（表格列表） ===== -->
    <div v-if="checkedRouteGroups.length && !showEditor" class="sd-ctrl-collection">
      <div class="sd-cc-head">
        <span class="sd-cc-title">特勤控制</span>
        <span class="sd-cc-count">{{ checkedRouteGroups.length }} 条路线</span>
      </div>
      <div class="sd-cc-list">
        <div v-for="group in checkedRouteGroups" :key="'g-' + group.route_no" class="sd-cc-group">
          <div class="sd-cc-group-head" :style="{ borderLeftColor: ROUTE_COLORS[group.colorIdx % ROUTE_COLORS.length] }">
            <span class="sd-cc-group-name">{{ group.route_name }}</span>
            <span class="sd-cc-group-lv" :style="{ color: dutyMeta(group.duty_level).color }">{{ dutyMeta(group.duty_level).label }}</span>
          </div>
          <table class="sd-cc-table">
            <thead>
              <tr>
                <th class="sd-th-seq">序号</th>
                <th class="sd-th-name">路口</th>
                <th class="sd-th-dir">锁定方向</th>
                <th class="sd-th-dur">锁定时长</th>
                <th class="sd-th-elapsed">已锁时长</th>
                <th class="sd-th-act">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="node in group.nodes"
                :key="'r-' + group.route_no + '-' + node.seq"
                class="sd-cc-tr"
                :class="{ running: getCtrl(ctrlKey(group.route_no, node.name)).running }"
              >
                <td class="sd-td sd-td-seq">{{ node.seq }}</td>
                <td class="sd-td sd-td-name" :title="node.name">{{ node.name }}</td>
                <td class="sd-td sd-td-dir">
                  <span
                    v-for="(rel, ri) in node.releases"
                    :key="ri"
                    class="sd-cc-arrow-cell"
                    :title="Number(rel.flow_type) === 0 ? `${dirLabel(rel.in_dir)} ${pedTypeLabel(rel._pedType || rel.ped_type || 40)}` : `${dirLabel(rel.in_dir)}→${dirLabel(rel.out_dir)}`"
                  >
                    <svg v-if="Number(rel.flow_type) === 0" class="sd-cc-arrow" viewBox="0 0 48 50">
                      <g :transform="`translate(0,-96) translate(24,117) rotate(${approachDeg(rel.in_dir)}) translate(-24,-117)`">
                        <rect x="13" y="108" width="22" height="18" rx="3"
                          :class="['sd-ped-bg', { 'sd-ped-type41': (rel._pedType || rel.ped_type) === 41, 'sd-ped-type42': (rel._pedType || rel.ped_type) === 42 }]" />
                        <rect x="15" y="110" width="18" height="1.5" rx="0.5" class="sd-ped-stop" />
                        <rect v-for="n in 6" :key="'cc-ped-s'+n"
                          x="15.5" y="113.5" width="2" height="10" rx="0.5"
                          :transform="`translate(${(n - 1) * 3}, 0)`"
                          :class="['sd-ped-stripe', ((rel._pedType || rel.ped_type) === 41 && n > 3) || ((rel._pedType || rel.ped_type) === 42 && n <= 3) ? 'sd-ped-dim' : 'sd-ped-bright']" />
                      </g>
                    </svg>
                    <svg v-else class="sd-cc-arrow" viewBox="0 0 48 50">
                      <g :transform="`translate(0,-96) translate(24,117) rotate(${approachDeg(rel.in_dir)}) translate(-24,-117)`">
                        <path :d="laneTurnArrowPath(24, rel.turns || ['straight'])" fill="none" stroke="rgba(0,240,255,0.75)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                      </g>
                    </svg>
                  </span>
                </td>
                <td class="sd-td sd-td-dur">
                  <input
                    :value="getCtrl(ctrlKey(group.route_no, node.name)).duration"
                    @input="cdSetDuration(ctrlKey(group.route_no, node.name), $event.target.value)"
                    type="number" min="1" max="3600"
                    class="sd-cc-dur-input"
                    :disabled="getCtrl(ctrlKey(group.route_no, node.name)).running"
                  />
                </td>
                <td class="sd-td sd-td-elapsed">
                  <span class="sd-cc-elapsed-val" :class="{ active: getCtrl(ctrlKey(group.route_no, node.name)).running }">
                    {{ getCtrl(ctrlKey(group.route_no, node.name)).running
                      ? `${Math.floor((getCtrl(ctrlKey(group.route_no, node.name)).duration - getCtrl(ctrlKey(group.route_no, node.name)).remaining) / 60)}:${String((getCtrl(ctrlKey(group.route_no, node.name)).duration - getCtrl(ctrlKey(group.route_no, node.name)).remaining) % 60).padStart(2, '0')}`
                      : '0:00' }}
                  </span>
                </td>
                <td class="sd-td sd-td-act">
                  <button
                    class="sd-cc-btn sd-cc-exec"
                    :disabled="getCtrl(ctrlKey(group.route_no, node.name)).running"
                    @click="cdExecute(ctrlKey(group.route_no, node.name))"
                  >执行</button>
                  <button
                    class="sd-cc-btn sd-cc-cancel"
                    :disabled="!getCtrl(ctrlKey(group.route_no, node.name)).running"
                    @click="cdCancel(ctrlKey(group.route_no, node.name))"
                  >取消</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- ===== 整页编辑器：地图选取路口 + 节点配置 ===== -->
    <transition name="modal-fade">
      <div v-if="showEditor" class="sd-editor">
        <!-- 顶栏 -->
        <header class="sd-ed-header">
          <div class="sd-ed-title-wrap">
            <span class="sd-ed-title">{{ isEditing ? '编辑特勤路线' : '新建特勤路线' }}</span>
            <span class="sd-ed-sub">SPECIAL ROUTE EDITOR</span>
          </div>
          <div class="sd-ed-fields">
            <label class="sd-ed-field">
              <span class="sd-ed-field-label">路线名称</span>
              <input v-model="editForm.route_name" class="sd-form-input sd-ed-name-input" maxlength="50" placeholder="请输入路线名称（≤50字）" />
            </label>
            <div class="sd-ed-field">
              <span class="sd-ed-field-label">勤务级别</span>
              <div class="sd-level-pills">
                <button
                  v-for="lv in DUTY_LEVELS" :key="lv.v"
                  type="button"
                  class="sd-level-pill"
                  :class="{ active: Number(editForm.duty_level) === lv.v }"
                  :style="Number(editForm.duty_level) === lv.v ? { background: lv.color + '22', borderColor: lv.color, color: lv.color } : {}"
                  @click="editForm.duty_level = lv.v"
                >{{ lv.label }}</button>
              </div>
            </div>
          </div>
          <div class="sd-ed-header-btns">
            <button class="sd-btn-back" @click="closeEditor">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
              返回
            </button>
            <button class="sd-btn-save" :disabled="saving" @click="saveRoute">
              <span v-if="saving" class="sd-saving-ring"></span>
              {{ saving ? '保存中...' : '保存路线' }}
            </button>
          </div>
        </header>

        <div class="sd-ed-body">
          <!-- 地图 -->
          <div class="sd-ed-map-wrap">
            <div ref="editorMapEl" class="sd-ed-map"></div>
            <div class="sd-ed-map-legend">
              <span><i class="sd-lg-dot sd-lg-in"></i>已选路口</span>
              <span><i class="sd-lg-dot sd-lg-on"></i>在线路口</span>
              <span><i class="sd-lg-dot sd-lg-off"></i>离线路口</span>
            </div>
            <div v-if="rotatingNodeIdx != null" class="sd-ed-rot-hint">
              旋转模式：按住地图拖拽，绕「{{ editForm.nodes[rotatingNodeIdx]?.intersection_name }}」中心旋转渠化图；Esc 或再次点击按钮退出
            </div>
          </div>

          <!-- 右侧：勤务路口节点列表 -->
          <aside class="sd-ed-side">
            <div class="sd-ed-side-head">
              <span class="sd-ed-side-title">勤务路口</span>
              <span class="sd-ed-side-count">{{ editForm.nodes.length }} / 128</span>
            </div>
            <!-- 路线基本信息 -->
            <div class="sd-route-info">
              <div class="sd-info-row">
                <span class="sd-info-label">路线名称</span>
                <input v-model="editForm.route_name" class="sd-form-input sd-info-input" maxlength="50" placeholder="请输入路线名称（≤50字）" />
              </div>
              <div class="sd-info-row">
                <span class="sd-info-label">勤务级别</span>
                <div class="sd-level-pills">
                  <button
                    v-for="lv in DUTY_LEVELS" :key="lv.v"
                    type="button"
                    class="sd-level-pill"
                    :class="{ active: Number(editForm.duty_level) === lv.v }"
                    :style="Number(editForm.duty_level) === lv.v ? { background: lv.color + '22', borderColor: lv.color, color: lv.color } : {}"
                    @click="editForm.duty_level = lv.v"
                  >{{ lv.label }}</button>
                </div>
              </div>
            </div>
            <div ref="editorNodeListEl" class="sd-node-list">
              <div v-if="!editForm.nodes.length" class="sd-node-empty">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                  <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z" />
                  <circle cx="12" cy="10" r="3" />
                </svg>
                <span>点击左侧地图上的路口点位<br />添加到路线中进行设置</span>
              </div>
              <div
                v-for="(node, idx) in editForm.nodes"
                :key="node.intersection_name + '-' + idx"
                :data-node-idx="idx"
                class="sd-node-card"
              >
                <div class="sd-node-top">
                  <span class="sd-node-seq">{{ idx + 1 }}</span>
                  <span class="sd-node-name" :title="node.intersection_name">{{ node.intersection_name }}</span>
                  <span class="sd-node-ops">
                    <button class="sd-op-btn" title="上移" :disabled="idx === 0" @click="moveNode(idx, -1)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 15l-6-6-6 6" /></svg>
                    </button>
                    <button class="sd-op-btn" title="下移" :disabled="idx === editForm.nodes.length - 1" @click="moveNode(idx, 1)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6" /></svg>
                    </button>
                    <button class="sd-op-btn sd-op-btn-del" title="移出路线" @click="removeNode(idx)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12" /></svg>
                    </button>
                  </span>
                </div>
                <div class="sd-node-cfg">
                  <!-- 转向图标行（水平排列） -->
                  <div class="sd-release-icons">
                    <div
                      v-for="(rel, ri) in node.releases"
                      :key="'rel-'+ri"
                      class="sd-release-icon"
                      :title="Number(rel.flow_type) === 0 ? `${dirLabel(rel.in_dir)} ${pedTypeLabel(rel._pedType || rel.ped_type || 40)}` : `${dirLabel(rel.in_dir)}→${dirLabel(rel.out_dir)}`"
                    >
                      <svg v-if="Number(rel.flow_type) === 0" class="sd-release-arrow" viewBox="0 0 48 50">
                        <g :transform="`translate(0,-96) translate(24,117) rotate(${rel._deg || 0}) translate(-24,-117)`">
                          <!-- 行人过街图例（与方案配置行人灯组一致）：背景框 + 停止线 + 6 条纹亮/暗 -->
                          <rect x="13" y="108" width="22" height="18" rx="3"
                            :class="['sd-ped-bg', { 'sd-ped-type41': rel._pedType === 41, 'sd-ped-type42': rel._pedType === 42 }]" />
                          <rect x="15" y="110" width="18" height="1.5" rx="0.5" class="sd-ped-stop" />
                          <rect v-for="n in 6" :key="'ped-s'+n"
                            x="15.5" :y="113.5" width="2" height="10" rx="0.5"
                            :transform="`translate(${(n - 1) * 3}, 0)`"
                            :class="['sd-ped-stripe', (rel._pedType === 41 && n > 3) || (rel._pedType === 42 && n <= 3) ? 'sd-ped-dim' : 'sd-ped-bright']" />
                        </g>
                      </svg>
                      <svg v-else class="sd-release-arrow" viewBox="0 0 48 50">
                        <g :transform="`translate(0,-96) translate(24,117) rotate(${rel._deg || 0}) translate(-24,-117)`">
                          <path :d="releaseArrowD(rel)" fill="none" stroke="rgba(210,235,255,0.85)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                        </g>
                      </svg>
                    </div>
                  </div>
                  <!-- 锁定时长（图标下方） -->
                  <div class="sd-lock-time-row">
                    <span class="sd-lock-time-label">锁定时长</span>
                    <input
                      :value="nodeLockTime(node)"
                      @input="setNodeLockTime(node, Number($event.target.value))"
                      type="number" min="0" max="3600"
                      class="sd-param-input sd-lock-time-input"
                      title="0 = 持续锁定；1~3600 秒"
                    />
                    <span class="sd-node-unit">秒</span>
                  </div>
                  <!-- 渠化图旋转角度（协议 V1.15 rot_angle） -->
                  <div class="sd-lock-time-row">
                    <span class="sd-lock-time-label">旋转角度</span>
                    <input
                      :value="node.rot || 0"
                      @input="setNodeRot(idx, Number($event.target.value))"
                      type="number" min="0" max="359" step="1"
                      class="sd-param-input sd-lock-time-input"
                      title="路口渠化图旋转角度 0~359 度，保存后下次加载回显"
                    />
                    <span class="sd-node-unit">度</span>
                    <button
                      class="sd-op-btn sd-rot-btn"
                      :class="{ active: rotatingNodeIdx === idx }"
                      :title="rotatingNodeIdx === idx ? '退出旋转模式（Esc）' : '在地图上按住拖拽旋转该路口渠化图'"
                      @click="toggleRotateMode(idx)"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                        <path d="M21 3v6h-6" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <!-- 底部按钮 -->
            <div class="sd-ed-side-footer">
              <button class="sd-btn-back sd-side-back-btn" @click="closeEditor">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
                返回
              </button>
              <button class="sd-btn-save sd-side-save-btn" :disabled="saving" @click="saveRoute">
                <span v-if="saving" class="sd-saving-ring"></span>
                {{ saving ? '保存中...' : '保存路线' }}
              </button>
            </div>
          </aside>
        </div>
      </div>
    </transition>

    <!-- ===== 删除确认弹窗 ===== -->
    <transition name="modal-fade">
      <div v-if="confirmDelete" class="sd-modal-mask" @click.self="confirmDelete = null">
        <div class="sd-confirm-dialog">
          <div class="sd-confirm-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
              <path d="M12 9v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <p class="sd-confirm-text">确定删除路线「{{ confirmDelete.route_name }}」吗？</p>
          <p class="sd-confirm-sub">此操作不可撤销，勤务路口子表将随之删除</p>
          <div class="sd-confirm-btns">
            <button class="sd-btn-cancel" @click="confirmDelete = null">取消</button>
            <button class="sd-btn-danger" @click="doDelete">删除</button>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.sd-panel {
  position: absolute; inset: 0; z-index: 12;
  pointer-events: none;
}
.sd-panel > * { pointer-events: auto; }

/* ===== 左侧路线列表 ===== */
.sd-sidebar {
  position: absolute; top: 0; left: 0; bottom: 0;
  width: 300px;
  background: rgba(4, 12, 28, 0.96);
  border-right: 1px solid rgba(0, 240, 255, 0.08);
  display: flex; flex-direction: column;
  overflow: hidden; z-index: 10;
}
.sd-sidebar-glow {
  position: absolute; top: 0; right: -1px;
  width: 1px; height: 50px;
  background: linear-gradient(180deg, #00f0ff, transparent);
  pointer-events: none;
}
.sd-sidebar-head {
  display: flex; align-items: baseline; justify-content: space-between;
  padding: 16px 16px 6px; flex-shrink: 0;
}
.sd-sidebar-label {
  font-size: 13px; color: rgba(0, 240, 255, 0.78);
  letter-spacing: 4px; font-weight: 500;
  text-shadow: 0 0 12px rgba(0, 240, 255, 0.35);
}
.sd-sidebar-sub {
  font-size: 9px; color: rgba(0, 240, 255, 0.28);
  letter-spacing: 1px; font-family: 'Courier New', monospace;
}

.sd-search {
  display: flex; align-items: center; gap: 8px;
  margin: 8px 12px; padding: 0 10px;
  background: rgba(0, 240, 255, 0.04);
  border: 1px solid rgba(0, 240, 255, 0.1);
  border-radius: 3px;
  transition: border-color 0.25s;
}
.sd-search:focus-within { border-color: rgba(0, 240, 255, 0.35); }
.sd-search-icon { width: 14px; height: 14px; color: rgba(0, 240, 255, 0.35); flex-shrink: 0; }
.sd-search-input {
  flex: 1; background: none; border: none; outline: none;
  font-size: 12px; color: #d0efff; padding: 8px 0;
  font-family: inherit; letter-spacing: 0.5px;
}
.sd-search-input::placeholder { color: rgba(255, 255, 255, 0.25); }


.sd-btn-add {
  display: flex; align-items: center; justify-content: center; gap: 6px;
  width: 100%; padding: 8px 0;
  background: linear-gradient(135deg, rgba(0, 240, 255, 0.1), rgba(0, 240, 255, 0.04));
  border: 1px solid rgba(0, 240, 255, 0.25);
  border-radius: 3px;
  color: #00f0ff; font-size: 12px; font-family: inherit;
  letter-spacing: 1px; cursor: pointer;
  transition: all 0.25s;
}
.sd-btn-add:hover {
  background: linear-gradient(135deg, rgba(0, 240, 255, 0.18), rgba(0, 240, 255, 0.08));
  border-color: #00f0ff;
  box-shadow: 0 0 12px rgba(0, 240, 255, 0.2);
}
.sd-btn-add svg { width: 14px; height: 14px; }

.sd-list { flex: 1; overflow-y: auto; padding: 4px 8px; }
.sd-list::-webkit-scrollbar { width: 4px; }
.sd-list::-webkit-scrollbar-track { background: transparent; }
.sd-list::-webkit-scrollbar-thumb { background: rgba(0, 240, 255, 0.15); border-radius: 2px; }

.sd-list-loading {
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  padding: 40px 0; color: rgba(0, 240, 255, 0.4); font-size: 12px;
}
.sd-loading-ring {
  width: 28px; height: 28px; border-radius: 50%;
  border: 2px solid rgba(0, 240, 255, 0.1);
  border-top-color: #00f0ff;
  animation: sd-spin 0.8s linear infinite;
}
@keyframes sd-spin { to { transform: rotate(360deg); } }

.sd-route-card {
  padding: 10px 12px; margin-bottom: 4px;
  background: rgba(0, 240, 255, 0.02);
  border: 1px solid rgba(0, 240, 255, 0.06);
  border-radius: 3px;
  cursor: pointer;
  transition: all 0.2s;
}
.sd-route-card:hover { background: rgba(0, 240, 255, 0.05); border-color: rgba(0, 240, 255, 0.15); }
.sd-route-card.active {
  background: rgba(0, 240, 255, 0.08);
  border-color: rgba(0, 240, 255, 0.3);
  box-shadow: 0 0 12px rgba(0, 240, 255, 0.1);
}
.sd-card-top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.sd-card-seq {
  font-size: 11px; font-family: 'Courier New', monospace;
  color: rgba(0, 240, 255, 0.4); min-width: 20px;
}
.sd-card-name {
  flex: 1; font-size: 13px; color: #e0f7ff;
  letter-spacing: 0.5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sd-card-level {
  font-size: 10px; padding: 2px 8px;
  border: 1px solid; border-radius: 2px;
  letter-spacing: 1px; flex-shrink: 0;
}
.sd-card-bottom { display: flex; align-items: center; justify-content: space-between; }
.sd-card-remark {
  font-size: 11px; color: rgba(255, 255, 255, 0.35);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  flex: 1; margin-right: 8px;
}
.sd-card-btns { display: flex; gap: 4px; flex-shrink: 0; }
.sd-card-btn {
  width: 26px; height: 26px;
  display: flex; align-items: center; justify-content: center;
  background: none; border: 1px solid transparent;
  border-radius: 3px; cursor: pointer;
  transition: all 0.2s;
}
.sd-card-btn svg { width: 13px; height: 13px; }
.sd-card-btn-edit { color: rgba(0, 240, 255, 0.5); }
.sd-card-btn-edit:hover { color: #00f0ff; border-color: rgba(0, 240, 255, 0.3); background: rgba(0, 240, 255, 0.06); }
.sd-card-btn-del { color: rgba(255, 82, 82, 0.5); }
.sd-card-btn-del:hover { color: #ff5252; border-color: rgba(255, 82, 82, 0.3); background: rgba(255, 82, 82, 0.06); }

.sd-list-empty {
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  padding: 40px 0; color: rgba(255, 255, 255, 0.25); font-size: 12px;
}
.sd-list-empty svg { width: 32px; height: 32px; opacity: 0.4; }


/* ===== 路线信息条 ===== */
.sd-route-info-bar {
  position: absolute; top: 12px; left: 312px; z-index: 15;
  display: flex; align-items: center; gap: 10px;
  padding: 8px 14px;
  background: rgba(4, 12, 28, 0.9);
  border: 1px solid rgba(0, 240, 255, 0.2);
  border-radius: 3px;
  backdrop-filter: blur(6px);
}
.sd-rib-name { font-size: 13px; color: #e0f7ff; letter-spacing: 1px; }
.sd-rib-level { font-size: 11px; letter-spacing: 1px; }
.sd-rib-nodes { font-size: 11px; color: rgba(255, 255, 255, 0.4); }
.sd-rib-action {
  display: flex; align-items: center; gap: 4px;
  padding: 4px 12px;
  background: rgba(0, 240, 255, 0.08);
  border: 1px solid rgba(0, 240, 255, 0.3);
  border-radius: 3px;
  font-size: 11px; color: #00f0ff;
  cursor: pointer; font-family: inherit;
  letter-spacing: 1px;
  transition: all 0.2s;
}
.sd-rib-action svg { width: 12px; height: 12px; }
.sd-rib-action:hover {
  background: rgba(0, 240, 255, 0.15);
  box-shadow: 0 0 10px rgba(0, 240, 255, 0.2);
}
.sd-rib-close {
  width: 22px; height: 22px;
  display: flex; align-items: center; justify-content: center;
  background: none; border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 2px; cursor: pointer; color: rgba(255, 255, 255, 0.4);
  transition: all 0.2s;
}
.sd-rib-close:hover { color: #ff5252; border-color: rgba(255, 82, 82, 0.3); }
.sd-rib-close svg { width: 12px; height: 12px; }

/* ===== 整页编辑器 ===== */
.sd-editor {
  position: fixed; inset: 0; z-index: 300;
  background: rgba(4, 12, 28, 0.99);
  display: flex; flex-direction: column;
}
.sd-ed-header {
  display: flex; align-items: center; gap: 20px;
  padding: 10px 18px; flex-shrink: 0;
  border-bottom: 1px solid rgba(0, 240, 255, 0.12);
  background: linear-gradient(180deg, rgba(0, 240, 255, 0.05), transparent);
}
.sd-ed-title-wrap { display: flex; flex-direction: column; gap: 2px; flex-shrink: 0; }
.sd-ed-title { font-size: 15px; color: #e0f7ff; letter-spacing: 3px; font-weight: 500; }
.sd-ed-sub {
  font-size: 9px; color: rgba(0, 240, 255, 0.3);
  letter-spacing: 2px; font-family: 'Courier New', monospace;
}
.sd-ed-fields { display: flex; align-items: center; gap: 18px; flex: 1; min-width: 0; }
.sd-ed-field { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sd-ed-field-label {
  font-size: 12px; color: rgba(0, 240, 255, 0.6);
  letter-spacing: 1px; flex-shrink: 0;
}
.sd-ed-name-input { width: 260px; flex: none; }
.sd-ed-header-btns { display: flex; gap: 10px; flex-shrink: 0; }

.sd-form-input {
  padding: 7px 12px;
  background: rgba(0, 240, 255, 0.04);
  border: 1px solid rgba(0, 240, 255, 0.12);
  border-radius: 3px; outline: none;
  font-size: 12px; color: #d0efff;
  font-family: inherit; letter-spacing: 0.5px;
  transition: border-color 0.25s;
}
.sd-form-input:focus { border-color: rgba(0, 240, 255, 0.4); }
.sd-form-input::placeholder { color: rgba(255, 255, 255, 0.2); }

.sd-level-pills { display: flex; gap: 6px; }
.sd-level-pill {
  padding: 5px 14px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 3px;
  font-size: 11px; color: rgba(255, 255, 255, 0.5);
  cursor: pointer; font-family: inherit;
  letter-spacing: 1px;
  transition: all 0.2s;
}
.sd-level-pill:hover { background: rgba(255, 255, 255, 0.06); }

.sd-ed-body { flex: 1; display: flex; min-height: 0; }

/* 地图区 */
.sd-ed-map-wrap { flex: 1; position: relative; min-width: 0; }
.sd-ed-map { position: absolute; inset: 0; }
.sd-ed-map-hint {
  position: absolute; top: 12px; left: 12px; z-index: 5;
  display: flex; align-items: center; gap: 8px;
  padding: 8px 14px;
  background: rgba(4, 12, 28, 0.88);
  border: 1px dashed rgba(0, 240, 255, 0.25);
  border-radius: 3px;
  font-size: 11px; color: rgba(0, 240, 255, 0.65);
  letter-spacing: 0.5px;
  backdrop-filter: blur(4px);
  max-width: 560px;
}
.sd-pick-dot {
  width: 6px; height: 6px; border-radius: 50%;
  background: #00f0ff; flex-shrink: 0;
  animation: sd-dot-blink 1s ease-in-out infinite;
}
@keyframes sd-dot-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
.sd-ed-map-legend {
  position: absolute; bottom: 14px; left: 12px; z-index: 5;
  display: flex; align-items: center; gap: 14px;
  padding: 6px 12px;
  background: rgba(4, 12, 28, 0.85);
  border: 1px solid rgba(0, 240, 255, 0.1);
  border-radius: 3px;
  font-size: 10px; color: rgba(255, 255, 255, 0.55);
  letter-spacing: 0.5px;
}
.sd-ed-rot-hint {
  position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 6;
  padding: 7px 16px;
  background: rgba(4, 12, 28, 0.92);
  border: 1px solid rgba(0, 240, 255, 0.4);
  border-radius: 3px;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
  font-size: 11px; color: #00f0ff; letter-spacing: 1px;
  pointer-events: none;
}
.sd-rot-btn.active {
  color: #00f0ff;
  border-color: rgba(0, 240, 255, 0.6);
  background: rgba(0, 240, 255, 0.12);
  box-shadow: 0 0 8px rgba(0, 240, 255, 0.35);
}
.sd-ed-map-legend span { display: flex; align-items: center; gap: 5px; }
.sd-lg-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.sd-lg-in { background: #ffd166; box-shadow: 0 0 6px rgba(255, 209, 102, 0.6); }
.sd-lg-on { background: #00f0ff; box-shadow: 0 0 6px rgba(0, 240, 255, 0.5); }
.sd-lg-off { background: #78828f; }

/* 右侧节点栏 */
.sd-ed-side {
  width: 420px; flex-shrink: 0;
  display: flex; flex-direction: column;
  border-left: 1px solid rgba(0, 240, 255, 0.1);
  background: rgba(4, 12, 28, 0.6);
  min-height: 0;
}
.sd-ed-side-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 16px; flex-shrink: 0;
  border-bottom: 1px solid rgba(0, 240, 255, 0.08);
}
.sd-route-info {
  padding: 10px 14px; flex-shrink: 0;
  border-bottom: 1px solid rgba(0, 240, 255, 0.06);
  display: flex; flex-direction: column; gap: 8px;
}
.sd-info-row {
  display: flex; align-items: center; gap: 8px;
}
.sd-info-label {
  font-size: 11px; color: rgba(0, 240, 255, 0.6);
  letter-spacing: 1px; flex-shrink: 0; width: 52px;
}
.sd-info-input { flex: 1; }
.sd-ed-side-title { font-size: 12px; color: rgba(0, 240, 255, 0.7); letter-spacing: 3px; }
.sd-ed-side-count {
  font-size: 10px; color: rgba(0, 240, 255, 0.4);
  font-family: 'Courier New', monospace;
}
.sd-node-list { flex: 1; overflow-y: auto; padding: 10px 12px; }
.sd-node-list::-webkit-scrollbar { width: 4px; }
.sd-node-list::-webkit-scrollbar-thumb { background: rgba(0, 240, 255, 0.15); border-radius: 2px; }

.sd-node-empty {
  display: flex; flex-direction: column; align-items: center; gap: 12px;
  padding: 60px 20px; text-align: center;
  color: rgba(255, 255, 255, 0.25); font-size: 12px; line-height: 1.8;
  border: 1px dashed rgba(0, 240, 255, 0.1);
  border-radius: 4px;
}
.sd-node-empty svg { width: 34px; height: 34px; opacity: 0.4; color: #00f0ff; }

.sd-node-card {
  padding: 10px 12px; margin-bottom: 8px;
  background: rgba(0, 240, 255, 0.03);
  border: 1px solid rgba(0, 240, 255, 0.08);
  border-radius: 4px;
  transition: border-color 0.2s, background 0.2s;
}
.sd-node-card:hover { border-color: rgba(0, 240, 255, 0.2); }
.sd-node-flash {
  animation: sd-flash 1.2s ease;
}
@keyframes sd-flash {
  0%, 100% { border-color: rgba(0, 240, 255, 0.08); background: rgba(0, 240, 255, 0.03); }
  30% { border-color: #ffd166; background: rgba(255, 209, 102, 0.1); }
}
.sd-node-top { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.sd-node-seq {
  width: 22px; height: 22px; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  background: rgba(255, 209, 102, 0.12);
  border: 1px solid rgba(255, 209, 102, 0.4);
  border-radius: 50%;
  font-size: 11px; color: #ffd166;
  font-family: 'Courier New', monospace;
}
.sd-node-name {
  flex: 1; min-width: 0;
  font-size: 13px; color: #e0f7ff; letter-spacing: 0.5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sd-node-ops { display: flex; gap: 3px; flex-shrink: 0; }

.sd-node-cfg {
  display: flex; flex-direction: column; gap: 6px;
  padding-top: 8px;
  border-top: 1px solid rgba(0, 240, 255, 0.05);
}
.sd-lock-time-row {
  display: flex; align-items: center; gap: 6px;
}
.sd-lock-time-label {
  font-size: 11px; color: rgba(0, 240, 255, 0.5);
  letter-spacing: 1px; flex-shrink: 0; width: 52px;
}
.sd-lock-time-input { width: 72px; }
.sd-release-icons {
  display: flex; flex-wrap: wrap; gap: 4px;
}
.sd-release-icon {
  width: 40px; height: 44px;
  display: flex; align-items: center; justify-content: center;
}
.sd-release-arrow {
  width: 38px; height: 42px;
}
/* 行人过街图例（与方案配置 lg-marker-ped / lg-ped-* 保持一致） */
.sd-ped-bg {
  fill: rgba(2, 16, 34, 0.92);
  stroke: rgba(255, 209, 102, 0.6); stroke-width: 1;
}
.sd-ped-bg.sd-ped-type41 { stroke: rgba(100, 200, 255, 0.7); }
.sd-ped-bg.sd-ped-type42 { stroke: rgba(150, 255, 150, 0.7); }
.sd-ped-stop { fill: rgba(255, 255, 255, 0.9); }
.sd-ped-bright { fill: rgba(255, 209, 102, 0.9); }
.sd-ped-dim { fill: rgba(255, 209, 102, 0.15); }
.sd-ed-side-footer {
  padding: 10px 12px;
  border-top: 1px solid rgba(0, 240, 255, 0.1);
  flex-shrink: 0;
  display: flex; gap: 8px;
}
.sd-side-save-btn {
  flex: 1;
  justify-content: center;
}
.sd-side-back-btn {
  flex: 0 0 auto;
  padding: 8px 14px;
}
/* 保存按钮 */
.sd-node-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sd-node-label {
  font-size: 11px; color: rgba(0, 240, 255, 0.5);
  letter-spacing: 1px; flex-shrink: 0; width: 52px;
}
.sd-node-label-mid { width: auto; margin-left: 8px; }
.sd-node-unit { font-size: 10px; color: rgba(255, 255, 255, 0.3); }

.sd-mini-pills { display: flex; gap: 4px; flex-wrap: wrap; }
.sd-mini-pill {
  padding: 3px 10px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 2px;
  font-size: 10px; color: rgba(255, 255, 255, 0.45);
  cursor: pointer; font-family: inherit;
  letter-spacing: 0.5px;
  transition: all 0.2s;
  white-space: nowrap;
}
.sd-mini-pill:hover { background: rgba(255, 255, 255, 0.06); }
.sd-mini-pill.active {
  background: rgba(0, 240, 255, 0.12);
  border-color: rgba(0, 240, 255, 0.5);
  color: #00f0ff;
}

.sd-node-select {
  padding: 4px 6px;
  background: rgba(0, 240, 255, 0.04);
  border: 1px solid rgba(0, 240, 255, 0.12);
  border-radius: 2px; outline: none;
  font-size: 11px; color: #d0efff;
  font-family: inherit;
  cursor: pointer;
  transition: border-color 0.2s;
}
.sd-node-select:focus { border-color: rgba(0, 240, 255, 0.4); }
.sd-node-select option { background: #0a1628; color: #d0efff; }

.sd-param-input {
  width: 64px; padding: 4px 6px;
  background: rgba(0, 240, 255, 0.04);
  border: 1px solid rgba(0, 240, 255, 0.1);
  border-radius: 2px; outline: none;
  font-size: 11px; color: #d0efff;
  font-family: 'Courier New', monospace;
  transition: border-color 0.2s;
}
.sd-param-input:focus { border-color: rgba(0, 240, 255, 0.35); }
.sd-param-input:disabled { opacity: 0.35; cursor: not-allowed; }

.sd-op-btn {
  width: 24px; height: 24px;
  display: flex; align-items: center; justify-content: center;
  background: none; border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 2px; cursor: pointer;
  color: rgba(255, 255, 255, 0.4);
  transition: all 0.2s;
}
.sd-op-btn svg { width: 12px; height: 12px; }
.sd-op-btn:hover:not(:disabled) { color: #00f0ff; border-color: rgba(0, 240, 255, 0.25); }
.sd-op-btn:disabled { opacity: 0.25; cursor: not-allowed; }
.sd-op-btn-del:hover { color: #ff5252; border-color: rgba(255, 82, 82, 0.25); }

/* 底部按钮 */
.sd-btn-back {
  display: flex; align-items: center; gap: 4px;
  padding: 8px 20px;
  background: none;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 3px;
  font-size: 12px; color: rgba(255, 255, 255, 0.6);
  cursor: pointer; font-family: inherit;
  letter-spacing: 1px;
  transition: all 0.2s;
}
.sd-btn-back:hover { border-color: rgba(255, 255, 255, 0.3); color: rgba(255, 255, 255, 0.85); }
.sd-btn-back svg { width: 14px; height: 14px; }

.sd-btn-save {
  display: flex; align-items: center; gap: 6px;
  padding: 8px 24px;
  background: linear-gradient(135deg, rgba(0, 240, 255, 0.15), rgba(0, 240, 255, 0.08));
  border: 1px solid rgba(0, 240, 255, 0.35);
  border-radius: 3px;
  font-size: 12px; color: #00f0ff;
  cursor: pointer; font-family: inherit;
  letter-spacing: 1px;
  transition: all 0.25s;
}
.sd-btn-save:hover:not(:disabled) {
  background: linear-gradient(135deg, rgba(0, 240, 255, 0.25), rgba(0, 240, 255, 0.12));
  box-shadow: 0 0 15px rgba(0, 240, 255, 0.2);
}
.sd-btn-save:disabled { opacity: 0.5; cursor: not-allowed; }
.sd-saving-ring {
  width: 12px; height: 12px; border-radius: 50%;
  border: 1.5px solid rgba(0, 240, 255, 0.2);
  border-top-color: #00f0ff;
  animation: sd-spin 0.7s linear infinite;
}

/* 删除确认 */
.sd-modal-mask {
  position: fixed; inset: 0; z-index: 400;
  background: rgba(0, 0, 0, 0.6);
  display: flex; align-items: center; justify-content: center;
  backdrop-filter: blur(3px);
}
.sd-confirm-dialog {
  width: 360px;
  background: rgba(4, 12, 28, 0.98);
  border: 1px solid rgba(255, 82, 82, 0.2);
  border-radius: 4px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.6);
  padding: 24px;
  display: flex; flex-direction: column; align-items: center; gap: 10px;
}
.sd-confirm-icon { width: 40px; height: 40px; color: #ff5252; }
.sd-confirm-icon svg { width: 100%; height: 100%; }
.sd-confirm-text { margin: 0; font-size: 14px; color: #e0f7ff; letter-spacing: 1px; }
.sd-confirm-sub { margin: 0; font-size: 11px; color: rgba(255, 255, 255, 0.3); }
.sd-confirm-btns { display: flex; gap: 10px; margin-top: 8px; }
.sd-btn-danger {
  padding: 8px 24px;
  background: rgba(255, 82, 82, 0.12);
  border: 1px solid rgba(255, 82, 82, 0.4);
  border-radius: 3px;
  font-size: 12px; color: #ff5252;
  cursor: pointer; font-family: inherit;
  letter-spacing: 1px;
  transition: all 0.2s;
}
.sd-btn-danger:hover { background: rgba(255, 82, 82, 0.2); box-shadow: 0 0 12px rgba(255, 82, 82, 0.2); }

/* ===== 侧边栏底部（新建 + 对比按钮） ===== */
.sd-sidebar-foot {
  padding: 10px 12px 12px; flex-shrink: 0;
  border-top: 1px solid rgba(0, 240, 255, 0.06);
  display: flex; flex-direction: column; gap: 8px;
}
.sd-foot-count {
  font-size: 10px; color: rgba(0, 240, 255, 0.3);
  letter-spacing: 1px; font-family: 'Courier New', monospace;
}
/* ===== 多选复选框 ===== */
.sd-card-check {
  position: relative; display: flex; align-items: center;
  cursor: pointer; flex-shrink: 0; margin-right: 2px;
}
.sd-card-check input { position: absolute; opacity: 0; width: 0; height: 0; }
.sd-check-box {
  width: 14px; height: 14px;
  border: 1.5px solid rgba(0, 240, 255, 0.25);
  border-radius: 2px;
  transition: all 0.2s;
  position: relative;
}
.sd-card-check input:checked + .sd-check-box {
  background: rgba(0, 240, 255, 0.2);
  border-color: #00f0ff;
}
.sd-card-check input:checked + .sd-check-box::after {
  content: '';
  position: absolute; left: 3px; top: 1px;
  width: 5px; height: 8px;
  border: solid #00f0ff; border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.sd-card-checked {
  border-color: rgba(0, 240, 255, 0.2) !important;
  background: rgba(0, 240, 255, 0.04) !important;
}

/* ===== 特勤控制集合面板（表格） ===== */
.sd-ctrl-collection {
  position: absolute; top: 12px; right: 12px; bottom: 12px; z-index: 15;
  width: 520px;
  background: rgba(4, 12, 28, 0.96);
  border: 1px solid rgba(0, 240, 255, 0.15);
  border-radius: 6px;
  overflow: hidden;
  backdrop-filter: blur(8px);
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.45);
  display: flex; flex-direction: column;
  pointer-events: auto;
}
.sd-cc-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 14px;
  background: rgba(0, 240, 255, 0.04);
  border-bottom: 1px solid rgba(0, 240, 255, 0.08);
  flex-shrink: 0;
}
.sd-cc-title { font-size: 12px; color: #e0f7ff; letter-spacing: 2px; font-weight: 500; }
.sd-cc-count { font-size: 10px; color: rgba(0, 240, 255, 0.5); font-family: 'Courier New', monospace; }
.sd-cc-list { flex: 1; overflow-y: auto; padding: 6px; }
.sd-cc-list::-webkit-scrollbar { width: 4px; }
.sd-cc-list::-webkit-scrollbar-thumb { background: rgba(0, 240, 255, 0.15); border-radius: 2px; }

.sd-cc-group { margin-bottom: 10px; }
.sd-cc-group-head {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 10px;
  border-left: 3px solid;
  background: rgba(0, 0, 0, 0.2);
  margin-bottom: 1px;
}
.sd-cc-group-name { font-size: 11px; color: #d0efff; font-weight: 500; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-cc-group-lv { font-size: 9px; flex-shrink: 0; }

.sd-cc-table {
  width: 100%; border-collapse: collapse;
  font-size: 12px;
}
.sd-cc-table th {
  padding: 5px 6px;
  text-align: left;
  font-size: 11px; color: rgba(0, 240, 255, 0.45);
  font-weight: 500; letter-spacing: 0.5px;
  border-bottom: 1px solid rgba(0, 240, 255, 0.08);
  white-space: nowrap;
}
.sd-th-seq { width: 48px; text-align: center; }
.sd-th-name { width: 100px; }
.sd-th-dir { width: 90px; text-align: center; }
.sd-th-dur { width: 60px; text-align: center; }
.sd-th-elapsed { width: 56px; text-align: center; }
.sd-th-act { width: 86px; text-align: center; }

.sd-cc-tr {
  transition: background 0.2s;
}
.sd-cc-tr:hover { background: rgba(0, 240, 255, 0.03); }
.sd-cc-tr.running { background: rgba(6, 214, 160, 0.04); }

.sd-td {
  padding: 5px 6px;
  border-bottom: 1px solid rgba(0, 240, 255, 0.04);
  vertical-align: middle;
}
.sd-td-seq {
  text-align: center;
  font-family: 'Courier New', monospace;
  color: rgba(0, 240, 255, 0.4);
  font-size: 11px;
}
.sd-td-name {
  color: #d0efff; font-size: 12px;
  max-width: 100px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sd-td-dir { text-align: center; }
.sd-cc-arrow-cell {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px;
  background: rgba(0, 240, 255, 0.04);
  border-radius: 3px;
  margin: 0 1px;
}
.sd-cc-arrow { width: 22px; height: 22px; }

.sd-td-dur { text-align: center; }
.sd-cc-dur-input {
  width: 50px; padding: 3px 4px;
  background: rgba(0, 240, 255, 0.04);
  border: 1px solid rgba(0, 240, 255, 0.1);
  border-radius: 2px;
  color: #d0efff; font-size: 12px;
  font-family: 'Courier New', monospace;
  outline: none; text-align: center;
}
.sd-cc-dur-input:focus { border-color: rgba(0, 240, 255, 0.35); }
.sd-cc-dur-input:disabled { opacity: 0.4; }

.sd-td-elapsed { text-align: center; }
.sd-cc-elapsed-val {
  font-family: 'Courier New', monospace;
  font-weight: 600; font-size: 12px;
  color: rgba(0, 240, 255, 0.3);
}
.sd-cc-elapsed-val.active { color: #06d6a0; }

.sd-td-act { text-align: center; white-space: nowrap; }
.sd-cc-btn {
  padding: 3px 8px; height: 22px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid; border-radius: 2px;
  background: none; cursor: pointer;
  font-size: 11px; font-family: inherit;
  letter-spacing: 0.5px;
  transition: all 0.2s;
  margin: 0 2px;
}
.sd-cc-btn:disabled { opacity: 0.3; cursor: not-allowed; }
.sd-cc-btn.sd-cc-exec { border-color: rgba(6, 214, 160, 0.3); color: #06d6a0; }
.sd-cc-btn.sd-cc-exec:hover:not(:disabled) { background: rgba(6, 214, 160, 0.12); }
.sd-cc-btn.sd-cc-cancel { border-color: rgba(255, 82, 82, 0.25); color: #ff5252; }
.sd-cc-btn.sd-cc-cancel:hover:not(:disabled) { background: rgba(255, 82, 82, 0.1); }

/* 动画 */
.modal-fade-enter-active, .modal-fade-leave-active { transition: all 0.25s ease; }
.modal-fade-enter-from, .modal-fade-leave-to { opacity: 0; }
.modal-fade-enter-from .sd-confirm-dialog { transform: scale(0.95) translateY(-10px); }
.modal-fade-leave-to .sd-confirm-dialog { transform: scale(0.95) translateY(10px); }

/* MapLibre popup 样式覆盖 */
:deep(.sd-popup .maplibregl-popup-content) {
  background: rgba(4, 12, 28, 0.95) !important;
  border: 1px solid rgba(0, 240, 255, 0.25) !important;
  border-radius: 4px !important;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5) !important;
  padding: 10px 14px !important;
  max-width: 240px;
}
:deep(.sd-popup .maplibregl-popup-tip) { border-top-color: rgba(4, 12, 28, 0.95) !important; }
:deep(.sd-popup .maplibregl-popup-close-button) { display: none; }
</style>

<style>
/* 全局样式（popup 在 maplibre DOM 中，不受 scoped 影响） */
.sd-pop-title {
  font-size: 12px; color: #00f0ff;
  letter-spacing: 1px; margin-bottom: 4px;
  font-weight: 500;
}
.sd-pop-lock {
  font-size: 11px; color: rgba(255, 255, 255, 0.6);
  letter-spacing: 0.5px;
}
</style>
