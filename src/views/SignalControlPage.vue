<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUserStore } from '../store/user'
import { dbList, dbTree } from '../utils/request'
import { filterAreaTree, filterAreaRows, filterIntersections } from '../utils/dataPerm'
import { normalizeArea, buildAreaTree } from '../utils/areaTree'
import { useIntersectionFavorites } from '../composables/useIntersectionFavorites'
import IntersectionTreePanel from '../components/IntersectionTreePanel.vue'
import SpecialDutyPanel from '../components/SpecialDutyPanel.vue'
import { connectMaster, disconnectMaster, openIntersectionPanel, setDemoMode } from '../utils/ws-adapter'
import { subscribeInterStatus, getOnlineStore, startInterStatusWs } from '../utils/interStatus'
import { readSavedStyleContent, subscribeMapStyleSignal } from '../utils/mapStyles'
import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'

/* 智能信号控制系统首页：左侧路口树（统计/页签/检索/收藏）+ 主区地图。
   树选中路口 → 地图 flyTo 定位并弹出名称；地图 hover 路口 → 树行同步高亮。 */

const route = useRoute()
const router = useRouter()
const userStore = useUserStore()

const subsystemName = ref('')
const loading = ref(true)
const areaTree = ref([])
const intersections = ref([])
const selectedId = ref(null)
const hoveredId = ref(null)

/* 路口坐标（biz_intersection_basic），id → [lng, lat] */
const coords = ref(new Map())

/* ===== 路口在线态（V1.29，协议 9.4.3） =====
 * 直接绑定模块级 reactive 权威在线表（getOnlineStore）：推送到达（无论前端停留在
 * 哪个页面）即合并该表，树下统计/状态点绑定 computed 自动更新；地图 geojson 为
 * 命令式图层，经订阅回调重画。推送未覆盖前一律离线（center 启动缓存全 0）。 */
const onlineMap = getOnlineStore()
let unsubInterStatus = null
let unsubStyleSignal = null

const treeIntersections = computed(() => intersections.value.map(r => {
  const no = String(r.intersection_no ?? '')
  const online = onlineMap.has(no) ? onlineMap.get(no) : 0
  return { ...r, online: Number(online) }
}))

const mapContainer = ref(null)
let map = null
let styleReady = false
let popup = null

/* ===== Toast ===== */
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

/* ===== 收藏（按登录用户隔离，localStorage 持久化） ===== */
const { favorites, toggleFavorite } = useIntersectionFavorites(userStore.state.username)

/* ===== 功能菜单（sys_menu 按子系统过滤，权限来自登录会话） ===== */
const menuTree = ref([])
const activeMenu = ref(null)
const expandedMenus = ref(new Set())

function isHomeMenu(m) {
  return m.menu_code === 'WEB_HOME' || m.menu_name === '首页'
}

function buildMenuTree(menus) {
  const map = {}
  const roots = []
  menus.forEach(m => { map[m.menu_id] = { ...m, children: [] } })
  menus.forEach(m => {
    const node = map[m.menu_id]
    const pid = m.parent_id
    if (pid && pid !== '0' && map[pid]) map[pid].children.push(node)
    else roots.push(node)
  })
  return roots
}

function findMenu(tree, pred) {
  for (const m of tree) {
    if (pred(m)) return m
    const hit = findMenu(m.children, pred)
    if (hit) return hit
  }
  return null
}

function loadMenus() {
  const subsystemId = route.params.id
  const permitted = userStore.state.menus.filter(
    m => String(m.subsystem_id) === String(subsystemId)
  )
  const sorted = [...permitted].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  )
  const tree = buildMenuTree(sorted)
  let home = findMenu(tree, isHomeMenu)
  if (!home) {
    /* 后端未配置首页菜单时兜底注入，保证进入模块默认有首页 */
    home = { menu_id: '__home__', menu_code: 'WEB_HOME', menu_name: '首页', children: [] }
    tree.unshift(home)
  }
  menuTree.value = tree
  activeMenu.value = home.menu_id
}

const isHomeActive = computed(() => {
  const cur = findMenu(menuTree.value, m => String(m.menu_id) === String(activeMenu.value))
  return cur ? isHomeMenu(cur) : true
})

const isSpecialDutyActive = computed(() => {
  return /特勤预案|特情预案/.test(activeMenuName.value)
})

function onSpecialDutyToast(msg, type) { toast(msg, type) }

const activeMenuName = computed(() => {
  const cur = findMenu(menuTree.value, m => String(m.menu_id) === String(activeMenu.value))
  return cur?.menu_name || ''
})

function toggleMenu(menuId) {
  /* 顶部下拉单开：展开一个时收起其余 */
  if (expandedMenus.value.has(menuId)) {
    expandedMenus.value.delete(menuId)
  } else {
    expandedMenus.value.clear()
    expandedMenus.value.add(menuId)
  }
}

function selectMenu(menu) {
  activeMenu.value = menu.menu_id
  if (menu.children && menu.children.length) {
    toggleMenu(menu.menu_id)
    return
  }
  expandedMenus.value.clear()
}

