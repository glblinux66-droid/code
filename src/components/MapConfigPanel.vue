<script setup>
import { ref, watch, onBeforeUnmount, nextTick, computed } from 'vue'
import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { dbList, dbAdd, dbUpdate } from '../utils/request'
import { useUserStore } from '../store/user'
import { STYLE_PRESETS, loadBaseStyle, applyStylePreset, saveStyleContent } from '../utils/mapStyles'

const userStore = useUserStore()
const isSuper = computed(() => !!userStore.state.isSuper)

const CENTER_TABLE = 'biz_map_center'
const LEVEL_TABLE = 'biz_map_level'
const DEFAULT_CENTER = [121.47, 31.23]
const DEFAULT_ZOOM = 11

const props = defineProps({
  visible: { type: Boolean, default: false },
  initialTab: { type: String, default: 'center' },
})
const emit = defineEmits(['close', 'style-saved'])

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

/* ═══════════════════════════════════════
   地图中心点（单条配置）
   ═══════════════════════════════════════ */
const centerForm = ref({ center_id: null, center_name: '', longitude: '', latitude: '' })

function validLon(v) {
  const n = Number(v)
  return v !== '' && v != null && !isNaN(n) && n >= -180 && n <= 180
}
function validLat(v) {
  const n = Number(v)
  return v !== '' && v != null && !isNaN(n) && n >= -90 && n <= 90
}

async function loadCenter() {
  try {
    const res = await dbList(CENTER_TABLE, {})
    const row = (res.rows || [])[0]
    if (row) {
      centerForm.value = {
        center_id: row.center_id,
        center_name: row.center_name || '',
        longitude: row.longitude ?? '',
        latitude: row.latitude ?? '',
      }
    } else {
      centerForm.value = { center_id: null, center_name: '', longitude: '', latitude: '' }
    }
  } catch (err) {
    console.warn('[地图中心点] 加载失败:', err.message || err)
  }
}

async function saveCenter() {
  const f = centerForm.value
  if (!f.center_name.trim()) return toast('请输入中心点名称', 'error')
  if (f.longitude === '' || f.longitude == null || f.latitude === '' || f.latitude == null)
    return toast('经纬度不能为空', 'error')
  if (!validLon(f.longitude)) return toast('经度需为 -180 ~ 180 之间的数字', 'error')
  if (!validLat(f.latitude)) return toast('纬度需为 -90 ~ 90 之间的数字', 'error')

  const payload = {
    center_name: f.center_name.trim(),
    longitude: Number(f.longitude),
    latitude: Number(f.latitude),
  }
  try {
    if (f.center_id) {
      await dbUpdate(CENTER_TABLE, { center_id: f.center_id }, payload)
    } else {
      const res = await dbAdd(CENTER_TABLE, payload)
      f.center_id = res?.center_id ?? res?.rows?.[0]?.center_id ?? null
    }
    toast('中心点设置已保存')
  } catch (err) {
    toast(err.message || '保存失败', 'error')
  }
}

/* ═══════════════════════════════════════
   地图层级（单条配置）
   ═══════════════════════════════════════ */
const levelForm = ref({ level_id: null, init_level: '', max_level: '', min_level: '' })

function validLevelRange(v) {
  const n = Number(v)
  return v !== '' && v != null && Number.isInteger(n) && n >= 1 && n <= 30
}

async function loadLevel() {
  try {
    const res = await dbList(LEVEL_TABLE, {})
    const row = (res.rows || [])[0]
    if (row) {
      levelForm.value = {
        level_id: row.level_id,
        init_level: row.init_level ?? '',
        max_level: row.max_level ?? '',
        min_level: row.min_level ?? '',
      }
    } else {
      levelForm.value = { level_id: null, init_level: '', max_level: '', min_level: '' }
    }
  } catch (err) {
    console.warn('[地图层级] 加载失败:', err.message || err)
  }
}

