<script setup>
/* 道路管理（协议 7.23.1~7.23.4，V1.40）：左列表 + 右大地图。
 * 画线：单击加点 / 双击结束 / 顶点拖拽修正 / 撤销 / 重画；长度自动计算可手工修正。
 * 改线保存时按原起讫路口重新截取所属路段几何与长度；删除道路级联删除名下路段。 */
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import * as maplibregl from 'maplibre-gl'
import { dbList, dbAdd, dbUpdate, dbDelete } from '../utils/request'
import {
  polylineLengthMeters, projectToPolyline, slicePolyline, parseJsonArray, formatMeters,
} from '../utils/roadGeometry'
import '../styles/admin-panel.css'

const ROAD_TABLE = 'biz_road'
const SEG_TABLE = 'biz_road_segment'
const LEVELS = [
  { v: 1, label: '快速路', color: '#ff7a45' },
  { v: 2, label: '主干路', color: '#ffd166' },
  { v: 3, label: '次干路', color: '#00d4ff' },
  { v: 4, label: '支路', color: '#8fa3c8' },
]
function levelMeta(v) { return LEVELS.find(l => l.v === Number(v)) || LEVELS[3] }

const props = defineProps({
  visible: { type: Boolean, default: false },
  map: { type: Object, default: null },   /* SubsystemPage 主地图实例（画线/展示直接作用于主地图） */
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
  toastTimer = setTimeout(() => { toastVisible.value = false }, 3000)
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
const loading = ref(false)
const search = ref('')
const levelFilter = ref('')
const selectedId = ref(null)
const interCoords = new Map()   /* intersection_id → [lon,lat]（重截取路段用） */

async function load() {
  loading.value = true
  try {
    const res = await dbList(ROAD_TABLE)
    roads.value = (res.rows || []).map(r => ({
      ...r,
      road_id: Number(r.road_id),
      segment_count: Number(r.segment_count) || 0,
      coords: parseJsonArray(r.geometry),
    }))
  } catch (err) { toast(err.message || '道路加载失败', 'error') }
  finally { loading.value = false }
}
async function loadIntersections() {
  try {
    const res = await dbList('biz_intersection_basic')
    ;(res.rows || []).forEach(r => {
      const lon = Number(r.longitude), lat = Number(r.latitude)
      if (r.intersection_id != null && isFinite(lon) && isFinite(lat) && (lon || lat)) {
        interCoords.set(Number(r.intersection_id), [lon, lat])
      }
    })
  } catch (err) { console.warn('[道路管理] 路口经纬度加载失败:', err.message || err) }
}
const filtered = computed(() => {
  const q = search.value.trim().toLowerCase()
  return roads.value.filter(r => {
    if (q && !String(r.road_name).toLowerCase().includes(q)) return false
    if (levelFilter.value && Number(r.road_level) !== Number(levelFilter.value)) return false
    return true
  })
})
function resetFilters() {
  search.value = ''
  levelFilter.value = ''
}
const totalLength = computed(() => filtered.value.reduce((s, r) => s + (Number(r.road_length) || 0), 0))

/* ---------- 编辑表单 ---------- */
const mode = ref('list')        /* list | edit */
const saving = ref(false)
const form = ref(emptyForm())
const drawPoints = ref([])      /* 当前几何（编辑中折线） */
const drawing = ref(false)      /* 地图单击加点开关 */
const lengthTouched = ref(false)
const autoLength = computed(() => polylineLengthMeters(drawPoints.value))
function emptyForm() {
  return { road_id: null, road_name: '', road_level: 2, road_length: '', remark: '' }
}
function startAdd() {
  form.value = emptyForm()
  drawPoints.value = []
  drawing.value = true
  lengthTouched.value = false
  selectedId.value = null
  mode.value = 'edit'
}
function startEdit(row) {
  form.value = {
    road_id: row.road_id, road_name: row.road_name,
    road_level: Number(row.road_level) || 2,
    road_length: row.road_length || '', remark: row.remark || '',
  }
  drawPoints.value = row.coords.map(c => c.slice())
  drawing.value = true
  lengthTouched.value = true    /* 已有道路保留原长度，几何变更时才重算 */
  selectedId.value = row.road_id
  mode.value = 'edit'
  if (row.coords.length >= 2 && map) fitCoords(row.coords)
}
function cancelEdit() {
  mode.value = 'list'
  drawing.value = false
  drawPoints.value = []
  clearVertMarkers()
  refreshMap()
}
function redraw() { drawPoints.value = []; lengthTouched.value = false }
function undoPoint() { drawPoints.value = drawPoints.value.slice(0, -1) }
function onLengthInput() { lengthTouched.value = true }
function applyAutoLength() {
  form.value.road_length = autoLength.value.toFixed(1)
  lengthTouched.value = true
}
watch(drawPoints, (pts) => {
  if (!lengthTouched.value) form.value.road_length = pts.length >= 2 ? autoLength.value.toFixed(1) : ''
  syncDrawSource()
  syncVertMarkers()
}, { deep: true })

/* ---------- 保存（含改线后路段重截取） ---------- */
async function save() {
  const f = form.value
  if (!f.road_name.trim()) return toast('请输入道路名称', 'error')
  if (drawPoints.value.length < 2) return toast('请在地图上画线（至少 2 个顶点）', 'error')
  const len = Number(f.road_length)
  if (f.road_length === '' || !isFinite(len) || len < 0) return toast('道路长度需为 ≥0 的数值', 'error')
  saving.value = true
  try {
    const payload = {
      road_name: f.road_name.trim(), road_level: Number(f.road_level),
      road_length: String(f.road_length), geometry: drawPoints.value, remark: f.remark || '',
    }
    if (f.road_id) {
      await dbUpdate(ROAD_TABLE, { road_id: f.road_id }, payload)
      const before = roads.value.find(r => r.road_id === f.road_id)
      const changed = JSON.stringify(before?.coords || []) !== JSON.stringify(drawPoints.value)
      if (changed && before && before.segment_count > 0) {
        const n = await reSliceSegments(f.road_id, drawPoints.value)
        toast(`道路已保存，同步重截取 ${n} 条所属路段`)
      } else {
        toast('道路已保存')
      }
    } else {
      await dbAdd(ROAD_TABLE, payload)
      toast('道路已创建')
    }
    await load()
    cancelEdit()
  } catch (err) { toast(err.message || '保存失败', 'error') }
  finally { saving.value = false }
}
/* 道路几何变更：所属路段按原起讫路口重新投影截取（起讫不可改，几何与长度联动更新） */
async function reSliceSegments(roadId, coords) {
  let done = 0
  try {
    const res = await dbList(SEG_TABLE, { road_id: roadId })
    for (const s of res.rows || []) {
      const a = interCoords.get(Number(s.start_intersection_id))
      const b = interCoords.get(Number(s.end_intersection_id))
      if (!a || !b) continue
      const geo = slicePolyline(coords, projectToPolyline(a, coords).mile, projectToPolyline(b, coords).mile)
      if (geo.length < 2) continue
      await dbUpdate(SEG_TABLE, { segment_id: s.segment_id }, {
        geometry: geo, segment_length: polylineLengthMeters(geo).toFixed(1),
      })
      done++
    }
  } catch (err) { console.warn('[道路管理] 路段重截取失败:', err.message || err) }
  return done
}
function removeRoad(row) {
  askConfirm(
    `删除道路「${row.road_name}」将级联删除名下 ${row.segment_count} 条路段（含对向记录），确认删除？`,
    async () => {
      try {
        const res = await dbDelete(ROAD_TABLE, { road_id: row.road_id })
        toast(`道路已删除${res.segment_count ? `，级联删除 ${res.segment_count} 条路段` : ''}`)
        if (selectedId.value === row.road_id) cancelEdit()
        await load()
      } catch (err) { toast(err.message || '删除失败', 'error') }
    },
  )
}

/* ---------- 地图（SubsystemPage 主地图，图层随面板开关注册/移除） ---------- */
let map = null
let mapReady = false
const vertMarkers = []
const EMPTY_FC = { type: 'FeatureCollection', features: [] }

function roadsFc() {
  return {
    type: 'FeatureCollection',
    features: roads.value.filter(r => r.coords.length >= 2).map(r => ({
      type: 'Feature',
      properties: {
        id: r.road_id,
        name: r.road_name || '',
        level: Number(r.road_level) || 4,
        selected: r.road_id === selectedId.value ? 1 : 0,
      },
      geometry: { type: 'LineString', coordinates: r.coords },
    })),
  }
}
function refreshMap() {
  if (!mapReady || !map) return
  map.getSource('rm-roads')?.setData(roadsFc())
  syncDrawSource()
}
watch([roads, selectedId], refreshMap)
function syncDrawSource() {
  if (!mapReady || !map) return
  const pts = drawPoints.value
  map.getSource('rm-draw')?.setData({
    type: 'FeatureCollection',
    features: pts.length ? [
      ...(pts.length >= 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } }] : []),
      ...pts.map((c, i) => ({ type: 'Feature', properties: { idx: i }, geometry: { type: 'Point', coordinates: c } })),
    ] : [],
  })
}
function clearVertMarkers() {
  while (vertMarkers.length) vertMarkers.pop().remove()
}
function syncVertMarkers() {
  if (!mapReady || !map) return
  clearVertMarkers()
  if (mode.value !== 'edit') return
  drawPoints.value.forEach((c, i) => {
    const el = document.createElement('div')
    el.className = 'rp-vert'
    el.title = `顶点 ${i + 1}（可拖拽修正）`
    const mk = new maplibregl.Marker({ element: el, draggable: true })
      .setLngLat(c).addTo(map)
    mk.on('drag', () => {
      const p = mk.getLngLat()
      drawPoints.value[i] = [p.lng, p.lat]
      syncDrawSource()
      if (drawPoints.value.length >= 2) form.value.road_length = autoLength.value.toFixed(1)
    })
    mk.on('dragend', () => { lengthTouched.value = true })
    vertMarkers.push(mk)
  })
}
function fitCoords(coords) {
  if (!map) return
  const bounds = coords.reduce(
    (b, c) => b.extend(c),
    new maplibregl.LngLatBounds(coords[0], coords[0]),
  )
  /* 右侧抽屉 400px：视野偏向左侧露出区域 */
  map.fitBounds(bounds, { padding: { left: 80, right: 660, top: 60, bottom: 60 }, maxZoom: 16, duration: 500 })
}
const LAYER_IDS = ['rm-roads-label', 'rm-roads-glow', 'rm-draw-line', 'rm-draw-vert', 'rm-roads-line', 'rm-roads-case']
const SOURCE_IDS = ['rm-roads', 'rm-draw']
let drawClickStamp = 0
function onMapClick(e) {
  if (mode.value === 'edit' && drawing.value) {
    drawClickStamp = Date.now()
    drawPoints.value = [...drawPoints.value, [e.lngLat.lng, e.lngLat.lat]]
  }
}
function onMapDblClick(e) {
  if (!(mode.value === 'edit' && drawing.value)) return
  if (Date.now() - drawClickStamp > 400) return
  e.preventDefault()
  if (drawPoints.value.length) drawPoints.value = drawPoints.value.slice(0, -1)
  drawing.value = false
}
function onRoadDblClick(e) {
  if (mode.value !== 'list') return
  e.preventDefault()
  const id = Number(e.features?.[0]?.properties?.id)
  const row = roads.value.find(r => r.road_id === id)
  if (row) startEdit(row)
}
function onLineEnter() { if (map && mode.value === 'list') map.getCanvas().style.cursor = 'pointer' }
function onLineLeave() { if (map) map.getCanvas().style.cursor = '' }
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
  m.off('click', onMapClick)
  m.off('dblclick', onMapDblClick)
  try {
    if (m.getLayer('rm-roads-line')) {
      m.off('dblclick', 'rm-roads-line', onRoadDblClick)
      m.off('mouseenter', 'rm-roads-line', onLineEnter)
      m.off('mouseleave', 'rm-roads-line', onLineLeave)
    }
    if (m.getLayer('rm-roads-label')) m.off('dblclick', 'rm-roads-label', onRoadDblClick)
  } catch { /* 样式未就绪时 getLayer 会抛错 */ }
}
function dropOwnLayers(m) {
  if (!m) return
  for (const id of LAYER_IDS) { if (m.getLayer(id)) m.removeLayer(id) }
  for (const id of SOURCE_IDS) { if (m.getSource(id)) m.removeSource(id) }
}
/* 面板打开：向主地图注册道路/画线图层与单击加点事件。
 * 不能用 map.loaded()/once('load')：loaded() 在瓦片未下完时为 false，而 load 只在样式首次就绪时触发一次，
 * 菜单点得早就会永远等不到，画线不出现。 */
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
    map.addSource('rm-roads', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'rm-roads-case', type: 'line', source: 'rm-roads',
      paint: { 'line-color': 'rgba(2,12,24,0.85)', 'line-width': 9 },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addLayer({
      id: 'rm-roads-line', type: 'line', source: 'rm-roads',
      paint: {
        'line-color': ['match', ['get', 'level'],
          1, '#ff7a45', 2, '#ffd166', 3, '#00d4ff', '#8fa3c8'],
        'line-width': ['case', ['==', ['get', 'selected'], 1], 5.5, 3.5],
        'line-opacity': 0.95,
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addLayer({
      id: 'rm-roads-label', type: 'symbol', source: 'rm-roads',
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
    map.addSource('rm-draw', { type: 'geojson', data: EMPTY_FC })
    map.addLayer({
      id: 'rm-draw-line', type: 'line', source: 'rm-draw',
      filter: ['==', ['geometry-type'], 'LineString'],
      paint: { 'line-color': '#00f0ff', 'line-width': 3, 'line-dasharray': [2, 1.4] },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    })
    map.addLayer({
      id: 'rm-draw-vert', type: 'circle', source: 'rm-draw',
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-radius': 5, 'circle-color': '#00f0ff',
        'circle-stroke-color': '#eaffff', 'circle-stroke-width': 1.5,
      },
    })
    map.on('click', onMapClick)
    map.on('dblclick', onMapDblClick)
    map.on('dblclick', 'rm-roads-line', onRoadDblClick)
    map.on('dblclick', 'rm-roads-label', onRoadDblClick)
    map.on('mouseenter', 'rm-roads-line', onLineEnter)
    map.on('mouseleave', 'rm-roads-line', onLineLeave)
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
  clearVertMarkers()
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
function locateRow(row) {
  selectedId.value = row.road_id
  if (row.coords.length >= 2) fitCoords(row.coords)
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
  await Promise.all([load(), loadIntersections()])
  if (seq !== openSeq || !props.visible || props.map !== m) return
  await nextTick()
  if (seq !== openSeq || !props.visible || props.map !== m) return
  setupLayers()
}, { immediate: true })
onBeforeUnmount(teardownLayers)
</script>

<template>
  <transition name="rm-slide">
  <aside v-if="visible" class="road-panel admin-panel">
    <header class="rp-head">
      <div class="rp-title">
        <span class="rp-title-bar"></span>
        <h2>道路管理</h2>
      </div>
      <button class="rp-close" aria-label="关闭道路管理" @click="emit('close')">✕</button>
    </header>

    <div class="rp-body">
      <aside class="rp-side">
        <template v-if="mode === 'list'">
          <div class="rp-toolbar">
            <input v-model="search" class="rp-inp" type="search" placeholder="道路名称" aria-label="道路名称" />
            <select v-model="levelFilter" class="rp-inp rp-level" aria-label="道路等级">
              <option value="">全部等级</option>
              <option v-for="l in LEVELS" :key="l.v" :value="String(l.v)">{{ l.label }}</option>
            </select>
            <button class="rbtn" @click="resetFilters">重置</button>
            <button class="rbtn primary" @click="startAdd">新增道路</button>
          </div>
          <div class="rp-stats">共 {{ filtered.length }} 条 · 总里程 {{ formatMeters(totalLength) }}</div>
          <div class="rp-table-wrap">
            <table class="rp-table">
              <thead>
                <tr>
                  <th class="col-no">序号</th>
                  <th class="col-name">道路名称</th>
                  <th class="col-len">道路里程</th>
                  <th class="col-lv">道路等级</th>
                  <th class="col-cnt">路段数量</th>
                  <th class="col-ops">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="loading">
                  <td colspan="6" class="rp-empty">加载中…</td>
                </tr>
                <tr v-else-if="!filtered.length">
                  <td colspan="6" class="rp-empty">暂无道路</td>
                </tr>
                <tr
                  v-else
                  v-for="(r, i) in filtered"
                  :key="r.road_id"
                  :class="{ on: selectedId === r.road_id }"
                  @click="locateRow(r)"
                >
                  <td class="col-no">{{ i + 1 }}</td>
                  <td class="col-name cell-name">{{ r.road_name }}</td>
                  <td class="col-len">{{ formatMeters(r.road_length) }}</td>
                  <td class="col-lv">
                    <span class="lv-tag" :style="{ color: levelMeta(r.road_level).color }">{{ levelMeta(r.road_level).label }}</span>
                  </td>
                  <td class="col-cnt">{{ r.segment_count }}</td>
                  <td class="col-ops">
                    <button class="rbtn sm" @click.stop="startEdit(r)">编辑</button>
                    <button class="rbtn sm danger" @click.stop="removeRoad(r)">删除</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </aside>

      <div v-if="mode === 'edit'" class="rd-mask">
        <div class="rd-dialog" role="dialog" aria-modal="true" :aria-label="form.road_id ? '编辑道路' : '新增道路'">
          <span class="rd-corner tl"></span>
          <span class="rd-corner tr"></span>
          <span class="rd-corner bl"></span>
          <span class="rd-corner br"></span>
          <header class="rd-head">
            <h3>{{ form.road_id ? '编辑道路' : '新增道路' }}</h3>
            <button type="button" class="rd-close" aria-label="关闭" @click="cancelEdit">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
            </button>
          </header>
          <div class="rd-form">
            <label class="rd-field">
              <span class="rd-label">道路名称<em class="req">*</em></span>
              <input v-model="form.road_name" maxlength="128" placeholder="请输入" />
            </label>
            <label class="rd-field">
              <span class="rd-label">道路等级</span>
              <select v-model.number="form.road_level">
                <option v-for="l in LEVELS" :key="l.v" :value="l.v">{{ l.label }}</option>
              </select>
            </label>
            <label class="rd-field">
              <span class="rd-label">道路长度（米）<em class="req">*</em></span>
              <div class="rd-len">
                <input v-model="form.road_length" inputmode="decimal" placeholder="0" @input="onLengthInput" />
                <button type="button" class="rbtn sm" @click="applyAutoLength">按画线计算</button>
              </div>
            </label>
            <label class="rd-field">
              <span class="rd-label">备注</span>
              <input v-model="form.remark" maxlength="256" placeholder="请输入" />
            </label>
            <div class="rd-geo span2">
              <div class="rd-geo-head">
                <span>地图画线</span>
                <span class="rd-geo-stat">{{ drawPoints.length }} 点 · {{ formatMeters(autoLength) }}</span>
              </div>
              <div class="rd-geo-ops">
                <button type="button" class="rbtn sm" @click="redraw">重新画线</button>
                <button type="button" class="rbtn sm" :disabled="!drawPoints.length" @click="undoPoint">撤销顶点</button>
              </div>
            </div>
          </div>
          <footer class="rd-foot">
            <button type="button" class="rbtn" @click="cancelEdit">取消</button>
            <button type="button" class="rbtn primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
          </footer>
        </div>
      </div>

    </div>

    <div v-if="confirmBox.open" class="rp-mask" @click.self="confirmBox.open = false">
      <div class="rp-confirm" role="alertdialog" aria-label="删除确认">
        <p>{{ confirmBox.message }}</p>
        <div class="rp-confirm-ops">
          <button class="rbtn danger" @click="confirmYes">确认删除</button>
          <button class="rbtn" @click="confirmBox.open = false">取消</button>
        </div>
      </div>
    </div>
    <div v-if="toastVisible" class="rp-toast" :class="toastType" role="status">{{ toastMsg }}</div>
  </aside>
  </transition>
</template>

<style scoped>
/* 道路管理面板：保留列表/画线双模式布局，配色统一深青蓝克制风（共享底色见 admin-panel.css） */
.road-panel { width: 600px; max-width: 94%; z-index: 41; color: #d3e4f0; }

.rm-slide-enter-active, .rm-slide-leave-active { transition: transform 0.32s cubic-bezier(0.22, 0.8, 0.32, 1), opacity 0.28s; }
.rm-slide-enter-from, .rm-slide-leave-to { transform: translateX(100%); opacity: 0.4; }

.rp-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 15px 20px 13px; flex: 0 0 auto;
  border-bottom: 1px solid rgba(148, 200, 235, 0.12);
  background: linear-gradient(180deg, rgba(8, 32, 56, 0.50), rgba(8, 32, 56, 0));
}
.rp-title { display: flex; gap: 10px; align-items: center; }
.rp-title-bar { width: 3px; height: 15px; border-radius: 2px; background: linear-gradient(180deg, #6fd8ff, #35b6ff); }
.rp-title h2 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 1.5px; color: #ecf7ff; }
.rp-title p { margin: 2px 0 0; font-size: 11px; letter-spacing: 0.5px; color: #7ea9c6; }
.rp-close {
  background: transparent; border: 1px solid rgba(148, 200, 235, 0.22);
  color: #8fb0c8; width: 27px; height: 27px; border-radius: 4px; cursor: pointer; font-size: 13px;
  transition: all 0.15s;
}
.rp-close:hover { border-color: rgba(111, 216, 255, 0.55); color: #d9f4ff; background: rgba(53, 182, 255, 0.08); }

.rp-body { flex: 1; display: flex; min-height: 0; }
.rp-side { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; overflow-y: auto; }
.rp-side::-webkit-scrollbar { width: 6px; }
.rp-side::-webkit-scrollbar-thumb { background: rgba(120, 180, 220, 0.18); border-radius: 3px; }

.rp-toolbar { display: flex; gap: 8px; align-items: center; }
.rp-toolbar .rp-inp { flex: 1; min-width: 0; }
.rp-level { flex: 0 0 120px; }
.rp-stats { font-size: 12px; color: #8eacbf; }
.rp-empty { padding: 28px 0; text-align: center; color: rgba(148, 176, 198, 0.55); font-size: 13px; }

.rp-table-wrap { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.rp-table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 13px; }
.rp-table th,
.rp-table td {
  padding: 8px;
  text-align: left;
  white-space: nowrap;
}
.rp-table th {
  position: sticky; top: 0; z-index: 1;
  font-weight: 600; font-size: 12px;
  color: #9db4c6; background: #063044;
  border-bottom: 1px solid rgba(111, 196, 230, 0.22);
}
.rp-table td {
  color: #d5e6f0;
  border-bottom: 1px solid rgba(111, 196, 230, 0.1);
  overflow: hidden; text-overflow: ellipsis;
}
.rp-table tbody tr { cursor: pointer; }
.rp-table tbody tr:hover td { background: rgba(53, 182, 255, 0.06); }
.rp-table tbody tr.on td { background: rgba(26, 111, 168, 0.28); }
.rp-table .col-no { width: 52px; text-align: center; color: #8eacbf; }
.rp-table .col-name { width: 131px; }
.rp-table .col-len { width: 80px; }
.rp-table .col-lv { width: 80px; }
.rp-table .col-cnt { width: 80px; }
.rp-table .col-ops { width: 143px; overflow: visible; text-overflow: clip; }
.rp-table .cell-name { color: #f2f7fb; }
.lv-tag { font-size: 12px; }
.rp-table .col-ops .rbtn + .rbtn { margin-left: 4px; }

.rp-inp {
  background: rgba(2, 16, 32, 0.72); border: 1px solid rgba(120, 170, 210, 0.22); border-radius: 2px;
  color: #daf1ff; padding: 8px 10px; font-size: 13px; outline: none; font-family: inherit;
}
.rp-inp:focus { border-color: #3aa4d4; }
.rp-inp option { background: #06182e; color: #daf1ff; }

.rd-mask {
  position: absolute; inset: 0; z-index: 30;
  display: flex; align-items: flex-start; justify-content: flex-start;
  padding: 56px 14px 14px;
  background: rgba(1, 10, 20, 0.42);
}
.rd-dialog {
  position: relative;
  width: 100%; max-width: none;
  display: flex; flex-direction: column;
  border: 1px solid rgba(111, 196, 230, 0.42);
  background:
    radial-gradient(420px 140px at 18% 0%, rgba(80, 206, 255, 0.16), transparent 68%),
    linear-gradient(180deg, #06344e 0%, #04283f 46%, #021c30 100%);
  box-shadow: 0 18px 40px rgba(0, 8, 18, 0.45);
}
.rd-dialog::before {
  content: '';
  position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, transparent, rgba(126, 220, 255, 0.9), transparent);
  pointer-events: none;
}
.rd-corner {
  position: absolute; width: 12px; height: 12px; pointer-events: none;
  border: 0 solid #8fd4ef;
}
.rd-corner.tl { top: 0; left: 0; border-top-width: 2px; border-left-width: 2px; }
.rd-corner.tr { top: 0; right: 0; border-top-width: 2px; border-right-width: 2px; }
.rd-corner.bl { bottom: 0; left: 0; border-bottom-width: 2px; border-left-width: 2px; }
.rd-corner.br { bottom: 0; right: 0; border-bottom-width: 2px; border-right-width: 2px; }
.rd-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 14px 11px 16px;
  border-bottom: 1px solid rgba(148, 200, 235, 0.14);
}
.rd-head h3 { margin: 0; font-size: 15px; font-weight: 600; color: #f2f7fb; letter-spacing: 0; }
.rd-close {
  width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;
  padding: 0; border: 1px solid rgba(148, 200, 235, 0.22); border-radius: 2px;
  background: transparent; color: #9db8cc; cursor: pointer;
}
.rd-close:hover { color: #eef6fc; border-color: rgba(148, 200, 235, 0.45); }
.rd-close svg { width: 13px; height: 13px; }
.rd-form {
  display: grid; grid-template-columns: 1fr 1fr; gap: 12px 14px;
  padding: 14px 16px 4px;
  align-content: start;
}
.rd-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rd-field.span2, .span2 { grid-column: 1 / -1; }
.rd-label { font-size: 12px; color: #c5d7e4; letter-spacing: 0; }
.req { color: #d46570; font-style: normal; }
.rd-form input, .rd-form select {
  box-sizing: border-box; width: 100%; height: 32px; margin: 0; padding: 0 8px;
  border: 1px solid rgba(130, 170, 198, 0.32); border-radius: 2px;
  background: rgba(2, 14, 26, 0.55); color: #e7f2f8;
  font-size: 13px; font-family: inherit; outline: none;
}
.rd-form input::placeholder { color: rgba(168, 190, 206, 0.45); }
.rd-form input:focus, .rd-form select:focus { border-color: #3aa4d4; }
.rd-form select option { background: #06182e; color: #daf1ff; }
.rd-len { display: flex; gap: 8px; align-items: center; }
.rd-len input { flex: 1; min-width: 0; }
.rd-geo {
  padding: 10px 12px;
  background: rgba(2, 14, 26, 0.35);
  border: 1px solid rgba(111, 196, 230, 0.22);
}
.rd-geo-head {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 13px; color: #e7f2f8;
}
.rd-geo-stat { font-size: 12px; color: #8eacbf; font-variant-numeric: tabular-nums; }
.rd-geo-ops { display: flex; gap: 8px; margin-top: 8px; }
.rd-foot {
  display: flex; justify-content: flex-end; gap: 8px;
  margin-top: 12px; padding: 12px 16px;
  border-top: 1px solid rgba(148, 200, 235, 0.14);
}
.rd-foot .rbtn { height: 32px; padding: 0 16px; border-radius: 2px; letter-spacing: 0; }
.rd-foot .rbtn.primary { background: #1a6fa8; border-color: #1a6fa8; }
.rd-foot .rbtn.primary:hover:not(:disabled) { background: #2180c0; border-color: #2180c0; }

.rbtn {
  padding: 8px 14px; font-size: 13px; letter-spacing: 1px; cursor: pointer; border-radius: 4px;
  color: #bcd6e8; background: rgba(2, 16, 32, 0.6);
  border: 1px solid rgba(148, 170, 190, 0.24); transition: all 0.15s; font-family: inherit;
}
.rbtn:hover:not(:disabled) { border-color: rgba(148, 200, 235, 0.5); color: #fff; background: rgba(255, 255, 255, 0.04); }
.rbtn:disabled { opacity: 0.4; cursor: default; }
.rbtn.primary {
  color: #f2fbff; border-color: #2c94dd; background: #1e7ac4; font-weight: 600;
}
.rbtn.primary:hover:not(:disabled) { background: #2a8bd0; border-color: #46a6e6; }
.rbtn.danger { color: #ffd6cf; border-color: rgba(230, 80, 95, 0.45); background: rgba(184, 64, 76, 0.5); }
.rbtn.danger:hover:not(:disabled) { background: #c94d59; border-color: #d95a66; color: #fff; }
.rbtn.sm { padding: 4px 10px; font-size: 12px; }

.rp-mask { position: fixed; inset: 0; z-index: 70; background: rgba(1, 8, 18, 0.62); display: flex; align-items: center; justify-content: center; }
.rp-confirm {
  width: 380px; max-width: 90vw;
  background: linear-gradient(180deg, rgba(8, 32, 58, 0.985), rgba(3, 17, 34, 0.99));
  border: 1px solid rgba(111, 216, 255, 0.18); border-radius: 8px; padding: 22px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6);
}
.rp-confirm p { margin: 0 0 18px; font-size: 14px; line-height: 1.8; color: rgba(228, 240, 250, 0.9); }
.rp-confirm-ops { display: flex; gap: 12px; justify-content: flex-end; }

.rp-toast {
  position: fixed; bottom: 30px; left: 50%; transform: translateX(-50%); z-index: 80;
  padding: 10px 22px; border-radius: 6px; font-size: 13px; letter-spacing: 0.5px;
  background: rgba(6, 22, 42, 0.97); border: 1px solid rgba(148, 200, 235, 0.14);
  border-left: 3px solid #3fd9b8; color: #bdf5df; box-shadow: 0 12px 36px rgba(0, 0, 0, 0.5);
}
.rp-toast.error { border-left-color: #ff8a70; color: #ffd6c9; }

:deep(.rp-vert) {
  width: 12px; height: 12px; border-radius: 50%; background: #35b6ff; border: 2px solid #dff4ff;
  box-shadow: 0 0 8px rgba(53, 182, 255, 0.6); cursor: grab;
}
</style>
