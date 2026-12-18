<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete } from '../utils/request'
import '../styles/admin-panel.css'

const ROLE_TABLE = 'sys_role'
const MENU_TABLE = 'sys_menu'
const AREA_TABLE = 'sys_area'

const props = defineProps({
  visible: { type: Boolean, default: false },
})
const emit = defineEmits(['close'])

const rows = ref([])
const loading = ref(false)
const loaded = ref(false)
const filters = ref({ name: '' })
const menuGroups = ref([])   // [{subsystem_id, subsystem_name, items:[{id,name,depth,status}]}]
const areaFlat = ref([])     // [{id,name,depth,status,parentId}]
const menuSubsys = ref({})   // menu_id -> subsystem_id
const areaById = ref({})     // area_id -> 拍平节点

const modal = ref({ open: false, mode: 'add', form: emptyForm(), saving: false })
const confirmBox = ref({ open: false, message: '', action: null })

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
    role_id: null,
    role_name: '',
    status: '1',
    menuIds: [],
    areaIds: [],
  }
}

/* ===== 菜单/区域树拍平（缩进展示授权勾选） ===== */
function buildTree(flat, idKey) {
  const map = {}
  flat.forEach(r => {
    map[r[idKey]] = {
      id: String(r[idKey]),
      parentId: String(r.parent_id ?? '0'),
      name: r.menu_name || r.area_name || '',
      status: String(r.status ?? '1'),
      sort: Number(r.sort_order) || 0,
      children: [],
    }
  })
  const roots = []
  flat.forEach(r => {
    const node = map[r[idKey]]
    if (node.parentId !== '0' && map[node.parentId]) map[node.parentId].children.push(node)
    else roots.push(node)
  })
  const fix = list => {
    list.sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))
    list.forEach(n => fix(n.children))
  }
  fix(roots)
  return roots
}

function flattenTree(nodes, depth, out) {
  nodes.forEach(n => {
    out.push({ id: n.id, name: n.name, depth, status: n.status, parentId: n.parentId })
    if (n.children.length) flattenTree(n.children, depth + 1, out)
  })
  return out
}

async function loadGrants() {
  try {
    const [menuRes, areaRes] = await Promise.all([
      dbList(MENU_TABLE, {}),
      dbList(AREA_TABLE, {}),
    ])
    const menuRows = menuRes.rows || []
    const areaRows = areaRes.rows || []

    const ms = {}
    menuRows.forEach(m => { ms[String(m.menu_id)] = String(m.subsystem_id ?? '') })
    menuSubsys.value = ms

    // 按 subsystem_id 分组，组名取自菜单行内附带的 subsystem_name（无需再查 sys_subsystem）
    const order = []
    const nameOf = {}
    menuRows.forEach(m => {
      const sid = String(m.subsystem_id ?? '')
      if (!(sid in nameOf)) { nameOf[sid] = m.subsystem_name || ('子系统 ' + (sid || '?')); order.push(sid) }
    })
    order.sort((a, b) => (Number(a) || 0) - (Number(b) || 0))
    menuGroups.value = order.map(sid => ({
      subsystem_id: sid,
      subsystem_name: nameOf[sid],
      items: flattenTree(buildTree(
        menuRows.filter(m => String(m.subsystem_id ?? '') === sid),
        'menu_id'
      ), 0, []),
    })).filter(g => g.items.length)

    areaFlat.value = flattenTree(buildTree(areaRows, 'area_id'), 0, [])
    const ab = {}
    areaFlat.value.forEach(a => { ab[a.id] = a })
    areaById.value = ab
  } catch (err) {
    console.warn('[角色管理] 菜单/区域加载失败:', err.message || err)
    menuGroups.value = []
    areaFlat.value = []
    menuSubsys.value = {}
    areaById.value = {}
  }
}

const filteredRows = computed(() => {
  return rows.value.filter(r => {
    if (filters.value.name) {
      const kw = filters.value.name
      if (!String(r.role_name).includes(kw) && !String(r.role_code).includes(kw)) return false
    }
    return true
  })
})

watch(() => props.visible, (v) => {
  if (v && !loaded.value) load()
})

async function load() {
  loaded.value = true
  loading.value = true
  try {
    const res = await dbList(ROLE_TABLE, {})
    rows.value = (res.rows || []).map(normalize)
  } catch (err) {
    console.warn('[角色管理] 加载失败:', err.message || err)
    rows.value = []
  }
  loading.value = false
  loadGrants()
}

function normalize(r) {
  return {
    role_id: r.role_id,
    role_code: r.role_code || '',
    role_name: r.role_name || '',
    status: String(r.status ?? '1'),
    remark: r.remark || '',
    create_time: r.create_time || '',
  }
}

function toggleGrant(key, id) {
  const arr = modal.value.form[key]
  const i = arr.indexOf(id)
  if (i >= 0) arr.splice(i, 1)
  else arr.push(id)
}