async function saveLevel() {
  const f = levelForm.value
  if (f.init_level === '' || f.init_level == null) return toast('请输入初始加载层级', 'error')
  if (f.max_level === '' || f.max_level == null) return toast('请输入最大层级', 'error')
  if (f.min_level === '' || f.min_level == null) return toast('请输入最小层级', 'error')
  if (!validLevelRange(f.init_level)) return toast('层级取值需为 1~30 的整数', 'error')
  if (!validLevelRange(f.max_level)) return toast('层级取值需为 1~30 的整数', 'error')
  if (!validLevelRange(f.min_level)) return toast('层级取值需为 1~30 的整数', 'error')
  const min = Number(f.min_level)
  const init = Number(f.init_level)
  const max = Number(f.max_level)
  if (!(min <= init && init <= max))
    return toast('需满足：最小层级 ≤ 初始层级 ≤ 最大层级', 'error')

  const payload = { init_level: init, max_level: max, min_level: min }
  try {
    if (f.level_id) {
      await dbUpdate(LEVEL_TABLE, { level_id: f.level_id }, payload)
    } else {
      const res = await dbAdd(LEVEL_TABLE, payload)
      f.level_id = res?.level_id ?? res?.rows?.[0]?.level_id ?? null
    }
    toast('层级配置已保存')
  } catch (err) {
    toast(err.message || '保存失败', 'error')
  }
}

/* ═══════════════════════════════════════
   拾取地图（仅中心点弹窗内使用）
   ═══════════════════════════════════════ */
const pickerMapRef = ref(null)
/* 挂载令牌：与预览地图同理，防止 visible / initialTab watcher 双重挂载叠图 */
let pickerMountToken = 0
let pickerMap = null
let pickerMarker = null
let pickerMarkerEl = null
let pickerFlying = false
const pickerReady = ref(false)

function buildPickerMarkerEl() {
  const el = document.createElement('div')
  el.className = 'picker-marker'
  el.innerHTML = `
    <svg viewBox="0 0 24 32" width="26" height="34" xmlns="http://www.w3.org/2000/svg">
      <path d="M12 0C5.4 0 0 5.4 0 12c0 9 12 20 12 20s12-11 12-20C24 5.4 18.6 0 12 0z"
            fill="#ff3b5c" stroke="#fff" stroke-width="1.4"/>
      <circle cx="12" cy="12" r="5" fill="#fff"/>
      <circle cx="12" cy="12" r="2.2" fill="#ff3b5c"/>
    </svg>`
  el.style.filter = 'drop-shadow(0 3px 6px rgba(0,0,0,0.55))'
  return el
}

function pickerFlyTo(lon, lat) {
  if (!pickerMap || !pickerReady.value) return
  pickerFlying = true
  pickerMap.flyTo({ center: [lon, lat], zoom: 13, duration: 600, essential: true })
  if (pickerMarker) pickerMarker.setLngLat([lon, lat])
  setTimeout(() => { pickerFlying = false }, 650)
}

