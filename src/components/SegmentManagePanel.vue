<script setup>
/* 路段管理（协议 7.23.5~7.23.8，V1.40）：左列表 + 右大地图。
 * 建段：选道路 → 点选上/下游路口（投影挂接 ≤200 米，任意两路口可建、可跨路口）→ 自动截取折线；
 * A→B 与 B→A 独立记录，反向路段几何倒序存储（拥堵里程从各自起点起算），默认同时创建。
 * 拥堵分段：手工录入（颜色+长度，总长须等于路段长度），地图按里程分段染色预览；
 * 双向路段统一向右偏移 4px（几何方向相反 → 自然分处道路两侧），附方向箭头。 */
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import * as maplibregl from 'maplibre-gl'
import { dbList, dbAdd, dbUpdate, dbDelete } from '../utils/request'
import {
  polylineLengthMeters, buildAnchors, slicePolyline, parseJsonArray, formatMeters,
} from '../utils/roadGeometry'
import '../styles/admin-panel.css'

const ROAD_TABLE = 'biz_road'
const SEG_TABLE = 'biz_road_segment'
const CONG_COLORS = [
  { v: 'red', label: '红色 · 拥堵', color: '#ff4d4f' },
  { v: 'yellow', label: '黄色 · 缓行', color: '#ffd166' },
  { v: 'green', label: '绿色 · 畅通', color: '#35e08a' },
]
const DEFAULT_COLOR = '#35b6ff'
function congMeta(v) { return CONG_COLORS.find(c => c.v === v) || CONG_COLORS[2] }

const props = defineProps({
  visible: { type: Boolean, default: false },
  map: { type: Object, default: null },   /* SubsystemPage 主地图实例（截取预览/染色直接作用于主地图） */
})
const emit = defineEmits(['close'])

/* ---------- toast / 确认框 ---------- */
const toastMsg = ref('')
const toastType = ref('success')
const toastVisible = ref(false)
let toastTimer = null
function toast(msg, type = 'success') {
  toastMsg.value = msg; toastType.value = type; toastVisible.value = true
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastVisible.value = false }, 3200)
}
const confirmBox = ref({ open: false, message: '', action: null })
function askConfirm(message, action) { confirmBox.value = { open: true, message, action } }
async function confirmYes() {
  const fn = confirmBox.value.action
  confirmBox.value.open = false
  if (fn) await fn()
}

/* ---------- 数据 ---------- */
const roads = ref([])
const segments = ref([])
const interName = new Map()     /* id → 路口名称 */
const interCoords = new Map()   /* id → [lon,lat] */
const loading = ref(false)
const roadFilter = ref('')
const upFilter = ref('')
const downFilter = ref('')
const selectedId = ref(null)

async function load() {
  loading.value = true
  try {
    const [roadRes, segRes, intRes, basicRes] = await Promise.all([
      dbList(ROAD_TABLE), dbList(SEG_TABLE),
      dbList('biz_intersection'), dbList('biz_intersection_basic'),
    ])
    roads.value = (roadRes.rows || []).map(r => ({
      ...r, road_id: Number(r.road_id), coords: parseJsonArray(r.geometry),
    }))
    segments.value = (segRes.rows || []).map(s => ({
      ...s,
      segment_id: Number(s.segment_id), road_id: Number(s.road_id),
      start_intersection_id: Number(s.start_intersection_id), end_intersection_id: Number(s.end_intersection_id),
      coords: parseJsonArray(s.geometry), congestion: parseJsonArray(s.congestion),
    }))
    interName.clear(); interCoords.clear()
    ;(intRes.rows || []).forEach(r => interName.set(Number(r.intersection_id), r.intersection_name || `#${r.intersection_id}`))
    ;(basicRes.rows || []).forEach(r => {
      const lon = Number(r.longitude), lat = Number(r.latitude)
      if (isFinite(lon) && isFinite(lat) && (lon || lat)) interCoords.set(Number(r.intersection_id), [lon, lat])
    })
  } catch (err) { toast(err.message || '数据加载失败', 'error') }
  finally { loading.value = false }
}
function roadOf(id) { return roads.value.find(r => r.road_id === Number(id)) }
function nameOf(id) { return interName.get(Number(id)) || `#${id}` }
const filtered = computed(() => {
  const up = upFilter.value.trim()
  const down = downFilter.value.trim()
  return segments.value.filter(s => {
    if (roadFilter.value && s.road_id !== Number(roadFilter.value)) return false
    if (up && !nameOf(s.start_intersection_id).includes(up)) return false
    if (down && !nameOf(s.end_intersection_id).includes(down)) return false
    return true
  })
})
function resetFilters() {
  roadFilter.value = ''
  upFilter.value = ''
  downFilter.value = ''
}

/* ---------- 建段 / 编辑表单 ---------- */
const mode = ref('list')        /* list | add | edit */
const saving = ref(false)
const form = ref(emptyForm())
const nameTouched = ref(false)
const lengthTouched = ref(false)
const congRows = ref([])        /* 拥堵编辑行 [{color,length}]（仅编辑态） */

function emptyForm() {
  return {
    segment_id: null, road_id: '', startId: '', endId: '', both: true,
    segment_name: '', segment_length: '', lane_count: 3, speed_limit: 60, remark: '',
  }
}
const anchors = computed(() => {
  const road = roadOf(form.value.road_id)
  if (!road || road.coords.length < 2) return []
  const list = [...interCoords.keys()].map(id => ({ id, name: nameOf(id), lon: interCoords.get(id)[0], lat: interCoords.get(id)[1] }))
  return buildAnchors(road.coords, list)
})
const slicedCoords = computed(() => {
  const road = roadOf(form.value.road_id)
  const a = anchors.value.find(x => x.id === Number(form.value.startId))
  const b = anchors.value.find(x => x.id === Number(form.value.endId))
  if (!road || !a || !b) return []
  return slicePolyline(road.coords, a.mile, b.mile)
})
const autoLength = computed(() => (slicedCoords.value.length >= 2 ? polylineLengthMeters(slicedCoords.value) : 0))
const congTotal = computed(() => congRows.value.reduce((s, r) => s + (Number(r.length) || 0), 0))

