<script setup>
import { ref, reactive, computed, onMounted, onUnmounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUserStore } from '../store/user'
import { dbList, fetchIntersectionStats } from '../utils/request'
import { filterIntersections } from '../utils/dataPerm'
import RoadInfoPanel from '../components/RoadInfoPanel.vue'
import AreaManagePanel from '../components/AreaManagePanel.vue'
import CommMachinePanel from '../components/CommMachinePanel.vue'
import RoleManagePanel from '../components/RoleManagePanel.vue'
import UserManagePanel from '../components/UserManagePanel.vue'
import MenuManagePanel from '../components/MenuManagePanel.vue'
import MapConfigPanel from '../components/MapConfigPanel.vue'
import IntersectionConfigPanel from '../components/IntersectionConfigPanel.vue'
import RoadManagePanel from '../components/RoadManagePanel.vue'
import SegmentManagePanel from '../components/SegmentManagePanel.vue'
import { readSavedStyleContent, subscribeMapStyleSignal, broadcastMapStyleSignal } from '../utils/mapStyles'
import { subscribeInterStatus, getOnlineStore, startInterStatusWs } from '../utils/interStatus'
import { createPlaceSearch } from '../utils/mapPlaceSearch'
import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'

const route = useRoute()
const router = useRouter()
const userStore = useUserStore()

const mapContainer = ref(null)
const menuTree = ref([])
const subsystemName = ref('')
const loading = ref(true)
const expandedMenus = ref(new Set())
const activeMenu = ref(null)
const panelVisible = ref(false)
const areaPanelVisible = ref(false)
const commPanelVisible = ref(false)
const rolePanelVisible = ref(false)
const userPanelVisible = ref(false)
const menuPanelVisible = ref(false)
const mapConfigVisible = ref(false)
const mapConfigTab = ref('center')
const roadManageVisible = ref(false)
const segManageVisible = ref(false)
const configVisible = ref(false)
const configTarget = ref(null)
const intersectionPoints = ref([])
const stats = ref({
  intersection_total: 0,
  channel_unconfigured: 0,
  coordinate_unconfigured: 0,
  loading: false,
})
let styleReady = false
let map = null
const mapInst = ref(null)
function bindMap(next) {
  map = next
  mapInst.value = next
}

/* 顶栏徽标图例：按子系统名称匹配（与驾驶舱图标语义一致） */
const badgeIcons = {
  database: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" opacity="0.5"/>',
  signal: '<rect x="8.5" y="3" width="7" height="15" rx="2.5"/><circle cx="12" cy="7" r="1.6" fill="#ff5b5b" stroke="none"/><circle cx="12" cy="10.5" r="1.6" fill="#ffd24d" stroke="none"/><circle cx="12" cy="14" r="1.6" fill="#3df58f" stroke="none"/>',
  diagnosis: '<polyline points="3 17 8 11 11 14 16 7 21 4"/><path d="M3 21h18" opacity="0.3"/>',
  analysis: '<rect x="4" y="14" width="4" height="6" rx="0.8"/><rect x="10" y="10" width="4" height="10" rx="0.8"/><rect x="16" y="5" width="4" height="15" rx="0.8"/>',
  ai: '<circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
  video: '<rect x="2.5" y="7" width="13" height="10" rx="2"/><polygon points="15.5 10 21.5 6.5 21.5 17.5 15.5 14"/>',
  settings: '<circle cx="12" cy="12" r="4"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M18 6l-2 2M8 16l-2 2" opacity="0.6"/>',
  default: '<rect x="4.5" y="4.5" width="15" height="15" rx="3"/><circle cx="12" cy="12" r="3" opacity="0.6"/>',
}
const badgeIcon = computed(() => {
  const n = subsystemName.value || ''
  if (n.includes('基础数据')) return badgeIcons.database
  if (n.includes('信号控制')) return badgeIcons.signal
  if (n.includes('诊断')) return badgeIcons.diagnosis
  if (n.includes('态势')) return badgeIcons.analysis
  if (n.includes('大模型') || n.includes('AI')) return badgeIcons.ai
  if (n.includes('视频')) return badgeIcons.video
  if (n.includes('系统管理')) return badgeIcons.settings
  return badgeIcons.default
})

/* 区域增删改后：重新请求后台区域查询接口，刷新数据权限快照。
   超管取全量；普通用户仅保留已授权区域，避免越权 */
async function refreshAreas() {
  try {
    const res = await dbList('sys_area', { status: '1' })
    const fresh = (res.rows || []).sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0))
    if (userStore.state.isSuper) {
      userStore.setAreas(fresh)
    } else {
      const allowed = new Set(userStore.state.areas.map(a => String(a.area_id)))
      userStore.setAreas(fresh.filter(a => allowed.has(String(a.area_id))))
    }
  } catch (err) {
    console.warn('[区域管理] 刷新区域快照失败:', err.message || err)
  }
}

async function refreshStats() {
  stats.value.loading = true
  try {
    const res = await fetchIntersectionStats()
    console.group('[统计概览] 接口返回')
    console.log('原始响应:', res)
    console.log('intersection_total:', res.intersection_total, '→', Number(res.intersection_total) || 0)
    console.log('channel_unconfigured:', res.channel_unconfigured, '→', Number(res.channel_unconfigured) || 0)
    console.log('coordinate_unconfigured:', res.coordinate_unconfigured, '→', Number(res.coordinate_unconfigured) || 0)
    console.groupEnd()
    stats.value.intersection_total = Number(res.intersection_total) || 0
    stats.value.channel_unconfigured = Number(res.channel_unconfigured) || 0
    stats.value.coordinate_unconfigured = Number(res.coordinate_unconfigured) || 0
    console.log('[统计概览] 渲染值:', {
      '路口总数': stats.value.intersection_total,
      '未配置渠化': stats.value.channel_unconfigured,
      '未配置经纬度': stats.value.coordinate_unconfigured,
    })
  } catch (err) {
    console.warn('[统计概览] 接口失败:', err.message || err)
  } finally {
    stats.value.loading = false
  }
}