async function loadMapStyle() {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetch('/map/style.json', { signal: controller.signal })
    clearTimeout(timeout)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const style = await res.json()
    if (style.sources) {
      Object.values(style.sources).forEach(s => {
        if (s.tiles) s.tiles = s.tiles.map(url => url.replace(/^\//, '/map/'))
      })
    }
    if (style.glyphs) style.glyphs = style.glyphs.replace(/^\//, '/map/')
    if (style.sprite) style.sprite = style.sprite.replace(/^\//, '/map/')
    return style
  } catch (err) {
    console.warn('[拾取地图] 样式加载失败:', err.message || err)
    return {
      version: 8,
      sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, attribution: '&copy; OpenStreetMap' } },
      layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
    }
  }
}

async function mountPickerMap() {
  if (!pickerMapRef.value) return
  const token = ++pickerMountToken
  if (pickerMap) unmountPickerMap()
  const style = await loadMapStyle()
  if (token !== pickerMountToken) return /* 已有更新的挂载请求，本请求作废 */
  const f = centerForm.value
  const initLon = Number(f.longitude)
  const initLat = Number(f.latitude)
  const hasInit = validLon(initLon) && validLat(initLat)
  const center = hasInit ? [initLon, initLat] : DEFAULT_CENTER

  pickerMap = new maplibregl.Map({
    container: pickerMapRef.value,
    style,
    center,
    zoom: hasInit ? 13 : DEFAULT_ZOOM,
    attributionControl: false,
  })

  pickerMarkerEl = buildPickerMarkerEl()
  pickerMarker = new maplibregl.Marker({ element: pickerMarkerEl, draggable: true })
    .setLngLat(center)
    .addTo(pickerMap)

  pickerMarker.on('dragend', () => {
    if (pickerFlying) return
    const { lng, lat } = pickerMarker.getLngLat()
    syncFormFromPicker(lng, lat)
  })

  pickerMap.on('click', (e) => {
    if (pickerFlying) return
    const { lng, lat } = e.lngLat
    if (pickerMarker) pickerMarker.setLngLat([lng, lat])
    syncFormFromPicker(lng, lat)
  })

  pickerMap.on('load', () => { pickerReady.value = true })
  pickerMap.on('error', (e) => { console.warn('[拾取地图]', e.error?.message || e) })
}

function syncFormFromPicker(lng, lat) {
  centerForm.value.longitude = Number(lng.toFixed(6))
  centerForm.value.latitude = Number(lat.toFixed(6))
}

function unmountPickerMap() {
  pickerReady.value = false
  if (pickerMarker) { try { pickerMarker.remove() } catch (_) {} }
  if (pickerMap) { try { pickerMap.remove() } catch (_) {} }
  pickerMarker = null
  pickerMarkerEl = null
  pickerMap = null
}

watch(
  () => [centerForm.value.longitude, centerForm.value.latitude],
  ([lon, lat]) => {
    if (pickerFlying || !pickerMap || !pickerReady.value) return
    const nLon = Number(lon)
    const nLat = Number(lat)
    if (validLon(nLon) && validLat(nLat)) pickerFlyTo(nLon, nLat)
  },
)

/* ═══════════════════════════════════════
   地图样式（style 标签页）
   ═══════════════════════════════════════ */
const selectedStyle = ref('original')
const previewMapRef = ref(null)
/* 挂载令牌：弹窗打开时 visible / initialTab 两个 watcher 会在同一 flush 内
   各触发一次挂载，芯片快速切换也会叠加异步挂载；令牌取最新一次，
   过期挂载请求在 await 后放弃，杜绝同容器叠两张地图（旧的泄漏实例
   会垫在新地图下面，把交互事件吃掉）。 */
let previewMountToken = 0
let previewMap = null
let baseStyle = null
/** 缓存：当前预览所用的 style_id，避免相同预设重复重建地图 */
let previewStyleId = null

async function ensureBaseStyle() {
  if (!baseStyle) baseStyle = await loadBaseStyle()
  return baseStyle
}

async function mountPreviewMap() {
  if (!previewMapRef.value) return
  const token = ++previewMountToken
  unmountPreviewMap()
  const base = await ensureBaseStyle()
  if (token !== previewMountToken) return /* 已有更新的挂载请求，本请求作废 */
  const style = applyStylePreset(base, selectedStyle.value)
  previewStyleId = selectedStyle.value

  previewMap = new maplibregl.Map({
    container: previewMapRef.value,
    style,
    center: DEFAULT_CENTER,
    zoom: DEFAULT_ZOOM,
    attributionControl: false,
    interactive: true,
  })

  previewMap.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')

  previewMap.on('error', (e) => {
    console.warn('[预览地图]', e.error?.message || e)
  })
}

function unmountPreviewMap() {
  previewStyleId = null
  if (previewMap) { try { previewMap.remove() } catch (_) {} }
  previewMap = null
}

async function refreshPreviewIfNeeded() {
  if (!props.visible || props.initialTab !== 'style') return
  if (previewStyleId === selectedStyle.value && previewMap) return
  await nextTick()
  await mountPreviewMap()
}

function resetStyleSelection() {
  selectedStyle.value = 'original'
}

async function saveStyle() {
  if (!isSuper.value) {
    toast('仅超级管理员可保存地图风格', 'error')
    return
  }
  const preset = STYLE_PRESETS.find(p => p.value === selectedStyle.value)
  if (!preset) return toast('未知风格预设', 'error')

  let styleContent
  try {
    const base = await ensureBaseStyle()
    styleContent = applyStylePreset(base, selectedStyle.value)
  } catch (err) {
    return toast('构造样式失败: ' + (err.message || err), 'error')
  }

  try {
    await saveStyleContent(preset.label, styleContent)
    toast('地图风格已保存，立即生效')
    /* 通知宿主页面：更新样式缓存并重建地图；跨窗口经 localStorage 信号广播 */
    emit('style-saved', styleContent)
  } catch (err) {
    const msg = err?.msg || err?.message || '保存失败'
    if (err?.code === -1 && err?.errcode === 1104) {
      return toast('无超管权限，无法保存地图风格', 'error')
    }
    /* 诊断：json=原始 JSON 长度，env=base64 包络长度（应比 json 长约 33%）。
       若 toast 只见 json 不见 env，或 env 与 json 相同 → 浏览器仍跑旧 JS，需要强刷/重新部署。 */
    let sizeInfo = ''
    try {
      const jsonLen = JSON.stringify(styleContent).length
      const envLen = btoa(unescape(encodeURIComponent(JSON.stringify(styleContent)))).length
      sizeInfo = ' [v2 json=' + jsonLen + ' env=' + envLen + ']'
    } catch { /* ignore */ }
    const display = msg.length > 80 ? msg.slice(0, 80) + '…' : msg
    toast('保存失败: ' + display + sizeInfo, 'error')
  }
}

/* 选项切换 → 实时刷新预览地图 */
watch(selectedStyle, () => { refreshPreviewIfNeeded() })

/* ═══════════════════════════════════════
   弹窗开关 → 加载表单 / 挂载拾取地图
   ═══════════════════════════════════════ */
watch(
  () => props.visible,
  async (v) => {
    if (v) {
      if (props.initialTab === 'center') {
        await loadCenter()
        nextTick(() => { mountPickerMap() })
      } else if (props.initialTab === 'level') {
        await loadLevel()
      } else if (props.initialTab === 'style') {
        resetStyleSelection()
        nextTick(() => { mountPreviewMap() })
      }
    } else {
      unmountPickerMap()
      unmountPreviewMap()
    }
  },
)

/* 弹窗已开时切换标签 → 挂载对应预览/拾取地图 */
watch(
  () => props.initialTab,
  async (tab) => {
    if (!props.visible) return
    unmountPickerMap()
    unmountPreviewMap()
    if (tab === 'center') {
      await loadCenter()
      nextTick(() => { mountPickerMap() })
    } else if (tab === 'style') {
      resetStyleSelection()
      nextTick(() => { mountPreviewMap() })
    }
  },
)

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
  unmountPickerMap()
  unmountPreviewMap()
})
</script>