function autoName() {
  const road = roadOf(form.value.road_id)
  if (!road || !form.value.startId || !form.value.endId) return ''
  return `${road.road_name}（${nameOf(form.value.startId)} → ${nameOf(form.value.endId)}）`
}
watch(slicedCoords, (v) => {
  if (mode.value === 'add' && !lengthTouched.value) {
    form.value.segment_length = v.length >= 2 ? autoLength.value.toFixed(1) : ''
  }
  refreshMap()
})
watch(() => [form.value.road_id, form.value.startId, form.value.endId], () => {
  if (mode.value === 'add' && !nameTouched.value) form.value.segment_name = autoName()
  refreshMap()
})
watch(() => form.value.road_id, () => {
  if (mode.value === 'add') { form.value.startId = ''; form.value.endId = '' }
  const road = roadOf(form.value.road_id)
  if (road && road.coords.length >= 2 && map) fitCoords(road.coords)
})
watch([roads, segments, selectedId, congRows], refreshMap, { deep: true })

function startAdd() {
  form.value = emptyForm()
  nameTouched.value = false; lengthTouched.value = false
  congRows.value = []
  selectedId.value = null
  mode.value = 'add'
}
function startEdit(row) {
  form.value = {
    segment_id: row.segment_id, road_id: row.road_id,
    startId: row.start_intersection_id, endId: row.end_intersection_id, both: false,
    segment_name: row.segment_name, segment_length: row.segment_length,
    lane_count: Number(row.lane_count) || 0, speed_limit: Number(row.speed_limit) || 0,
    remark: row.remark || '',
  }
  nameTouched.value = true; lengthTouched.value = true
  congRows.value = row.congestion.map(c => ({ color: c.color || 'green', length: Number(((c.end || 0) - (c.start || 0)).toFixed(1)) }))
  selectedId.value = row.segment_id
  mode.value = 'edit'
  if (row.coords.length >= 2) fitCoords(row.coords)
}
function cancelEdit() { mode.value = 'list'; selectedId.value = null; refreshMap() }
function swapEnds() {
  const t = form.value.startId
  form.value.startId = form.value.endId
  form.value.endId = t
}
function locateRow(row) {
  selectedId.value = row.segment_id
  if (row.coords.length >= 2) fitCoords(row.coords)
}

/* ---------- 保存 ---------- */
function segPayload(geo, name, startId, endId) {
  const f = form.value
  return {
    road_id: Number(f.road_id), start_intersection_id: Number(startId), end_intersection_id: Number(endId),
    segment_name: name, segment_length: String(f.segment_length),
    lane_count: Number(f.lane_count) || 0, speed_limit: Number(f.speed_limit) || 0,
    geometry: geo, congestion: [], remark: f.remark || '',
  }
}
async function saveAdd() {
  const f = form.value
  if (!f.road_id) return toast('请选择所属道路', 'error')
  if (!f.startId || !f.endId) return toast('请在地图上点击选择上游与下游路口', 'error')
  if (slicedCoords.value.length < 2) return toast('截取几何为空，请重新选择起讫路口', 'error')
  if (!f.segment_name.trim()) return toast('请输入路段名称', 'error')
  const len = Number(f.segment_length)
  if (f.segment_length === '' || !isFinite(len) || len < 0) return toast('路段长度需为 ≥0 的数值', 'error')
  const dup = segments.value.some(s => s.road_id === Number(f.road_id)
    && s.start_intersection_id === Number(f.startId) && s.end_intersection_id === Number(f.endId))
  if (dup) return toast('该方向路段已存在，不允许重复建段', 'error')
  saving.value = true
  try {
    await dbAdd(SEG_TABLE, segPayload(slicedCoords.value, f.segment_name.trim(), f.startId, f.endId))
    let msg = '路段已创建'
    if (f.both) {
      const revDup = segments.value.some(s => s.road_id === Number(f.road_id)
        && s.start_intersection_id === Number(f.endId) && s.end_intersection_id === Number(f.startId))
      if (revDup) {
        msg += '，反向路段已存在，跳过'
      } else {
        const revName = `${roadOf(f.road_id).road_name}（${nameOf(f.endId)} → ${nameOf(f.startId)}）`
        await dbAdd(SEG_TABLE, segPayload([...slicedCoords.value].reverse(), revName, f.endId, f.startId))
        msg += '，反向路段已同步创建'
      }
    }
    toast(msg)
    await load()
    cancelEdit()
  } catch (err) { toast(err.message || '保存失败', 'error') }
  finally { saving.value = false }
}
/* 拥堵编辑行操作 */
function addCongRow() { congRows.value.push({ color: 'green', length: 0 }) }
function delCongRow(i) { congRows.value.splice(i, 1) }
function fillLastRow() {
  if (!congRows.value.length) return
  const rest = Number(form.value.segment_length || 0) - congTotal.value
  congRows.value[congRows.value.length - 1].length = Number(((Number(congRows.value[congRows.value.length - 1].length) || 0) + Math.max(0, rest)).toFixed(1))
}
function buildCongestion() {
  let start = 0
  return congRows.value.map(r => {
    const len = Number(r.length) || 0
    const item = { start: Number(start.toFixed(1)), end: Number((start + len).toFixed(1)), color: r.color }
    start += len
    return item
  })
}
async function saveEdit() {
  const f = form.value
  if (!f.segment_name.trim()) return toast('请输入路段名称', 'error')
  const len = Number(f.segment_length)
  if (f.segment_length === '' || !isFinite(len) || len < 0) return toast('路段长度需为 ≥0 的数值', 'error')
  if (congRows.value.length) {
    if (congRows.value.some(r => !(Number(r.length) > 0))) return toast('拥堵分段长度须大于 0', 'error')
    if (Math.abs(congTotal.value - len) > 0.5) {
      return toast(`分段总长 ${congTotal.value.toFixed(1)} 米须等于路段长度 ${len} 米（可点「末段补齐」）`, 'error')
    }
  }
  saving.value = true
  try {
    await dbUpdate(SEG_TABLE, { segment_id: f.segment_id }, {
      segment_name: f.segment_name.trim(), segment_length: String(f.segment_length),
      lane_count: Number(f.lane_count) || 0, speed_limit: Number(f.speed_limit) || 0,
      congestion: buildCongestion(), remark: f.remark || '',
    })
    toast('路段已保存')
    await load()
    cancelEdit()
  } catch (err) { toast(err.message || '保存失败', 'error') }
  finally { saving.value = false }
}
function removeSegment(row) {
  askConfirm(`确认删除路段「${row.segment_name}」？（不影响对向路段）`, async () => {
    try {
      await dbDelete(SEG_TABLE, { segment_id: row.segment_id })
      toast('路段已删除')
      await load()
    } catch (err) { toast(err.message || '删除失败', 'error') }
  })
}