async function loadSubsystemData() {
  const subsystemId = route.params.id
  loading.value = true

  try {
    const subsysResult = await dbList('sys_subsystem', { subsystem_id: subsystemId })
    if (subsysResult.rows && subsysResult.rows.length > 0) {
      subsystemName.value = subsysResult.rows[0].subsystem_name
      document.title = subsystemName.value
    }
  } catch (err) {
    console.error('加载子系统名称失败:', err)
  }

  if (!subsystemName.value) {
    const cached = userStore.state.subsystems.find(s => String(s.subsystem_id) === String(subsystemId))
    subsystemName.value = cached?.subsystem_name || '基础数据管理系统'
    document.title = subsystemName.value
  }

  try {
    await loadMenus(subsystemId)
  } catch (err) {
    console.error('加载菜单失败:', err)
  }

  loading.value = false
  await nextTick()
  await initMap()
  loadIntersectionPoints()
}

async function loadMenus(subsystemId) {
  // 菜单权限来自登录时后台 /api/sys_user/perms 返回的授权集合；未授权菜单不加载、不显示
  const permitted = userStore.state.menus.filter(
    m => String(m.subsystem_id) === String(subsystemId)
  )
  const allMenus = permitted.sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  )
  menuTree.value = buildMenuTree(allMenus)
}

function buildMenuTree(menus) {
  const map = {}
  const roots = []
  menus.forEach(m => { map[m.menu_id] = { ...m, children: [] } })
  menus.forEach(m => {
    const node = map[m.menu_id]
    const pid = m.parent_id
    if (pid && pid !== '0' && map[pid]) {
      map[pid].children.push(node)
    } else {
      roots.push(node)
    }
  })
  return roots
}

/* 菜单图标：按菜单名称匹配对应的业务图例（编码仅作兜底） */
const MENU_ICONS = {
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10a1 1 0 001 1h3v-6h6v6h3a1 1 0 001-1V10"/>',
  intersection: '<path d="M12 3v6M12 15v6M3 12h6M15 12h6"/><rect x="9" y="9" width="6" height="6" rx="1.5"/>',
  region: '<path d="M12 21s-7-6-7-11a7 7 0 1114 0c0 5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  comm: '<rect x="5" y="4" width="14" height="7" rx="1.5"/><rect x="5" y="13" width="14" height="7" rx="1.5"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="8.5" cy="16.5" r="1"/><path d="M12 7.5h4M12 16.5h4" opacity="0.6"/>',
  role: '<path d="M12 3l7 3v5c0 4.2-2.9 7.9-7 9-4.1-1.1-7-4.8-7-9V6l7-3z"/><path d="M9.5 12l1.8 1.8 3.2-3.6"/>',
  user: '<path d="M16 20v-1.5a3.5 3.5 0 00-3.5-3.5h-5A3.5 3.5 0 004 18.5V20"/><circle cx="10" cy="8" r="3.2"/><path d="M19 8v6M22 11h-6"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h10"/><circle cx="19" cy="18" r="1.6"/>',
  mapCenter: '<circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  mapLevel: '<path d="M12 3l8 4.5-8 4.5-8-4.5L12 3z"/><path d="M4 12l8 4.5 8-4.5"/><path d="M4 16.5L12 21l8-4.5"/>',
  mapStyle: '<path d="M12 3a9 9 0 000 18c1.8 0 2.4-1.2 1.7-2.4-.8-1.3.2-2.6 1.8-2.6H17a4 4 0 004-4c0-5-4-9-9-9z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="15" cy="7.5" r="1"/>',
  network: '<path d="M5 5h14M5 19h14M5 5v14M19 5v14" opacity="0.55"/><circle cx="5" cy="5" r="1.8"/><circle cx="19" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="5" cy="19" r="1.8"/><circle cx="19" cy="19" r="1.8"/>',
  road: '<path d="M6 3L4 21M18 3l2 18"/><path d="M12 5v2.5M12 10.7v2.6M12 16.4V19" opacity="0.7"/>',
  segment: '<path d="M4 12h4l2-5 4 10 2-5h4"/>',
  roadLine: '<path d="M4 20L20 4"/><circle cx="9" cy="15" r="1.5"/><circle cx="15" cy="9" r="1.5"/>',
  system: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>',
  default: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
}
function menuIcon(menu) {
  const code = String(menu?.menu_code || '')
  const name = String(menu?.menu_name || '')
  const has = (s) => name.includes(s)
  if (code === 'WEB_HOME' || has('首页') || has('主页')) return MENU_ICONS.home
  if (has('路口')) return MENU_ICONS.intersection
  if (has('区域')) return MENU_ICONS.region
  if (has('通信') || has('通讯')) return MENU_ICONS.comm
  if (has('角色')) return MENU_ICONS.role
  if (has('用户') || has('账号')) return MENU_ICONS.user
  if (has('菜单')) return MENU_ICONS.menu
  if (has('中心点') || has('中心')) return MENU_ICONS.mapCenter
  if (has('层级') || has('级别')) return MENU_ICONS.mapLevel
  if (has('样式') || has('风格')) return MENU_ICONS.mapStyle
  if (has('路网')) return MENU_ICONS.network
  if (has('路段')) return MENU_ICONS.segment
  if (has('线型') || has('线路')) return MENU_ICONS.roadLine
  if (has('道路')) return MENU_ICONS.road
  if (has('系统')) return MENU_ICONS.system
  return MENU_ICONS.default
}

function toggleMenu(menuId) {
  if (expandedMenus.value.has(menuId)) {
    expandedMenus.value.delete(menuId)
  } else {
    expandedMenus.value.add(menuId)
  }
}