<template>
  <transition name="mapcfg-fade">
    <div v-if="visible" class="modal-mask" @click.self="emit('close')">
      <!-- ── 中心点弹窗 ── -->
      <div v-if="initialTab === 'center'" class="mapcfg-box mapcfg-box--wide">
        <header class="mapcfg-head">
          <div class="head-bar"></div>
          <h2>地图中心点设置</h2>
          <button class="btn-close" title="关闭" @click="emit('close')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </header>
        <div class="mapcfg-body">
          <div class="form-grid">
            <label class="full">中心点名称
              <input v-model="centerForm.center_name" placeholder="如：市中心" />
            </label>
            <label>经度
              <input v-model="centerForm.longitude" type="text" inputmode="decimal" placeholder="-180 ~ 180" />
            </label>
            <label>纬度
              <input v-model="centerForm.latitude" type="text" inputmode="decimal" placeholder="-90 ~ 90" />
            </label>
          </div>
          <div class="picker-map-wrap">
            <div class="picker-map-head">
              <span class="picker-map-title">在地图上点选中心点</span>
              <span class="picker-map-hint">点击地图或拖动红色标记，坐标自动回填</span>
            </div>
            <div ref="pickerMapRef" class="picker-map"></div>
          </div>
          <p class="form-hint">保存后，用户首次加载地图时将以此点为视野中心</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="emit('close')">取消</button>
            <button class="btn-save" @click="saveCenter">保存</button>
          </div>
        </div>
      </div>

      <!-- ── 层级弹窗 ── -->
      <div v-else-if="initialTab === 'level'" class="mapcfg-box mapcfg-box--level">
        <header class="mapcfg-head">
          <div class="head-bar"></div>
          <h2>地图层级设置</h2>
          <button class="btn-close" title="关闭" @click="emit('close')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </header>
        <div class="mapcfg-body">
          <div class="form-grid level-grid">
            <label>初始加载层级
              <input v-model="levelForm.init_level" type="text" inputmode="numeric" placeholder="1~30" />
            </label>
            <label>最大缩放层级
              <input v-model="levelForm.max_level" type="text" inputmode="numeric" placeholder="1~30" />
            </label>
            <label class="full">最小缩放层级
              <input v-model="levelForm.min_level" type="text" inputmode="numeric" placeholder="1~30" />
            </label>
          </div>
          <p class="form-hint">层级取值 1~30，需满足：最小层级 ≤ 初始层级 ≤ 最大层级</p>
          <p class="form-hint">保存后，地图初始缩放与缩放范围将按此配置生效</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="emit('close')">取消</button>
            <button class="btn-save" @click="saveLevel">保存</button>
          </div>
        </div>
      </div>

      <!-- ── 样式弹窗 ── -->
      <div v-else-if="initialTab === 'style'" class="mapcfg-box mapcfg-box--style">
        <header class="mapcfg-head">
          <div class="head-bar"></div>
          <h2>地图样式设置</h2>
          <button class="btn-close" title="关闭" @click="emit('close')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </header>
        <div class="mapcfg-body">
          <div class="style-picker">
            <label class="style-label">地图风格
              <div class="style-select-wrap">
                <select v-model="selectedStyle" class="style-select">
                  <option v-for="p in STYLE_PRESETS" :key="p.value" :value="p.value">{{ p.label }}</option>
                </select>
                <svg class="select-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>
              </div>
            </label>
            <div class="style-chips">
              <button
                v-for="p in STYLE_PRESETS"
                :key="p.value"
                class="style-chip"
                :class="{ on: selectedStyle === p.value, [p.value]: true }"
                @click="selectedStyle = p.value"
              >
                <span class="chip-dot"></span>
                {{ p.label }}
              </button>
            </div>
          </div>

          <div class="preview-wrap">
            <div class="preview-head">
              <span class="preview-title">地图预览</span>
              <span class="preview-hint">拖动 / 缩放可查看不同层级效果</span>
            </div>
            <div ref="previewMapRef" class="preview-map"></div>
          </div>

          <p v-if="!isSuper" class="form-hint form-hint--warn">
            <svg class="hint-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
            仅超级管理员可修改地图风格；当前账号仅可预览，无法保存。
          </p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="emit('close')">取消</button>
            <button v-if="isSuper" class="btn-save" @click="saveStyle">保存</button>
          </div>
        </div>
      </div>

      <!-- Toast -->
      <transition name="toast-pop">
        <div v-if="toastVisible" class="cfg-toast" :class="toastType" role="status" aria-live="polite">
          <svg v-if="toastType === 'success'" class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
          <svg v-else class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>
          <span>{{ toastMsg }}</span>
        </div>
      </transition>
    </div>
  </transition>
