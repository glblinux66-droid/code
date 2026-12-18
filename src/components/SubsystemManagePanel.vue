<script setup>
import { ref, computed, watch } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete } from '../utils/request'

const TABLE = 'sys_subsystem'

const props = defineProps({
  visible: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'data-changed'])

const rows = ref([])
const loading = ref(false)
const loaded = ref(false)
const filters = ref({ name: '' })
const sort = ref({ key: '', dir: 1 })
const selected = ref(new Set())
const page = ref(1)
const pageSize = 15

const modal = ref({ open: false, mode: 'add', form: emptyForm() })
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
    subsystem_id: null,
    subsystem_code: '',
    subsystem_name: '',
    sort_order: 0,
    status: '1',
    remark: '',
  }
}

const filteredRows = computed(() => {
  return rows.value.filter(r => {
    if (filters.value.name && !String(r.subsystem_name).includes(filters.value.name)) return false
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
  pagedRows.value.length > 0 && pagedRows.value.every(r => selected.value.has(r.subsystem_id))
)

watch(() => props.visible, (v) => {
  if (v && !loaded.value) load()
})

async function load() {
  loaded.value = true
  loading.value = true
  try {
    const res = await dbList(TABLE, {})
    rows.value = (res.rows || []).map(normalize)
  } catch (err) {
    console.warn('[子系统管理] 加载失败:', err.message || err)
    rows.value = []
  }
  loading.value = false
}

function normalize(r) {
  return {
    subsystem_id: r.subsystem_id,
    subsystem_code: r.subsystem_code || '',
    subsystem_name: r.subsystem_name || '',
    sort_order: r.sort_order ?? 0,
    status: r.status || '1',
    remark: r.remark || '',
    create_time: r.create_time || '',
  }
}

function toggleSort(key) {
  if (sort.value.key === key) {
    sort.value.dir = -sort.value.dir
  } else {
    sort.value = { key, dir: 1 }
  }
}

function toggleSelect(id) {
  const s = new Set(selected.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  selected.value = s
}

function toggleSelectAll() {
  if (allChecked.value) {
    selected.value = new Set()
  } else {
    selected.value = new Set(pagedRows.value.map(r => r.subsystem_id))
  }
}

function openAdd() {
  const nextSort = rows.value.length ? Math.max(...rows.value.map(r => Number(r.sort_order) || 0)) + 1 : 0
  modal.value = { open: true, mode: 'add', form: { ...emptyForm(), sort_order: nextSort } }
}

function openEdit(row) {
  modal.value = { open: true, mode: 'edit', form: { ...row } }
}

async function saveModal() {
  const f = modal.value.form
  if (!f.subsystem_code || !f.subsystem_name) {
    toast('编码和名称不能为空', 'error')
    return
  }
  const payload = {
    subsystem_code: f.subsystem_code.trim(),
    subsystem_name: f.subsystem_name.trim(),
    sort_order: Number(f.sort_order) || 0,
    status: f.status,
    remark: f.remark || '',
  }
  try {
    if (modal.value.mode === 'add') {
      await dbAdd(TABLE, payload)
      toast('新增成功')
    } else {
      await dbUpdate(TABLE, { subsystem_id: f.subsystem_id }, payload)
      toast('修改成功')
    }
    modal.value.open = false
    await load()
    emit('data-changed')
  } catch (err) {
    toast(err.message || '操作失败', 'error')
  }
}

function askDelete(row) {
  confirmBox.value = {
    open: true,
    message: `确定删除子系统「${row.subsystem_name}」？该操作将同时删除其下属全部菜单。`,
    action: async () => {
      try {
        await dbDelete(TABLE, { subsystem_id: row.subsystem_id })
        toast('删除成功')
        await load()
        emit('data-changed')
      } catch (err) {
        toast(err.message || '删除失败', 'error')
      }
    },
  }
}

function askBulkDelete() {
  if (!selected.value.size) return
  confirmBox.value = {
    open: true,
    message: `确定删除选中的 ${selected.value.size} 个子系统？`,
    action: async () => {
      try {
        for (const id of selected.value) {
          await dbDelete(TABLE, { subsystem_id: id })
        }
        toast('批量删除成功')
        selected.value = new Set()
        await load()
        emit('data-changed')
      } catch (err) {
        toast(err.message || '批量删除失败', 'error')
      }
    },
  }
}

function confirmAction() {
  if (confirmBox.value.action) confirmBox.value.action()
  confirmBox.value.open = false
}
</script>

<template>
  <transition name="panel-slide">
    <aside v-if="visible" class="subsystem-panel">
      <header class="panel-head">
        <div class="head-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
          <span>子系统管理</span>
        </div>
        <button class="btn-close" @click="emit('close')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
        </button>
      </header>

      <div class="panel-toolbar">
        <button class="btn-add" @click="openAdd">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
          新增子系统
        </button>
        <div class="toolbar-right">
          <input v-model="filters.name" class="search-input" placeholder="子系统名称" />
        </div>
      </div>

      <div class="panel-table-wrap">
        <table class="panel-table">
          <thead>
            <tr>
              <th class="col-check">
                <input type="checkbox" :checked="allChecked" @change="toggleSelectAll" />
                <span class="th-text">全选</span>
              </th>
              <th class="sortable col-code" @click="toggleSort('subsystem_code')">
                编码
                <svg class="sort-ic" :class="{ on: sort.key === 'subsystem_code' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="sortable col-name" @click="toggleSort('subsystem_name')">
                名称
                <svg class="sort-ic" :class="{ on: sort.key === 'subsystem_name' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="sortable col-sort" @click="toggleSort('sort_order')">
                排序
                <svg class="sort-ic" :class="{ on: sort.key === 'sort_order' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="col-status">状态</th>
              <th class="col-ops">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in pagedRows" :key="row.subsystem_id" :class="{ selected: selected.has(row.subsystem_id) }">
              <td class="col-check"><input type="checkbox" :checked="selected.has(row.subsystem_id)" @change="toggleSelect(row.subsystem_id)" /></td>
              <td>{{ row.subsystem_code }}</td>
              <td class="cell-name">{{ row.subsystem_name }}</td>
              <td>{{ row.sort_order }}</td>
              <td>
                <span class="status-tag" :class="{ on: row.status === '1' }">{{ row.status === '1' ? '启用' : '停用' }}</span>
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
            <tr v-else-if="!pagedRows.length">
              <td colspan="6" class="empty">暂无数据</td>
            </tr>
          </tbody>
        </table>
      </div>

      <footer class="panel-foot">
        <button class="btn-danger" :disabled="!selected.size" @click="askBulkDelete">批量删除</button>
        <div class="pager">
          <button :disabled="page <= 1" @click="page--">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
          <button
            v-for="p in pagerPages" :key="p"
            :class="{ active: p === page }"
            @click="page = p"
          >{{ p }}</button>
          <button :disabled="page >= totalPages" @click="page++">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>
          </button>
          <span class="pager-info">共 {{ sortedRows.length }} 条</span>
        </div>
      </footer>

      <!-- 编辑弹窗 -->
      <transition name="modal-pop">
        <div v-if="modal.open" class="modal-mask" @click.self="modal.open = false">
          <div class="modal-box">
            <div class="modal-head">
              <span>{{ modal.mode === 'add' ? '新增子系统' : '编辑子系统' }}</span>
              <button class="modal-close" @click="modal.open = false">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
            </div>
            <div class="form-grid">
              <label>编码</label>
              <input v-model="modal.form.subsystem_code" placeholder="子系统编码（唯一）" />
              <label>名称</label>
              <input v-model="modal.form.subsystem_name" placeholder="子系统名称" />
              <label>排序</label>
              <input v-model.number="modal.form.sort_order" type="number" min="0" />
              <label>状态</label>
              <select v-model="modal.form.status">
                <option value="1">启用</option>
                <option value="0">停用</option>
              </select>
              <label>备注</label>
              <input v-model="modal.form.remark" placeholder="备注（可选）" />
            </div>
            <div class="modal-foot">
              <button class="btn-ghost" @click="modal.open = false">取消</button>
              <button class="btn-primary" @click="saveModal">保存</button>
            </div>
          </div>
        </div>
      </transition>

      <!-- 确认弹窗 -->
      <transition name="modal-pop">
        <div v-if="confirmBox.open" class="modal-mask" @click.self="confirmBox.open = false">
          <div class="modal-box confirm-box">
            <div class="modal-head">
              <span>操作确认</span>
              <button class="modal-close" @click="confirmBox.open = false">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
            </div>
            <p class="confirm-msg">{{ confirmBox.message }}</p>
            <div class="modal-foot">
              <button class="btn-ghost" @click="confirmBox.open = false">取消</button>
              <button class="btn-danger" @click="confirmAction">确定</button>
            </div>
          </div>
        </div>
      </transition>

      <!-- Toast -->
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
.panel-slide-enter-active, .panel-slide-leave-active { transition: transform 0.35s cubic-bezier(0.4, 0, 0.2, 1); }
.panel-slide-enter-from, .panel-slide-leave-to { transform: translateX(100%); }

.subsystem-panel {
  position: absolute; top: 0; right: 0; bottom: 0;
  width: 540px; max-width: 92%;
  z-index: 40;
  display: flex; flex-direction: column;
  background: rgba(3, 10, 24, 0.97);
  border-left: 1px solid rgba(0, 240, 255, 0.25);
  box-shadow: -24px 0 60px rgba(0, 0, 0, 0.6), inset 1px 0 0 rgba(0, 240, 255, 0.08);
}

.panel-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 20px 12px;
  border-bottom: 1px solid rgba(0, 240, 255, 0.12);
  flex-shrink: 0;
}
.head-title {
  display: flex; align-items: center; gap: 8px;
  font-size: 15px; font-weight: 600; color: #e8f7ff; letter-spacing: 1px;
}
.head-title svg { width: 18px; height: 18px; color: #00f0ff; }
.btn-close {
  width: 28px; height: 28px; border-radius: 3px;
  background: transparent; border: 1px solid rgba(0, 240, 255, 0.2);
  color: rgba(255, 255, 255, 0.5); cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: all 0.2s;
}
.btn-close:hover { border-color: #00f0ff; color: #00f0ff; }
.btn-close svg { width: 14px; height: 14px; }

.panel-toolbar {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 20px; flex-shrink: 0;
}
.btn-add {
  display: flex; align-items: center; gap: 5px;
  background: linear-gradient(135deg, rgba(0, 180, 255, 0.25), rgba(0, 240, 255, 0.12));
  border: 1px solid rgba(0, 240, 255, 0.45);
  color: #00f0ff; font-size: 12px; font-weight: 600;
  padding: 6px 14px; border-radius: 3px; cursor: pointer;
  transition: all 0.2s; letter-spacing: 1px;
}
.btn-add:hover { background: rgba(0, 240, 255, 0.2); box-shadow: 0 0 12px rgba(0, 240, 255, 0.3); }
.btn-add svg { width: 14px; height: 14px; }
.toolbar-right { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.search-input {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(0, 240, 255, 0.2);
  color: #d8f4ff; font-size: 12px; font-family: inherit;
  padding: 5px 10px; border-radius: 2px; outline: none;
  width: 130px; transition: border-color 0.2s;
}
.search-input:focus { border-color: #00f0ff; }
.search-input::placeholder { color: rgba(255, 255, 255, 0.3); }

.panel-table-wrap { flex: 1; overflow: auto; padding: 0 20px; }
.panel-table { table-layout: fixed; width: 100%; border-collapse: collapse; font-size: 12px; }
.panel-table thead th {
  position: sticky; top: 0; z-index: 5;
  background: rgba(0, 70, 140, 0.55);
  color: #9fdcff; font-weight: 600; letter-spacing: 1px;
  padding: 9px 8px; text-align: left; white-space: nowrap;
  border-bottom: 1px solid rgba(0, 240, 255, 0.25);
}
.panel-table th.sortable { cursor: pointer; user-select: none; }
.panel-table th.sortable:hover { background: rgba(0, 90, 170, 0.6); }
.sort-ic { width: 12px; height: 12px; vertical-align: -2px; color: rgba(0, 240, 255, 0.4); margin-left: 3px; }
.sort-ic.on { color: #00f0ff; filter: drop-shadow(0 0 3px rgba(0, 240, 255, 0.6)); }

.panel-table tbody td {
  padding: 8px; color: rgba(255, 255, 255, 0.8);
  border-bottom: 1px solid rgba(0, 240, 255, 0.07);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.panel-table tbody tr { transition: background 0.15s; }
.panel-table tbody tr:hover { background: rgba(0, 240, 255, 0.05); }
.panel-table tbody tr.selected { background: rgba(0, 140, 255, 0.16); }
.cell-name { color: #e8f7ff; font-weight: 500; }
.empty { text-align: center; color: rgba(255, 255, 255, 0.35); padding: 30px 0 !important; }

.col-check { width: 52px; }
.col-code { width: 100px; }
.col-name { width: auto; }
.col-sort { width: 52px; }
.col-status { width: 52px; }
.col-ops { width: 72px; }
.col-check input { accent-color: #00c8ff; width: 14px; height: 14px; cursor: pointer; vertical-align: -2px; }
.th-text { margin-left: 4px; }
.status-tag {
  display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 2px;
  background: rgba(255, 255, 255, 0.08); color: rgba(255, 255, 255, 0.45);
  border: 1px solid rgba(255, 255, 255, 0.1);
}
.status-tag.on {
  background: rgba(0, 240, 255, 0.1); color: #00f0ff;
  border-color: rgba(0, 240, 255, 0.3);
}
.op-edit, .op-del {
  background: transparent; border: none; cursor: pointer;
  padding: 3px; margin-right: 4px; vertical-align: middle;
}
.op-edit { color: #2fd6c3; }
.op-edit:hover { color: #5ff0d8; filter: drop-shadow(0 0 4px rgba(47, 214, 195, 0.7)); }
.op-del { color: #ff6b8a; }
.op-del:hover { color: #ff9db0; filter: drop-shadow(0 0 4px rgba(255, 107, 138, 0.7)); }
.op-edit svg, .op-del svg { width: 14px; height: 14px; }

.panel-foot {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 20px; border-top: 1px solid rgba(0, 240, 255, 0.12);
  flex-shrink: 0;
}
.btn-danger {
  background: rgba(255, 80, 100, 0.15); border: 1px solid rgba(255, 80, 100, 0.35);
  color: #ff8a9a; font-size: 12px; padding: 5px 14px; border-radius: 3px;
  cursor: pointer; transition: all 0.2s;
}
.btn-danger:hover:not(:disabled) { background: rgba(255, 80, 100, 0.3); }
.btn-danger:disabled { opacity: 0.35; cursor: not-allowed; }
.pager { display: flex; align-items: center; gap: 3px; }
.pager button {
  min-width: 26px; height: 26px; border-radius: 2px;
  background: rgba(0, 60, 120, 0.3); border: 1px solid rgba(0, 240, 255, 0.15);
  color: rgba(255, 255, 255, 0.6); font-size: 11px; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: all 0.15s;
}
.pager button:hover:not(:disabled) { border-color: #00f0ff; color: #00f0ff; }
.pager button:disabled { opacity: 0.3; cursor: not-allowed; }
.pager button.active { background: rgba(0, 240, 255, 0.2); border-color: #00f0ff; color: #00f0ff; }
.pager button svg { width: 13px; height: 13px; }
.pager-info { font-size: 11px; color: rgba(255, 255, 255, 0.4); margin-left: 8px; }

/* Modal */
.modal-mask {
  position: absolute; inset: 0; z-index: 60;
  background: rgba(0, 0, 0, 0.6);
  display: flex; align-items: center; justify-content: center;
}
.modal-box {
  width: 380px; max-width: 90%;
  background: rgba(6, 20, 42, 0.98);
  border: 1px solid rgba(0, 240, 255, 0.35);
  border-radius: 4px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.7);
}
.modal-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 16px; border-bottom: 1px solid rgba(0, 240, 255, 0.15);
  font-size: 14px; font-weight: 600; color: #e8f7ff;
}
.modal-close {
  background: transparent; border: none; cursor: pointer;
  color: rgba(255, 255, 255, 0.4); display: flex; padding: 2px;
}
.modal-close:hover { color: #00f0ff; }
.modal-close svg { width: 15px; height: 15px; }
.form-grid {
  display: grid; grid-template-columns: 60px 1fr;
  gap: 10px 12px; padding: 16px;
  align-items: center;
}
.form-grid label {
  font-size: 12px; color: rgba(255, 255, 255, 0.65);
  text-align: right; letter-spacing: 1px;
}
.form-grid input, .form-grid select {
  background: rgba(0, 40, 80, 0.4);
  border: 1px solid rgba(0, 240, 255, 0.2);
  color: #d8f4ff; font-size: 12px; font-family: inherit;
  padding: 6px 10px; border-radius: 2px; outline: none;
  width: 100%;
}
.form-grid input:focus, .form-grid select:focus { border-color: #00f0ff; }
.form-grid select { cursor: pointer; }
.form-grid select option { background: #06122a; color: #cfeeff; }
.modal-foot {
  display: flex; justify-content: flex-end; gap: 8px;
  padding: 12px 16px; border-top: 1px solid rgba(0, 240, 255, 0.1);
}
.btn-ghost {
  background: transparent; border: 1px solid rgba(255, 255, 255, 0.2);
  color: rgba(255, 255, 255, 0.6); font-size: 12px; padding: 5px 16px;
  border-radius: 3px; cursor: pointer; transition: all 0.2s;
}
.btn-ghost:hover { border-color: rgba(255, 255, 255, 0.4); color: #fff; }
.btn-primary {
  background: linear-gradient(135deg, rgba(0, 180, 255, 0.35), rgba(0, 240, 255, 0.18));
  border: 1px solid rgba(0, 240, 255, 0.5);
  color: #00f0ff; font-size: 12px; font-weight: 600;
  padding: 5px 20px; border-radius: 3px; cursor: pointer;
  transition: all 0.2s; letter-spacing: 1px;
}
.btn-primary:hover { box-shadow: 0 0 12px rgba(0, 240, 255, 0.35); }

.confirm-box { width: 320px; }
.confirm-msg { padding: 16px; font-size: 13px; color: rgba(255, 255, 255, 0.8); line-height: 1.6; }

.modal-pop-enter-active, .modal-pop-leave-active { transition: opacity 0.2s; }
.modal-pop-enter-from, .modal-pop-leave-to { opacity: 0; }

/* Toast */
.panel-toast {
  position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%);
  z-index: 70;
  display: flex; align-items: center; gap: 8px;
  background: rgba(6, 20, 42, 0.95);
  border: 1px solid rgba(0, 240, 255, 0.3);
  padding: 8px 16px; border-radius: 3px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
  font-size: 12px; color: #d8f4ff;
}
.panel-toast.success { border-color: rgba(0, 240, 255, 0.4); }
.panel-toast.error { border-color: rgba(255, 80, 100, 0.4); }
.toast-ico { width: 17px; height: 17px; flex-shrink: 0; }
.panel-toast.success .toast-ico { color: #00f0ff; }
.panel-toast.error .toast-ico { color: #ff6b8a; }

.toast-pop-enter-active, .toast-pop-leave-active { transition: all 0.3s; }
.toast-pop-enter-from, .toast-pop-leave-to { opacity: 0; transform: translateX(-50%) translateY(10px); }

.panel-table-wrap::-webkit-scrollbar { width: 5px; height: 5px; }
.panel-table-wrap::-webkit-scrollbar-track { background: transparent; }
.panel-table-wrap::-webkit-scrollbar-thumb { background: rgba(0, 240, 255, 0.1); border-radius: 3px; }
.panel-table-wrap::-webkit-scrollbar-thumb:hover { background: rgba(0, 240, 255, 0.25); }

@media (max-width: 900px) {
  .subsystem-panel { width: 100%; max-width: 100%; }
}
</style>