function selectMenu(menu) {
  activeMenu.value = menu.menu_id
  if (menu.children && menu.children.length > 0) {
    toggleMenu(menu.menu_id)
    return
  }
  panelVisible.value = false
  areaPanelVisible.value = false
  commPanelVisible.value = false
  rolePanelVisible.value = false
  userPanelVisible.value = false
  menuPanelVisible.value = false
  mapConfigVisible.value = false
  roadManageVisible.value = false
  segManageVisible.value = false

  const code = menu.menu_code
  const name = menu.menu_name
  const nameEq = (n) => code === n || name === n || name.startsWith(n)
  if (nameEq('WEB_ROADMANAGER') || nameEq('路口信息')) {
    panelVisible.value = true
  } else if (nameEq('WEB_REGIONCONF') || nameEq('区域管理')) {
    areaPanelVisible.value = true
  } else if (nameEq('WEB_COMMSET') || nameEq('通信机配置')) {
    commPanelVisible.value = true
  } else if (nameEq('WEB_ROLEMANAGER') || nameEq('角色管理')) {
    rolePanelVisible.value = true
  } else if (nameEq('WEB_USERMANAGER') || nameEq('用户管理')) {
    userPanelVisible.value = true
  } else if (nameEq('WEB_MENUMANAGER') || nameEq('菜单管理')) {
    menuPanelVisible.value = true
  } else if (nameEq('WEB_MAPCENTER') || nameEq('地图中心点')) {
    mapConfigTab.value = 'center'
    mapConfigVisible.value = true
  } else if (nameEq('WEB_MAPLEVEL') || nameEq('地图层级')) {
    mapConfigTab.value = 'level'
    mapConfigVisible.value = true
  } else if (nameEq('WEB_MAPSTYLE') || nameEq('地图样式')) {
    mapConfigTab.value = 'style'
    mapConfigVisible.value = true
  } else if (nameEq('道路管理')) {
    roadManageVisible.value = true
  } else if (nameEq('路段管理')) {
    segManageVisible.value = true
  }
}

function makeIntersectionIcon(core, glow) {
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

/* ===== 路口在线态（协议 9.4.3，与智能信号控制系统同源） =====
 * 直接绑定模块级 reactive 权威在线表（getOnlineStore）：推送到达（无论前端停留在
 * 哪个页面）即合并该表，列表状态点/地图点位自动更新；地图 geojson 为命令式图层，
 * 经订阅回调重画。推送未覆盖前一律离线（center 启动缓存全 0）。 */
const onlineMap = getOnlineStore()
let unsubInterStatus = null

async function loadIntersectionPoints() {
  try {
    const [basicRes, interRes] = await Promise.all([
      dbList('biz_intersection_basic', {}),
      dbList('biz_intersection', {}),
    ])
    const meta = {}
    ;filterIntersections(interRes.rows || [], userStore.state.areas).forEach(r => {
      meta[r.intersection_id] = { name: r.intersection_name || '', status: r.status, intersection_no: r.intersection_no || '' }
    })
    intersectionPoints.value = (basicRes.rows || [])
      .filter(r => r.longitude && r.latitude && meta[r.intersection_id])
      .map(r => {
        const m = meta[r.intersection_id]
        return {
          intersection_id: r.intersection_id,
          intersection_no: m.intersection_no,
          name: m.name || ('路口 ' + r.intersection_id),
          status: String(m.status ?? '1') === '1' ? '1' : '0',
          lng: parseFloat(r.longitude),
          lat: parseFloat(r.latitude),
        }
      })
      .filter(p => isFinite(p.lng) && isFinite(p.lat))
  } catch (err) {
    console.warn('加载路口坐标失败:', err.message || err)
    intersectionPoints.value = []
  }
  applyIntersectionLayer()
}

function applyIntersectionLayer() {
  if (!map || !styleReady) return
  const data = {
    type: 'FeatureCollection',
    features: intersectionPoints.value.map(p => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: {
        name: p.name,
        intersection_id: p.intersection_id,
        online: Number(onlineMap.get(String(p.intersection_no ?? '')) ?? 0),
      },
    })),
  }
  const src = map.getSource('intersections')
  if (src) {
    src.setData(data)
    return
  }
  map.addSource('intersections', { type: 'geojson', data })
  map.addLayer({
    id: 'intersection-points',
    type: 'symbol',
    source: 'intersections',
    layout: {
      'icon-image': ['case', ['==', ['get', 'online'], 1], 'icon-intersection-online', 'icon-intersection-offline'],
      'icon-size': 1,
      'icon-allow-overlap': true,
      'icon-anchor': 'bottom',
    },
  })

  const popup = new maplibregl.Popup({
    closeButton: false,
    closeOnClick: false,
    className: 'tech-popup',
  })
  map.on('mouseenter', 'intersection-points', (e) => {
    map.getCanvas().style.cursor = 'pointer'
    if (e.features.length > 0) {
      const coords = e.features[0].geometry.coordinates.slice()
      const name = e.features[0].properties.name
      popup.setLngLat(coords).setHTML(`<span>${name}</span>`).addTo(map)
    }
  })
  map.on('mouseleave', 'intersection-points', () => {
    map.getCanvas().style.cursor = ''
    popup.remove()
  })

  /* 双击路口图标 → 打开路口配置面板 */
  map.on('dblclick', 'intersection-points', async (e) => {
    if (!e.features || e.features.length === 0) return
    const iid = e.features[0].properties.intersection_id
    if (iid == null) return
    popup.remove()
    try {
      const res = await dbList('biz_intersection', { intersection_id: iid })
      const row = (res.rows || [])[0]
      if (!row) {
        console.warn('[路口配置] 未找到路口:', iid)
        return
      }
      configTarget.value = {
        intersection_id: row.intersection_id,
        intersection_name: row.intersection_name || '',
        ip: row.ip || '',
        area_id: row.area_id ?? null,
        area_name: row.area_name || '',
        sub_area_name: row.sub_area_name || '',
        signal_port: row.signal_port ?? '',
        intersection_seq: row.intersection_seq ?? '',
        comm_machine: row.comm_machine || '',
        device_no: row.device_no || '',
        status: row.status || '1',
        remark: row.remark || '',
      }
      configVisible.value = true
    } catch (err) {
      console.warn('[路口配置] 加载路口数据失败:', err.message || err)
    }
  })
}