/* 菜单图标（48 画板、侧面挤出 + 顶面高光） */
const MENU_ICONS = {
  home:
    '<ellipse cx="24" cy="44.6" rx="13" ry="2.5" fill="#02141e" opacity="0.42"/>' +
    '<path d="M39 22l4-2.2v16.4L39 38.4z" fill="#073a56"/>' +
    '<path d="M9 21L24 7l15 14v17H9z" fill="#3aadd8"/>' +
    '<path d="M9 21L24 7l2.4 2.2L11.2 22.6z" fill="#c8f0ff"/>' +
    '<path d="M24 7l15 14 4-2.2L24 4.6z" fill="#1a6fa8"/>' +
    '<path d="M20 27h8v11h-8z" fill="#06283c"/>' +
    '<path d="M20 27h1.8v11H20z" fill="#e4f7ff" opacity="0.28"/>' +
    '<rect x="21.4" y="14.2" width="5.2" height="4.6" rx="0.6" fill="#e2c27a"/>' +
    '<path d="M21.4 14.2h5.2l-1.1 1.2H22.5z" fill="#f6e7b0"/>',
  vipPlan:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M34.8 9.2l3.8 2.1v27.6l-3.8 2.2z" fill="#073a56"/>' +
    '<path d="M11 8.8h23.8v32.6H11z" fill="#2a8fc0" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M11 8.8h23.8l-2 2.4H13z" fill="#c8f0ff"/>' +
    '<rect x="14.2" y="14.6" width="17.6" height="22.4" rx="1" fill="#e8f6fc"/>' +
    '<path d="M16.8 32.6c3.8-2.8 4.2-7 8.6-8.8 2.8-1.2 4.4-3.8 4.4-3.8" stroke="#1a6fa8" stroke-width="1.8" fill="none"/>' +
    '<circle cx="16.8" cy="32.6" r="1.7" fill="#2fbf78"/>' +
    '<circle cx="29.8" cy="20" r="1.7" fill="#d46570"/>' +
    '<rect x="19.4" y="5" width="9.4" height="5.8" rx="1.2" fill="#c9a24a"/>' +
    '<path d="M19.4 5h9.4l-1.2 1.5H20.6z" fill="#f6e7b0"/>' +
    '<path d="M33.8 23.4l2.1 4.3 4.8.7-3.5 3.4.8 4.7-4.2-2.3-4.2 2.3.8-4.7-3.5-3.4 4.8-.7z" fill="#e2c27a"/>' +
    '<path d="M33.8 23.4l2.1 4.3 4.8.7-1.7.5-3.8-3.5z" fill="#f6e7b0"/>',
  mobileVip:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M30.8 7.4l3.4-1.7v32.8l-3.4 1.9z" fill="#073a56"/>' +
    '<rect x="13.2" y="5.6" width="17.6" height="35.6" rx="3.2" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M13.2 5.6h17.6l-1.8 2.1H15z" fill="#b6e9ff" opacity="0.5"/>' +
    '<rect x="15.8" y="9.6" width="12.6" height="24.2" rx="1.2" fill="#0a3a52"/>' +
    '<path d="M18 14.2h8.2M18 20.2h8.2M18 26.2h8.2M22.1 12.2v18.2" stroke="#2a8fc0" stroke-width="1.2"/>' +
    '<circle cx="22" cy="37.4" r="1.6" fill="#7ec8e8"/>' +
    '<path d="M36.4 7.6c-3.3 0-6 2.6-6 5.9 0 4.5 6 10.2 6 10.2s6-5.7 6-10.2c0-3.3-2.7-5.9-6-5.9z" fill="#d46570"/>' +
    '<path d="M36.4 7.6c-3.3 0-6 2.6-6 5.9 0 .5.1 1.1.2 1.6 1.4-2.5 4.4-3.5 7-2.5.5-1.2.6-2.5-.2-4-.3-.7-.6-1-1-1z" fill="#f0a0a8"/>' +
    '<circle cx="36.4" cy="13.4" r="2.1" fill="#fff"/>' +
    '<path d="M19.4 27.8l1.7-4.2h5.6l1.8 4.2v3.6h-9.1z" fill="#3aadd8"/>' +
    '<ellipse cx="21.4" cy="31.8" rx="1.2" ry="1.2" fill="#06283c"/>' +
    '<ellipse cx="26.6" cy="31.8" rx="1.2" ry="1.2" fill="#06283c"/>',
  adaptive:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M29.6 6.4l3.4-1.7v27.6l-3.4 1.9z" fill="#06283c"/>' +
    '<rect x="15.2" y="4.8" width="14.4" height="31.4" rx="3.6" fill="#0d5274" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M15.2 4.8h14.4l-1.7 2H17z" fill="#8fd4f0" opacity="0.4"/>' +
    '<circle cx="22.4" cy="12.2" r="3.6" fill="#6a2434"/>' +
    '<circle cx="22.4" cy="12.2" r="2.6" fill="#d46570"/>' +
    '<circle cx="21.6" cy="11.4" r="1" fill="#f4b4ba"/>' +
    '<circle cx="22.4" cy="20.4" r="3.6" fill="#6a5420"/>' +
    '<circle cx="22.4" cy="20.4" r="2.6" fill="#e2c27a"/>' +
    '<circle cx="21.6" cy="19.6" r="1" fill="#f6e7b0"/>' +
    '<circle cx="22.4" cy="28.6" r="3.6" fill="#145232"/>' +
    '<circle cx="22.4" cy="28.6" r="2.6" fill="#2fbf78"/>' +
    '<circle cx="21.6" cy="27.8" r="1" fill="#8af0b8"/>' +
    '<rect x="20.4" y="36.2" width="4.2" height="7.2" fill="#1a6fa8"/>' +
    '<path d="M24.6 36.2l2.1-1.1v8.2l-2.1 1.2z" fill="#06283c"/>' +
    '<circle cx="36.8" cy="13.4" r="7.6" fill="#083850" stroke="#7ec8e8" stroke-width="1.5"/>' +
    '<path d="M36.8 8.2a5.2 5.2 0 014.8 3.4" stroke="#8fecff" stroke-width="1.8" fill="none"/>' +
    '<path d="M41.8 11.4l1.7-2.5-3 .5z" fill="#8fecff"/>' +
    '<path d="M36.8 18.6a5.2 5.2 0 01-4.8-3.4" stroke="#e2c27a" stroke-width="1.8" fill="none"/>' +
    '<path d="M31.8 15.4l-1.7 2.5 3-.5z" fill="#e2c27a"/>',
  arterial:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M3.6 33.4h40.8v6.2H3.6z" fill="#0a3d58"/>' +
    '<path d="M3.6 33.4l3.4-6h40.8l-3.4 6z" fill="#2a8fc0"/>' +
    '<path d="M3.6 33.4l3.4-6 1.8 1.4-3.2 5.4z" fill="#9fe0f8"/>' +
    '<path d="M10.4 30.2h3.8M18.2 30.2h3.8M26 30.2h3.8M33.8 30.2h3.8" stroke="#e2c27a" stroke-width="1.7"/>' +
    '<path d="M12.8 8.2l2.3-1.2V28.6l-2.3 1.3z" fill="#06283c"/>' +
    '<rect x="9.2" y="8" width="3.6" height="21.4" rx="1.1" fill="#0d5274" stroke="#d8f2ff" stroke-width="0.9"/>' +
    '<circle cx="11" cy="11.2" r="1.6" fill="#2fbf78"/>' +
    '<path d="M25.6 5.8l2.3-1.2V28.6l-2.3 1.3z" fill="#06283c"/>' +
    '<rect x="22" y="5.6" width="3.6" height="23.8" rx="1.1" fill="#0d5274" stroke="#d8f2ff" stroke-width="0.9"/>' +
    '<circle cx="23.8" cy="8.8" r="1.6" fill="#2fbf78"/>' +
    '<path d="M38.4 8.2l2.3-1.2V28.6l-2.3 1.3z" fill="#06283c"/>' +
    '<rect x="34.8" y="8" width="3.6" height="21.4" rx="1.1" fill="#0d5274" stroke="#d8f2ff" stroke-width="0.9"/>' +
    '<circle cx="36.6" cy="11.2" r="1.6" fill="#2fbf78"/>' +
    '<path d="M11 11.2c4.3-5 8.5-5 12.8 0 4.3 5 8.5 5 12.8 0" stroke="#8af0b8" stroke-width="1.9" fill="none"/>',
  areaCoord:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M24 27.6L42.2 17.4v12.4L24 40.2z" fill="#073a56"/>' +
    '<path d="M5.8 17.4L24 27.6v12.6L5.8 29.8z" fill="#0a4a68"/>' +
    '<path d="M24 5.6L42.2 15.8 24 26 5.8 15.8z" fill="#2a8fc0" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M24 5.6L42.2 15.8 24 11.4 8.4 14.8z" fill="#c8f0ff" opacity="0.4"/>' +
    '<path d="M24 10.2L34.8 16.2 24 22.2 13.2 16.2z" fill="none" stroke="#0d5274" stroke-width="1.7"/>' +
    '<path d="M24 10.2v12M13.2 16.2h21.6" stroke="#7ec8e8" stroke-width="1.5"/>' +
    '<circle cx="24" cy="10.2" r="2.3" fill="#e2c27a"/>' +
    '<circle cx="34.8" cy="16.2" r="2.3" fill="#2fbf78"/>' +
    '<circle cx="24" cy="22.2" r="2.3" fill="#d46570"/>' +
    '<circle cx="13.2" cy="16.2" r="2.3" fill="#d8f2ff"/>' +
    '<circle cx="24" cy="16.2" r="2.7" fill="#fff"/>' +
    '<circle cx="24" cy="16.2" r="1.2" fill="#1a6fa8"/>',
  variableLane:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M41.4 8l2.4-1.2v6.6l-2.4 1.3z" fill="#06283c"/>' +
    '<rect x="5" y="7" width="36.4" height="5.8" rx="1.2" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.1"/>' +
    '<path d="M5 7h36.4l-1.7 1.7H6.7z" fill="#b6e9ff" opacity="0.45"/>' +
    '<rect x="6.2" y="12.6" width="2.5" height="26.2" fill="#0d5274"/>' +
    '<rect x="39.3" y="12.6" width="2.5" height="26.2" fill="#0d5274"/>' +
    '<path d="M8.7 12.6l1.8-.9v27.2l-1.8 1z" fill="#06283c"/>' +
    '<path d="M41.8 12.6l1.8-.9v27.2l-1.8 1z" fill="#06283c"/>' +
    '<rect x="10" y="14.2" width="8.4" height="9.4" rx="1.2" fill="#145232" stroke="#8af0b8" stroke-width="1"/>' +
    '<path d="M14.2 16v5.4M12 19.2L14.2 21.8 16.4 19.2" stroke="#8af0b8" stroke-width="1.7"/>' +
    '<rect x="19.8" y="14.2" width="8.4" height="9.4" rx="1.2" fill="#6a5420" stroke="#e2c27a" stroke-width="1"/>' +
    '<path d="M24 16v6.6M22.1 18L24 16 25.9 18M22.1 20.8L24 22.8 25.9 20.8" stroke="#f6e7b0" stroke-width="1.5"/>' +
    '<rect x="29.6" y="14.2" width="8.4" height="9.4" rx="1.2" fill="#6a2434" stroke="#f4b4ba" stroke-width="1"/>' +
    '<path d="M31.6 16.4l4.8 5.4M36.4 16.4l-4.8 5.4" stroke="#f4b4ba" stroke-width="1.8"/>' +
    '<path d="M8.6 38.8h30.8l3.4-6.6H5.2z" fill="#2a8fc0"/>' +
    '<path d="M8.6 38.8h30.8v3H8.6z" fill="#0a3d58"/>' +
    '<path d="M18.2 33v5.4M29.8 33v5.4" stroke="#e2c27a" stroke-width="1.4" stroke-dasharray="2.2 1.6"/>',
  tempPlan:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M28.4 7.6l3.6 2v24.8l-3.6 2.1z" fill="#073a56"/>' +
    '<path d="M8.2 6.4h20.2v34.2H8.2z" fill="#2a8fc0" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M8.2 6.4h20.2l-1.8 2.2H10z" fill="#c8f0ff"/>' +
    '<path d="M12 13.6h12.6M12 18.6h12.6M12 23.6h8.4" stroke="#0d5274" stroke-width="1.6"/>' +
    '<rect x="31.8" y="19.2" width="10.2" height="2.3" rx="0.6" fill="#d8f2ff"/>' +
    '<rect x="31.8" y="36.4" width="10.2" height="2.3" rx="0.6" fill="#d8f2ff"/>' +
    '<path d="M32.4 21.5h9l-4.5 8.2z" fill="#e2c27a"/>' +
    '<path d="M32.4 21.5h9l-1.6 1.5H34z" fill="#f6e7b0"/>' +
    '<path d="M32.4 36.4h9l-4.5-8.1z" fill="#8a6a28"/>' +
    '<path d="M36.9 23.2l-3.2 6.1h6.4z" fill="#c9a24a"/>',
  fixedPlan:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M28.4 7.6l3.6 2v24.8l-3.6 2.1z" fill="#073a56"/>' +
    '<path d="M8.2 6.4h20.2v34.2H8.2z" fill="#2a8fc0" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M8.2 6.4h20.2l-1.8 2.2H10z" fill="#c8f0ff"/>' +
    '<path d="M12 13.6h12.6M12 18.6h12.6M12 23.6h8.4" stroke="#0d5274" stroke-width="1.6"/>' +
    '<path d="M33.2 24.4v-4.6a5.1 5.1 0 0110.2 0v4.6" stroke="#2fbf78" stroke-width="2.4" fill="none"/>' +
    '<path d="M42.6 26.2l2.6-1.3v12.4l-2.6 1.4z" fill="#146a42"/>' +
    '<rect x="31.2" y="24.8" width="11.4" height="13.4" rx="2" fill="#2fbf78" stroke="#8af0b8" stroke-width="1.1"/>' +
    '<path d="M31.2 24.8h11.4l-1.5 1.7H32.7z" fill="#8af0b8" opacity="0.5"/>' +
    '<circle cx="36.9" cy="30.6" r="1.8" fill="#0d5274"/>' +
    '<path d="M36.9 31.8v3.6" stroke="#0d5274" stroke-width="1.7"/>',
  statChart:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M40.4 8.2l3.4-1.7v31.2l-3.4 1.9z" fill="#073a56"/>' +
    '<rect x="6.2" y="6.4" width="34.2" height="34" rx="2.4" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M6.2 6.4h34.2l-2 2.2H8.2z" fill="#b6e9ff" opacity="0.4"/>' +
    '<path d="M11.4 12.6v22.2h24.6" stroke="#d8f2ff" stroke-width="1.5"/>' +
    '<path d="M17.2 34.6V24.4l2.6-1.4v11.6z" fill="#0d5274"/>' +
    '<path d="M14.6 24.4h2.6V34.6H14.6z" fill="#7ec8e8"/>' +
    '<path d="M14.6 24.4h2.6l2.6-1.4H17.2z" fill="#c8f0ff"/>' +
    '<path d="M25 34.6V16.4l2.6-1.4v19.6z" fill="#8a6a28"/>' +
    '<path d="M22.4 16.4h2.6V34.6H22.4z" fill="#e2c27a"/>' +
    '<path d="M22.4 16.4h2.6l2.6-1.4H25z" fill="#f6e7b0"/>' +
    '<path d="M32.8 34.6V20.6l2.6-1.4v15.4z" fill="#146a42"/>' +
    '<path d="M30.2 20.6h2.6V34.6H30.2z" fill="#2fbf78"/>' +
    '<path d="M30.2 20.6h2.6l2.6-1.4H32.8z" fill="#8af0b8"/>' +
    '<path d="M15.9 23.4L23.7 15.4 31.3 19.8" stroke="#fff" stroke-width="1.7" fill="none"/>' +
    '<circle cx="15.9" cy="23.4" r="1.4" fill="#fff"/>' +
    '<circle cx="23.7" cy="15.4" r="1.4" fill="#fff"/>' +
    '<circle cx="31.3" cy="19.8" r="1.4" fill="#fff"/>',
  target:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<circle cx="24" cy="23.2" r="14.4" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.5"/>' +
    '<circle cx="24" cy="23.2" r="14.4" fill="none" stroke="#06283c" stroke-width="2.4" opacity="0.25" transform="translate(1.4 1.2)"/>' +
    '<circle cx="24" cy="23.2" r="8.2" fill="none" stroke="#7ec8e8" stroke-width="1.8"/>' +
    '<circle cx="24" cy="23.2" r="3.2" fill="#2fbf78"/>' +
    '<circle cx="23.2" cy="22.4" r="1.2" fill="#8af0b8"/>' +
    '<path d="M24 4.8v5.2M24 36.4v5.2M5.6 23.2h5.2M37.2 23.2h5.2" stroke="#d8f2ff" stroke-width="1.8"/>',
  network:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M12.4 6.8v34.4M35.6 6.8v34.4M12.4 16.8h23.2M12.4 31.2h23.2" stroke="#7ec8e8" stroke-width="2"/>' +
    '<circle cx="12.4" cy="11.4" r="3.1" fill="#d8f2ff"/>' +
    '<circle cx="35.6" cy="11.4" r="3.1" fill="#e2c27a"/>' +
    '<circle cx="12.4" cy="36.6" r="3.1" fill="#2fbf78"/>' +
    '<circle cx="35.6" cy="36.6" r="3.1" fill="#d46570"/>' +
    '<circle cx="11.6" cy="10.6" r="1.1" fill="#fff" opacity="0.7"/>',
  roadmanager:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M39.2 9.6l3.4-1.8v28.4l-3.4 2z" fill="#073a56"/>' +
    '<rect x="7.2" y="7.8" width="32" height="32" rx="3.2" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M7.2 7.8h32l-2.2 2.4H9.4z" fill="#b6e9ff" opacity="0.5"/>' +
    '<path d="M24 14.6v18.8M14.6 24h18.8" stroke="#d8f2ff" stroke-width="2.2"/>' +
    '<circle cx="24" cy="24" r="3.6" fill="#7ec8e8"/>' +
    '<circle cx="23.2" cy="23.2" r="1.2" fill="#e4f7ff"/>',
  commset:
    '<ellipse cx="24" cy="44.8" rx="12" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M33.6 7.4l3.2-1.6v33.4l-3.2 1.8z" fill="#073a56"/>' +
    '<rect x="13.2" y="5.8" width="20.4" height="35.6" rx="3.2" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M13.2 5.8h20.4l-2 2.2H15.2z" fill="#b6e9ff" opacity="0.5"/>' +
    '<path d="M17.8 16.2h11.2M17.8 23.2h11.2" stroke="#7ec8e8" stroke-width="2"/>' +
    '<circle cx="24" cy="34.2" r="2.4" fill="#2fbf78"/>',
  regionconf:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M24 5.6L6.4 14.4l17.6 8.8 17.6-8.8z" fill="#7ec8e8" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M24 5.6l17.6 8.8-4.2 2.1L24 8.4z" fill="#d8f4ff"/>' +
    '<path d="M6.4 23.4l17.6 8.8 17.6-8.8" stroke="#7ec8e8" stroke-width="2"/>' +
    '<path d="M6.4 32.2l17.6 8.8 17.6-8.8" stroke="#1a6fa8" stroke-width="2.2"/>',
  roadline:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M8.2 39.2L39.6 8.6" stroke="#7ec8e8" stroke-width="3"/>' +
    '<path d="M8.2 39.2L39.6 8.6" stroke="#d8f2ff" stroke-width="1.1" opacity="0.5"/>' +
    '<circle cx="16.8" cy="30.6" r="3.4" fill="#2fbf78" stroke="#d8f2ff" stroke-width="1.1"/>' +
    '<circle cx="31.4" cy="16.8" r="3.4" fill="#d46570" stroke="#d8f2ff" stroke-width="1.1"/>' +
    '<circle cx="16.2" cy="29.8" r="1.1" fill="#8af0b8"/>',
  roadsection:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M5.2 25.2h7.6l5.2-13.4 6.4 26.6 4.8-13.6H42.6" stroke="#7ec8e8" stroke-width="2.4"/>' +
    '<circle cx="18" cy="11.8" r="2.6" fill="#e2c27a"/>' +
    '<circle cx="17.4" cy="11.2" r="0.9" fill="#f6e7b0"/>',
  rolemanager:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M24 5.8l14.4 6.2v10c0 8.2-6.2 13.8-14.4 17.6C15.8 35.8 9.6 30.2 9.6 22V12z" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M24 5.8l14.4 6.2-14.4 5.8L9.6 12z" fill="#7ec8e8"/>' +
    '<path d="M24 5.8l14.4 6.2-3.6 1.5L24 8.2z" fill="#d8f4ff"/>' +
    '<path d="M17.6 24.4l3.8 3.8 7.4-7.8" stroke="#2fbf78" stroke-width="2.4"/>',
  usermanager:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<circle cx="20.2" cy="15.2" r="6.4" fill="#7ec8e8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<circle cx="18.8" cy="13.8" r="2" fill="#e4f7ff" opacity="0.45"/>' +
    '<path d="M8.4 39.4v-3.2A7 7 0 0115.4 29.2h9.6a7 7 0 017 7v3.2z" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M8.4 36.2A7 7 0 0115.4 29.2h9.6a7 7 0 014.2 1.4L8.4 39.4z" fill="#3aadd8"/>' +
    '<path d="M36.4 14.6v11.2M42.2 20.2h-11.6" stroke="#2fbf78" stroke-width="2.4"/>',
  menumanager:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M8.4 12.4h31.2M8.4 24h31.2M8.4 35.6h18.8" stroke="#7ec8e8" stroke-width="2.6"/>' +
    '<circle cx="36.6" cy="35.6" r="3.4" fill="#e2c27a"/>' +
    '<circle cx="35.8" cy="34.8" r="1.1" fill="#f6e7b0"/>',
  sysset:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<circle cx="24" cy="23.2" r="6.6" fill="#7ec8e8" stroke="#d8f2ff" stroke-width="1.4"/>' +
    '<circle cx="24" cy="23.2" r="3.2" fill="#0d5274"/>' +
    '<path d="M24 6.4v5M24 35v5M6.4 23.2h5M36.6 23.2h5M10.6 10.6l3.5 3.5M33.9 33.9l3.5 3.5M10.6 35.8l3.5-3.5M33.9 12.5l3.5-3.5" stroke="#d8f2ff" stroke-width="2.2"/>',
  timing:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<circle cx="24" cy="23.2" r="16.2" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.5"/>' +
    '<circle cx="24" cy="23.2" r="12.8" fill="#0d5274"/>' +
    '<circle cx="24" cy="23.2" r="12.8" fill="none" stroke="#7ec8e8" stroke-width="1.2" opacity="0.4"/>' +
    '<path d="M24 13.2v11.2l6.8 3.8" stroke="#e2c27a" stroke-width="2.4"/>' +
    '<circle cx="24" cy="23.2" r="2" fill="#e2c27a"/>',
  wave:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M4.8 22.8c4.8-8 9.6-8 14.4 0s9.6 8 14.4 0 6.4-6 9.6-4" stroke="#2fbf78" stroke-width="2.6"/>' +
    '<path d="M4.8 33.2c4.8-8 9.6-8 14.4 0s9.6 8 14.4 0 6.4-6 9.6-4" stroke="#7ec8e8" stroke-width="2.4"/>',
  video:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M30.4 13.6l3.2-1.6v18.4l-3.2 1.8z" fill="#073a56"/>' +
    '<rect x="5.2" y="12.2" width="25.2" height="23.2" rx="2.6" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M5.2 12.2h25.2l-2 2.2H7.2z" fill="#b6e9ff" opacity="0.45"/>' +
    '<path d="M30.4 19.2l12.4-6.4v22.2L30.4 28.4z" fill="#7ec8e8" stroke="#d8f2ff" stroke-width="1.2"/>' +
    '<path d="M30.4 19.2l12.4-6.4v3.6L30.4 21.6z" fill="#d8f4ff"/>' +
    '<circle cx="14.2" cy="20.4" r="2.1" fill="#d46570"/>',
  chart:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M6.8 38.4h34.4" stroke="#d8f2ff" stroke-width="2"/>' +
    '<path d="M10 32.4l7.6-9.6 6.4 5.6 10.4-14.4" stroke="#7ec8e8" stroke-width="2.4"/>' +
    '<circle cx="17.6" cy="22.8" r="2.4" fill="#e2c27a"/>' +
    '<circle cx="24" cy="28.4" r="2.4" fill="#2fbf78"/>' +
    '<circle cx="34.4" cy="14" r="2.4" fill="#d46570"/>',
  alert:
    '<ellipse cx="24" cy="44.8" rx="14" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M24 6.4L5.2 39.6h37.6z" fill="#8a6420" stroke="#e2c27a" stroke-width="1.4"/>' +
    '<path d="M24 6.4l18.8 33.2-4.4.1L24 11.2z" fill="#c9a24a"/>' +
    '<path d="M24 16.8v9.2" stroke="#fff" stroke-width="2.6"/>' +
    '<circle cx="24" cy="32.2" r="1.8" fill="#fff"/>',
  device:
    '<ellipse cx="24" cy="44.8" rx="12" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M32.8 6.2l3.2-1.6v36.4l-3.2 1.8z" fill="#073a56"/>' +
    '<rect x="14.4" y="4.6" width="18.4" height="38" rx="3.2" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M14.4 4.6h18.4l-2 2.2H16.4z" fill="#b6e9ff" opacity="0.5"/>' +
    '<circle cx="24" cy="14.2" r="3.1" fill="#d46570"/>' +
    '<circle cx="24" cy="24" r="3.1" fill="#e2c27a"/>' +
    '<circle cx="24" cy="33.8" r="3.1" fill="#2fbf78"/>',
  signal:
    '<ellipse cx="24" cy="44.8" rx="12" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M31.6 5.8l3-1.5v29.4l-3 1.7z" fill="#06283c"/>' +
    '<rect x="16.4" y="4.4" width="15.2" height="30.4" rx="4.2" fill="#0d5274" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M16.4 4.4h15.2l-1.8 2H18.2z" fill="#8fd4f0" opacity="0.35"/>' +
    '<circle cx="24" cy="12.2" r="3.2" fill="#d46570"/>' +
    '<circle cx="24" cy="20.2" r="3.2" fill="#e2c27a"/>' +
    '<circle cx="24" cy="28.2" r="3.2" fill="#2fbf78"/>' +
    '<path d="M24 34.8v8.2" stroke="#d8f2ff" stroke-width="2.2"/>',
  cross:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M18.6 5.2v37.6M29.4 5.2v37.6M5.2 18.6h37.6M5.2 29.4h37.6" stroke="#7ec8e8" stroke-width="2.4"/>' +
    '<circle cx="24" cy="24" r="4.2" fill="#2fbf78" stroke="#d8f2ff" stroke-width="1.1"/>' +
    '<circle cx="23.2" cy="23.2" r="1.3" fill="#8af0b8"/>',
  region:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M24 5.2l15.2 6.6v10.2c0 9.4-6.6 15.8-15.2 20.6C14.8 37.8 8.2 31.4 8.2 22V11.8z" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M24 5.2l15.2 6.6-15.2 6.2L8.2 11.8z" fill="#7ec8e8"/>' +
    '<path d="M16.8 24.2l4.8-5.6 4 4.8 6.2-7.6" stroke="#2fbf78" stroke-width="2.3"/>',
  history:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<circle cx="25.2" cy="24.6" r="14.8" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.5"/>' +
    '<circle cx="25.2" cy="24.6" r="11.4" fill="#0d5274"/>' +
    '<path d="M8.4 14.8v8.4h8.4" stroke="#d8f2ff" stroke-width="2.2"/>' +
    '<path d="M25.2 16.4v8.2l5.8 3.4" stroke="#e2c27a" stroke-width="2.3"/>' +
    '<circle cx="25.2" cy="24.6" r="1.8" fill="#e2c27a"/>',
  settings:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M8.4 14.2h31.2M8.4 24h31.2M8.4 33.8h31.2" stroke="#7ec8e8" stroke-width="2.6"/>' +
    '<circle cx="17.4" cy="14.2" r="3.3" fill="#d8f2ff"/>' +
    '<circle cx="30.6" cy="24" r="3.3" fill="#e2c27a"/>' +
    '<circle cx="14.8" cy="33.8" r="3.3" fill="#2fbf78"/>',
  user:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<circle cx="24" cy="14.6" r="7" fill="#7ec8e8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<circle cx="22.4" cy="13" r="2.1" fill="#e4f7ff" opacity="0.45"/>' +
    '<path d="M9.2 40.4v-3.6A8.2 8.2 0 0117.4 28.6h13.2a8.2 8.2 0 018.2 8.2v3.6z" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M9.2 36.8A8.2 8.2 0 0117.4 28.6h13.2a8.2 8.2 0 015.2 1.8L9.2 40.4z" fill="#3aadd8"/>',
  shield:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M24 5.8l14.4 6.2v10c0 8.2-6.2 13.8-14.4 17.6C15.8 35.8 9.6 30.2 9.6 22V12z" fill="#1a6fa8" stroke="#d8f2ff" stroke-width="1.3"/>' +
    '<path d="M24 5.8l14.4 6.2-14.4 5.8L9.6 12z" fill="#7ec8e8"/>' +
    '<path d="M17.6 24.4l3.8 3.8 7.4-7.8" stroke="#2fbf78" stroke-width="2.4"/>',
  list:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M16.4 12.4h24M16.4 24h24M16.4 35.6h24" stroke="#7ec8e8" stroke-width="2.6"/>' +
    '<circle cx="9.4" cy="12.4" r="2.6" fill="#d8f2ff"/>' +
    '<circle cx="9.4" cy="24" r="2.6" fill="#e2c27a"/>' +
    '<circle cx="9.4" cy="35.6" r="2.6" fill="#2fbf78"/>',
  grid:
    '<ellipse cx="24" cy="44.8" rx="13" ry="2.4" fill="#02141e" opacity="0.42"/>' +
    '<path d="M21.6 8.2l2.6-1.4v12.4l-2.6 1.5z" fill="#0d5274"/>' +
    '<rect x="8.2" y="6.8" width="13.4" height="13.4" rx="2" fill="#7ec8e8"/>' +
    '<path d="M8.2 6.8h13.4l-1.6 1.8H9.8z" fill="#e4f7ff" opacity="0.5"/>' +
    '<path d="M39.4 8.2l2.6-1.4v12.4l-2.6 1.5z" fill="#8a6a28"/>' +
    '<rect x="26" y="6.8" width="13.4" height="13.4" rx="2" fill="#e2c27a"/>' +
    '<path d="M39.4 26.2l2.6-1.4v12.4l-2.6 1.5z" fill="#0a4a68"/>' +
    '<rect x="8.2" y="24.8" width="13.4" height="13.4" rx="2" fill="#2fbf78"/>' +
    '<rect x="26" y="24.8" width="13.4" height="13.4" rx="2" fill="#1a6fa8"/>',
}