/* ===== 分组授权构造（对齐 7.17.1/7.17.2 func_perms / area_perms） ===== */
function buildFuncPerms(ids) {
  const bySub = {}
  ;(ids || []).forEach(id => {
    const sid = menuSubsys.value[String(id)]
    if (!sid) return
    ;(bySub[sid] ||= []).push(Number(id))
  })
  return Object.keys(bySub).map(sid => ({ subsystem_id: Number(sid), menu_ids: bySub[sid] }))
}

function areaAncestors(id) {
  const chain = []
  let cur = areaById.value[String(id)]
  let guard = 0
  while (cur && cur.parentId && cur.parentId !== '0' && areaById.value[cur.parentId] && guard++ < 64) {
    chain.push(cur.parentId)
    cur = areaById.value[cur.parentId]
  }
  return chain
}

function areaDescendants(id) {
  const out = []
  const walk = (pid) => areaFlat.value.forEach(a => {
    if (a.parentId === pid) { out.push(a.id); walk(a.id) }
  })
  walk(String(id))
  return out
}

/* 勾选任一区域即连同其上级一并授权（后端"区域本身计入授权"语义） */
function closeUpwardAreas(ids) {
  const set = new Set((ids || []).map(String))
  ;[...set].forEach(id => areaAncestors(id).forEach(a => set.add(a)))
  return [...set]
}

function buildAreaPerms(ids) {
  const checked = new Set(closeUpwardAreas(ids))
  const groups = []
  areaFlat.value.forEach(a => {
    if (!checked.has(a.id)) return
    const subs = areaFlat.value
      .filter(c => c.parentId === a.id && checked.has(c.id))
      .map(c => Number(c.id))
    if (a.depth === 0 || subs.length) groups.push({ area_id: Number(a.id), sub_area_ids: subs })
  })
  return groups
}

function toggleAreaGrant(id) {
  const arr = modal.value.form.areaIds
  if (arr.includes(id)) {
    const desc = areaDescendants(id)
    modal.value.form.areaIds = arr.filter(x => x !== id && !desc.includes(x))
  } else {
    modal.value.form.areaIds = [...new Set([...arr, id, ...areaAncestors(id)])]
  }
}

function openAdd() {
  modal.value = { open: true, mode: 'add', form: emptyForm(), saving: false }
}

async function openEdit(row) {
  const form = {
    role_id: row.role_id,
    role_name: row.role_name,
    status: row.status,
    menuIds: [],
    areaIds: [],
  }
  modal.value = { open: true, mode: 'edit', form, saving: true, grantErr: false }
  try {
    const [mRes, aRes] = await Promise.all([
      dbList('sys_role_menu', { role_id: row.role_id }),
      dbList('sys_role_area', { role_id: row.role_id }),
    ])
    form.menuIds = (mRes.rows || []).map(r => String(r.menu_id))
    form.areaIds = closeUpwardAreas((aRes.rows || []).map(r => String(r.area_id)))
  } catch (err) {
    modal.value.grantErr = true
    toast('加载授权信息失败: ' + (err.message || err), 'error')
  }
  modal.value.saving = false
}

async function saveModal() {
  const f = modal.value.form
  if (!f.role_name.trim()) return toast('请输入角色名称', 'error')
  if (modal.value.mode === 'edit' && modal.value.grantErr) {
    return toast('授权信息未加载成功，为避免清空已有授权已阻止保存，请关闭后重试', 'error')
  }
  const payload = {
    role_name: f.role_name.trim(),
    status: f.status,
    func_perms: buildFuncPerms(f.menuIds),
    area_perms: buildAreaPerms(f.areaIds),
  }
  modal.value.saving = true
  try {
    if (modal.value.mode === 'add') {
      await dbAdd(ROLE_TABLE, payload)
      toast('新增角色成功')
    } else {
      await dbUpdate(ROLE_TABLE, { role_id: f.role_id }, payload)
      toast('修改角色成功')
    }
    modal.value.open = false
    await load()
  } catch (err) {
    toast(err.message || '操作失败', 'error')
  }
  modal.value.saving = false
}

function askDelete(row) {
  confirmBox.value = {
    open: true,
    message: `确认删除角色「${row.role_name}」？其菜单/区域授权及用户关联将被级联清理`,
    action: () => doDelete(row),
  }
}

async function doDelete(row) {
  try {
    await dbDelete(ROLE_TABLE, { role_id: row.role_id })
    toast('删除角色成功')
  } catch (err) {
    confirmBox.value.open = false
    toast('删除失败: ' + (err.message || err), 'error')
    return
  }
  confirmBox.value.open = false
  await load()
}

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
})
</script>