/* ---------- 地图（SubsystemPage 主地图，图层随面板开关注册/移除） ---------- */
let map = null
let mapReady = false
const EMPTY_FC = { type: 'FeatureCollection', features: [] }
function lineFeature(id, coords, color, sel) {
  return {
    type: 'Feature',
    properties: { id, color, selected: sel ? 1 : 0 },
    geometry: { type: 'LineString', coordinates: coords },
  }
}
/* 路段按拥堵分段切成多段 feature；编辑中的路段用编辑器实时数据覆盖（即时预览） */
function segmentsFc() {
  const features = []
  for (const s of segments.value) {
    if (s.coords.length < 2) continue
    const sel = s.segment_id === selectedId.value
    const cong = (mode.value === 'edit' && sel) ? buildCongestion() : s.congestion
    if (cong.length) {
      for (const c of cong) {
        const sub = slicePolyline(s.coords, c.start, c.end)
        if (sub.length >= 2) features.push(lineFeature(s.segment_id, sub, congMeta(c.color).color, sel))
      }
    } else {
      features.push(lineFeature(s.segment_id, s.coords, DEFAULT_COLOR, sel))
    }
  }
  return { type: 'FeatureCollection', features }
}
function arrowsFc() {
  return {
    type: 'FeatureCollection',
    features: segments.value.filter(s => s.coords.length >= 2).map(s => lineFeature(s.segment_id, s.coords, '#fff', false)),
  }
}
/* 选中标记：仅显示已加入的上游/下游路口（路口原经纬度位置），不自动生成沿线锚点 */
function anchorsFc() {
  if (mode.value !== 'add') return EMPTY_FC
  const features = []
  for (const [key, state] of [['startId', 'start'], ['endId', 'end']]) {
    const id = Number(form.value[key])
    if (!id) continue
    const a = anchors.value.find(x => x.id === id)
    if (!a) continue
    features.push({
      type: 'Feature',
      properties: { id, name: (state === 'start' ? '上游·' : '下游·') + a.name, state },
      geometry: { type: 'Point', coordinates: [a.lon, a.lat] },
    })
  }
  return { type: 'FeatureCollection', features }
}
function previewFc() {
  return (mode.value === 'add' && slicedCoords.value.length >= 2)
    ? { type: 'FeatureCollection', features: [lineFeature(0, slicedCoords.value, '#ffd166', false)] }
    : EMPTY_FC
}
function roadsFc() {
  return {
    type: 'FeatureCollection',
    features: roads.value.filter(r => r.coords.length >= 2).map(r => ({
      type: 'Feature',
      properties: { id: r.road_id, hi: r.road_id === Number(form.value.road_id) && mode.value !== 'list' ? 1 : 0 },
      geometry: { type: 'LineString', coordinates: r.coords },
    })),
  }
}
function refreshMap() {
  if (!mapReady || !map) return
  map.getSource('sm-roads')?.setData(roadsFc())
  map.getSource('sm-segs')?.setData(segmentsFc())
  map.getSource('sm-arrows')?.setData(arrowsFc())
  map.getSource('sm-anchors')?.setData(anchorsFc())
  map.getSource('sm-preview')?.setData(previewFc())
  map.getSource('sm-labels')?.setData(labelsFc())
}
function fitCoords(coords) {
  if (!map) return
  const bounds = coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]))
  /* 右侧抽屉 400px：视野偏向左侧露出区域 */
  map.fitBounds(bounds, { padding: { left: 80, right: 820, top: 60, bottom: 60 }, maxZoom: 16, duration: 500 })
}
function labelsFc() {
  const features = []
  for (const s of segments.value) {
    if (s.coords.length < 2) continue
    const hasRev = segments.value.some(o =>
      o.segment_id !== s.segment_id
      && o.road_id === s.road_id
      && o.start_intersection_id === s.end_intersection_id
      && o.end_intersection_id === s.start_intersection_id,
    )
    if (hasRev && s.start_intersection_id > s.end_intersection_id) continue
    const name = roadOf(s.road_id)?.road_name || ''
    if (!name) continue
    features.push({
      type: 'Feature',
      properties: { name },
      geometry: { type: 'LineString', coordinates: s.coords },
    })
  }
  return { type: 'FeatureCollection', features }
}
function makeArrowImage() {
  const c = document.createElement('canvas')
  c.width = 32; c.height = 32
  const ctx = c.getContext('2d')
  ctx.fillStyle = 'rgba(234,255,255,0.85)'
  ctx.beginPath()
  ctx.moveTo(8, 7); ctx.lineTo(24, 16); ctx.lineTo(8, 25); ctx.lineTo(13, 16)
  ctx.closePath(); ctx.fill()
  return ctx.getImageData(0, 0, 32, 32)
}
const LAYER_IDS = [
  'sm-seg-label', 'sm-anchors-name', 'sm-anchors-pt', 'sm-preview-line', 'sm-arrows-sym',
  'sm-segs-glow', 'sm-segs-line', 'sm-segs-case', 'sm-roads-line',
]
const SOURCE_IDS = ['sm-labels', 'sm-roads', 'sm-segs', 'sm-arrows', 'sm-preview', 'sm-anchors']
/* 单击主地图有经纬度图标的路口：加入上游/下游；再次点击已选路口取消加入。
 * 任意两个挂接路口均可建段（无相邻限制，可跨路口截取）；
 * 仅保留挂接校验（距道路 ≤200 米，截取几何以投影为前提），不再自动匹配显示沿线锚点。 */