/* 菜单名定制图标（优先于通用关键词） */
const NAME_ICON_PATTERNS = [
  [/移动特勤/, 'mobileVip'],
  [/特情|特勤/, 'vipPlan'],
  [/自适应/, 'adaptive'],
  [/可变车道/, 'variableLane'],
  [/临时方案/, 'tempPlan'],
  [/固化方案/, 'fixedPlan'],
  [/干线协调/, 'arterial'],
  [/区域协调/, 'areaCoord'],
  [/统计分析/, 'statChart'],
]

function menuIconKey(menu) {
  const code = String(menu.menu_code || '')
  const name = String(menu.menu_name || '')
  const codeMap = {
    WEB_HOME: 'home', WEB_ROADSET: 'target', WEB_ROADNETWORKSET: 'network',
    WEB_ROADMANAGER: 'roadmanager', WEB_COMMSET: 'commset', WEB_REGIONCONF: 'regionconf',
    WEB_ROADLINECONF: 'roadline', WEB_ROADSECTION: 'roadsection', WEB_ROLEMANAGER: 'rolemanager',
    WEB_USERMANAGER: 'usermanager', WEB_MENUMANAGER: 'menumanager', WEB_SYSSET: 'sysset',
  }
  if (codeMap[code]) return codeMap[code]
  for (const [re, key] of NAME_ICON_PATTERNS) {
    if (re.test(name)) return key
  }
  if (/首页|总览|工作台/.test(name)) return 'home'
  if (/配时|方案|计划|调度/.test(name)) return 'timing'
  if (/绿波|协调|联动/.test(name)) return 'wave'
  if (/监控|视频|摄像/.test(name)) return 'video'
  if (/流量|统计|报表|分析|态势/.test(name)) return 'chart'
  if (/告警|报警|预警|事件/.test(name)) return 'alert'
  if (/信号机|通信机|设备|设施/.test(name)) return 'device'
  if (/控制|指挥/.test(name)) return 'signal'
  if (/路口/.test(name)) return 'cross'
  if (/区域|片区/.test(name)) return 'region'
  if (/日志|记录|历史/.test(name)) return 'history'
  if (/用户/.test(name)) return 'user'
  if (/角色|权限/.test(name)) return 'shield'
  if (/菜单/.test(name)) return 'list'
  if (/设置|配置|参数|管理/.test(name)) return 'settings'
  return 'grid'
}

