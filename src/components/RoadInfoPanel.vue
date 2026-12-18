<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete, dbTree } from '../utils/request'
import { filterAreaTree, filterAreaRows, filterIntersections } from '../utils/dataPerm'
import { normalizeArea, buildAreaTree } from '../utils/areaTree'
import IntersectionConfigPanel from './IntersectionConfigPanel.vue'
import TransferDialog from './TransferDialog.vue'
import '../styles/admin-panel.css'

const TABLE = 'biz_intersection'
const AREA_TABLE = 'sys_area'
const SIGNAL_TABLE = 'biz_signal_machine'
const COMM_TABLE = 'biz_comm_machine'
/* 经纬度存于 biz_intersection_basic，按 intersection_id 关联 biz_intersection */
const BASIC_TABLE = 'biz_intersection_basic'

const props = defineProps({
  visible: { type: Boolean, default: false },
  areas: { type: Array, default: () => [] },
  /* 在线态表（intersection_no → 0/1，协议 9.4.3 推送）：由 SubsystemPage 传入，
     与地图点位状态同源；默认空 Map = 全部离线 */
  onlineMap: { type: Object, default: () => new Map() },
})
const emit = defineEmits(['close', 'data-changed', 'locate'])

function rowOnline(row) {
  return Number(props.onlineMap.get(String(row.intersection_no ?? '')) ?? 0) === 1
}

/* 点击行（非按钮/输入等交互元素）→ 通知父级地图放大定位到该路口经纬度 */
function onRowClick(row, e) {
  if (e && e.target && e.target.closest('button, input, select, a, label')) return
  emit('locate', row)
}

const rows = ref([])
const demoMode = ref(false)
const loading = ref(false)
const loaded = ref(false)
const areaTree = ref([])
const commMachines = ref([])
/* 已配置经纬度（longitude 且 latitude 非空）的路口 id 集合，控制列表水滴图标显隐 */
const geoIds = ref(new Set())

const areaName = ref('')
const subAreaName = ref('')
const filters = ref({ name: '', geo: '' })
const sort = ref({ key: '', dir: 1 })
const selected = ref(new Set())
const page = ref(1)
const pageSize = 12

const searchCol = ref(null)
const searchInput = ref('')

const modal = ref({ open: false, mode: 'add', form: emptyForm() })
const modalTitle = computed(() => {
  if (modal.value.mode === 'sibling') return '添加兄弟路口'
  if (modal.value.mode === 'add') return '新增路口'
  return '编辑路口'
})
const confirmBox = ref({ open: false, message: '', action: null })

/* ===== 上载/下载（协议 9.4.4 V1.34 / 9.4.5）：弹窗与流程抽取为共享组件 TransferDialog.vue，
 * 与「方案配置页」共用同一条上载/下载路径（渠化/方案两组整组原子勾选、逐表一问一答
 * 5 秒重发×3、上载完成确认落库：渠化逐表 + 方案 9 表整组覆盖；下载方案 9 表事务包裹）。
 * 本面板仅保留入口校验与落库后的列表刷新。 */
const transfer = ref({ open: false, mode: 'upload', row: null })

/* 上载/下载前校验（协议 9.4.4：路口须绑定通信机且在线）：不在线或缺少路口编号时
   拦截并提示，不允许向 center 下发该路口的参数消息 */
function transferBlockedMessage(row, mode) {
  const verb = mode === 'download' ? '下载' : '上载'
  const no = String((row && row.intersection_no) ?? '').trim()
  if (!no) return '该路口缺少路口编号，无法' + verb
  if (!rowOnline(row)) return '路口不在线，无法' + verb
  return ''
}

function openTransfer(row, mode) {
  const blocked = transferBlockedMessage(row, mode)
  if (blocked) {
    toast(blocked, 'error')
    return
  }
  transfer.value = { open: true, mode, row }
}

/* 上载落库完成 → 刷新路口列表并通知父级（地图/在线态等） */
async function onTransferPersisted() {
  await load()
  emit('data-changed')
}

const ipError = ref(false)
const configVisible = ref(false)
const configTarget = ref(null)

/* 兄弟路口：共用同一台信号机（biz_signal_machine），关系记录在 biz_signal_intersection。
   siblingSignalId = 源路口所用信号机 signal_id；siblingDeviceNo = 该信号机设备编号（仅展示）。 */
const siblingSource = ref(null)
const siblingSignalId = ref(null)
const siblingDeviceNo = ref('')

/* 保存结果提示（后端成功/失败反馈） */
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

function emptyForm() {
  return {
    id: null,
    intersection_id: null,
    intersection_name: '',
    ip: '',
    ipParts: ['', '', '', ''],
    signal_port: '',
    intersection_seq: '',
    comm_machine: '',
    remark: '',
    root_area_id: '',
    sub_area_id: '',
    area_id: null,
    area_name: '',
    sub_area_name: '',
  }
}

/* ===== 区域树（7.11 tree，带 list/props/demo 回退） ===== */
function demoAreaTree() {
  const demo = [
    { name: '温江区', subs: ['涌泉街道', '温泉大道一段', '江安路', '花都大道'] },
    { name: '金牛区', subs: ['西安路街道', '抚琴街道', '沙河源街道'] },
    { name: '高新区', subs: ['肖家河街道', '芳草街街道', '桂溪街道'] },
  ]
  let id = 1
  return demo.map((d, i) => {
    const rid = 'demo-a-' + id++
    return {
      area_id: rid,
      parent_id: '0',
      area_name: d.name,
      sort_order: i + 1,
      children: d.subs.map((s, j) => ({
        area_id: 'demo-a-' + id++,
        parent_id: rid,
        area_name: s,
        sort_order: j + 1,
        children: [],
      })),
    }
  })
}