<template>
  <transition name="panel-slide">
    <aside v-if="visible" class="role-panel admin-panel">
      <header class="panel-head">
        <div class="panel-title">
          <span class="title-bar"></span>
          <h2>角色管理</h2>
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
          <span class="filter-label">搜索</span>
          <input v-model="filters.name" class="filter-input" placeholder="角色编码 / 角色名称" />
        </div>
      </div>

      <div class="panel-table-wrap">
        <table class="panel-table">
          <thead>
            <tr>
              <th class="col-name">角色名称</th>
              <th class="col-status">状态</th>
              <th class="col-ops">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in filteredRows" :key="row.role_id">
              <td class="cell-name">{{ row.role_name }}</td>
              <td>
                <span class="status-tag" :class="row.status === '1' ? 'on' : 'off'">
                  {{ row.status === '1' ? '启用' : '停用' }}
                </span>
              </td>
              <td class="col-ops">
                <button class="op-edit" title="编辑" @click="openEdit(row)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5z"/></svg>
                </button>
                <button class="op-del" title="删除" @click="askDelete(row)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                </button>
              </td>
            </tr>
            <tr v-if="loading">
              <td colspan="3" class="empty">加载中...</td>
            </tr>
            <tr v-else-if="!filteredRows.length">
              <td colspan="3" class="empty">暂无数据</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 新增/编辑弹窗 -->
      <div v-if="modal.open" class="modal-mask" @click.self="!modal.saving && (modal.open = false)">
        <div class="modal-box wide">
          <h3>{{ modal.mode === 'add' ? '新增角色' : '编辑角色' }}</h3>
          <div class="form-grid">
            <label>角色名称
              <input v-model="modal.form.role_name" placeholder="必填" />
            </label>
            <label>状态
              <select v-model="modal.form.status">
                <option value="1">启用</option>
                <option value="0">停用</option>
              </select>
            </label>
          </div>

          <div class="grant-row">
            <div class="grant-box">
              <div class="grant-head">
                功能权限（菜单 · 按子系统）
                <span class="grant-count">{{ modal.form.menuIds.length }}</span>
              </div>
              <div class="grant-list">
                <template v-for="g in menuGroups" :key="g.subsystem_id">
                  <div class="grant-subhead">{{ g.subsystem_name }}</div>
                  <label
                    v-for="m in g.items"
                    :key="m.id"
                    class="grant-item"
                    :style="{ paddingLeft: 10 + m.depth * 14 + 'px' }"
                  >
                    <input type="checkbox" :checked="modal.form.menuIds.includes(m.id)" @change="toggleGrant('menuIds', m.id)" />
                    <span class="grant-name">{{ m.name }}</span>
                    <span v-if="m.status === '0'" class="grant-off">停用</span>
                  </label>
                </template>
                <span v-if="!menuGroups.length" class="grant-empty">暂无菜单</span>
              </div>
            </div>
            <div class="grant-box">
              <div class="grant-head">
                数据权限（区域）
                <span class="grant-count">{{ modal.form.areaIds.length }}</span>
              </div>
              <div class="grant-list">
                <label
                  v-for="a in areaFlat"
                  :key="a.id"
                  class="grant-item"
                  :style="{ paddingLeft: 10 + a.depth * 14 + 'px' }"
                >
                  <input type="checkbox" :checked="modal.form.areaIds.includes(a.id)" @change="toggleAreaGrant(a.id)" />
                  <span class="grant-name">{{ a.name }}</span>
                  <span v-if="a.status === '0'" class="grant-off">停用</span>
                </label>
                <span v-if="!areaFlat.length" class="grant-empty">暂无区域</span>
              </div>
            </div>
          </div>

          <p class="form-hint">功能权限按子系统分组、数据权限按区域分组提交，保存时全量覆盖；勾选子区域将连同上级区域一并授权；角色编码由后端自动生成</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="modal.open = false">取消</button>
            <button class="btn-save" :disabled="modal.saving" @click="saveModal">保存</button>
          </div>
        </div>
      </div>

      <!-- 确认删除弹窗 -->
      <div v-if="confirmBox.open" class="modal-mask" @click.self="confirmBox.open = false">
        <div class="modal-box confirm-box">
          <p>{{ confirmBox.message }}</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="confirmBox.open = false">取消</button>
            <button class="btn-danger" @click="confirmBox.action()">确认删除</button>
          </div>
        </div>
      </div>

      <transition name="toast-pop">
        <div v-if="toastVisible" class="panel-toast" :class="toastType" role="status" aria-live="polite">
          <svg v-if="toastType === 'success'" class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
          <svg v-else class="toast-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>
          <span>{{ toastMsg }}</span>
        </div>
      </transition>
    </aside>
  </transition>
</template>

<style scoped>
/* 角色面板专有尺寸（共享视觉见 src/styles/admin-panel.css） */
.role-panel { width: 480px; max-width: 94%; }

.col-status { width: 100px; }
.col-ops { width: 70px; }

.modal-box { width: 420px; }
.modal-box.wide { width: 500px; }
.grant-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 14px; }
.grant-list { max-height: 480px; }
.grant-subhead {
  position: sticky; top: 0; z-index: 2;
  padding: 5px 12px; font-size: 11px; letter-spacing: 1px;
  color: #6f9ab8;
  background: rgba(6, 24, 44, 0.97);
  border-top: 1px solid rgba(148, 200, 235, 0.10);
  border-bottom: 1px solid rgba(148, 200, 235, 0.06);
}
.grant-subhead:first-child { border-top: none; }

@media (max-width: 900px) {
  .grant-row { grid-template-columns: 1fr; }
}
</style>