function menuIconPath(menu) {
  return MENU_ICONS[menuIconKey(menu)] || MENU_ICONS.grid
}

async function loadSubsystemMeta() {
  const subsystemId = route.params.id
  try {
    const res = await dbList('sys_subsystem', { subsystem_id: subsystemId })
    if (res.rows && res.rows.length > 0) {
      subsystemName.value = res.rows[0].subsystem_name
    }
  } catch (err) {
    console.warn('[信号控制] 加载子系统名称失败:', err.message || err)
  }
  if (!subsystemName.value) {
    const cached = userStore.state.subsystems.find(s => String(s.subsystem_id) === String(subsystemId))
    subsystemName.value = cached?.subsystem_name || '智能信号控制系统'
  }
  document.title = subsystemName.value
}

async function loadAreaTree() {
  try {
    const res = await dbTree('sys_area', { status: '1' })
    if (res.rows && res.rows.length) {
      areaTree.value = filterAreaTree(res.rows.map(normalizeArea), userStore.state.areas)
      return
    }
  } catch (err) {
    console.warn('[信号控制] 区域 tree 接口不可用，回退 list:', err.message || err)
  }
  let source = userStore.state.areas.length ? userStore.state.areas : null
  if (!source) {
    try {
      const res = await dbList('sys_area', { status: '1' })
      source = filterAreaRows(res.rows || [], userStore.state.areas)
    } catch (err) {
      console.warn('[信号控制] 区域表加载失败:', err.message || err)
    }
  }
  areaTree.value = source && source.length ? buildAreaTree(source) : []
}