async function fetchAreaTree() {
  try {
    const res = await dbTree(AREA_TABLE, { status: '1' })
    if (res.rows && res.rows.length) return filterAreaTree(res.rows.map(normalizeArea), props.areas)
  } catch (err) {
    console.warn('[路口列表] 区域 tree 接口不可用，回退 list:', err.message || err)
  }
  let source = props.areas && props.areas.length ? props.areas : null
  if (!source) {
    try {
      const res = await dbList(AREA_TABLE, { status: '1' })
      source = filterAreaRows(res.rows || [], props.areas)
    } catch (err) {
      console.warn('[路口列表] 区域表加载失败:', err.message || err)
    }
  }
  if (source && source.length) return buildAreaTree(source)
  return demoAreaTree()
}

/* ===== 选项 ===== */
const areaOptions = computed(() => areaTree.value)
const subAreaOptions = computed(() => {
  const root = areaTree.value.find(a => a.area_name === areaName.value)
  return root ? root.children : []
})
const modalSubOptions = computed(() => {
  const root = areaTree.value.find(a => String(a.area_id) === String(modal.value.form.root_area_id))
  return root ? root.children : []
})

/* 所属通信机下拉：数据源为「通信机配置」表 biz_comm_machine（协议 7.16.3 list），取 comm_name 候选；
   biz_intersection.comm_machine 以名称字符串松散引用（非外键）。编辑时并入当前值，
   避免历史值或已删除的通信机引用在保存时被静默改写。 */
const commMachineOptions = computed(() => {
  const set = new Set(commMachines.value)
  const cur = (modal.value.form.comm_machine || '').trim()
  if (cur) set.add(cur)
  return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'))
})

async function loadCommMachines() {
  try {
    const res = await dbList(COMM_TABLE, {})
    commMachines.value = (res.rows || [])
      .map(r => String(r.comm_name || '').trim())
      .filter(Boolean)
  } catch (err) {
    console.warn('[路口列表] 通信机配置加载失败:', err.message || err)
    commMachines.value = []
  }
}

async function loadGeoFlags() {
  try {
    const res = await dbList(BASIC_TABLE, {})
    const set = new Set()
    ;(res.rows || []).forEach(r => {
      const lon = String(r.longitude ?? '').trim()
      const lat = String(r.latitude ?? '').trim()
      if (lon && lat) set.add(String(r.intersection_id))
    })
    geoIds.value = set
  } catch (err) {
    console.warn('[路口列表] 经纬度数据加载失败:', err.message || err)
    geoIds.value = new Set()
  }
}

function hasGeo(row) {
  return geoIds.value.has(String(row.intersection_id))
}

const filteredRows = computed(() => {
  return rows.value.filter(r => {
    if (areaName.value && r.area_name !== areaName.value) return false
    if (subAreaName.value && r.sub_area_name !== subAreaName.value) return false
    const nameQuery = filters.value.name.trim().toLowerCase()
    if (nameQuery && !String(r.intersection_name || '').toLowerCase().includes(nameQuery)) return false
    if (filters.value.geo === 'yes' && !hasGeo(r)) return false
    if (filters.value.geo === 'no' && hasGeo(r)) return false
    return true
  })
})

const sortedRows = computed(() => {
  const { key, dir } = sort.value
  if (!key) return filteredRows.value
  return [...filteredRows.value].sort((a, b) => {
    const va = String(a[key] ?? '')
    const vb = String(b[key] ?? '')
    const na = parseFloat(va)
    const nb = parseFloat(vb)
    const cmp = !isNaN(na) && !isNaN(nb) ? na - nb : va.localeCompare(vb, 'zh-CN')
    return cmp * dir
  })
})

const totalPages = computed(() => Math.max(1, Math.ceil(sortedRows.value.length / pageSize)))
const pagedRows = computed(() => {
  const start = (page.value - 1) * pageSize
  return sortedRows.value.slice(start, start + pageSize)
})
const pagerPages = computed(() => {
  const total = totalPages.value
  const start = Math.max(1, Math.min(page.value - 2, total - 4))
  const end = Math.min(total, start + 4)
  const list = []
  for (let p = start; p <= end; p++) list.push(p)
  return list
})

const allChecked = computed(() =>
  pagedRows.value.length > 0 && pagedRows.value.every(r => selected.value.has(r.id))
)

watch(() => props.visible, (v) => {
  if (v) {
    if (!loaded.value) load()
    else { loadCommMachines(); loadGeoFlags() }
  }
  if (!v) searchCol.value = null
})

async function load() {
  loaded.value = true
  loading.value = true
  areaTree.value = await fetchAreaTree()
  await loadCommMachines()
  await loadGeoFlags()
  try {
    const res = await dbList(TABLE, {})
    rows.value = filterIntersections(res.rows || [], props.areas).map((r, i) => normalize(r, i))
    demoMode.value = false
  } catch (err) {
    console.warn('[路口列表] 后端暂无 ' + TABLE + ' 表，使用示例数据:', err.message || err)
    rows.value = buildDemoRows()
    demoMode.value = true
    /* 示例数据无对应 biz_intersection_basic 记录，隔行标记经纬度以演示水滴图标 */
    geoIds.value = new Set(rows.value.filter((_, i) => i % 2 === 0).map(r => String(r.intersection_id)))
  }
  loading.value = false
}

function normalize(r, i) {
  const id = r.intersection_id ?? r.id ?? String(i)
  return {
    id,
    intersection_id: id,
    /* 路口编号（12 位，协议 7.12.3 list 返回）：上载链路 upload_config 的 inter_id 取自本列 */
    intersection_no: r.intersection_no || '',
    intersection_name: r.intersection_name || '',
    ip: r.ip || '',
    area_id: r.area_id ?? null,
    area_name: r.area_name || '',
    sub_area_name: r.sub_area_name || '',
    signal_port: r.signal_port ?? '',
    intersection_seq: r.intersection_seq ?? '',
    comm_machine: r.comm_machine || '',
    device_no: r.device_no || '',
    status: r.status || '1',
    remark: r.remark || '',
  }
}

