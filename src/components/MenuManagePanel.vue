<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete } from '../utils/request'
import { useUserStore } from '../store/user'
import '../styles/admin-panel.css'

const MENU_TABLE = 'sys_menu'

const props = defineProps({
  visible: { type: Boolean, default: false },
  subsystemId: { type: [String, Number], default: '' },
  subsystemName: { type: String, default: '' },
})
const emit = defineEmits(['close', 'data-changed'])

const userStore = useUserStore()

const rows = ref([])
const loading = ref(false)
const loaded = ref(false)
const filters = ref({ name: '' })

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
    menu_id: null,
    subsystem_id: '',
    parent_id: '0',
    menu_name: '',
    sort_order: 0,
    status: '1',
    remark: '',
  }
}

/* ===== 菜单树拍平（缩进展示） ===== */
function buildTree(flat) {
  const map = {}
  flat.forEach(r => {
    map[String(r.menu_id)] = {
      id: String(r.menu_id),
      parentId: String(r.parent_id ?? '0'),
      raw: r,
      children: [],
    }
  })
  const roots = []
  flat.forEach(r => {
    const node = map[String(r.menu_id)]
    if (node.parentId !== '0' && map[node.parentId]) map[node.parentId].children.push(node)
    else roots.push(node)
  })
  const fix = list => {
    list.sort((a, b) => (Number(a.raw.sort_order) || 0) - (Number(b.raw.sort_order) || 0)
      || Number(a.id) - Number(b.id))
    list.forEach(n => fix(n.children))
  }
  fix(roots)
  return roots
}

function flattenTree(nodes, depth, out) {
  nodes.forEach(n => {
    out.push({ ...n.raw, depth })
    if (n.children.length) flattenTree(n.children, depth + 1, out)
  })
  return out
}

/* 授权子系统下拉（来自登录用户的功能权限），菜单按子系统分组管理 */
const subsystemOptions = computed(() =>
  userStore.state.subsystems.map(s => ({
    id: String(s.subsystem_id),
    name: s.subsystem_name || ('子系统 ' + s.subsystem_id),
  }))
)

/* 列表按子系统分组：每个授权子系统内部保留菜单树缩进，组间按子系统顺序拼接 */
const treeFlat = computed(() => {
  const bySub = new Map()
  rows.value.forEach(r => {
    const k = String(r.subsystem_id)
    if (!bySub.has(k)) bySub.set(k, [])
    bySub.get(k).push(r)
  })
  const out = []
  const seen = new Set()
  const pushGroup = (k) => {
    const list = bySub.get(k)
    if (list && list.length) flattenTree(buildTree(list), 0, out)
    seen.add(k)
  }
  subsystemOptions.value.forEach(s => pushGroup(s.id))
  bySub.forEach((_, k) => { if (!seen.has(k)) pushGroup(k) })
  return out
})

const filteredRows = computed(() => {
  const kw = filters.value.name.trim()
  if (!kw) return treeFlat.value
  // 搜索时退化为平铺匹配，保留缩进信息
  return treeFlat.value.filter(r =>
    String(r.menu_name || '').includes(kw) || String(r.subsystem_name || '').includes(kw)
  )
})

/* 上级菜单下拉：限定在表单所选子系统内（顶级 + 该子系统菜单），编辑时排除自身及其后代防环 */
const parentOptions = computed(() => {
  const sid = String(modal.value.form.subsystem_id || '')
  const editingId = modal.value.mode === 'edit' ? String(modal.value.form.menu_id) : null
  const banned = new Set()
  if (editingId) {
    banned.add(editingId)
    const collect = (pid) => {
      rows.value.forEach(r => {
        if (String(r.parent_id) === pid) {
          const cid = String(r.menu_id)
          if (!banned.has(cid)) { banned.add(cid); collect(cid) }
        }
      })
    }
    collect(editingId)
  }
  const opts = [{ id: '0', name: '顶级菜单', depth: 0 }]
  const inSub = rows.value.filter(r => String(r.subsystem_id) === sid)
  flattenTree(buildTree(inSub), 0, []).forEach(r => {
    if (!banned.has(String(r.menu_id))) {
      opts.push({ id: String(r.menu_id), name: r.menu_name, depth: r.depth + 1 })
    }
  })
  return opts
})