async function loadMapConfig() {
  const cfg = {
    center: [121.47, 31.23],
    zoom: 11,
    minZoom: undefined,
    maxZoom: undefined,
  }
  try {
    const [cRes, lRes] = await Promise.all([
      dbList('biz_map_center', {}).catch(() => ({ rows: [] })),
      dbList('biz_map_level', {}).catch(() => ({ rows: [] })),
    ])
    const center = (cRes.rows || [])[0]
    if (center) {
      const lon = Number(center.longitude)
      const lat = Number(center.latitude)
      if (!isNaN(lon) && !isNaN(lat) && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90) {
        cfg.center = [lon, lat]
      }
    }
    const level = (lRes.rows || [])[0]
    if (level) {
      const init = Number(level.init_level)
      const min = Number(level.min_level)
      const max = Number(level.max_level)
      if (!isNaN(init) && init >= 1 && init <= 30) cfg.zoom = init
      if (!isNaN(min) && min >= 1 && min <= 30) cfg.minZoom = min
      if (!isNaN(max) && max >= 1 && max <= 30) cfg.maxZoom = max
    }
  } catch (err) {
    console.warn('[地图配置] 读取失败，使用默认值:', err.message || err)
  }
  return cfg
}

async function initMap() {
  if (!mapContainer.value) return

  const mapCfg = await loadMapConfig()

  const fallbackStyle = {
    version: 8,
    sources: {
      osm: {
        type: 'vector',
        tiles: ['/map/tiles/{z}/{x}/{y}.pbf'],
        maxzoom: 14,
      },
    },
    glyphs: '/map/glyphs/{fontstack}/{range}.pbf',
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#0a1628' } },
    ],
  }

  let style
  const cachedStyle = userStore.state.mapStyle
  if (cachedStyle && typeof cachedStyle === 'object' && Array.isArray(cachedStyle.layers)) {
    /* 登录时已缓存的地图样式（保存后立即生效链路） */
    style = cachedStyle
  } else {
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 5000)
      const res = await fetch('/map/style.json', { signal: controller.signal })
      clearTimeout(timeout)

      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      style = await res.json()

      if (style.sources) {
        Object.values(style.sources).forEach(source => {
          if (source.tiles) {
            source.tiles = source.tiles.map(url => url.replace(/^\//, '/map/'))
          }
        })
      }
      if (style.glyphs) {
        style.glyphs = style.glyphs.replace(/^\//, '/map/')
      }
      if (style.sprite) {
        style.sprite = style.sprite.replace(/^\//, '/map/')
      }
    } catch (err) {
      console.warn('加载 style.json 失败，使用默认样式:', err.message || err)
      style = fallbackStyle
    }

    /* 无登录缓存（如会话恢复未走登录）→ 从后台读取已保存样式降级 */
    try {
      const savedStyle = await readSavedStyleContent()
      if (savedStyle && typeof savedStyle === 'object') {
        style = savedStyle
        userStore.setMapStyle(savedStyle)
      }
    } catch (err) {
      console.warn('[地图风格] 读取失败，使用原始样式:', err.message || err)
    }
  }

  bindMap(new maplibregl.Map({
    container: mapContainer.value,
    style: style,
    center: mapCfg.center,
    zoom: mapCfg.zoom,
    ...(mapCfg.minZoom != null ? { minZoom: mapCfg.minZoom } : {}),
    ...(mapCfg.maxZoom != null ? { maxZoom: mapCfg.maxZoom } : {}),
    attributionControl: false,
  }))
  map.doubleClickZoom.disable()

  map.on('error', (e) => {
    console.warn('[MapLibre]', e.error?.message || e)
  })

  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 120 }), 'bottom-left')
  map.on('click', () => { find.open = false })

  map.on('load', () => {
    styleReady = true
    if (!map.hasImage('icon-intersection-online')) {
      map.addImage('icon-intersection-online', makeIntersectionIcon('#00e676', 'rgba(0, 230, 118, 0.45)'), { pixelRatio: 2 })
    }
    if (!map.hasImage('icon-intersection-offline')) {
      map.addImage('icon-intersection-offline', makeIntersectionIcon('#78828f', 'rgba(120, 130, 143, 0.35)'), { pixelRatio: 2 })
    }
    const areas = userStore.state.areas
    if (areas && areas.length > 0) {
      const features = areas
        .filter(a => a.longitude && a.latitude)
        .map(a => ({
          type: 'Feature',
          geometry: {
            type: 'Point',
            coordinates: [parseFloat(a.longitude), parseFloat(a.latitude)],
          },
          properties: {
            name: a.area_name,
            status: String(a.status ?? '1') === '1' ? '1' : '0',
          },
        }))

      if (features.length > 0) {
        map.addSource('areas', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features },
        })
        map.addLayer({
          id: 'area-points',
          type: 'symbol',
          source: 'areas',
          layout: {
            'icon-image': ['case', ['==', ['get', 'status'], '1'], 'icon-intersection-online', 'icon-intersection-offline'],
            'icon-size': 1,
            'icon-allow-overlap': true,
            'icon-anchor': 'bottom',
          },
        })

        const popup = new maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          className: 'tech-popup',
        })

        map.on('mouseenter', 'area-points', (e) => {
          map.getCanvas().style.cursor = 'pointer'
          if (e.features.length > 0) {
            const coords = e.features[0].geometry.coordinates.slice()
            const name = e.features[0].properties.name
            popup.setLngLat(coords).setHTML(`<span>${name}</span>`).addTo(map)
          }
        })
        map.on('mouseleave', 'area-points', () => {
          map.getCanvas().style.cursor = ''
          popup.remove()
        })
      }
    }
    applyIntersectionLayer()
  })
}

function goBack() {
  window.close()
  router.push('/cockpit')
}