function buildDemoRows() {
  const names = ['南大路口', '西安北路', '芳草路', '春熙路交叉口', '一号桥路口', '彩虹桥路口', '大通路路口', '轮船码头路口']
  const pairs = []
  areaTree.value.forEach(root => {
    if (root.children.length) root.children.forEach(c => pairs.push({ area_id: c.area_id, area: root.area_name, sub: c.area_name }))
    else pairs.push({ area_id: root.area_id, area: root.area_name, sub: '' })
  })
  if (!pairs.length) pairs.push({ area_id: 'demo-a-1', area: '温江区', sub: '涌泉街道' })
  const list = []
  for (let i = 0; i < 32; i++) {
    const pair = pairs[i % pairs.length]
    list.push({
      id: 'demo-' + i,
      intersection_id: 'demo-' + i,
      intersection_name: names[i % names.length],
      ip: `171.214.188.${191 + (i % 3)}`,
      area_id: pair.area_id,
      area_name: pair.area,
      sub_area_name: pair.sub,
      signal_port: '161',
      intersection_seq: String((i % 8) + 1),
      comm_machine: i % 2 === 0 ? '通信机A' : '通信机B',
      device_no: '',
      status: '1',
      remark: '',
    })
  }
  return list
}

function toggleSort(key) {
  if (sort.value.key === key) {
    sort.value.dir = -sort.value.dir
  } else {
    sort.value = { key, dir: 1 }
  }
}

function openSearch() {
  if (searchCol.value === 'name') {
    searchCol.value = null
    return
  }
  searchCol.value = 'name'
  searchInput.value = filters.value.name
}

function confirmSearch() {
  filters.value.name = searchInput.value.trim()
  searchCol.value = null
  page.value = 1
}

function removeTag(key) {
  filters.value[key] = ''
  page.value = 1
}

function resetFilters() {
  filters.value = { name: '', geo: '' }
  areaName.value = ''
  subAreaName.value = ''
  sort.value = { key: '', dir: 1 }
  page.value = 1
}

function onAreaChange() {
  subAreaName.value = ''
  page.value = 1
}

function toggleSelectAll() {
  const next = new Set(selected.value)
  if (allChecked.value) {
    pagedRows.value.forEach(r => next.delete(r.id))
  } else {
    pagedRows.value.forEach(r => next.add(r.id))
  }
  selected.value = next
}