function onIntersectionClick(e) {
  if (mode.value !== 'add' || !form.value.road_id || !e.features?.length) return
  const id = Number(e.features[0].properties.intersection_id)
  if (Number(form.value.startId) === id) { form.value.startId = ''; return }
  if (Number(form.value.endId) === id) { form.value.endId = ''; return }
  const a = anchors.value.find(x => x.id === id)
  if (!a) { toast('该路口不在所选道路沿线（距道路超过 200 米），无法挂接', 'error'); return }
  if (!form.value.startId) form.value.startId = id
  else if (!form.value.endId) form.value.endId = id
  else toast('已选择上下游路口，再次点击已选路口可取消', 'error')
}
function onAnchorEnter() { if (map) map.getCanvas().style.cursor = 'pointer' }
function onAnchorLeave() { if (map) map.getCanvas().style.cursor = '' }
function onSegDblClick(e) {
  if (mode.value !== 'list') return
  e.preventDefault()
  const id = Number(e.features?.[0]?.properties?.id)
  const row = segments.value.find(s => s.segment_id === id)
  if (row) startEdit(row)
}
function onSegEnter() { if (map && mode.value === 'list') map.getCanvas().style.cursor = 'pointer' }
function onSegLeave() { if (map && mode.value === 'list') map.getCanvas().style.cursor = '' }
let openSeq = 0
let styleHook = null
let idleHook = null
function clearWait(m) {
  if (styleHook && m) m.off('styledata', styleHook)
  styleHook = null
  if (idleHook && m) m.off('idle', idleHook)
  idleHook = null
}
function unbindMap(m) {
  if (!m) return
  m.off('click', 'intersection-points', onIntersectionClick)
  m.off('mouseenter', 'intersection-points', onAnchorEnter)
  m.off('mouseleave', 'intersection-points', onAnchorLeave)
  try {
    if (m.getLayer('sm-segs-line')) {
      m.off('dblclick', 'sm-segs-line', onSegDblClick)
      m.off('mouseenter', 'sm-segs-line', onSegEnter)
      m.off('mouseleave', 'sm-segs-line', onSegLeave)
    }
  } catch { /* 样式未就绪时 getLayer 会抛错 */ }
}
function dropOwnLayers(m) {
  if (!m) return
  for (const id of LAYER_IDS) { if (m.getLayer(id)) m.removeLayer(id) }
  for (const id of SOURCE_IDS) { if (m.getSource(id)) m.removeSource(id) }
}
/* 面板打开：向主地图注册道路/路段染色/箭头/锚点/预览图层与事件。
 * 不能用 map.loaded()/once('load')：瓦片未下完时 loaded() 为 false，load 却只触发一次，画线会偶发缺失。 */