/* 切换所属子系统时，上级菜单重置为顶级（原上级属于其它子系统） */
function onSubsystemChange() {
  modal.value.form.parent_id = '0'
}

watch(() => props.visible, (v) => {
  if (v && !loaded.value) load()
})

async function load() {
  loaded.value = true
  const authSubs = userStore.state.subsystems.map(s => String(s.subsystem_id))
  if (!authSubs.length) { rows.value = []; return }
  loading.value = true
  try {
    const results = await Promise.all(
      authSubs.map(id => dbList(MENU_TABLE, { subsystem_id: id }).catch(() => ({ rows: [] })))
    )
    const merged = []
    results.forEach(res => (res.rows || []).forEach(r => merged.push(normalize(r))))
    rows.value = merged
  } catch (err) {
    console.warn('[菜单管理] 加载失败:', err.message || err)
    rows.value = []
  }
  loading.value = false
}

function normalize(r) {
  return {
    menu_id: r.menu_id,
    subsystem_id: r.subsystem_id,
    subsystem_name: r.subsystem_name || '',
    parent_id: String(r.parent_id ?? '0'),
    menu_code: r.menu_code || '',
    menu_name: r.menu_name || '',
    menu_url: r.menu_url || '',
    sort_order: Number(r.sort_order) || 0,
    status: String(r.status ?? '1'),
    remark: r.remark || '',
    create_time: r.create_time || '',
  }
}

function openAdd() {
  const authSubs = subsystemOptions.value
  const prefer = authSubs.find(s => s.id === String(props.subsystemId))
  const sid = prefer ? prefer.id : (authSubs[0] ? authSubs[0].id : '')
  const nextSort = rows.value
    .filter(r => String(r.subsystem_id) === sid)
    .reduce((m, r) => Math.max(m, Number(r.sort_order) || 0), 0) + 1
  modal.value = { open: true, mode: 'add', form: { ...emptyForm(), subsystem_id: sid, sort_order: nextSort }, saving: false }
}

function openEdit(row) {
  modal.value = {
    open: true,
    mode: 'edit',
    form: {
      menu_id: row.menu_id,
      subsystem_id: String(row.subsystem_id ?? ''),
      parent_id: row.parent_id,
      menu_name: row.menu_name,
      sort_order: row.sort_order,
      status: row.status,
      remark: row.remark,
    },
    saving: false,
  }
}

async function saveModal() {
  const f = modal.value.form
  if (!f.subsystem_id) return toast('请选择所属子系统', 'error')
  if (!f.menu_name.trim()) return toast('请输入菜单名称', 'error')
  if (f.sort_order === '' || Number.isNaN(Number(f.sort_order))) return toast('排序号必须为数字', 'error')
  const payload = {
    subsystem_id: Number(f.subsystem_id),
    parent_id: Number(f.parent_id) || 0,
    menu_name: f.menu_name.trim(),
    sort_order: Number(f.sort_order) || 0,
    status: f.status,
    remark: f.remark,
  }
  modal.value.saving = true
  try {
    if (modal.value.mode === 'add') {
      await dbAdd(MENU_TABLE, payload)
      toast('新增菜单成功')
    } else {
      await dbUpdate(MENU_TABLE, { menu_id: f.menu_id }, payload)
      toast('修改菜单成功')
    }
    modal.value.open = false
    await load()
    emit('data-changed')
  } catch (err) {
    toast(err.message || '操作失败', 'error')
  }
  modal.value.saving = false
}

function askDelete(row) {
  const hasChild = rows.value.some(r => String(r.parent_id) === String(row.menu_id))
  if (hasChild) return toast('该菜单存在子菜单，请先删除子菜单', 'error')
  confirmBox.value = {
    open: true,
    message: `确认删除菜单「${row.menu_name}」？该菜单在各角色中的功能授权将被同步清理，删除不可恢复`,
    action: () => doDelete(row),
  }
}