/* ═══ 地图样式立即生效链路 ═══
 * styleObj：本窗口「地图设置」保存（弹窗 style-saved 事件）；null：跨窗口
 * storage 广播。统一更新缓存 → 重建地图；本窗口保存时广播信号给其它窗口。 */
async function applyStyleRefresh(styleObj) {
  const st = styleObj || await readSavedStyleContent()
  if (!st || typeof st !== 'object') return
  userStore.setMapStyle(st)
  if (styleObj) broadcastMapStyleSignal()
  if (map) {
    dropFindMarker()
    try { map.remove() } catch { /* 旧地图销容错 */ }
    bindMap(null)
    styleReady = false
    await initMap()
  }
}

let unsubStyleSignal = null

function closeConfig() {
  configVisible.value = false
  configTarget.value = null
  loadIntersectionPoints()
  refreshStats()
}

/* 点击路口列表行 → 地图视野放大并定位到该路口经纬度（路口信息面板 locate 事件） */
function locateIntersection(row) {
  if (!map) return
  const p = intersectionPoints.value.find(x =>
    String(x.intersection_id) === String(row.intersection_id))
  if (!p || !isFinite(p.lng) || !isFinite(p.lat)) {
    alert('该路口未配置经纬度，无法定位')
    return
  }
  map.flyTo({ center: [p.lng, p.lat], zoom: 16, duration: 1200 })
}

const placeSearch = createPlaceSearch()
const find = reactive({ query: '', hits: [], open: false, busy: false, active: -1 })
let findSeq = 0
let findTimer = null
let findMarker = null

function dropFindMarker() {
  if (findMarker) {
    try { findMarker.remove() } catch { /* 地图已销毁 */ }
    findMarker = null
  }
}