function toggleSelect(id) {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

/* ===== 标准 IP 输入控件（四段 0-255） ===== */
const ipRefs = []
function setIpRef(el, i) {
  if (el) ipRefs[i] = el
}

function validIp(ip) {
  if (!ip) return true
  const segs = String(ip).split('.')
  if (segs.length !== 4) return false
  return segs.every(s => /^\d{1,3}$/.test(s) && Number(s) <= 255)
}

function composeIp() {
  const f = modal.value.form
  if (!f.ipParts || f.ipParts.every(p => p === '')) f.ip = ''
  else f.ip = f.ipParts.join('.')
}

function onIpInput(i) {
  const f = modal.value.form
  const el = ipRefs[i]
  const typed = el ? el.value : String(f.ipParts[i] ?? '')
  const raw = String(typed).replace(/\D/g, '').slice(0, 3)
  f.ipParts[i] = raw
  if (el && el.value !== raw) el.value = raw
  ipError.value = false
  composeIp()
  if (raw.length === 3 && i < 3) focusIp(i + 1)
}

function onIpKeydown(i, e) {
  const f = modal.value.form
  if (e.key === '.') {
    e.preventDefault()
    if (i < 3) focusIp(i + 1)
    return
  }
  if (e.key === 'Backspace' && !f.ipParts[i] && i > 0) {
    e.preventDefault()
    focusIp(i - 1)
    return
  }
  if (e.key === 'ArrowLeft' && i > 0 && e.target.selectionStart === 0) {
    e.preventDefault()
    focusIp(i - 1)
    return
  }
  if (e.key === 'ArrowRight' && i < 3) {
    const el = ipRefs[i]
    const atEnd = el && el.selectionStart === String(f.ipParts[i] ?? '').length
    if (atEnd) {
      e.preventDefault()
      focusIp(i + 1)
    }
  }
}

function onIpBlur(i) {
  const f = modal.value.form
  const v = f.ipParts[i]
  if (v !== '' && Number(v) > 255) f.ipParts[i] = String(Math.min(255, Number(v)))
  composeIp()
}

function focusIp(i) {
  const el = ipRefs[i]
  if (el) {
    el.focus()
    if (typeof el.select === 'function') el.select()
  }
}

function parseIp(ip) {
  const segs = String(ip || '').split('.')
  return [0, 1, 2, 3].map(i => {
    const s = segs[i]
    return s !== undefined && /^\d{1,3}$/.test(s) ? s : ''
  })
}

/* ===== 通信端口输入（signal_port，1~65535，仅数字） ===== */
function validPort(v) {
  const s = String(v ?? '').trim()
  if (!s) return true
  if (!/^\d+$/.test(s)) return false
  const n = Number(s)
  return n >= 1 && n <= 65535
}

function onPortInput(field, e) {
  const cleaned = String(e.target.value).replace(/\D/g, '').slice(0, 5)
  modal.value.form[field] = cleaned
  if (e.target.value !== cleaned) e.target.value = cleaned
}

/* ===== 区域定位（编辑回填级联下拉） ===== */
function locateArea(areaId) {
  if (areaId == null || areaId === '') return { root: '', sub: '' }
  for (const root of areaTree.value) {
    if (String(root.area_id) === String(areaId)) return { root: root.area_id, sub: '' }
    const hit = (root.children || []).find(c => String(c.area_id) === String(areaId))
    if (hit) return { root: root.area_id, sub: hit.area_id }
  }
  return { root: '', sub: '' }
}

function openAdd() {
  ipError.value = false
  const form = emptyForm()
  form.signal_port = '161'
  form.intersection_seq = '1'
  modal.value = { open: true, mode: 'add', form }
}

/* 添加兄弟路口：与源路口共用同一台信号机（signal_id / device_no）及全部信号机参数。
   按 7.13.3，用 intersection_id 查 biz_signal_machine 会经共用关系表换算，任一共用路口都能命中同一台信号机。 */
async function openAddSibling(row) {
  ipError.value = false
  siblingSource.value = row
  siblingSignalId.value = null
  siblingDeviceNo.value = ''
  if (demoMode.value) {
    siblingSignalId.value = 'demo-sig-' + row.intersection_id
    siblingDeviceNo.value = 'demo-dev-' + row.intersection_id
  } else {
    try {
      const res = await dbList(SIGNAL_TABLE, { intersection_id: row.intersection_id })
      const sig = (res.rows || [])[0]
      if (sig && sig.signal_id != null) {
        siblingSignalId.value = sig.signal_id
        siblingDeviceNo.value = sig.device_no ? String(sig.device_no) : ''
      }
    } catch (err) {
      console.warn('[路口列表] 查询源路口信号机失败:', err.message || err)
    }
    if (siblingSignalId.value == null) {
      toast('源路口尚未保存信号机参数，无法添加兄弟路口', 'error')
      return
    }
  }
  const loc = locateArea(row.area_id)
  const form = emptyForm()
  form.ip = row.ip || ''
  form.ipParts = parseIp(row.ip)
  form.signal_port = row.signal_port ? String(row.signal_port) : '161'
  form.intersection_seq = '2'
  form.comm_machine = row.comm_machine || ''
  form.root_area_id = loc.root
  form.sub_area_id = loc.sub
  form.area_id = row.area_id
  form.area_name = row.area_name || ''
  form.sub_area_name = row.sub_area_name || ''
  modal.value = { open: true, mode: 'sibling', form }
}

function openEdit(row) {
  ipError.value = false
  const loc = locateArea(row.area_id)
  modal.value = {
    open: true,
    mode: 'edit',
    form: { ...emptyForm(), ...row, ipParts: parseIp(row.ip), root_area_id: loc.root, sub_area_id: loc.sub },
  }
}

function onModalRootChange() {
  const f = modal.value.form
  f.sub_area_id = ''
  f.area_id = f.root_area_id || null
  syncAreaNames()
}

function onModalSubChange() {
  const f = modal.value.form
  f.area_id = f.sub_area_id || f.root_area_id || null
  syncAreaNames()
}

function syncAreaNames() {
  const f = modal.value.form
  const root = areaTree.value.find(a => String(a.area_id) === String(f.root_area_id))
  f.area_name = root ? root.area_name : ''
  const sub = root ? root.children.find(c => String(c.area_id) === String(f.sub_area_id)) : null
  f.sub_area_name = sub ? sub.area_name : ''
}

async function saveModal() {
  const f = modal.value.form
  if (!f.intersection_name) return alert('请填写路口名称')
  composeIp()
  if (!validIp(f.ip)) {
    ipError.value = true
    return alert('路口IP格式不正确，应为四段 0-255 的数字，如 192.168.10.21')
  }
  if (!validPort(f.signal_port)) return alert('信号机通信端口须为 1~65535 的整数')
  // 路口序号（V1.31 改版：一机多控序号 1~8，同信号机名下唯一由后端校验）：
  // add/兄弟路口必填，update 给出时校验、留空不传保持原值
  const seqStr = String(f.intersection_seq ?? '').trim()
  const seqOk = /^\d+$/.test(seqStr) && Number(seqStr) >= 1 && Number(seqStr) <= 8
  if (modal.value.mode === 'edit') {
    if (seqStr && !seqOk) return alert('路口序号需为 1~8 的整数（一机多控序号）')
  } else if (!seqOk) {
    return alert('路口序号为必填项，需为 1~8 的整数（一机多控序号）')
  }

  if (modal.value.mode === 'sibling') {
    if (!f.area_id) return alert('请选择所属区域')
    // 新增侧限制（7.12.1）：兄弟路口归属须与组内同属一个顶级区域（同行政区划代码），跨行政区划新增会被后端拒绝
    const srcCode = resolveDivisionCode(siblingSource.value && siblingSource.value.area_id)
    const newCode = resolveDivisionCode(f.area_id)
    if (srcCode && newCode && srcCode !== newCode) {
      return alert('兄弟路口归属须与源路口同属一个行政区划，跨行政区划新增会被拒绝；如需整组迁移请改用「编辑路口」修改归属')
    }
    const sigId = siblingSignalId.value
    if (!demoMode.value) {
      const data = {
        intersection_name: f.intersection_name,
        area_id: f.area_id,
        ip: f.ip,
        remark: f.remark,
        status: '1',
        comm_machine: f.comm_machine || '',
        intersection_seq: Number(seqStr),
        signal_id: sigId,
      }
      if (String(f.signal_port).trim()) data.signal_port = Number(f.signal_port)
      let res = null
      try {
        // 7.12.1：带 signal_id 一次调用完成建路口 + 写共用关系 + 同步组内字段（同事务），无需二次调用
        res = await dbAdd(TABLE, data)
      } catch (err) {
        toast('添加兄弟路口失败：' + (err.message || err), 'error')
        return
      }
      modal.value.open = false
      const shared = res && res.shared_count ? Number(res.shared_count) : 0
      toast(shared > 1
        ? `兄弟路口添加成功，与组内 ${shared} 个路口共用同一台信号机，通信参数已组内同步`
        : '兄弟路口添加成功，已共用同一台信号机', 'success')
      await load()
      emit('data-changed')
      return
    }
    const stamp = 'local-sib-' + rows.value.length + '-' + f.intersection_name
    rows.value = [{
      id: stamp,
      intersection_id: stamp,
      intersection_name: f.intersection_name,
      ip: f.ip,
      area_id: f.area_id,
      area_name: f.area_name,
      sub_area_name: f.sub_area_name,
      signal_port: String(f.signal_port).trim() || '161',
      intersection_seq: seqStr || '1',
      comm_machine: f.comm_machine || '',
      status: '1',
      remark: f.remark,
    }, ...rows.value]
    modal.value.open = false
    toast('兄弟路口添加成功（示例数据）', 'success')
    return
  }

  if (modal.value.mode === 'add') {
    if (!f.area_id) return alert('请选择所属区域')
    if (!demoMode.value) {
      const data = {
        intersection_name: f.intersection_name,
        area_id: f.area_id,
        ip: f.ip,
        remark: f.remark,
        status: '1',
        comm_machine: f.comm_machine || '',
        intersection_seq: Number(seqStr),
      }
      // 端口留空则不传，后端自动补默认值 161
      if (String(f.signal_port).trim()) data.signal_port = Number(f.signal_port)
      try {
        // V1.26：未带 signal_id 时后端自动创建信号机并绑定本路口，应答回传 signal_id 与 device_no
        const res = await dbAdd(TABLE, data)
        modal.value.open = false
        toast(res && res.device_no
          ? `路口新增成功，已自动创建信号机（设备编号 ${res.device_no}）`
          : '路口新增成功', 'success')
      } catch (err) {
        toast('新增失败：' + (err.message || err), 'error')
        return
      }
      await load()
      emit('data-changed')
      return
    }
    const stamp = 'local-' + rows.value.length + '-' + f.intersection_name
    rows.value = [{
      id: stamp,
      intersection_id: stamp,
      intersection_name: f.intersection_name,
      ip: f.ip,
      area_id: f.area_id,
      area_name: f.area_name,
      sub_area_name: f.sub_area_name,
      signal_port: String(f.signal_port).trim() || '161',
      intersection_seq: seqStr || '1',
      comm_machine: f.comm_machine || '',
      status: '1',
      remark: f.remark,
    }, ...rows.value]
    modal.value.open = false
    toast('路口新增成功（示例数据）', 'success')
  } else {
    if (!demoMode.value) {
      const data = {
        intersection_name: f.intersection_name,
        ip: f.ip,
        remark: f.remark,
        comm_machine: f.comm_machine || '',
      }
      if (f.area_id) data.area_id = f.area_id
      // 修改时端口留空则不传（保持库中原值）；传空串后端视为非法，故绝不传空串
      if (String(f.signal_port).trim()) data.signal_port = Number(f.signal_port)
      // 路口序号留空不传（保持原值），不参与兄弟路口同步（各路口独立）
      if (seqStr) data.intersection_seq = Number(seqStr)
      let res = null
      try {
        // 7.12.2 第 6 条：共用字段（ip/area_id/端口/通信机）由后端同事务自动同步组内兄弟路口，前端无需额外调用
        res = await dbUpdate(TABLE, { intersection_id: f.intersection_id }, data)
      } catch (err) {
        toast('保存失败：' + (err.message || err), 'error')
        return
      }
      modal.value.open = false
      const synced = res && res.sync_count ? Number(res.sync_count) : 0
      toast(synced > 0 ? `路口保存成功，后端已同步组内 ${synced} 个兄弟路口` : '路口保存成功', 'success')
      await load()
      emit('data-changed')
      return
    }
    rows.value = rows.value.map(r => (r.id === f.id
      ? {
          ...r,
          intersection_name: f.intersection_name,
          ip: f.ip,
          remark: f.remark,
          area_id: f.area_id,
          area_name: f.area_name,
          sub_area_name: f.sub_area_name,
          signal_port: String(f.signal_port).trim() || r.signal_port || '',
          intersection_seq: seqStr || r.intersection_seq || '1',
          comm_machine: f.comm_machine || '',
        }
      : r))
    modal.value.open = false
    toast('路口保存成功（示例数据）', 'success')
  }
}

function resolveDivisionCode(areaId) {
  if (areaId == null || areaId === '') return ''
  for (const root of areaTree.value) {
    if (String(root.area_id) === String(areaId)) return root.division_code || root.area_code || ''
    const hit = (root.children || []).find(c => String(c.area_id) === String(areaId))
    if (hit) return root.division_code || root.area_code || hit.division_code || ''
  }
  return ''
}

function openConfig(row) {
  configTarget.value = { ...row, division_code: resolveDivisionCode(row.area_id) }
  configVisible.value = true
}

function closeConfig() {
  configVisible.value = false
  emit('data-changed')
}

function askDelete(row) {
  confirmBox.value = {
    open: true,
    message: `确认删除路口「${row.intersection_name}」？`,
    action: () => doDelete([row]),
  }
}

function askBulkDelete() {
  const list = rows.value.filter(r => selected.value.has(r.id))
  if (!list.length) return
  confirmBox.value = {
    open: true,
    message: `确认删除选中的 ${list.length} 个路口？`,
    action: () => doDelete(list),
  }
}

async function doDelete(list) {
  if (!demoMode.value) {
    try {
      for (const row of list) {
        await dbDelete(TABLE, { intersection_id: row.intersection_id })
      }
    } catch (err) {
      confirmBox.value.open = false
      return alert('后端删除失败: ' + (err.message || err))
    }
    confirmBox.value.open = false
    selected.value = new Set()
    await load()
    emit('data-changed')
    return
  }
  const ids = new Set(list.map(r => r.id))
  rows.value = rows.value.filter(r => !ids.has(r.id))
  const next = new Set(selected.value)
  ids.forEach(id => next.delete(id))
  selected.value = next
  confirmBox.value.open = false
}

function exportCsv() {
  const head = ['路口名称', '路口IP', '所属区域', '子区名称', '信号机通信端口', '所属通信机', '备注']
  const lines = [head.join(',')]
  sortedRows.value.forEach(r => {
    lines.push([r.intersection_name, r.ip, r.area_name, r.sub_area_name, r.signal_port, r.comm_machine, r.remark]
      .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
  })
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = '路口列表.csv'
  a.click()
  URL.revokeObjectURL(url)
}

function closeSearchOnOutside() {
  searchCol.value = null
}

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
})
</script>