async function loadIntersections() {
  try {
    const [interRes, basicRes] = await Promise.all([
      dbList('biz_intersection', {}),
      dbList('biz_intersection_basic', {}),
    ])
    const coordMap = new Map()
    ;(basicRes.rows || []).forEach(r => {
      const lng = parseFloat(r.longitude)
      const lat = parseFloat(r.latitude)
      if (isFinite(lng) && isFinite(lat)) coordMap.set(String(r.intersection_id), [lng, lat])
    })
    coords.value = coordMap
    intersections.value = filterIntersections(interRes.rows || [], userStore.state.areas)
  } catch (err) {
    console.warn('[信号控制] 路口数据加载失败:', err.message || err)
    intersections.value = []
    coords.value = new Map()
  }
}

/* ===== 地图 ===== */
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

function intersectionFeatures() {
  return intersections.value
    .map(r => {
      const id = String(r.intersection_id)
      const coord = coords.value.get(id)
      if (!coord) return null
      const online = onlineMap.get(String(r.intersection_no ?? '')) ?? 0
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coord },
        properties: {
          intersection_id: id,
          name: r.intersection_name || '未命名路口',
          online: Number(online),
        },
      }
    })
    .filter(Boolean)
}

function applyIntersectionLayer() {
  if (!map || !styleReady) return
  const data = { type: 'FeatureCollection', features: intersectionFeatures() }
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

  popup = new maplibregl.Popup({
    closeButton: false,
    closeOnClick: false,
    className: 'tech-popup',
  })

  /* 地图 hover → 树行高亮 + popup 显示路口名称 */
  let popupAdded = false
  map.on('mouseenter', 'intersection-points', (e) => {
    map.getCanvas().style.cursor = 'pointer'
    if (e.features.length > 0) {
      const props = e.features[0].properties
      hoveredId.value = props.intersection_id
      const coords = e.features[0].geometry.coordinates.slice()
      if (!popupAdded) {
        popup.setLngLat(coords).setHTML(`<span>${props.name}</span>`).addTo(map)
        popupAdded = true
      } else {
        popup.setLngLat(coords).setHTML(`<span>${props.name}</span>`)
      }
    }
  })
  map.on('mouseleave', 'intersection-points', () => {
    map.getCanvas().style.cursor = ''
    hoveredId.value = null
    if (popupAdded) {
      popup.remove()
      popupAdded = false
    }
  })

  /* 双击路口点位 → 打开渠化图子窗口 */
  map.on('dblclick', 'intersection-points', onMapDblClick)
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
      if (style.glyphs) style.glyphs = style.glyphs.replace(/^\//, '/map/')
      if (style.sprite) style.sprite = style.sprite.replace(/^\//, '/map/')
    } catch (err) {
      console.warn('[信号控制] 加载 style.json 失败，使用默认样式:', err.message || err)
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

  map = new maplibregl.Map({
    container: mapContainer.value,
    style,
    center: mapCfg.center,
    zoom: mapCfg.zoom,
    ...(mapCfg.minZoom != null ? { minZoom: mapCfg.minZoom } : {}),
    ...(mapCfg.maxZoom != null ? { maxZoom: mapCfg.maxZoom } : {}),
    attributionControl: false,
  })

  map.on('error', (e) => {
    console.warn('[MapLibre]', e.error?.message || e)
  })

  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 120 }), 'bottom-left')
  /* 双击留给渠化图子窗口，禁用地图双击缩放 */
  map.doubleClickZoom.disable()

  map.on('load', () => {
    styleReady = true
    if (!map.hasImage('icon-intersection-online')) {
      map.addImage('icon-intersection-online', makeIntersectionIcon('#00e676', 'rgba(0, 230, 118, 0.45)'), { pixelRatio: 2 })
    }
    if (!map.hasImage('icon-intersection-offline')) {
      map.addImage('icon-intersection-offline', makeIntersectionIcon('#78828f', 'rgba(120, 130, 143, 0.35)'), { pixelRatio: 2 })
    }
    applyIntersectionLayer()
  })
}