async function doDelete(row) {
  try {
    await dbDelete(MENU_TABLE, { menu_id: row.menu_id })
    toast('删除菜单成功')
  } catch (err) {
    confirmBox.value.open = false
    toast('删除失败: ' + (err.message || err), 'error')
    return
  }
  confirmBox.value.open = false
  await load()
  emit('data-changed')
}

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
})
</script>

<template>
  <transition name="panel-slide">
    <aside v-if="visible" class="menu-panel admin-panel">
      <header class="panel-head">
        <div class="panel-title">
          <span class="title-bar"></span>
          <h2>菜单管理</h2>
          <span v-if="subsystemOptions.length" class="title-sub">共 {{ subsystemOptions.length }} 个授权子系统</span>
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
          <input v-model="filters.name" class="filter-input" placeholder="菜单名称 / 子系统" />
        </div>
      </div>

      <div class="panel-table-wrap">
        <table class="panel-table">
          <thead>
            <tr>
              <th class="col-idx">序号</th>
              <th class="col-sub">子系统名称</th>
              <th class="col-name">菜单名称</th>
              <th class="col-sort">排序</th>
              <th class="col-status">状态</th>
              <th class="col-ops">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in filteredRows" :key="row.menu_id">
              <td class="cell-idx">{{ idx + 1 }}</td>
              <td class="cell-sub" :title="row.subsystem_name">{{ row.subsystem_name || '—' }}</td>
              <td class="cell-name" :style="{ paddingLeft: 8 + row.depth * 16 + 'px' }">
                <span v-if="row.depth > 0" class="tree-dot">└</span>{{ row.menu_name }}
              </td>
              <td class="cell-sort">{{ row.sort_order }}</td>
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
              <td colspan="6" class="empty">加载中...</td>
            </tr>
            <tr v-else-if="!filteredRows.length">
              <td colspan="6" class="empty">暂无菜单</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 新增/编辑弹窗 -->
      <div v-if="modal.open" class="modal-mask" @click.self="!modal.saving && (modal.open = false)">
        <div class="modal-box">
          <h3>{{ modal.mode === 'add' ? '新增菜单' : '编辑菜单' }}</h3>
          <div class="form-grid">
            <label>子系统名称
              <select v-model="modal.form.subsystem_id" @change="onSubsystemChange">
                <option v-for="s in subsystemOptions" :key="s.id" :value="s.id">{{ s.name }}</option>
              </select>
            </label>
            <label>上级菜单
              <select v-model="modal.form.parent_id">
                <option v-for="opt in parentOptions" :key="opt.id" :value="opt.id">
                  {{ '　'.repeat(opt.depth) + opt.name }}
                </option>
              </select>
            </label>
            <label class="span2">菜单名称
              <input v-model="modal.form.menu_name" placeholder="必填" />
            </label>
            <label>排序号
              <input v-model="modal.form.sort_order" type="number" min="0" />
            </label>
            <label>状态
              <select v-model="modal.form.status">
                <option value="1">启用</option>
                <option value="0">停用</option>
              </select>
            </label>
            <label class="span2">备注
              <input v-model="modal.form.remark" placeholder="选填" />
            </label>
          </div>

          <p class="form-hint">菜单即功能权限项，保存后可在「角色管理」中授权给角色；菜单编码与路由由后端自动生成，可管理你有权访问的各子系统菜单</p>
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
/* 菜单面板专有样式（共享视觉见 src/styles/admin-panel.css） */
.menu-panel { width: 528px; max-width: 94%; }

.col-idx { width: 46px; }
.col-sub { width: 145px; }
.col-name { width: auto; }
.col-sort { width: 46px; }
.col-status { width: 64px; }
.col-ops { width: 66px; }

.modal-box { width: 460px; }

.tree-dot {
  color: rgba(111, 216, 255, 0.45); margin-right: 5px;
  font-family: 'Cascadia Mono', Consolas, monospace;
}
</style>