<template>
  <transition name="panel-slide">
    <aside v-if="visible" class="road-panel admin-panel" @click="closeSearchOnOutside">
      <header class="panel-head">
        <div class="panel-title">
          <span class="title-bar"></span>
          <h2>路口列表</h2>
          <span v-if="demoMode" class="demo-tag">示例数据</span>
        </div>
        <div class="head-actions">
          <button class="btn-add" @click="openAdd">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>
            新增
          </button>
          <button class="btn-close" @click="emit('close')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>
      </header>

      <div class="panel-filters">
        <div class="filter-row">
          <span class="filter-label">路口名称</span>
          <input
            v-model="filters.name"
            class="filter-input"
            placeholder="模糊查询"
            @input="page = 1"
          />
        </div>
        <div class="filter-row">
          <span class="filter-label">所属区域</span>
          <select v-model="areaName" class="tech-select" @change="onAreaChange(); page = 1">
            <option value="">区域名称</option>
            <option v-for="a in areaOptions" :key="a.area_id" :value="a.area_name">{{ a.area_name }}</option>
          </select>
          <select v-model="subAreaName" class="tech-select" @change="page = 1">
            <option value="">子区名称</option>
            <option v-for="s in subAreaOptions" :key="s.area_id" :value="s.area_name">{{ s.area_name }}</option>
          </select>
          <span class="filter-label">经纬度</span>
          <select v-model="filters.geo" class="tech-select slim" @change="page = 1">
            <option value="">全部</option>
            <option value="yes">是</option>
            <option value="no">否</option>
          </select>
        </div>
        <div class="filter-row tags-row">
          <div class="tags">
            <span v-if="filters.name" class="filter-tag">
              路口名称：<b>{{ filters.name }}</b>
              <button class="tag-x" @click.stop="removeTag('name')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg>
              </button>
            </span>
            <span v-if="filters.geo" class="filter-tag">
              经纬度：<b>{{ filters.geo === 'yes' ? '是' : '否' }}</b>
              <button class="tag-x" @click.stop="removeTag('geo')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg>
              </button>
            </span>
            <span v-if="!filters.name && !filters.geo && !areaName && !subAreaName" class="no-filter">暂无筛选条件</span>
          </div>
          <button class="btn-reset" @click.stop="resetFilters">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
            重置
          </button>
        </div>
      </div>

      <div class="panel-table-wrap">
        <table class="panel-table">
          <thead>
            <tr>
              <th class="col-no">序号</th>
              <th class="col-check">
                <input type="checkbox" :checked="allChecked" @change="toggleSelectAll" />
                <span class="th-text">全选</span>
              </th>
              <th class="col-name searchable">
                路口名称
                <button class="th-btn" :class="{ on: filters.name }" @click.stop="openSearch()">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>
                </button>
                <div v-if="searchCol === 'name'" class="search-pop" @click.stop>
                  <input v-model="searchInput" placeholder="请输入" @keyup.enter="confirmSearch" />
                  <button class="pop-ok" @click="confirmSearch">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>
                  </button>
                </div>
              </th>
              <th class="sortable col-ip" @click="toggleSort('ip')">
                路口IP
                <svg class="sort-ic" :class="{ on: sort.key === 'ip' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="col-status">状态</th>
              <th class="col-geo">经纬度</th>
              <th class="col-ops">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in pagedRows" :key="row.id" :class="{ selected: selected.has(row.id) }" @click="onRowClick(row, $event)">
              <td class="col-no">{{ (page - 1) * pageSize + i + 1 }}</td>
              <td class="col-check"><input type="checkbox" :checked="selected.has(row.id)" @change="toggleSelect(row.id)" /></td>
              <td class="cell-name">{{ row.intersection_name }}</td>
              <td>{{ row.ip }}</td>
              <td class="col-status">
                <span class="st-dot" :class="rowOnline(row) ? 'on' : 'off'" :title="rowOnline(row) ? '在线' : '离线'"></span>
              </td>
              <td class="col-geo">
                <svg v-if="hasGeo(row)" class="geo-pin" viewBox="0 0 24 24" role="img" aria-label="已配置经纬度">
                  <path fill="currentColor" fill-rule="evenodd" d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z"/>
                </svg>
              </td>
              <td class="col-ops">
                <div class="ops-row">
                  <button class="op-sib" title="添加兄弟路口" @click="openAddSibling(row)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.4"/><circle cx="18" cy="6" r="2.4"/><circle cx="18" cy="18" r="2.4"/><path d="M8.2 10.9l7.6-3.7M8.2 13.1l7.6 3.7"/></svg>
                  </button>
                  <button class="op-set" title="设置" @click="openConfig(row)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
                  </button>
                  <button class="op-up" title="上载" aria-label="上载" @click="openTransfer(row, 'upload')">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 13V5M8 8l4-4 4 4"/><path d="M4 17v3h16v-3"/></svg>
                  </button>
                  <button class="op-down" title="下载" aria-label="下载" @click="openTransfer(row, 'download')">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v8M8 10l4 4 4-4"/><path d="M4 17v3h16v-3"/></svg>
                  </button>
                  <button class="op-edit" title="编辑" aria-label="编辑" @click="openEdit(row)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>
                  </button>
                  <button class="op-del" title="删除" @click="askDelete(row)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                  </button>
                </div>
              </td>
            </tr>
            <tr v-if="loading">
              <td colspan="7" class="empty">加载中...</td>
            </tr>
            <tr v-else-if="!pagedRows.length">
              <td colspan="7" class="empty">暂无数据</td>
            </tr>
          </tbody>
        </table>
      </div>

      <footer class="panel-foot">
        <button class="btn-danger" :disabled="!selected.size" @click="askBulkDelete">批量删除</button>
        <button class="btn-export" @click="exportCsv">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 15V3M7 8l5-5 5 5"/><path d="M4 17v3a1 1 0 001 1h14a1 1 0 001-1v-3"/></svg>
          导出
        </button>
        <div class="pager">
          <button class="pg-btn" :disabled="page === 1" @click="page--">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
          <button
            v-for="p in pagerPages"
            :key="p"
            class="pg-btn pg-num"
            :class="{ on: p === page }"
            @click="page = p"
          >{{ p }}</button>
          <button class="pg-btn" :disabled="page === totalPages" @click="page++">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>
          </button>
        </div>
      </footer>

      <div v-if="modal.open" class="ix-mask" @click.self="modal.open = false">
        <div class="ix-dialog" role="dialog" aria-modal="true" :aria-label="modalTitle">
          <header class="ix-head">
            <h3>{{ modalTitle }}</h3>
            <button type="button" class="ix-close" aria-label="关闭" @click="modal.open = false">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
            </button>
          </header>
          <div class="ix-form">
            <label class="ix-field">
              <span class="ix-label">路口名称<em class="req">*</em></span>
              <input v-model="modal.form.intersection_name" placeholder="请输入" />
            </label>
            <label class="ix-field">
              <span class="ix-label">路口IP<em class="req">*</em></span>
              <div class="ip-input" :class="{ invalid: ipError }">
                <template v-for="(p, i) in modal.form.ipParts" :key="i">
                  <input
                    class="ip-seg"
                    type="text"
                    inputmode="numeric"
                    maxlength="3"
                    placeholder="0"
                    :value="p"
                    :aria-label="'IP 第 ' + (i + 1) + ' 段'"
                    :ref="el => setIpRef(el, i)"
                    @input="onIpInput(i)"
                    @keydown="onIpKeydown(i, $event)"
                    @blur="onIpBlur(i)"
                  />
                  <span v-if="i < 3" class="ip-dot">.</span>
                </template>
              </div>
            </label>
            <label class="ix-field">
              <span class="ix-label">所属区域<em v-if="modal.mode !== 'edit'" class="req">*</em></span>
              <select v-model="modal.form.root_area_id" @change="onModalRootChange">
                <option value="">请选择</option>
                <option v-for="a in areaOptions" :key="a.area_id" :value="a.area_id">{{ a.area_name }}</option>
              </select>
            </label>
            <label class="ix-field">
              <span class="ix-label">子区名称</span>
              <select v-model="modal.form.sub_area_id" @change="onModalSubChange">
                <option value="">请选择</option>
                <option v-for="s in modalSubOptions" :key="s.area_id" :value="s.area_id">{{ s.area_name }}</option>
              </select>
            </label>
            <label class="ix-field">
              <span class="ix-label">信号机通信端口</span>
              <input
                type="text"
                inputmode="numeric"
                maxlength="5"
                placeholder="161"
                :value="modal.form.signal_port"
                @input="onPortInput('signal_port', $event)"
              />
            </label>
            <label class="ix-field">
              <span class="ix-label">所属通信机</span>
              <select v-model="modal.form.comm_machine">
                <option value="">请选择</option>
                <option v-for="m in commMachineOptions" :key="m" :value="m">{{ m }}</option>
              </select>
            </label>
            <label class="ix-field">
              <span class="ix-label">路口序号<em v-if="modal.mode !== 'edit'" class="req">*</em></span>
              <input
                type="text"
                inputmode="numeric"
                maxlength="1"
                placeholder="1-8"
                :value="modal.form.intersection_seq"
                @input="onPortInput('intersection_seq', $event)"
              />
            </label>
            <label class="ix-field">
              <span class="ix-label">备注</span>
              <input v-model="modal.form.remark" placeholder="请输入" />
            </label>
          </div>
          <footer class="ix-foot">
            <button type="button" class="btn-cancel" @click="modal.open = false">取消</button>
            <button type="button" class="btn-save" @click="saveModal">保存</button>
          </footer>
        </div>
      </div>

      <!-- 上载/下载弹框（共享 TransferDialog，与方案配置页同路径）：勾选 → 逐表上载/下载 → 结果 + 确认写入数据库 -->
      <TransferDialog
        :open="transfer.open"
        :mode="transfer.mode"
        :intersection="transfer.row"
        @close="transfer.open = false"
        @toast="toast"
        @persisted="onTransferPersisted"
      />

      <div v-if="confirmBox.open" class="modal-mask" @click.self="confirmBox.open = false">
        <div class="modal-box confirm-box">
          <p>{{ confirmBox.message }}</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="confirmBox.open = false">取消</button>
            <button class="btn-danger" @click="confirmBox.action()">确认删除</button>
          </div>
        </div>
      </div>

      <IntersectionConfigPanel
        :visible="configVisible"
        :intersection="configTarget"
        @close="closeConfig"
      />

    </aside>
  </transition>

  <Teleport to="body">
    <transition name="ix-toast">
      <div v-if="toastVisible" class="ix-toast" :class="toastType" role="status" aria-live="polite">
        <svg v-if="toastType === 'success'" class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
        <svg v-else class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>
        <span>{{ toastMsg }}</span>
      </div>
    </transition>
  </Teleport>