function setupLayers() {
  if (!props.map || !props.visible) return
  const m = props.map
  map = m
  clearWait(m)
  const build = () => {
    if (map !== m || !props.visible || !m.isStyleLoaded()) return
    unbindMap(m)
    dropOwnLayers(m)
    mapReady = true
    map.addSource('sm-roads', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'sm-roads-line', type: 'line', source: 'sm-roads',
      paint: {
        'line-color': ['case', ['==', ['get', 'hi'], 1], '#35b6ff', '#3a4f6e'],
        'line-width': ['case', ['==', ['get', 'hi'], 1], 4, 2.5],
        'line-opacity': ['case', ['==', ['get', 'hi'], 1], 0.95, 0.4],
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addSource('sm-segs', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'sm-segs-case', type: 'line', source: 'sm-segs',
      paint: { 'line-color': 'rgba(2,12,24,0.8)', 'line-width': 8, 'line-offset': 4 },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addLayer({
      id: 'sm-segs-line', type: 'line', source: 'sm-segs',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['case', ['==', ['get', 'selected'], 1], 6, 4],
        'line-offset': 4,
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addLayer({
      id: 'sm-segs-glow', type: 'line', source: 'sm-segs',
      filter: ['==', ['get', 'selected'], 1],
      paint: { 'line-color': '#35b6ff', 'line-width': 14, 'line-opacity': 0.2, 'line-blur': 6, 'line-offset': 4 },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addSource('sm-arrows', { type: 'geojson', data: EMPTY_FC })
    if (!map.hasImage('sm-arrow')) map.addImage('sm-arrow', makeArrowImage(), { pixelRatio: 2 })
    map.addLayer({
      id: 'sm-arrows-sym', type: 'symbol', source: 'sm-arrows',
      layout: {
        'symbol-placement': 'line', 'symbol-spacing': 90,
        'icon-image': 'sm-arrow', 'icon-size': 0.8,
        'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-offset': [0, 8],
      },
    })
    map.addSource('sm-preview', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'sm-preview-line', type: 'line', source: 'sm-preview',
      paint: { 'line-color': '#ffd166', 'line-width': 5, 'line-dasharray': [2, 1.2], 'line-offset': -4 },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addSource('sm-anchors', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'sm-anchors-pt', type: 'circle', source: 'sm-anchors',
      paint: {
        'circle-radius': ['match', ['get', 'state'], 'start', 9, 'end', 9, 7],
        'circle-color': ['match', ['get', 'state'], 'start', '#35e08a', 'end', '#ff7a45', '#00d4ff'],
        'circle-stroke-color': '#eaffff', 'circle-stroke-width': 1.5,
      },
    })
    map.addLayer({
      id: 'sm-anchors-name', type: 'symbol', source: 'sm-anchors',
      layout: {
        'text-field': ['get', 'name'], 'text-size': 12, 'text-offset': [0, 1.4],
        'text-anchor': 'top', 'text-allow-overlap': true,
      },
      paint: { 'text-color': '#e6f6ff', 'text-halo-color': '#04101e', 'text-halo-width': 1.5 },
    })
    map.addSource('sm-labels', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'sm-seg-label', type: 'symbol', source: 'sm-labels',
      layout: {
        'symbol-placement': 'line',
        'text-field': ['get', 'name'],
        'text-font': ['Open Sans Regular'],
        'text-size': 13,
        'text-max-angle': 60,
        'symbol-spacing': 80,
        'text-keep-upright': true,
        'text-allow-overlap': true,
        'text-padding': 1,
      },
      paint: {
        'text-color': '#e7f4ff',
        'text-halo-color': '#041422',
        'text-halo-width': 1.2,
      },
    })
    map.on('click', 'intersection-points', onIntersectionClick)
    map.on('mouseenter', 'intersection-points', onAnchorEnter)
    map.on('mouseleave', 'intersection-points', onAnchorLeave)
    map.on('dblclick', 'sm-segs-line', onSegDblClick)
    map.on('mouseenter', 'sm-segs-line', onSegEnter)
    map.on('mouseleave', 'sm-segs-line', onSegLeave)
    refreshMap()
  }
  if (m.isStyleLoaded()) {
    build()
    return
  }
  styleHook = () => { if (m.isStyleLoaded()) { clearWait(m); build() } }
  m.on('styledata', styleHook)
  idleHook = () => { idleHook = null; if (m.isStyleLoaded()) { clearWait(m); build() } }
  m.once('idle', idleHook)
}
/* 面板关闭：移除事件与图层，主地图恢复原样 */
function teardownLayers() {
  const m = map
  clearWait(m)
  map = null
  mapReady = false
  if (!m) return
  unbindMap(m)
  try {
    if (m.getCanvas()) m.getCanvas().style.cursor = ''
    dropOwnLayers(m)
  } catch { /* 样式切换中图层已随地图销毁 */ }
}
watch(() => [props.visible, props.map], async ([v, m]) => {
  const seq = ++openSeq
  if (!v) {
    cancelEdit()
    teardownLayers()
    return
  }
  if (!m) return
  teardownLayers()
  await load()
  if (seq !== openSeq || !props.visible || props.map !== m) return
  await nextTick()
  if (seq !== openSeq || !props.visible || props.map !== m) return
  setupLayers()
}, { immediate: true })
onBeforeUnmount(teardownLayers)
</script>

<template>
  <transition name="sm-slide">
  <aside v-if="visible" class="seg-panel admin-panel">
    <header class="sp-head">
      <div class="sp-title">
        <span class="sp-title-bar"></span>
        <h2>路段管理</h2>
      </div>
      <button class="sp-close" aria-label="关闭路段管理" @click="emit('close')">✕</button>
    </header>

    <div class="sp-body">
      <aside class="sp-side">
        <div class="sp-toolbar">
          <select v-model="roadFilter" class="sp-inp" aria-label="道路名称">
            <option value="">全部道路</option>
            <option v-for="r in roads" :key="r.road_id" :value="String(r.road_id)">{{ r.road_name }}</option>
          </select>
          <input v-model="upFilter" class="sp-inp" type="search" placeholder="上游路口" aria-label="上游路口" />
          <input v-model="downFilter" class="sp-inp" type="search" placeholder="下游路口" aria-label="下游路口" />
          <button class="sbtn" @click="resetFilters">重置</button>
          <button class="sbtn primary" @click="startAdd">新建路段</button>
        </div>
        <div class="sp-stats">共 {{ filtered.length }} 条</div>
        <div class="sp-table-wrap">
          <table class="sp-table">
            <thead>
              <tr>
                <th class="col-no">序号</th>
                <th class="col-name">道路名称</th>
                <th class="col-up">上游路口</th>
                <th class="col-down">下游路口</th>
                <th class="col-len">路段长度</th>
                <th class="col-ops">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="loading">
                <td colspan="6" class="sp-empty">加载中…</td>
              </tr>
              <tr v-else-if="!filtered.length">
                <td colspan="6" class="sp-empty">暂无路段</td>
              </tr>
              <tr
                v-else
                v-for="(s, i) in filtered"
                :key="s.segment_id"
                :class="{ on: selectedId === s.segment_id }"
                @click="locateRow(s)"
              >
                <td class="col-no">{{ i + 1 }}</td>
                <td class="col-name cell-name">{{ roadOf(s.road_id)?.road_name || '—' }}</td>
                <td class="col-up">{{ nameOf(s.start_intersection_id) }}</td>
                <td class="col-down">{{ nameOf(s.end_intersection_id) }}</td>
                <td>{{ formatMeters(s.segment_length) }}</td>
                <td class="col-ops">
                  <button class="sbtn sm" @click.stop="startEdit(s)">编辑</button>
                  <button class="sbtn sm danger" @click.stop="removeSegment(s)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </aside>

      <div v-if="mode !== 'list'" class="sg-mask" @click.self="cancelEdit">
        <div class="sg-dialog" role="dialog" aria-modal="true" :aria-label="mode === 'add' ? '新建路段' : '编辑路段'">
          <header class="sg-head">
            <h3>{{ mode === 'add' ? '新建路段' : '编辑路段' }}</h3>
            <button type="button" class="sg-close" aria-label="关闭" @click="cancelEdit">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
            </button>
          </header>
          <div class="sg-form">
            <label class="sg-field">
              <span class="sg-label">所属道路<em v-if="mode === 'add'" class="req">*</em></span>
              <select v-if="mode === 'add'" v-model="form.road_id">
                <option value="" disabled>请选择</option>
                <option v-for="r in roads" :key="r.road_id" :value="String(r.road_id)">{{ r.road_name }}</option>
              </select>
              <input v-else :value="roadOf(form.road_id)?.road_name || '—'" readonly />
            </label>
            <label class="sg-field">
              <span class="sg-label">路段名称<em class="req">*</em></span>
              <input v-model="form.segment_name" maxlength="128" placeholder="请输入" @input="nameTouched = true" />
            </label>
            <label class="sg-field">
              <span class="sg-label">上游路口<em v-if="mode === 'add'" class="req">*</em></span>
              <div v-if="mode === 'add'" class="sg-pick" :class="{ on: !!form.startId }">{{ form.startId ? nameOf(form.startId) : '点选地图路口' }}</div>
              <input v-else :value="nameOf(form.startId)" readonly />
            </label>
            <label class="sg-field">
              <span class="sg-label">
                下游路口<em v-if="mode === 'add'" class="req">*</em>
                <button v-if="mode === 'add'" type="button" class="sg-swap" @click="swapEnds">交换</button>
              </span>
              <div v-if="mode === 'add'" class="sg-pick" :class="{ on: !!form.endId }">{{ form.endId ? nameOf(form.endId) : '点选地图路口' }}</div>
              <input v-else :value="nameOf(form.endId)" readonly />
            </label>
            <label class="sg-field">
              <span class="sg-label">路段长度（米）<em class="req">*</em></span>
              <input v-model="form.segment_length" inputmode="decimal" placeholder="0" @input="lengthTouched = true" />
            </label>
            <label class="sg-field">
              <span class="sg-label">车道数</span>
              <input v-model.number="form.lane_count" type="number" min="0" max="99" />
            </label>
            <label class="sg-field">
              <span class="sg-label">限速（km/h）</span>
              <input v-model.number="form.speed_limit" type="number" min="0" max="999" />
            </label>
            <label v-if="mode === 'add'" class="sg-field sg-check">
              <span class="sg-label">反向路段</span>
              <label class="sg-check-line"><input v-model="form.both" type="checkbox" />同时创建反向路段</label>
            </label>
            <label class="sg-field span2">
              <span class="sg-label">备注</span>
              <input v-model="form.remark" maxlength="256" placeholder="请输入" />
            </label>
            <div v-if="mode === 'add' && slicedCoords.length >= 2" class="sg-meta span2">已截取 {{ slicedCoords.length }} 个顶点 · {{ formatMeters(autoLength) }}</div>
            <div v-if="mode === 'edit'" class="sg-cong span2">
              <div class="sg-cong-head">
                <span>拥堵分段</span>
                <button type="button" class="sbtn sm" @click="addCongRow">添加</button>
              </div>
              <div v-if="!congRows.length" class="sg-cong-empty">未分段</div>
              <div v-for="(r, i) in congRows" :key="i" class="sg-cong-row">
                <span class="sg-cong-start">{{ buildCongestion()[i]?.start ?? 0 }} m</span>
                <select v-model="r.color">
                  <option v-for="c in CONG_COLORS" :key="c.v" :value="c.v">{{ c.label }}</option>
                </select>
                <input v-model.number="r.length" type="number" min="0" step="1" aria-label="分段长度（米）" />
                <span>m</span>
                <button type="button" class="sbtn sm danger" aria-label="删除分段" @click="delCongRow(i)">删除</button>
              </div>
              <div v-if="congRows.length" class="sg-cong-total" :class="{ bad: Math.abs(congTotal - Number(form.segment_length || 0)) > 0.5 }">
                <span>{{ congTotal.toFixed(1) }} / {{ form.segment_length || 0 }} 米</span>
                <button type="button" class="sbtn sm" @click="fillLastRow">末段补齐</button>
              </div>
            </div>
          </div>
          <footer class="sg-foot">
            <button type="button" class="sbtn" @click="cancelEdit">取消</button>
            <button v-if="mode === 'add'" type="button" class="sbtn primary" :disabled="saving" @click="saveAdd">{{ saving ? '保存中…' : '保存' }}</button>
            <button v-else type="button" class="sbtn primary" :disabled="saving" @click="saveEdit">{{ saving ? '保存中…' : '保存' }}</button>
          </footer>
        </div>
      </div>

    </div>

    <div v-if="confirmBox.open" class="sp-mask" @click.self="confirmBox.open = false">
      <div class="sp-confirm" role="alertdialog" aria-label="删除确认">
        <p>{{ confirmBox.message }}</p>
        <div class="sp-confirm-ops">
          <button class="sbtn danger" @click="confirmYes">确认删除</button>
          <button class="sbtn" @click="confirmBox.open = false">取消</button>
        </div>
      </div>
    </div>
    <div v-if="toastVisible" class="sp-toast" :class="toastType" role="status">{{ toastMsg }}</div>
  </aside>
  </transition>
</template>

<style scoped>
/* 路段管理面板：保留列表/建段/编辑三态布局，配色统一深青蓝克制风（共享底色见 admin-panel.css） */
.seg-panel { width: 760px; max-width: 94%; z-index: 41; color: #d3e4f0; }

.sm-slide-enter-active, .sm-slide-leave-active { transition: transform 0.32s cubic-bezier(0.22, 0.8, 0.32, 1), opacity 0.28s; }
.sm-slide-enter-from, .sm-slide-leave-to { transform: translateX(100%); opacity: 0.4; }

.sp-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 15px 20px 13px; flex: 0 0 auto;
  border-bottom: 1px solid rgba(148, 200, 235, 0.12);
  background: linear-gradient(180deg, rgba(8, 32, 56, 0.50), rgba(8, 32, 56, 0));
}
.sp-title { display: flex; gap: 10px; align-items: center; }
.sp-title-bar { width: 3px; height: 15px; border-radius: 2px; background: linear-gradient(180deg, #6fd8ff, #35b6ff); }
.sp-title h2 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 1.5px; color: #ecf7ff; }
.sp-title p { margin: 2px 0 0; font-size: 11px; letter-spacing: 0.5px; color: #7ea9c6; }
.sp-close {
  background: transparent; border: 1px solid rgba(148, 200, 235, 0.22);
  color: #8fb0c8; width: 27px; height: 27px; border-radius: 4px; cursor: pointer; font-size: 13px;
  transition: all 0.15s;
}
.sp-close:hover { border-color: rgba(111, 216, 255, 0.55); color: #d9f4ff; background: rgba(53, 182, 255, 0.08); }

.sp-body { flex: 1; display: flex; min-height: 0; }
.sp-side { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; overflow-y: auto; }
.sp-side::-webkit-scrollbar { width: 6px; }
.sp-side::-webkit-scrollbar-thumb { background: rgba(120, 180, 220, 0.18); border-radius: 3px; }

.sp-toolbar { display: flex; gap: 8px; align-items: center; }
.sp-toolbar .sp-inp { flex: 1; min-width: 0; }
.sp-toolbar .sbtn { flex: 0 0 auto; }
.sp-stats { font-size: 12px; color: #8eacbf; }
.sp-empty { padding: 28px 0; text-align: center; color: rgba(148, 176, 198, 0.55); font-size: 13px; }

.sp-table-wrap { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.sp-table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 13px; }
.sp-table th {
  position: sticky; top: 0; z-index: 1;
  padding: 8px; text-align: left; font-weight: 600; font-size: 12px;
  color: #9db4c6; background: #063044;
  border-bottom: 1px solid rgba(111, 196, 230, 0.22);
}
.sp-table td {
  padding: 8px; color: #d5e6f0;
  border-bottom: 1px solid rgba(111, 196, 230, 0.1);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sp-table tbody tr { cursor: pointer; }
.sp-table tbody tr:hover td { background: rgba(53, 182, 255, 0.06); }
.sp-table tbody tr.on td { background: rgba(26, 111, 168, 0.28); }
.sp-table .col-no { width: 8%; text-align: center; color: #8eacbf; }
.sp-table .col-name { width: 17.3%; }
.sp-table .col-up { width: 24.1%; }
.sp-table .col-down { width: 24.1%; }
.sp-table .col-len { width: 10.5%; }
.sp-table .col-ops { width: 16%; overflow: visible; text-overflow: clip; }
.sp-table .cell-name { color: #f2f7fb; }
.sp-table .col-ops .sbtn + .sbtn { margin-left: 4px; }

.sg-mask {
  position: absolute; inset: 0; z-index: 30;
  display: flex; align-items: center; justify-content: center;
  background: rgba(1, 10, 20, 0.55);
}
.sg-dialog {
  position: relative;
  width: 640px; max-width: calc(100% - 24px); max-height: 92%;
  overflow: auto; border-radius: 2px;
  border: 1px solid rgba(111, 196, 230, 0.32);
  background:
    radial-gradient(420px 140px at 18% 0%, rgba(80, 206, 255, 0.16), transparent 68%),
    linear-gradient(180deg, #06344e 0%, #04283f 46%, #021c30 100%);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.46);
}
.sg-dialog::before {
  content: '';
  position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, rgba(53, 182, 255, 0), rgba(126, 220, 255, 0.9) 50%, rgba(53, 182, 255, 0));
  pointer-events: none;
}
.sg-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 13px 14px 12px 16px;
  border-bottom: 1px solid rgba(148, 200, 235, 0.14);
}
.sg-head h3 { margin: 0; font-size: 15px; font-weight: 600; color: #f2f7fb; }
.sg-close {
  width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;
  padding: 0; border: 1px solid rgba(148, 200, 235, 0.22); border-radius: 2px;
  background: transparent; color: #9db8cc; cursor: pointer;
}
.sg-close:hover { color: #eef6fc; border-color: rgba(148, 200, 235, 0.45); }
.sg-close svg { width: 13px; height: 13px; }
.sg-form {
  display: grid; grid-template-columns: 1fr 1fr; gap: 14px 16px;
  padding: 16px 16px 4px;
}
.sg-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.sg-field.span2 { grid-column: 1 / -1; }
.sg-label { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #c5d7e4; }
.req { color: #d46570; font-style: normal; }
.sg-form input, .sg-form select, .sg-pick {
  box-sizing: border-box; width: 100%; height: 32px; margin: 0; padding: 0 8px;
  border: 1px solid rgba(130, 170, 198, 0.32); border-radius: 2px;
  background: rgba(2, 14, 26, 0.55); color: #e7f2f8;
  font-size: 13px; font-family: inherit; outline: none;
}
.sg-form input::placeholder { color: rgba(168, 190, 206, 0.45); }
.sg-form input:focus, .sg-form select:focus { border-color: #3aa4d4; }
.sg-form select { padding-right: 8px; }
.sg-form input[readonly] { color: #9db4c6; }
.sg-pick {
  display: flex; align-items: center; color: #8eacbf;
  border-style: dashed;
}
.sg-pick.on { color: #e7f2f8; border-style: solid; border-color: #3aa4d4; }
.sg-swap {
  margin-left: auto; height: 22px; padding: 0 8px;
  border: 1px solid rgba(148, 200, 235, 0.28); border-radius: 2px;
  background: transparent; color: #c5d7e4; font-size: 12px; cursor: pointer; font-family: inherit;
}
.sg-check-line { display: flex; align-items: center; gap: 8px; height: 32px; color: #d5e6f0; font-size: 13px; }
.sg-check-line input { width: 14px; height: 14px; }
.sg-meta { font-size: 12px; color: #9db4c6; }
.sg-cong { display: flex; flex-direction: column; gap: 8px; }
.sg-cong-head, .sg-cong-total { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: #c5d7e4; }
.sg-cong-empty { font-size: 12px; color: #8eacbf; }
.sg-cong-row { display: flex; align-items: center; gap: 6px; }
.sg-cong-row select, .sg-cong-row input { height: 32px; }
.sg-cong-row select { flex: 1.4; min-width: 0; }
.sg-cong-row input { flex: 1; min-width: 0; }
.sg-cong-start { flex: 0 0 52px; font-size: 12px; color: #8eacbf; text-align: right; }
.sg-cong-total.bad { color: #e2878e; }
.sg-foot {
  display: flex; justify-content: flex-end; gap: 8px;
  margin-top: 16px; padding: 12px 16px;
  border-top: 1px solid rgba(148, 200, 235, 0.14);
}
.sg-foot .sbtn { height: 32px; padding: 0 16px; border-radius: 2px; }
.sg-foot .sbtn.primary { background: #1a6fa8; border-color: #1a6fa8; }
.sg-foot .sbtn.primary:hover:not(:disabled) { background: #2180c0; border-color: #2180c0; }

.sp-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.sp-list li {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px; cursor: pointer;
  background: rgba(2, 16, 32, 0.45); border: 1px solid rgba(120, 170, 210, 0.16); border-radius: 6px;
  transition: border-color 0.15s, background 0.15s;
}
.sp-list li:hover { border-color: rgba(111, 216, 255, 0.4); }
.sp-list li.on { border-color: rgba(53, 182, 255, 0.65); background: rgba(53, 182, 255, 0.07); }
.sp-row-main { flex: 1; min-width: 0; }
.sp-row-name { font-size: 13px; color: #eaf6ff; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.sp-row-sub { margin-top: 4px; font-size: 11px; color: #6f93ad; }
.sp-row-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; font-size: 10px; color: #8fb0c4; }
.sp-row-tags span { border: 1px solid rgba(120, 170, 210, 0.24); border-radius: 4px; padding: 1px 5px; }
.sp-cong-dot { color: #ffd166; border-color: rgba(255, 209, 102, 0.4) !important; }
.sp-row-ops { display: flex; flex-direction: column; gap: 6px; }

.sp-form-head { display: flex; align-items: center; gap: 10px; }
.sp-form-title { font-size: 14px; color: #d9f4ff; letter-spacing: 1px; }
.sp-fld { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: #7ea9c6; letter-spacing: 1px; flex: 1; min-width: 0; }
.sp-fld b { color: #e46a76; }
.sp-inp {
  background: rgba(2, 16, 32, 0.72); border: 1px solid rgba(120, 170, 210, 0.22); border-radius: 4px;
  color: #daf1ff; padding: 8px 10px; font-size: 13px; outline: none; font-family: inherit; width: 100%;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.sp-inp:focus { border-color: rgba(53, 182, 255, 0.65); box-shadow: 0 0 0 3px rgba(53, 182, 255, 0.10); }
.sp-inp option { background: #06182e; color: #daf1ff; }

.sp-pair { display: flex; gap: 6px; align-items: flex-end; }
.sp-pick {
  padding: 8px 10px; font-size: 12px; border-radius: 4px; min-height: 35px; box-sizing: border-box;
  color: #6f93ad; background: rgba(2, 16, 32, 0.6); border: 1px dashed rgba(120, 170, 210, 0.35);
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
.sp-pick.on { color: #eaf6ff; border-style: solid; border-color: rgba(53, 182, 255, 0.55); background: rgba(53, 182, 255, 0.06); }
.sp-swap { flex: 0 0 auto; margin-bottom: 2px; }
.sp-two { display: flex; gap: 10px; }
.sp-preview-info { font-size: 12px; color: #ffd166; }
.sp-check { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #8fb0c4; cursor: pointer; }
.sp-check input { accent-color: #35b6ff; }
.sp-fixed-info {
  font-size: 12px; color: #e6f2fa; background: rgba(53, 182, 255, 0.05);
  border: 1px solid rgba(53, 182, 255, 0.22); border-radius: 6px; padding: 8px 10px;
}
.sp-fixed-info span { display: block; margin-top: 4px; font-size: 10px; color: #6f93ad; }
.sp-form-ops { display: flex; gap: 10px; margin-top: 4px; }

.sbtn {
  padding: 8px 14px; font-size: 13px; letter-spacing: 1px; cursor: pointer; border-radius: 4px;
  color: #bcd6e8; background: rgba(2, 16, 32, 0.6);
  border: 1px solid rgba(148, 170, 190, 0.24); transition: all 0.15s; font-family: inherit;
}
.sbtn:hover:not(:disabled) { border-color: rgba(148, 200, 235, 0.5); color: #fff; background: rgba(255, 255, 255, 0.04); }
.sbtn:disabled { opacity: 0.4; cursor: default; }
.sbtn.primary { color: #f2fbff; border-color: #2c94dd; background: #1e7ac4; font-weight: 600; }
.sbtn.primary:hover:not(:disabled) { background: #2a8bd0; border-color: #46a6e6; }
.sbtn.danger { color: #ffd6cf; border-color: rgba(230, 80, 95, 0.45); background: rgba(184, 64, 76, 0.5); }
.sbtn.danger:hover:not(:disabled) { background: #c94d59; border-color: #d95a66; color: #fff; }
.sbtn.sm { padding: 4px 10px; font-size: 12px; }

.sp-cong-card {
  border: 1px dashed rgba(255, 209, 102, 0.32); border-radius: 6px; padding: 10px;
  background: rgba(255, 209, 102, 0.03); display: flex; flex-direction: column; gap: 8px;
}
.sp-cong-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: #ffd166; letter-spacing: 1.5px; }
.sp-cong-empty { font-size: 11px; color: #6f93ad; }
.sp-cong-row { display: flex; align-items: center; gap: 6px; }
.sp-cong-row .sp-inp { padding: 5px 6px; font-size: 12px; }
.sp-cong-row select { flex: 1.4; min-width: 0; }
.sp-cong-row input { flex: 1; min-width: 0; }
.sp-cong-start { flex: 0 0 46px; font-size: 10px; color: #6f93ad; text-align: right; }
.sp-cong-unit { font-size: 11px; color: #6f93ad; }
.sp-cong-total { display: flex; align-items: center; gap: 10px; font-size: 12px; color: #3ecf8e; }
.sp-cong-total.bad { color: #ff8f8f; }

.sp-hint {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 12px; font-size: 12px; color: #bfe4f7; letter-spacing: 0.5px;
  background: rgba(53, 182, 255, 0.06); border: 1px solid rgba(53, 182, 255, 0.22); border-radius: 6px;
}
.sp-hint-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: #6fd8ff; animation: spPulse 1.4s infinite; }
.sp-legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 11px; color: #8fb0c4; }
.sp-legend i { display: inline-block; width: 14px; height: 3px; border-radius: 2px; margin-right: 5px; vertical-align: middle; }

.sp-mask { position: fixed; inset: 0; z-index: 70; background: rgba(1, 8, 18, 0.62); display: flex; align-items: center; justify-content: center; }
.sp-confirm {
  width: 380px; max-width: 90vw;
  background: linear-gradient(180deg, rgba(8, 32, 58, 0.985), rgba(3, 17, 34, 0.99));
  border: 1px solid rgba(230, 80, 95, 0.32); border-radius: 8px; padding: 22px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
}
.sp-confirm p { margin: 0 0 18px; font-size: 14px; line-height: 1.8; color: rgba(228, 240, 250, 0.9); }
.sp-confirm-ops { display: flex; gap: 12px; justify-content: flex-end; }

.sp-toast {
  position: fixed; bottom: 30px; left: 50%; transform: translateX(-50%); z-index: 80;
  padding: 10px 22px; border-radius: 6px; font-size: 13px; letter-spacing: 0.5px;
  background: rgba(6, 22, 42, 0.97); border: 1px solid rgba(148, 200, 235, 0.14);
  border-left: 3px solid #3fd9b8; color: #bdf5df; box-shadow: 0 12px 36px rgba(0, 0, 0, 0.5);
}
.sp-toast.error { border-left-color: #ff8a70; color: #ffd6c9; }

@keyframes spPulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { .sp-hint-dot { animation: none; } }
</style>