/* ===== 树 ↔ 地图联动 ===== */
function onSelectIntersection(intersection) {
  selectedId.value = intersection.intersection_id
  const coord = coords.value.get(String(intersection.intersection_id))
  if (!map || !coord) {
    toast('该路口未配置经纬度，无法在地图定位', 'warn')
    return
  }
  map.flyTo({ center: coord, zoom: Math.max(map.getZoom(), 14), duration: 1.2 })
  if (popup) {
    popup.setLngLat(coord)
      .setHTML(`<span>${intersection.intersection_name || '未命名路口'}</span>`).addTo(map)
  }
}

/* 路口监视子窗口：仅传 iid/名称；渠化由图窗口自行读库回显（无渠化则空白） */
const PANEL_DEMO = true   /* ws-adapter 通道层演示模式（占位 WS 不建真实连接） */
function openPanel(intersection) {
  const iid = intersection.intersection_id
  if (iid == null) return
  openIntersectionPanel({
    iid,
    name: intersection.intersection_name || '未命名路口',
    staticData: null,
  })
}

function onMapDblClick(e) {
  e.preventDefault()
  const f = e.features && e.features[0]
  if (!f) return
  const hit = intersections.value.find(
    (x) => String(x.intersection_id) === String(f.properties.intersection_id)
  )
  if (hit) openPanel(hit)
}

function onToggleFavorite(intersection) {
  const added = toggleFavorite(intersection.intersection_id)
  toast(added ? `已收藏「${intersection.intersection_name || '未命名路口'}」` : '已取消收藏', 'success')
}

function goBack() {
  window.close()
  router.push('/cockpit')
}

const statsReady = computed(() => !loading.value)

/* 切回首页时恢复地图尺寸：v-show 隐藏期间容器尺寸为 0，需重新计算画布 */
watch(isHomeActive, async (home) => {
  if (!home || !map) return
  await nextTick()
  map.resize()
})

/* 诊断：推送里的路口编号若匹配不到任何路口记录，界面不会变化——控制台警告便于排查
   （center 推送的编号口径需与 biz_intersection.intersection_no 完全一致） */
function warnUnmatchedInterNo(rows) {
  if (!Array.isArray(rows) || !intersections.value.length) return
  const known = new Set(intersections.value.map(r => String(r.intersection_no ?? '')))
  const miss = rows
    .filter(Array.isArray)
    .map(r => String(r[0]))
    .filter(no => no && !known.has(no))
  if (miss.length) {
    console.warn('[在线态] 推送的路口编号未匹配到任何路口记录（界面不会变化），请核对编号口径:', miss)
  }
}

onMounted(async () => {
  loadSubsystemMeta()
  loadMenus()
  connectMaster()
  setDemoMode(PANEL_DEMO)
  /* 兜底启动在线态 WS（幂等）：本窗口经 window.open 打开时若应用级启动遗漏
     （无凭据时静默跳过），页面挂载再触发一次；WS 应用级常驻，页面卸载不停止 */
  startInterStatusWs()
  /* 在线态推送：权威表已在模块内合并，这里只需重画地图 geojson 图层；
     树统计/状态点绑定响应式权威表经 computed 自动更新 */
  unsubInterStatus = subscribeInterStatus((rows) => {
    warnUnmatchedInterNo(rows)
    applyIntersectionLayer()
  })
  /* 跨窗口地图样式广播：其它窗口保存样式后，本窗口读取最新样式并重建地图 */
  unsubStyleSignal = subscribeMapStyleSignal(async () => {
    try {
      const st = await readSavedStyleContent()
      if (!st) return
      userStore.setMapStyle(st)
      if (map) {
        try { map.remove() } catch { /* 旧地图销容错 */ }
        map = null
        styleReady = false
        await initMap()
        applyIntersectionLayer()
      }
    } catch { /* 忽略：保持当前样式 */ }
  })
  await nextTick()
  await Promise.all([loadAreaTree(), loadIntersections()])
  await initMap()
  loading.value = false
  applyIntersectionLayer()
})

onUnmounted(() => {
  if (toastTimer) clearTimeout(toastTimer)
  disconnectMaster()
  if (unsubInterStatus) { unsubInterStatus(); unsubInterStatus = null }
  if (unsubStyleSignal) { unsubStyleSignal(); unsubStyleSignal = null }
  /* WS 为应用级常驻，页面卸载不停止连接（下一个页面继续收推送更新权威表） */
  if (map) {
    map.remove()
    map = null
  }
})
</script>

<template>
  <div class="signal-page">
    <header class="signal-header">
      <div class="header-left">
        <button class="back-btn" @click="goBack">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
          <span>返回</span>
        </button>
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 26 40" fill="none">
            <rect x="4" y="3" width="18" height="26" rx="6" fill="rgba(2,26,20,0.55)" stroke="rgba(190,255,220,0.9)" stroke-width="1.6" />
            <circle cx="13" cy="10" r="3.4" fill="#ff5b5b" opacity="0.85" />
            <circle cx="13" cy="16" r="3.4" fill="#ffd24d" opacity="0.85" />
            <circle cx="13" cy="22" r="3.4" fill="#3df58f" />
            <path d="M13 29v9" stroke="rgba(190,255,220,0.8)" stroke-width="2" stroke-linecap="round" />
          </svg>
        </span>
        <div class="title-block">
          <h1 class="signal-title">{{ subsystemName }}</h1>
          <p class="signal-sub">INTELLIGENT SIGNAL CONTROL</p>
        </div>
      </div>

      <nav class="top-menu" aria-label="功能菜单">
        <div class="top-menu-inner">
          <div v-for="menu in menuTree" :key="menu.menu_id" class="top-menu-wrap">
            <button
              class="top-menu-item"
              :class="{ active: activeMenu === menu.menu_id, open: expandedMenus.has(menu.menu_id) }"
              type="button"
              @click="selectMenu(menu)"
            >
              <svg class="tm-icon" viewBox="0 0 48 48" fill="none" stroke-linecap="round" stroke-linejoin="round" shape-rendering="geometricPrecision" aria-hidden="true" v-html="menuIconPath(menu)"></svg>
              <span class="tm-label">{{ menu.menu_name }}</span>
              <svg
                v-if="menu.children.length > 0"
                class="tm-caret"
                :class="{ expanded: expandedMenus.has(menu.menu_id) }"
                viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            <transition name="dropdown">
              <div v-if="menu.children.length > 0 && expandedMenus.has(menu.menu_id)" class="tm-dropdown" role="menu">
                <button
                  v-for="child in menu.children"
                  :key="child.menu_id"
                  class="tm-sub-item"
                  :class="{ active: activeMenu === child.menu_id }"
                  type="button"
                  role="menuitem"
                  @click.stop="selectMenu(child)"
                >
                  <svg class="tm-sub-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" v-html="menuIconPath(child)"></svg>
                  <span>{{ child.menu_name }}</span>
                </button>
              </div>
            </transition>
          </div>
        </div>
      </nav>

      <div class="header-right">
        <span class="user-tag">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" class="tag-icon">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
            <circle cx="12" cy="7" r="4" />
          </svg>
          <span>{{ userStore.state.realname }}</span>
        </span>
      </div>
    </header>

    <div class="signal-body">
      <div class="content-area">
        <aside class="tree-side" v-show="isHomeActive && !isSpecialDutyActive" aria-label="路口树面板">
          <span class="frame-corner tl"></span>
          <span class="frame-corner tr"></span>
          <span class="frame-corner bl"></span>
          <span class="frame-corner br"></span>
          <div class="tree-side-title">
            <span class="title-mark" aria-hidden="true"></span>
            <span class="tree-side-label">路口总览</span>
            <span class="title-line" aria-hidden="true"></span>
          </div>
          <IntersectionTreePanel
            :intersections="treeIntersections"
            :area-tree="areaTree"
            :favorites="favorites"
            :loading="loading"
            :selected-id="selectedId"
            :hovered-id="hoveredId"
            @select="onSelectIntersection"
            @toggle-favorite="onToggleFavorite"
            @node-dblclick="openPanel"
          />
        </aside>

        <main class="map-area">
          <span class="frame-corner tl"></span>
          <span class="frame-corner tr"></span>
          <span class="frame-corner bl"></span>
          <span class="frame-corner br"></span>
          <div v-if="loading" class="map-loading" role="status" aria-label="地图加载中">
            <div class="loading-ring"></div>
            <span>加载路口数据...</span>
          </div>
          <div ref="mapContainer" class="map-container"></div>
          <div v-if="statsReady && !isSpecialDutyActive" class="map-hint" aria-hidden="true">
            <span class="hint-dot hint-dot-on"></span><span>在线</span>
            <span class="hint-dot hint-dot-off"></span><span>离线</span>
          </div>
        </main>

        <SpecialDutyPanel
          v-if="isSpecialDutyActive"
          :map="map"
          :intersections="intersections"
          :coords="coords"
          @toast="onSpecialDutyToast"
        />

        <div v-show="!isHomeActive && !isSpecialDutyActive" class="wip-panel" role="status">
          <div class="wip-icon" aria-hidden="true">
            <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="6" y="10" width="36" height="26" rx="3" />
              <path d="M6 18h36" opacity="0.5" />
              <circle cx="12" cy="14" r="1.2" />
              <circle cx="17" cy="14" r="1.2" />
              <path d="M16 26l4 4 6-8" />
            </svg>
          </div>
          <h3 class="wip-title">{{ activeMenuName }}</h3>
          <p class="wip-desc">建设中</p>
        </div>
      </div>
    </div>

    <transition name="toast-fade">
      <div v-if="toastVisible" class="signal-toast" :class="'toast-' + toastType" role="status">
        <svg v-if="toastType === 'success'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 6L9 17l-5-5" />
        </svg>
        <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16.5v.01" />
        </svg>
        <span>{{ toastMsg }}</span>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.signal-page {
  --ink-dim: rgba(158, 214, 246, 0.74);
  --ink-faint: rgba(142, 200, 236, 0.52);
  --line: rgba(96, 216, 255, 0.18);
  --line-strong: rgba(111, 216, 255, 0.42);

  position: relative;
  width: 100%; height: 100%;
  display: flex; flex-direction: column;
  overflow: hidden;
  font-family: 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif;
  color: #e4f4ff;
  /* 深青蓝渐变 + 青色高光：与平台总主页同一视觉语言 */
  background:
    radial-gradient(1100px 560px at 50% -14%, rgba(64, 196, 255, 0.15), transparent 60%),
    radial-gradient(880px 560px at 50% 112%, rgba(22, 116, 190, 0.15), transparent 62%),
    linear-gradient(180deg, #041624 0%, #062a3f 42%, #083a55 72%, #04182b 100%);
}
.signal-page::before {
  content: '';
  position: absolute; inset: 0; pointer-events: none; z-index: 0;
  background:
    linear-gradient(rgba(255, 255, 255, 0.02) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.02) 1px, transparent 1px);
  background-size: 56px 56px;
  mask-image: radial-gradient(ellipse at 50% 18%, rgba(0, 0, 0, 0.5), transparent 78%);
}