async function runFind() {
  const q = find.query.trim()
  const token = ++findSeq
  if (!q) {
    find.hits = []
    find.open = false
    find.busy = false
    dropFindMarker()
    return
  }
  find.busy = true
  find.open = true
  const center = map ? map.getCenter() : { lng: 121.47, lat: 31.23 }
  try {
    const hits = await placeSearch.search(q, [center.lng, center.lat])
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
    dropFindMarker()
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
  if (!map || !hit) return
  const zoom = hit.kind === '地点' || hit.kind === '路口' ? 16 : hit.kind === '道路' ? 15 : 14
  if (!findMarker) {
    findMarker = new maplibregl.Marker({ color: '#35b6ff' }).setLngLat([hit.lng, hit.lat]).addTo(map)
  } else {
    findMarker.setLngLat([hit.lng, hit.lat])
  }
  map.flyTo({ center: [hit.lng, hit.lat], zoom, duration: 700 })
}

/* 诊断：推送里的路口编号若匹配不到任何路口记录，界面不会变化——控制台警告便于排查
   （center 推送的编号口径需与 biz_intersection.intersection_no 完全一致） */
function warnUnmatchedInterNo(rows) {
  if (!Array.isArray(rows) || !intersectionPoints.value.length) return
  const known = new Set(intersectionPoints.value.map(p => String(p.intersection_no ?? '')))
  const miss = rows
    .filter(Array.isArray)
    .map(r => String(r[0]))
    .filter(no => no && !known.has(no))
  if (miss.length) {
    console.warn('[在线态] 推送的路口编号未匹配到任何路口记录（界面不会变化），请核对编号口径:', miss)
  }
}

onMounted(() => {
  loadSubsystemData()
  refreshStats()
  /* 跨窗口地图样式广播：其它窗口保存样式后，本窗口读取最新样式并重建地图 */
  unsubStyleSignal = subscribeMapStyleSignal(() => { applyStyleRefresh(null) })
  /* 兜底启动在线态 WS（幂等）：本窗口经 window.open 打开时若应用级启动遗漏
     （无凭据时静默跳过），页面挂载再触发一次；WS 应用级常驻，页面卸载不停止 */
  startInterStatusWs()
  /* 在线态推送：权威表已在模块内合并，这里只需重画地图 geojson 图层；
     列表状态点绑定响应式权威表自动更新 */
  unsubInterStatus = subscribeInterStatus((rows) => {
    warnUnmatchedInterNo(rows)
    applyIntersectionLayer()
  })
})

onUnmounted(() => {
  if (unsubStyleSignal) { unsubStyleSignal(); unsubStyleSignal = null }
  if (unsubInterStatus) { unsubInterStatus(); unsubInterStatus = null }
  /* WS 为应用级常驻，页面卸载不停止连接（下一个页面继续收推送更新权威表） */
  clearTimeout(findTimer)
  findSeq++
  if (map) {
    dropFindMarker()
    map.remove()
    bindMap(null)
  }
})
</script>

<template>
  <div class="subsys-page">
    <header class="subsys-header">
      <div class="header-left">
        <button class="back-btn" @click="goBack">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M19 12H5M12 19l-7-7 7-7"/>
          </svg>
          <span>返回</span>
        </button>
        <div class="header-divider"></div>
        <div class="subsys-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" v-html="badgeIcon"></svg>
        </div>
        <div class="header-title-group">
          <h1 class="subsys-title">{{ subsystemName }}</h1>
        </div>
      </div>
      <div class="header-right">
        <div class="user-tag">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" class="tag-icon">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
            <circle cx="12" cy="7" r="4"/>
          </svg>
          <span>{{ userStore.state.realname }}</span>
          <i class="tag-dot" aria-hidden="true"></i>
        </div>
      </div>
    </header>

    <div class="subsys-body">
      <aside class="sidebar" v-if="menuTree.length > 0">
        <div class="sidebar-title">
          <span class="sidebar-bar" aria-hidden="true"></span>
          <span class="sidebar-label">功能菜单</span>
          <span class="sidebar-count">{{ menuTree.length }}</span>
        </div>
        <nav class="menu-nav">
          <template v-for="menu in menuTree" :key="menu.menu_id">
            <div
              class="menu-item"
              :class="{ active: activeMenu === menu.menu_id, 'has-children': menu.children.length > 0 }"
              @click="selectMenu(menu)"
            >
              <svg class="menu-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" v-html="menuIcon(menu)"></svg>
              <span class="menu-label">{{ menu.menu_name }}</span>
              <svg
                v-if="menu.children.length > 0"
                class="menu-arrow"
                :class="{ expanded: expandedMenus.has(menu.menu_id) }"
                viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
              >
                <path d="M6 9l6 6 6-6"/>
              </svg>
            </div>
            <div v-if="menu.children.length > 0 && expandedMenus.has(menu.menu_id)" class="submenu">
              <div
                v-for="child in menu.children"
                :key="child.menu_id"
                class="menu-item submenu-item"
                :class="{ active: activeMenu === child.menu_id }"
                @click.stop="selectMenu(child)"
              >
                <svg class="menu-icon sub-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" v-html="menuIcon(child)"></svg>
                <span class="menu-label">{{ child.menu_name }}</span>
              </div>
            </div>
          </template>
        </nav>
      </aside>

      <main class="map-area">
        <div v-if="loading" class="map-loading">
          <div class="loading-ring"></div>
          <span>加载地图数据...</span>
        </div>
        <div ref="mapContainer" class="map-container"></div>
        <div v-if="!loading" class="map-find">
          <input
            class="map-find-input"
            v-model="find.query"
            placeholder="搜索路名、地名"
            @input="onFindInput"
            @focus="onFindFocus"
            @blur="onFindBlur"
            @keydown="onFindKey"
          />
          <ul v-if="find.open && find.hits.length" class="map-find-list">
            <li
              v-for="(hit, i) in find.hits"
              :key="hit.kind + hit.name + i"
              :class="{ active: i === find.active }"
              @mousedown.prevent
              @mouseenter="find.active = i"
              @click="pickFind(hit)"
            >
              <span class="map-find-name">{{ hit.name }}</span>
              <span class="map-find-kind">{{ hit.kind }}</span>
            </li>
          </ul>
          <div v-else-if="find.open && find.busy" class="map-find-empty">查找中</div>
          <div v-else-if="find.open && find.query.trim()" class="map-find-empty">无匹配</div>
        </div>
        <div v-if="!loading" class="stat-overlay" aria-label="路口配置统计">
          <div class="stat-card" :class="{ loading: stats.loading }">
            <div class="stat-ic stat-ic--total">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="10" r="3"/>
                <path d="M12 21s7-6.1 7-11a7 7 0 10-14 0c0 4.9 7 11 7 11z"/>
              </svg>
            </div>
            <div class="stat-body">
              <span class="stat-label">路口总数</span>
              <span class="stat-value">{{ stats.intersection_total }}</span>
            </div>
          </div>
          <div class="stat-card" :class="{ loading: stats.loading }">
            <div class="stat-ic stat-ic--channel">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 6h18M3 12h18M3 18h18"/>
                <path d="M7 3v18M17 3v18"/>
              </svg>
            </div>
            <div class="stat-body">
              <span class="stat-label">未配置渠化</span>
              <span class="stat-value">{{ stats.channel_unconfigured }}</span>
            </div>
          </div>
          <div class="stat-card" :class="{ loading: stats.loading }">
            <div class="stat-ic stat-ic--geo">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="9"/>
                <path d="M3 12h18M12 3a15 15 0 010 18M12 3a15 15 0 000 18"/>
              </svg>
            </div>
            <div class="stat-body">
              <span class="stat-label">未配置经纬度</span>
              <span class="stat-value">{{ stats.coordinate_unconfigured }}</span>
            </div>
          </div>
        </div>
        <RoadInfoPanel
          :visible="panelVisible"
          :areas="userStore.state.areas"
          :online-map="onlineMap"
          @close="panelVisible = false"
          @locate="locateIntersection"
          @data-changed="loadIntersectionPoints(); refreshStats()"
        />
        <AreaManagePanel
          :visible="areaPanelVisible"
          :areas="userStore.state.areas"
          :is-super="userStore.state.isSuper"
          @close="areaPanelVisible = false"
          @data-changed="refreshAreas"
        />
        <CommMachinePanel
          :visible="commPanelVisible"
          @close="commPanelVisible = false"
        />
        <RoleManagePanel
          :visible="rolePanelVisible"
          @close="rolePanelVisible = false"
        />
        <UserManagePanel
          :visible="userPanelVisible"
          @close="userPanelVisible = false"
        />
        <MenuManagePanel
          :visible="menuPanelVisible"
          :subsystem-id="route.params.id"
          :subsystem-name="subsystemName"
          @close="menuPanelVisible = false"
          @data-changed="loadMenus(route.params.id)"
        />
        <MapConfigPanel
          :visible="mapConfigVisible"
          :initial-tab="mapConfigTab"
          @close="mapConfigVisible = false"
          @style-saved="applyStyleRefresh"
        />
        <RoadManagePanel
          :visible="roadManageVisible"
          :map="mapInst"
          @close="roadManageVisible = false"
        />
        <SegmentManagePanel
          :visible="segManageVisible"
          :map="mapInst"
          @close="segManageVisible = false"
        />
        <IntersectionConfigPanel
          :visible="configVisible"
          :intersection="configTarget"
          @close="closeConfig"
        />
      </main>
    </div>
  </div>
</template>

<style scoped>
.subsys-page {
  position: relative;
  width: 100%; height: 100vh;
  display: flex; flex-direction: column;
  overflow: hidden;
  color: #eef7ff;
  font-family: 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif;
  background: #031a2e;
}

/* === 顶栏 === */
.subsys-header {
  position: relative; z-index: 20;
  display: flex; align-items: center; justify-content: space-between;
  gap: 16px;
  padding: 12px 24px; flex-shrink: 0;
  background: linear-gradient(180deg, #052842, #031d33);
  border-bottom: 1px solid rgba(148, 200, 235, 0.12);
}
.subsys-header::before {
  content: '';
  position: absolute; top: 0; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, rgba(111, 216, 255, 0.85), rgba(53, 182, 255, 0.25), transparent 70%);
  pointer-events: none;
}

.header-left { display: flex; align-items: center; gap: 14px; min-width: 0; }

.back-btn {
  display: inline-flex; align-items: center; gap: 7px;
  height: 34px; padding: 0 16px;
  background: rgba(2, 16, 32, 0.55);
  border: 1px solid rgba(148, 200, 235, 0.22); border-radius: 6px;
  color: #d3e4f0; font-size: 12.5px; letter-spacing: 1px; font-family: inherit;
  cursor: pointer;
  transition: border-color 0.2s ease, background 0.2s ease, color 0.2s ease;
}
.back-btn:hover {
  border-color: rgba(111, 216, 255, 0.55);
  background: rgba(53, 182, 255, 0.08);
  color: #eaf6ff;
}
.back-btn:focus-visible { outline: 2px solid #b7e7ff; outline-offset: 3px; }
.back-btn svg { width: 15px; height: 15px; color: #8fd0ee; }

.header-divider { width: 1px; height: 26px; background: rgba(148, 200, 235, 0.16); flex-shrink: 0; }

.subsys-badge {
  position: relative; flex-shrink: 0;
  width: 42px; height: 42px;
  display: grid; place-items: center;
  border-radius: 8px;
  color: #6fd8ff;
  background: rgba(53, 182, 255, 0.08);
  border: 1px solid rgba(111, 216, 255, 0.28);
}
.subsys-badge svg { width: 24px; height: 24px; }

.header-title-group { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.subsys-title {
  font-size: 19px; font-weight: 600; color: #f2faff; letter-spacing: 2px; margin: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.header-right { display: flex; align-items: center; }
.user-tag {
  display: inline-flex; align-items: center; gap: 8px;
  height: 34px; padding: 0 16px;
  border-radius: 999px;
  border: 1px solid rgba(148, 200, 235, 0.20);
  background: rgba(2, 16, 32, 0.55);
  color: #d3e4f0; font-size: 12.5px; letter-spacing: 1px;
}
.tag-icon { width: 15px; height: 15px; color: #8fd0ee; }
.tag-dot {
  width: 7px; height: 7px; border-radius: 50%;
  background: #3ecf8e;
}

.subsys-body { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; position: relative; z-index: 1; }

/* === 侧栏：功能菜单 === */
.sidebar {
  position: relative;
  width: 250px; flex-shrink: 0;
  height: 100%;
  align-self: stretch;
  display: flex; flex-direction: column;
  overflow-y: auto; z-index: 10;
  background: linear-gradient(180deg, #04233d, #031a2e);
  border-right: 1px solid rgba(148, 200, 235, 0.12);
}

.sidebar-title {
  display: flex; align-items: center; gap: 9px;
  padding: 15px 16px 12px; flex-shrink: 0;
  border-bottom: 1px solid rgba(148, 200, 235, 0.10);
}
.sidebar-bar {
  width: 3px; height: 14px; border-radius: 2px; flex-shrink: 0;
  background: linear-gradient(180deg, #6fd8ff, #35b6ff);
}
.sidebar-label {
  flex: 1; font-size: 13px; font-weight: 600;
  letter-spacing: 2px; color: #eaf6ff;
}
.sidebar-count {
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 10px; color: #9fc8e8;
  padding: 2px 8px;
  border: 1px solid rgba(148, 200, 235, 0.22);
  border-radius: 999px;
  background: rgba(53, 182, 255, 0.06);
}

.menu-nav { padding: 10px 10px 16px; }

.menu-item {
  position: relative;
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; cursor: pointer;
  border-radius: 6px;
  background: transparent;
  border: 1px solid transparent;
  margin-bottom: 4px;
  transition: border-color 0.2s ease, background-color 0.2s ease;
}
.menu-item:hover {
  border-color: rgba(120, 170, 210, 0.16);
  background: rgba(53, 182, 255, 0.06);
}
.menu-item.active {
  border-color: rgba(53, 182, 255, 0.20);
  background: rgba(53, 182, 255, 0.10);
}
.menu-item.active::before {
  content: '';
  position: absolute; left: -1px; top: 50%; transform: translateY(-50%);
  width: 3px; height: 58%; border-radius: 2px;
  background: #35b6ff;
}

.menu-icon {
  width: 17px; height: 17px; flex-shrink: 0;
  color: rgba(159, 200, 224, 0.65);
  transition: color 0.2s;
}
.menu-item.active .menu-icon,
.menu-item:hover .menu-icon {
  color: #6fd8ff;
}
.sub-icon { width: 14px; height: 14px; }

.menu-label {
  flex: 1; font-size: 13px; color: rgba(214, 232, 245, 0.78);
  letter-spacing: 1px; transition: color 0.2s;
}
.menu-item.active .menu-label,
.menu-item:hover .menu-label { color: #eaf6ff; }

.menu-arrow {
  width: 14px; height: 14px; color: rgba(143, 176, 196, 0.55);
  transition: transform 0.25s, color 0.25s;
}
.menu-arrow.expanded { transform: rotate(180deg); color: #6fd8ff; }

.submenu {
  padding-left: 14px; margin: 2px 0 6px 8px;
  border-left: 1px dashed rgba(120, 170, 210, 0.22);
  animation: submenuIn 0.25s ease-out;
}
@keyframes submenuIn { from { opacity: 0; transform: translateY(-4px); } }

/* === 地图工作区 === */
/* 深青蓝渐变 + 青色高光：深色风格（透明底）透出该渐变；原始样式为不透明底自动覆盖 */
.map-area {
  flex: 1; position: relative; overflow: hidden;
  background:
    radial-gradient(1100px 620px at 28% 16%, rgba(64, 200, 255, 0.13), transparent 60%),
    radial-gradient(900px 560px at 86% 92%, rgba(24, 130, 220, 0.16), transparent 62%),
    linear-gradient(178deg, #021425 0%, #05293f 46%, #073a58 76%, #021a2e 100%);
}
.map-frame { display: none; }

.map-container {
  position: absolute; inset: 0; width: 100%; height: 100%;
  background:
    radial-gradient(1100px 620px at 28% 16%, rgba(64, 200, 255, 0.13), transparent 60%),
    radial-gradient(900px 560px at 86% 92%, rgba(24, 130, 220, 0.16), transparent 62%),
    linear-gradient(178deg, #021425 0%, #05293f 46%, #073a58 76%, #021a2e 100%);
}

.map-loading {
  position: absolute; inset: 0; z-index: 30;
  display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 16px;
  background: rgba(4, 22, 40, 0.92);
  font-size: 13px; color: rgba(150, 215, 245, 0.7); letter-spacing: 3px;
}
.loading-ring {
  width: 40px; height: 40px; border-radius: 50%;
  border: 2px solid rgba(96, 216, 255, 0.12);
  border-top-color: #6fd8ff;
  animation: spin 1s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* === 统计概览（3 卡片，地图左上角） === */
.map-find {
  position: absolute; top: 12px; left: 12px; z-index: 16; width: 240px;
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
.stat-overlay {
  position: absolute; top: 12px; left: 268px; z-index: 15;
  display: flex; gap: 12px;
  pointer-events: none;
}
.stat-card {
  position: relative;
  display: flex; align-items: center; gap: 11px;
  min-width: 142px; padding: 11px 16px 11px 13px;
  border-radius: 8px;
  background: rgba(2, 16, 32, 0.55);
  border: 1px solid rgba(148, 200, 235, 0.16);
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 24px rgba(2, 12, 24, 0.45);
  overflow: hidden;
}
.stat-card::before {
  content: ''; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent 0%, rgba(111, 216, 255, 0.1) 50%, transparent 100%);
  transform: translateX(-100%);
  transition: transform 0.6s;
}
.stat-card.loading::before {
  animation: statShimmer 1.6s ease-in-out infinite;
}
.stat-card::after {
  content: ''; position: absolute; top: 0; left: 50%; transform: translateX(-50%);
  width: 34px; height: 2px; border-radius: 2px;
  background: linear-gradient(90deg, transparent, rgba(111, 216, 255, 0.55), transparent);
}
@keyframes statShimmer {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(100%); }
}
.stat-ic {
  width: 34px; height: 34px; flex-shrink: 0;
  display: grid; place-items: center;
  border-radius: 8px;
  background: rgba(53, 182, 255, 0.08);
  border: 1px solid rgba(111, 216, 255, 0.22);
  color: #6fd8ff;
}
.stat-ic svg { width: 18px; height: 18px; }
.stat-ic--total { color: #6fd8ff; }
.stat-ic--channel { color: #ffc857; background: rgba(255, 200, 87, 0.1); border-color: rgba(255, 200, 87, 0.3); }
.stat-ic--geo { color: #ff7aa8; background: rgba(255, 122, 168, 0.1); border-color: rgba(255, 122, 168, 0.3); }
.stat-body {
  display: flex; flex-direction: column; gap: 3px;
  line-height: 1.1;
}
.stat-label {
  font-size: 11px; color: rgba(160, 215, 245, 0.7);
  letter-spacing: 1.5px;
}
.stat-value {
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 21px; font-weight: 700;
  color: #eaf6ff; letter-spacing: 1px;
  font-variant-numeric: tabular-nums;
}

/* MapLibre dark overrides */
:deep(.maplibregl-ctrl-group) {
  background: #04233d !important;
  border: 1px solid rgba(148, 200, 235, 0.16) !important;
  border-radius: 6px !important;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.4) !important;
  overflow: hidden;
}
:deep(.maplibregl-ctrl-group button) {
  background-color: transparent !important;
}
:deep(.maplibregl-ctrl-group button span) {
  filter: invert(0.8) sepia(1) hue-rotate(160deg) saturate(3);
}
:deep(.maplibregl-ctrl-group button:hover) {
  background-color: rgba(53, 182, 255, 0.08) !important;
}
:deep(.maplibregl-ctrl-scale) {
  background: #04233d !important;
  color: rgba(159, 200, 224, 0.8) !important;
  border-color: rgba(148, 200, 235, 0.22) !important;
  font-size: 10px !important;
  font-family: 'Bahnschrift', 'Consolas', monospace !important;
  padding: 2px 6px !important;
}
:deep(.tech-popup .maplibregl-popup-content) {
  background: rgba(6, 30, 52, 0.95) !important;
  border: 1px solid rgba(148, 200, 235, 0.22) !important;
  border-radius: 6px !important;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5) !important;
  padding: 8px 14px !important;
}
:deep(.tech-popup .maplibregl-popup-content span) {
  color: #bfe2f5 !important;
  font-size: 12px !important;
  letter-spacing: 1px !important;
}
:deep(.tech-popup .maplibregl-popup-tip) {
  border-top-color: rgba(6, 30, 52, 0.95) !important;
}
:deep(.maplibregl-canvas) {
  outline: none !important;
}

.sidebar::-webkit-scrollbar { width: 4px; }
.sidebar::-webkit-scrollbar-track { background: transparent; }
.sidebar::-webkit-scrollbar-thumb { background: rgba(120, 180, 220, 0.20); border-radius: 2px; }

@media (max-width: 768px) {
  .sidebar { width: 208px; }
  .subsys-badge { width: 36px; height: 36px; }
  .subsys-badge svg { width: 20px; height: 20px; }
  .subsys-title { font-size: 16px; letter-spacing: 2px; }
  .map-frame { inset: 8px; }
  .map-find { top: 8px; left: 8px; width: min(240px, calc(100% - 16px)); }
  .stat-overlay { top: 52px; left: 8px; flex-wrap: wrap; max-width: calc(100% - 16px); }
  .stat-card { min-width: 122px; padding: 9px 12px 9px 10px; }
  .stat-value { font-size: 18px; }
  .stat-ic { width: 30px; height: 30px; }
}
</style>