</template>

<style scoped>
/* 路口信息面板专有样式（共享视觉见 src/styles/admin-panel.css） */
.road-panel { width: 680px; max-width: 94%; z-index: 40; }
.road-panel .filter-row + .filter-row { margin-top: 8px; }

.road-panel .panel-table-wrap { padding: 0 16px; overflow-x: hidden; }
.panel-table { width: 100%; min-width: 640px; }
.panel-table tbody tr { cursor: pointer; }

.col-no { width: 52px; text-align: center; }
.road-panel .panel-table th.col-no,
.road-panel .panel-table td.col-no { text-align: center; letter-spacing: 0; }
.col-check { width: 48px; }
.col-name { width: 136px; }
.col-ip { width: 124px; }
.col-status { width: 48px; text-align: center; }
.col-geo { width: 52px; text-align: center; }
.col-ops { width: 188px; }

.road-panel .panel-table tbody td.col-ops,
.road-panel .panel-table thead th.col-ops {
  overflow: visible;
  text-overflow: clip;
}
.ops-row {
  display: flex;
  align-items: center;
  gap: 2px;
}
.ops-row > button {
  flex: 0 0 26px;
  width: 26px;
  height: 26px;
  margin-right: 0;
}
.ops-row > button svg { width: 15px; height: 15px; }