</template>

<style scoped>
.modal-mask {
  position: absolute; inset: 0; z-index: 60;
  background: rgba(1, 10, 22, 0.62);
  backdrop-filter: blur(4px);
  display: flex; align-items: center; justify-content: center;
}

.mapcfg-box {
  position: relative;
  width: 520px; max-width: 94%;
  /* 深青蓝渐变 + 青色高光：弹窗底即平台页面同款渐变基调 */
  background:
    radial-gradient(900px 480px at 22% 12%, rgba(64, 200, 255, 0.1), transparent 58%),
    radial-gradient(720px 420px at 88% 94%, rgba(24, 130, 220, 0.14), transparent 60%),
    linear-gradient(178deg, #021425 0%, #05293f 52%, #073a58 82%, #021a2e 100%);
  border: 1px solid rgba(0, 240, 255, 0.3);
  box-shadow: 0 16px 60px rgba(0, 0, 0, 0.65), 0 0 36px rgba(0, 240, 255, 0.1);
  border-radius: 4px;
  display: flex; flex-direction: column;
}
/* 四角括号：左上 / 右下青色高光角标 */
.mapcfg-box::before {
  content: ''; position: absolute; left: 0; top: 0;
  width: 16px; height: 16px;
  border-left: 2px solid #00f0ff; border-top: 2px solid #00f0ff;
  border-top-left-radius: 4px;
}
.mapcfg-box::after {
  content: ''; position: absolute; right: 0; bottom: 0;
  width: 16px; height: 16px;
  border-right: 2px solid #00f0ff; border-bottom: 2px solid #00f0ff;
  border-bottom-right-radius: 4px;
}
.mapcfg-box--wide { width: 620px; max-width: 94%; }
.mapcfg-box--level { width: 640px; max-width: 94%; }
.mapcfg-box--style { width: 720px; max-width: 96%; }

.mapcfg-fade-enter-active, .mapcfg-fade-leave-active {
  transition: opacity 0.25s ease;
}
.mapcfg-fade-enter-from, .mapcfg-fade-leave-to { opacity: 0; }

/* === Head === */
.mapcfg-head {
  position: relative;
  padding: 14px 42px 12px 18px; flex-shrink: 0;
  background: linear-gradient(100deg, rgba(0, 130, 255, 0.22), rgba(0, 240, 255, 0.07) 55%, transparent);
  border-bottom: 1px solid rgba(0, 240, 255, 0.22);
  clip-path: polygon(0 0, 100% 0, 100% 70%, calc(100% - 26px) 100%, 0 100%);
}
.mapcfg-head h2 {
  margin: 0; font-size: 17px; font-weight: 700;
  color: #e0f7ff; letter-spacing: 4px;
  text-shadow: 0 0 14px rgba(0, 240, 255, 0.45);
  font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif;
}
.head-bar {
  position: absolute; left: 0; top: 0; bottom: 0; width: 4px;
  background: linear-gradient(180deg, #00f0ff, #0066ff);
  box-shadow: 0 0 10px rgba(0, 240, 255, 0.7);
}
.btn-close {
  position: absolute; right: 10px; top: 10px;
  background: transparent; border: 1px solid rgba(0, 240, 255, 0.2);
  color: rgba(0, 240, 255, 0.6); cursor: pointer;
  width: 24px; height: 24px; border-radius: 2px;
  display: flex; align-items: center; justify-content: center;
  transition: all 0.2s;
}
.btn-close:hover { border-color: #00f0ff; color: #00f0ff; }
.btn-close svg { width: 12px; height: 12px; }

/* === Body === */
.mapcfg-body {
  padding: 16px 20px;
  display: flex; flex-direction: column; gap: 12px;
  font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif;
}
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.form-grid--3col { grid-template-columns: 1fr 1fr 1fr; }
.form-grid .full { grid-column: 1 / -1; }
.level-grid { grid-template-columns: 1fr 1fr; gap: 14px 18px; }
.level-grid label { white-space: normal; word-break: keep-all; overflow-wrap: anywhere; }
.level-grid .full input { width: 100%; box-sizing: border-box; }
.form-grid label {
  display: flex; flex-direction: column; gap: 6px;
  font-size: 12px; color: rgba(255, 255, 255, 0.65); letter-spacing: 1px;
}
.form-grid input {
  background: rgba(6, 34, 58, 0.55);
  border: 1px solid rgba(0, 240, 255, 0.25);
  color: #d8f4ff; font-size: 13px; font-family: inherit;
  padding: 8px 10px; outline: none; border-radius: 2px;
  transition: border-color 0.2s, box-shadow 0.2s;
}
.form-grid input:focus { border-color: #00f0ff; box-shadow: 0 0 0 2px rgba(0, 240, 255, 0.12); }
.form-grid input::placeholder { color: rgba(255, 255, 255, 0.25); }

.form-hint {
  margin: 0; font-size: 11px;
  color: rgba(0, 240, 255, 0.55); letter-spacing: 0.5px;
  line-height: 1.6;
}
.form-hint--warn {
  display: flex; align-items: center; gap: 6px;
  color: #ffb87a;
  background: rgba(255, 152, 0, 0.08);
  border-left: 2px solid #ff9800;
  padding: 6px 10px;
  border-radius: 2px;
  letter-spacing: 0.4px;
}
.form-hint--warn .hint-ico {
  width: 14px; height: 14px; flex-shrink: 0;
  color: #ff9800;
}

.modal-foot { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
.btn-cancel {
  background: rgba(0, 240, 255, 0.06);
  border: 1px solid rgba(0, 240, 255, 0.32);
  color: #bfe9ff; cursor: pointer;
  font-size: 12px; font-family: inherit; letter-spacing: 1px;
  padding: 7px 18px; border-radius: 999px;
  transition: all 0.2s;
}
.btn-cancel:hover {
  border-color: rgba(0, 240, 255, 0.6); color: #e0f7ff;
  background: rgba(0, 240, 255, 0.12);
}
.btn-save {
  background: linear-gradient(135deg, #00c3ff, #0066ff);
  border: none; color: #fff; cursor: pointer;
  font-size: 12px; font-family: inherit; letter-spacing: 2px;
  padding: 7px 20px; border-radius: 999px;
  font-weight: 600;
  box-shadow: 0 0 14px rgba(0, 195, 255, 0.35), inset 0 0 8px rgba(255, 255, 255, 0.18);
  transition: all 0.2s;
}
.btn-save:hover {
  box-shadow: 0 0 20px rgba(0, 195, 255, 0.55), inset 0 0 8px rgba(255, 255, 255, 0.24);
  transform: translateY(-1px);
}

/* === Picker Map === */
.picker-map-wrap {
  border: 1px solid rgba(0, 240, 255, 0.25);
  border-radius: 3px;
  overflow: hidden;
  background: rgba(2, 20, 37, 0.5);
}
.picker-map-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 7px 10px;
  background: rgba(7, 58, 88, 0.35);
  border-bottom: 1px solid rgba(0, 240, 255, 0.15);
}
.picker-map-title {
  font-size: 12px; color: #bfe9ff; letter-spacing: 1px; font-weight: 500;
}
.picker-map-hint {
  font-size: 11px; color: rgba(0, 240, 255, 0.55); letter-spacing: 0.5px;
}
.picker-map {
  width: 100%;
  height: 300px;
  background: #061828;
  cursor: crosshair;
}
.picker-map :deep(.maplibregl-canvas) { outline: none; }
.picker-map :deep(.maplibregl-ctrl-group) {
  background: rgba(3, 22, 40, 0.85);
  border: 1px solid rgba(0, 240, 255, 0.25);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
}
.picker-map :deep(.maplibregl-ctrl-group button) {
  background-color: transparent;
  border-bottom-color: rgba(0, 240, 255, 0.12);
}
.picker-map :deep(.maplibregl-ctrl-group button span) {
  filter: invert(1) brightness(0.85) sepia(1) hue-rotate(150deg);
}
.picker-map :deep(.maplibregl-ctrl-group button:hover) {
  background-color: rgba(0, 240, 255, 0.1);
}
.picker-map :deep(.maplibregl-ctrl-scale) {
  background: rgba(3, 22, 40, 0.7);
  color: #bfe9ff;
  border-color: rgba(0, 240, 255, 0.4);
  font-size: 10px;
}
.picker-marker { cursor: grab; }
.picker-marker:active { cursor: grabbing; }

/* === Toast === */
.cfg-toast {
  position: fixed; top: 26px; left: 50%; transform: translateX(-50%);
  z-index: 400; display: flex; align-items: center; gap: 10px;
  max-width: min(560px, calc(100vw - 40px));
  padding: 11px 20px; border-radius: 3px;
  font-size: 13px; letter-spacing: 0.5px;
  background: rgba(3, 22, 40, 0.96);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(6px);
  font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif;
}
.cfg-toast .toast-ico { width: 17px; height: 17px; flex-shrink: 0; }
.cfg-toast.success {
  color: #b8ffe9; border: 1px solid rgba(47, 214, 195, 0.4);
  border-left: 3px solid #2fd6c3;
}
.cfg-toast.success .toast-ico { color: #2fd6c3; }
.cfg-toast.error {
  color: #ffd9c2; border: 1px solid rgba(255, 122, 89, 0.4);
  border-left: 3px solid #ff7a59;
}
.cfg-toast.error .toast-ico { color: #ff7a59; }
.toast-pop-enter-active, .toast-pop-leave-active { transition: opacity 0.24s ease, transform 0.24s ease; }
.toast-pop-enter-from, .toast-pop-leave-to { opacity: 0; transform: translateX(-50%) translateY(-12px); }

@media (max-width: 700px) {
  .mapcfg-box, .mapcfg-box--wide, .mapcfg-box--level, .mapcfg-box--style { width: 100%; max-width: 100%; }
  .form-grid, .form-grid--3col { grid-template-columns: 1fr; }
  .style-picker { grid-template-columns: 1fr; }
  .style-chips { flex-wrap: wrap; }
}

/* === Style Picker === */
.style-picker {
  display: grid;
  grid-template-columns: 1fr 1.3fr;
  gap: 18px;
  align-items: center;
}
.style-label {
  display: flex; flex-direction: column; gap: 8px;
  font-size: 12px; color: rgba(255, 255, 255, 0.65); letter-spacing: 1px;
}
.style-select-wrap {
  position: relative;
}
.style-select {
  width: 100%;
  appearance: none;
  -webkit-appearance: none;
  background: rgba(0, 40, 80, 0.45);
  border: 1px solid rgba(0, 240, 255, 0.3);
  color: #d8f4ff;
  font-size: 13px; font-family: inherit; letter-spacing: 1px;
  padding: 9px 36px 9px 12px;
  border-radius: 2px;
  outline: none;
  cursor: pointer;
  transition: border-color 0.2s;
}
.style-select:focus { border-color: #00f0ff; box-shadow: 0 0 0 2px rgba(0, 240, 255, 0.15); }
.style-select:hover { border-color: rgba(0, 240, 255, 0.55); }
.style-select option {
  background: #0a1a30;
  color: #d8f4ff;
}
.select-arrow {
  position: absolute; right: 10px; top: 50%; transform: translateY(-50%);
  width: 14px; height: 14px;
  color: rgba(0, 240, 255, 0.7);
  pointer-events: none;
}

.style-chips {
  display: flex; gap: 8px;
}
.style-chip {
  flex: 1;
  display: flex; align-items: center; justify-content: center; gap: 6px;
  background: rgba(0, 30, 60, 0.45);
  border: 1px solid rgba(0, 240, 255, 0.18);
  color: rgba(255, 255, 255, 0.7);
  font-size: 11.5px; font-family: inherit; letter-spacing: 0.8px;
  padding: 8px 10px;
  border-radius: 2px;
  cursor: pointer;
  transition: all 0.2s;
}
.style-chip:hover {
  border-color: rgba(0, 240, 255, 0.5);
  color: #e0f7ff;
  background: rgba(0, 40, 80, 0.6);
}
.style-chip.on {
  border-color: #00f0ff;
  color: #e0f7ff;
  background: linear-gradient(135deg, rgba(0, 120, 255, 0.3), rgba(0, 240, 255, 0.12));
  box-shadow: 0 0 12px rgba(0, 240, 255, 0.25);
}
.chip-dot {
  width: 10px; height: 10px; border-radius: 50%;
  background: #4a5878;
  border: 1px solid rgba(255, 255, 255, 0.25);
}
.style-chip.original .chip-dot { background: #7a8aa0; }
.style-chip.dark .chip-dot {
  /* 新深色风格：深青蓝渐变底 + 青色高光 */
  background: linear-gradient(135deg, #05293f, #1178a8 55%, #6fd8ff);
  box-shadow: 0 0 6px rgba(0, 240, 255, 0.55);
}

/* === Preview Map === */
.preview-wrap {
  border: 1px solid rgba(0, 240, 255, 0.25);
  border-radius: 3px;
  overflow: hidden;
  background: rgba(2, 20, 37, 0.5);
}
.preview-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 7px 10px;
  background: rgba(7, 58, 88, 0.35);
  border-bottom: 1px solid rgba(0, 240, 255, 0.15);
}
.preview-title {
  font-size: 12px; color: #bfe9ff; letter-spacing: 1px; font-weight: 500;
}
.preview-hint {
  font-size: 11px; color: rgba(0, 240, 255, 0.55); letter-spacing: 0.5px;
}
.preview-map {
  width: 100%;
  height: 360px;
  /* 深青蓝渐变 + 青色高光：透出深色风格的透明底（原始样式为不透明底，自动覆盖） */
  background:
    radial-gradient(700px 380px at 28% 20%, rgba(64, 200, 255, 0.13), transparent 60%),
    radial-gradient(560px 360px at 84% 90%, rgba(24, 130, 220, 0.16), transparent 62%),
    linear-gradient(178deg, #021425 0%, #05293f 46%, #073a58 76%, #021a2e 100%);
}
.preview-map :deep(.maplibregl-canvas) { outline: none; }
.preview-map :deep(.maplibregl-ctrl-group) {
  background: rgba(3, 22, 40, 0.85);
  border: 1px solid rgba(0, 240, 255, 0.25);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
}
.preview-map :deep(.maplibregl-ctrl-group button) {
  background-color: transparent;
  border-bottom-color: rgba(0, 240, 255, 0.12);
}
.preview-map :deep(.maplibregl-ctrl-group button span) {
  filter: invert(1) brightness(0.85) sepia(1) hue-rotate(150deg);
}
.preview-map :deep(.maplibregl-ctrl-group button:hover) {
  background-color: rgba(0, 240, 255, 0.1);
}
.preview-map :deep(.maplibregl-ctrl-scale) {
  background: rgba(3, 22, 40, 0.7);
  color: #bfe9ff;
  border-color: rgba(0, 240, 255, 0.4);
  font-size: 10px;
}
</style>