.signal-header {
  position: relative; z-index: 20;
  display: flex; align-items: stretch; justify-content: space-between;
  gap: 14px;
  padding: 0 16px; height: 90px; flex-shrink: 0;
  background: linear-gradient(180deg, rgba(7, 34, 56, 0.92), rgba(5, 24, 42, 0.7));
  border-bottom: 1px solid rgba(96, 216, 255, 0.16);
  backdrop-filter: blur(8px);
}
.signal-header::after {
  content: '';
  position: absolute; left: 50%; bottom: -1px; transform: translateX(-50%);
  width: 46%; height: 1px;
  background: linear-gradient(90deg, transparent, rgba(111, 216, 255, 0.55), transparent);
  pointer-events: none;
}
.header-left { display: flex; align-items: center; gap: 12px; flex-shrink: 0; min-width: 0; }
.back-btn {
  display: flex; align-items: center; gap: 5px;
  height: 32px; padding: 0 14px;
  background: linear-gradient(180deg, rgba(10, 52, 88, 0.82), rgba(6, 30, 54, 0.86));
  border: 1px solid var(--line);
  border-radius: 4px;
  color: #dff3ff; font-size: 13px; font-family: inherit; cursor: pointer;
  transition: border-color 0.25s ease, background 0.25s ease, transform 0.25s ease;
}
.back-btn:hover {
  border-color: rgba(96, 216, 255, 0.5);
  background: linear-gradient(180deg, rgba(14, 70, 112, 0.9), rgba(8, 40, 68, 0.92));
  transform: translateY(-1px);
}
.back-btn:focus-visible { outline: 2px solid #b7e7ff; outline-offset: 2px; }
.back-btn svg { width: 14px; height: 14px; }
.brand-mark {
  width: 38px; height: 38px; flex-shrink: 0;
  display: grid; place-items: center;
  border-radius: 50%;
  background: radial-gradient(circle at 32% 28%, rgba(96, 240, 168, 0.3), rgba(8, 52, 44, 0.85) 62%, rgba(4, 30, 40, 0.96));
  border: 1px solid rgba(82, 232, 160, 0.6);
  box-shadow: 0 4px 12px rgba(2, 14, 26, 0.5);
}
.brand-mark svg { width: 17px; height: 26px; }
.title-block { min-width: 0; }
.signal-title {
  margin: 0;
  font-size: 22px; font-weight: 700; color: #f3fbff;
  letter-spacing: 2px; white-space: nowrap; line-height: 1.2;
  overflow: hidden; text-overflow: ellipsis;
}
.signal-sub {
  margin: 2px 0 0;
  color: var(--ink-faint);
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 9px; letter-spacing: 2.5px; white-space: nowrap;
}
.header-right { display: flex; align-items: center; gap: 12px; flex-shrink: 0; }
.user-tag {
  display: flex; align-items: center; gap: 7px;
  height: 32px; padding: 0 14px; border-radius: 4px;
  font-size: 13px; color: #f2fbff;
  background: linear-gradient(180deg, rgba(10, 52, 88, 0.82), rgba(6, 30, 54, 0.86));
  border: 1px solid var(--line);
  box-shadow: 0 4px 12px rgba(2, 14, 28, 0.35);
}
.tag-icon { width: 14px; height: 14px; color: #8fd9ff; }

.signal-body { flex: 1; display: flex; overflow: hidden; position: relative; z-index: 1; }

/* ===== 顶部功能菜单：图标在上、名称在下 ===== */
.top-menu {
  position: relative; z-index: 25; flex: 1; min-width: 0;
}
.top-menu-inner {
  display: flex; align-items: stretch; justify-content: center; gap: 0;
  width: 100%; height: 100%;
  overflow-x: auto;
}
.top-menu-inner::-webkit-scrollbar { height: 0; }

.top-menu-wrap {
  position: relative; flex: 1 1 0;
  min-width: 62px; max-width: 108px;
  height: 100%;
}

.top-menu-item {
  position: relative;
  width: 100%; height: 100%;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 4px;
  padding: 8px 2px 7px;
  overflow: visible;
  background: none;
  border: none;
  cursor: pointer;
  font-family: inherit;
  color: #d7ecfa;
  white-space: nowrap;
}
.top-menu-item:hover { color: #ffffff; background: rgba(56, 176, 220, 0.08); }
.top-menu-item.active {
  color: #8fecff;
  background: rgba(56, 176, 220, 0.18);
}
.top-menu-item.active::after {
  content: '';
  position: absolute; left: 16%; right: 16%; bottom: 0; height: 3px;
  border-radius: 2px 2px 0 0;
  background: #56c8ff;
}
.top-menu-item:focus-visible { outline: 2px solid #3aa4d4; outline-offset: -3px; }
.tm-icon {
  width: 40px; height: 40px; flex-shrink: 0; overflow: visible;
  filter:
    drop-shadow(1.5px 2px 0 #083044)
    drop-shadow(3px 5px 0 #02141c)
    drop-shadow(0 7px 4px rgba(2, 16, 28, 0.48));
}
.tm-label {
  font-size: 13px; font-weight: 600; line-height: 1.15;
  letter-spacing: 0; color: inherit;
}
.top-menu-item.active .tm-label { font-weight: 700; }
.top-menu-item:hover .tm-icon { transform: translateY(-2px); }
.top-menu-item.active .tm-icon {
  transform: translateY(-2px) scale(1.08);
  filter:
    drop-shadow(1.5px 2px 0 #083044)
    drop-shadow(3px 5px 0 #02141c)
    drop-shadow(0 7px 4px rgba(2, 16, 28, 0.48))
    drop-shadow(0 0 1px #8fecff);
}
.tm-caret {
  position: absolute; top: 6px; right: 2px;
  width: 9px; height: 9px; color: var(--ink-faint);
  transition: transform 0.2s;
}
.tm-caret.expanded { transform: rotate(180deg); }

/* 下拉子菜单 */
.tm-dropdown {
  position: absolute; top: calc(100% + 6px); left: 0; min-width: 156px;
  background: rgba(4, 24, 48, 0.96);
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  padding: 4px;
  z-index: 40;
  box-shadow: 0 10px 28px rgba(2, 12, 24, 0.5);
}
.tm-sub-item {
  display: flex; align-items: center; gap: 8px;
  width: 100%; box-sizing: border-box;
  padding: 8px 10px;
  background: none; border: none; border-radius: 4px; cursor: pointer;
  font-family: inherit; font-size: 13px; letter-spacing: 0;
  color: var(--ink-dim);
  text-align: left; white-space: nowrap;
  transition: background-color 0.2s ease, color 0.2s ease;
}
.tm-sub-item:hover { background: rgba(96, 216, 255, 0.1); color: #f2fbff; }
.tm-sub-item.active { background: rgba(96, 216, 255, 0.14); color: #f2fbff; }
.tm-sub-item:focus-visible { outline: 2px solid #3aa4d4; }
.tm-sub-icon { width: 14px; height: 14px; flex-shrink: 0; }

.dropdown-enter-active, .dropdown-leave-active { transition: all 0.22s ease; transform-origin: top; }
.dropdown-enter-from, .dropdown-leave-to { opacity: 0; transform: translateY(-6px) scaleY(0.92); }

/* ===== 内容区（菜单下方） ===== */
.content-area {
  flex: 1; display: flex; overflow: hidden; position: relative;
  min-width: 0;
}

/* ===== 建设中面板 ===== */
.wip-panel {
  flex: 1;
  display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 8px;
  background: transparent;
}
.wip-icon { width: 48px; height: 48px; color: #6a90a6; }
.wip-title {
  margin: 0; font-size: 16px; font-weight: 600;
  color: #d5e6f0; letter-spacing: 2px;
}
.wip-desc { margin: 0; font-size: 13px; color: #8eacbf; letter-spacing: 3px; }

/* ===== 左侧路口树（科技面板：细线 + 角标，与总主页一致） ===== */
.tree-side {
  position: relative;
  width: 320px; flex-shrink: 0; margin: 12px 0 12px 12px;
  background: linear-gradient(175deg, rgba(9, 36, 60, 0.72), rgba(5, 22, 38, 0.78));
  border: 1px solid var(--line);
  border-radius: 6px;
  backdrop-filter: blur(8px);
  box-shadow: 0 8px 24px rgba(2, 12, 24, 0.32);
  display: flex; flex-direction: column;
  overflow: hidden; z-index: 10;
}
.frame-corner {
  position: absolute; width: 12px; height: 12px; z-index: 2; pointer-events: none;
  border: 0 solid rgba(111, 216, 255, 0.45);
}
.frame-corner.tl { top: -1px; left: -1px; border-top-width: 1px; border-left-width: 1px; }
.frame-corner.tr { top: -1px; right: -1px; border-top-width: 1px; border-right-width: 1px; }
.frame-corner.bl { bottom: -1px; left: -1px; border-bottom-width: 1px; border-left-width: 1px; }
.frame-corner.br { bottom: -1px; right: -1px; border-bottom-width: 1px; border-right-width: 1px; }
.tree-side-title {
  display: flex; align-items: center; gap: 10px;
  padding: 12px 14px 10px; flex-shrink: 0;
  border-bottom: 1px solid rgba(96, 216, 255, 0.12);
}
.title-mark {
  width: 3px; height: 13px; border-radius: 1px;
  background: linear-gradient(180deg, #6fd8ff, #2f9cff);
  flex-shrink: 0;
}
.tree-side-label {
  font-size: 14px; color: #ecf8ff;
  letter-spacing: 3px; font-weight: 600;
  white-space: nowrap;
}
.title-line {
  flex: 1; height: 1px;
  background: linear-gradient(90deg, rgba(111, 216, 255, 0.28), transparent);
}

/* ===== 地图区 ===== */
.map-area {
  flex: 1; position: relative; overflow: hidden;
  margin: 12px;
  border: 1px solid var(--line);
  border-radius: 6px;
  z-index: 5;
}
.map-container {
  width: 100%; height: 100%;
  /* 深青蓝渐变 + 青色高光：深色风格（透明底）透出该渐变；原始样式为不透明底自动覆盖 */
  background:
    radial-gradient(1100px 620px at 28% 16%, rgba(64, 200, 255, 0.12), transparent 60%),
    radial-gradient(900px 560px at 86% 92%, rgba(24, 130, 220, 0.14), transparent 62%),
    linear-gradient(178deg, #041624 0%, #062a3f 44%, #083a55 74%, #04182b 100%);
}

.map-loading {
  position: absolute; inset: 0; z-index: 30;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
  background: rgba(4, 28, 44, 0.72);
  font-size: 13px; color: #c5d7e4; letter-spacing: 2px;
}
.loading-ring {
  width: 32px; height: 32px; border-radius: 50%;
  border: 2px solid rgba(143, 212, 239, 0.22);
  border-top-color: #8fd4ef;
  animation: spin 1s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.map-hint {
  position: absolute; left: 12px; bottom: 36px; z-index: 15;
  display: flex; align-items: center; gap: 8px;
  padding: 5px 12px;
  background: rgba(4, 24, 44, 0.72);
  border: 1px solid rgba(96, 216, 255, 0.28);
  border-radius: 4px;
  backdrop-filter: blur(6px);
  font-size: 12px; color: #d5e6f0;
  pointer-events: none;
}
.hint-dot { width: 7px; height: 7px; border-radius: 50%; }
.hint-dot-on { background: #2fbf78; box-shadow: 0 0 5px rgba(47, 191, 120, 0.7); }
.hint-dot-off { background: #7d8b98; }

/* ===== Toast ===== */
.signal-toast {
  position: fixed; top: 84px; left: 50%; transform: translateX(-50%);
  z-index: 100;
  display: flex; align-items: center; gap: 8px;
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 13px; letter-spacing: 0;
  box-shadow: 0 8px 24px rgba(2, 12, 24, 0.45);
}
.signal-toast svg { width: 14px; height: 14px; flex-shrink: 0; }
.toast-success { background: rgba(10, 58, 46, 0.94); color: #d8f6e8; border: 1px solid rgba(61, 220, 145, 0.4); }
.toast-warn { background: rgba(64, 48, 22, 0.94); color: #ffe8c2; border: 1px solid rgba(226, 178, 90, 0.4); }
.toast-fade-enter-active, .toast-fade-leave-active { transition: all 0.3s ease; }
.toast-fade-enter-from, .toast-fade-leave-to { opacity: 0; transform: translateX(-50%) translateY(-10px); }

/* MapLibre dark overrides（与子系统页一致） */
:deep(.maplibregl-ctrl-group) {
  background: #07293f !important;
  border: none !important;
  border-radius: 4px !important;
  box-shadow: inset 0 0 0 1px rgba(126, 200, 232, 0.4) !important;
}
:deep(.maplibregl-ctrl-group button) {
  background-color: transparent !important;
}
:deep(.maplibregl-ctrl-group button span) {
  filter: invert(0.85) sepia(0.4) hue-rotate(165deg) saturate(2);
}
:deep(.maplibregl-ctrl-group button:hover) {
  background-color: rgba(96, 216, 255, 0.14) !important;
}
:deep(.maplibregl-ctrl-scale) {
  background: rgba(7, 41, 63, 0.85) !important;
  color: #d5e6f0 !important;
  border-color: rgba(126, 200, 232, 0.4) !important;
  font-size: 11px !important;
  font-family: inherit !important;
  padding: 2px 6px !important;
  border-radius: 3px !important;
}
:deep(.tech-popup .maplibregl-popup-content) {
  background: rgba(7, 41, 63, 0.96) !important;
  border: none !important;
  border-radius: 4px !important;
  box-shadow: inset 0 0 0 1px rgba(126, 200, 232, 0.5), 0 6px 18px rgba(2, 12, 24, 0.5) !important;
  padding: 7px 12px !important;
  pointer-events: none !important;
}
:deep(.tech-popup .maplibregl-popup-content span) {
  color: #f2fbff !important;
  font-size: 13px !important;
  letter-spacing: 0 !important;
}
:deep(.tech-popup .maplibregl-popup-tip) {
  border-top-color: rgba(7, 41, 63, 0.96) !important;
  pointer-events: none !important;
}
:deep(.tech-popup) {
  pointer-events: none !important;
}
:deep(.maplibregl-canvas) {
  outline: none !important;
}

/* ===== 响应式 ===== */
@media (max-width: 900px) {
  .tree-side { width: 240px; }
  :deep(.itree-tabs) { margin: 6px 10px 0; }
  :deep(.itree-search) { margin: 10px 10px; }
  :deep(.itree-stats) { padding: 10px 10px 8px; gap: 6px; }
}
@media (max-width: 640px) {
  .signal-body { flex-direction: column; }
  /* header 内菜单 → 定宽横向滚动 */
  .signal-header { padding: 0 12px; height: 86px; gap: 8px; }
  .back-btn { padding: 5px 10px; }
  .brand-mark { width: 32px; height: 32px; }
  .brand-mark svg { width: 14px; height: 22px; }
  .signal-title { font-size: 16px; letter-spacing: 1px; }
  .signal-sub { display: none; }
  .top-menu-wrap { flex: 0 0 auto; min-width: 0; max-width: 96px; }
  .top-menu-item { padding: 6px 2px 6px; }
  .tm-icon { width: 34px; height: 34px; }
  .tm-label { font-size: 12px; }
  /* 内容区 → 上下布局 */
  .content-area { flex-direction: column; }
  .tree-side {
    width: 100%; max-height: 46%;
    border-right: none;
    margin: 0;
    border-radius: 0;
  }
  .map-area { margin: 0; border-radius: 0; }
  .map-hint { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .back-btn { transform: none; }
}
</style>