.modal-box { width: 340px; }

/* 新增 / 编辑 / 兄弟路口：属性表弹窗 */
.ix-mask {
  position: absolute;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(1, 10, 20, 0.55);
}
.ix-dialog {
  position: relative;
  width: 560px;
  max-width: calc(100% - 28px);
  max-height: 92%;
  overflow: auto;
  border-radius: 2px;
  border: 1px solid rgba(111, 196, 230, 0.32);
  background:
    radial-gradient(520px 180px at 18% 0%, rgba(80, 206, 255, 0.16), transparent 68%),
    linear-gradient(180deg, #06344e 0%, #04283f 46%, #021c30 100%);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.46);
}
.ix-dialog::before {
  content: '';
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 2px;
  background: linear-gradient(90deg, rgba(53, 182, 255, 0), rgba(126, 220, 255, 0.9) 50%, rgba(53, 182, 255, 0));
  pointer-events: none;
}
.ix-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 14px 12px 16px;
  border-bottom: 1px solid rgba(148, 200, 235, 0.14);
}
.ix-head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #f2f7fb;
  letter-spacing: 0.4px;
}
.ix-close {
  width: 26px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid rgba(148, 200, 235, 0.22);
  border-radius: 2px;
  background: transparent;
  color: #9db8cc;
  cursor: pointer;
}
.ix-close:hover { color: #eef6fc; border-color: rgba(148, 200, 235, 0.45); }
.ix-close svg { width: 13px; height: 13px; }

.ix-form {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px 18px;
  padding: 16px 18px 6px;
}
.ix-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.ix-label {
  font-size: 12px;
  line-height: 1.2;
  color: #c5d7e4;
}
.req {
  margin-left: 2px;
  color: #d46570;
  font-style: normal;
}
.ix-form input:not(.ip-seg),
.ix-form select {
  box-sizing: border-box;
  width: 100%;
  height: 32px;
  margin: 0;
  padding: 0 8px;
  border: 1px solid rgba(130, 170, 198, 0.32);
  border-radius: 2px;
  background: rgba(2, 14, 26, 0.55);
  color: #e7f2f8;
  font-size: 13px;
  font-family: inherit;
  outline: none;
}
.ix-form select {
  padding-right: 24px;
  appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%239fc4da' stroke-width='2'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
  background-size: 12px;
  cursor: pointer;
}
.ix-form input:not(.ip-seg)::placeholder { color: rgba(168, 190, 206, 0.45); }
.ix-form input:not(.ip-seg):focus,
.ix-form select:focus { border-color: #3aa4d4; }
.ix-form select option { background: #0c2436; color: #e7f2f8; }
.ix-form .ip-input {
  box-sizing: border-box;
  height: 32px;
  padding: 0 6px;
  border-radius: 2px;
  border-color: rgba(130, 170, 198, 0.32);
  background: rgba(2, 14, 26, 0.55);
  box-shadow: none;
}
.ix-form .ip-input:focus-within {
  border-color: #3aa4d4;
  box-shadow: none;
}
.ix-form .ip-input.invalid {
  border-color: #d46570;
  box-shadow: none;
}
.ix-form .ip-seg {
  flex: 1 1 0;
  width: 0;
  min-width: 0;
  height: 24px;
  margin: 0;
  padding: 0;
  border: none;
  border-radius: 2px;
  background: transparent;
  box-shadow: none;
  color: #e7f2f8;
  font-size: 13px;
  text-align: center;
  outline: none;
}
.ix-form .ip-seg::placeholder { color: rgba(168, 190, 206, 0.45); }
.ix-form .ip-seg:focus { background: rgba(58, 164, 212, 0.12); }
.ix-form .ip-dot { color: #8eb4c8; }

.ix-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
  padding: 12px 16px;
  border-top: 1px solid rgba(148, 200, 235, 0.14);
}
.ix-foot .btn-cancel,
.ix-foot .btn-save {
  height: 32px;
  padding: 0 16px;
  border-radius: 2px;
}
.ix-foot .btn-save { background: #1a6fa8; border-color: #1a6fa8; }
.ix-foot .btn-save:hover:not(:disabled) { background: #2180c0; border-color: #2180c0; }

.ix-toast {
  position: fixed;
  top: 76px;
  left: 50%;
  z-index: 9000;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: min(520px, calc(100vw - 32px));
  padding: 10px 14px;
  border-radius: 2px;
  border: 1px solid rgba(148, 200, 235, 0.2);
  background: #0c2436;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  color: #e7f2f8;
  font-size: 13px;
  line-height: 1.4;
  pointer-events: none;
  transform: translateX(-50%);
}
.ix-toast .toast-ico { width: 16px; height: 16px; flex-shrink: 0; }
.ix-toast.success { border-left: 3px solid #2faf86; }
.ix-toast.success .toast-ico { color: #3dcc9a; }
.ix-toast.error { border-left: 3px solid #d46570; }
.ix-toast.error .toast-ico { color: #e2878e; }
.ix-toast-enter-active,
.ix-toast-leave-active { transition: opacity 0.18s ease, transform 0.18s ease; }
.ix-toast-enter-from,
.ix-toast-leave-to { opacity: 0; transform: translateX(-50%) translateY(-8px); }
</style>
