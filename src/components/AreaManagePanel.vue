<script setup>
import { ref, watch } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete, dbTree } from '../utils/request'
import { filterAreaTree, filterIntersections } from '../utils/dataPerm'
import '../styles/admin-panel.css'

const AREA_TABLE = 'sys_area'
const INTERSECTION_TABLE = 'biz_intersection'

const props = defineProps({
  visible: { type: Boolean, default: false },
  areas: { type: Array, default: () => [] },
  isSuper: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'data-changed'])

const tree = ref([])
const loading = ref(false)
const loaded = ref(false)
const expanded = ref(new Set())
const selectedId = ref(null)
const intersectionCounts = ref(null)

const modal = ref({
  open: false,
  mode: 'add',
  parentId: '0',
  form: emptyForm(),
  readonly: { area_code: '', division_code: '' },
})
const confirmBox = ref({ open: false, message: '', action: null })

function emptyForm() {
  return { area_id: null, area_name: '', division_code: '', remark: '' }
}

watch(() => props.visible, (v) => {
  if (v && !loaded.value) load()
  else if (!v) loaded.value = false
})

function normalizeNode(r) {
  return {
    area_id: r.area_id,
    parent_id: r.parent_id,
    area_code: r.area_code || '',
    division_code: r.division_code || '',
    area_name: r.area_name,
    area_level: r.area_level,
    sort_order: Number(r.sort_order) || 0,
    status: r.status,
    remark: r.remark || '',
    child_count: Number(r.child_count) || 0,
    children: (r.children || []).map(normalizeNode),
  }
}

function buildTree(flat) {
  const map = {}
  flat.forEach(r => {
    map[r.area_id] = {
      area_id: r.area_id,
      parent_id: r.parent_id,
      area_code: r.area_code || '',
      division_code: r.division_code || '',
      area_name: r.area_name,
      area_level: r.area_level,
      sort_order: Number(r.sort_order) || 0,
      status: r.status,
      remark: r.remark || '',
      child_count: 0,
      children: [],
    }
  })
  const roots = []
  flat.forEach(r => {
    const node = map[r.area_id]
    const pid = r.parent_id
    if (pid && String(pid) !== '0' && map[pid]) map[pid].children.push(node)
    else roots.push(node)
  })
  const fix = (list) => {
    list.sort((a, b) => a.sort_order - b.sort_order || String(a.area_id).localeCompare(String(b.area_id)))
    list.forEach(n => { n.child_count = n.children.length; fix(n.children) })
  }
  fix(roots)
  return roots
}

async function fetchTree() {
  try {
    const res = await dbTree(AREA_TABLE, { status: '1' })
    if (res.rows && res.rows.length) return permFilter(res.rows.map(normalizeNode))
  } catch (err) {
    console.warn('[区域管理] tree 接口不可用，回退 list:', err.message || err)
  }
  try {
    const res = await dbList(AREA_TABLE, { status: '1' })
    return permFilter(buildTree(res.rows || []))
  } catch (err) {
    console.warn('[区域管理] 加载区域表失败:', err.message || err)
    return []
  }
}

function permFilter(nodes) {
  return props.isSuper ? nodes : filterAreaTree(nodes, props.areas)
}

async function load() {
  loaded.value = true
  loading.value = true
  tree.value = await fetchTree()
  if (tree.value.length) expanded.value = new Set([tree.value[0].area_id])
  await loadIntersectionCounts()
  loading.value = false
}

/* 增删改成功后：重新请求后台查询接口并刷新面板 */
async function reload() {
  loading.value = true
  tree.value = await fetchTree()
  await loadIntersectionCounts()
  loading.value = false
  emit('data-changed')
}

async function loadIntersectionCounts() {
  try {
    const res = await dbList(INTERSECTION_TABLE, {})
    const counts = new Map()
    ;filterIntersections(res.rows || [], props.areas).forEach(r => {
      const key = String(r.area_id || '')
      if (key) counts.set(key, (counts.get(key) || 0) + 1)
    })
    intersectionCounts.value = counts
  } catch {
    intersectionCounts.value = null
  }
}

function nodeCount(node) {
  if (node.children.length) return node.child_count || node.children.length
  if (intersectionCounts.value) return intersectionCounts.value.get(String(node.area_id)) || 0
  return 0
}

function toggleExpand(id) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

function selectNode(node) {
  selectedId.value = node.area_id
}

function openAddRoot() {
  modal.value = { open: true, mode: 'add', parentId: '0', form: emptyForm(), readonly: { area_code: '', division_code: '' } }
}

function openAddChild(node) {
  modal.value = { open: true, mode: 'add', parentId: node.area_id, form: emptyForm(), readonly: { area_code: '', division_code: '' } }
  const next = new Set(expanded.value)
  next.add(node.area_id)
  expanded.value = next
}

function openEdit(node) {
  modal.value = {
    open: true,
    mode: 'edit',
    parentId: node.parent_id,
    form: { area_id: node.area_id, area_name: node.area_name, division_code: node.division_code || '', remark: node.remark },
    readonly: { area_code: node.area_code || '', division_code: node.division_code || '' },
  }
}

function validDivision(code) {
  return /^\d{6}$/.test(code || '')
}

async function saveModal() {
  const { mode, parentId, form, readonly } = modal.value
  if (!form.area_name) return alert('请填写区域名称')
  const isRoot = String(parentId) === '0'

  if (mode === 'add') {
    if (isRoot && !validDivision(form.division_code)) return alert('顶级区域必填 6 位行政区划代码')
    const data = { parent_id: parentId, area_name: form.area_name, status: '1', remark: form.remark }
    if (isRoot) data.division_code = form.division_code
    try {
      await dbAdd(AREA_TABLE, data)
    } catch (err) {
      return alert('后端新增失败: ' + (err.message || err))
    }
    await reload()
  } else {
    const data = { area_name: form.area_name, remark: form.remark }
    if (!readonly.division_code && form.division_code) {
      if (!validDivision(form.division_code)) return alert('行政区划代码须为 6 位数字')
      data.division_code = form.division_code
    }
    try {
      await dbUpdate(AREA_TABLE, { area_id: form.area_id }, data)
    } catch (err) {
      return alert('后端修改失败: ' + (err.message || err))
    }
    await reload()
  }
  modal.value.open = false
}

function countDescendants(node) {
  return node.children.reduce((acc, c) => acc + 1 + countDescendants(c), 0)
}

function askDelete(node) {
  const total = countDescendants(node)
  confirmBox.value = {
    open: true,
    message: total > 0
      ? `确认删除区域「${node.area_name}」及其 ${total} 个子孙子区？其下路口与角色授权将一并清理`
      : `确认删除区域「${node.area_name}」？其下路口与角色授权将一并清理`,
    action: () => doDelete(node),
  }
}

async function doDelete(node) {
  try {
    await dbDelete(AREA_TABLE, { area_id: node.area_id })
  } catch (err) {
    confirmBox.value.open = false
    return alert('后端删除失败: ' + (err.message || err))
  }
  await reload()
  if (String(selectedId.value) === String(node.area_id)) selectedId.value = null
  confirmBox.value.open = false
}
</script>

<template>
  <transition name="area-slide">
    <aside v-if="visible" class="area-panel admin-panel">
      <header class="panel-head">
        <div class="panel-title">
          <span class="title-bar"></span>
          <h2>区域管理</h2>
        </div>
        <div class="head-actions">
          <button class="btn-close" @click="emit('close')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>
      </header>

      <div class="area-body">
        <div class="section-card">
          <div class="section-head">
            <span class="sec-icon">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>
            </span>
            <span class="sec-title">区域结构</span>
            <button class="btn-add-round" title="新增区域" @click="openAddRoot">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
            </button>
          </div>

          <div class="tree-wrap">
            <template v-for="root in tree" :key="root.area_id">
              <div
                class="tree-row root-row"
                :class="{ selected: selectedId === root.area_id }"
                @click="selectNode(root)"
              >
                <button
                  class="expand-btn"
                  :class="{ open: expanded.has(root.area_id), empty: !root.children.length }"
                  @click.stop="root.children.length && toggleExpand(root.area_id)"
                >
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l10 7-10 7z"/></svg>
                </button>
                <svg class="person-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/>
                </svg>
                <span class="node-name" :title="root.area_code">{{ root.area_name }}<em>({{ nodeCount(root) }})</em></span>
                <span class="row-actions">
                  <button class="act add" title="新增子区" @click.stop="openAddChild(root)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 5v14M5 12h14"/></svg>
                  </button>
                  <button class="act edit" title="编辑" @click.stop="openEdit(root)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5z"/></svg>
                  </button>
                  <button class="act del" title="删除" @click.stop="askDelete(root)">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
                  </button>
                </span>
              </div>

              <template v-if="expanded.has(root.area_id)">
                <div
                  v-for="child in root.children"
                  :key="child.area_id"
                  class="tree-row child-row"
                  :class="{ selected: selectedId === child.area_id }"
                  @click="selectNode(child)"
                >
                  <svg class="person-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/>
                  </svg>
                  <span class="node-name" :title="child.area_code">{{ child.area_name }}<em>({{ nodeCount(child) }})</em></span>
                  <span class="row-actions">
                    <button class="act edit" title="编辑" @click.stop="openEdit(child)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5z"/></svg>
                    </button>
                    <button class="act del" title="删除" @click.stop="askDelete(child)">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
                    </button>
                  </span>
                </div>
                <div v-if="!root.children.length" class="tree-empty">暂无子区域</div>
              </template>
            </template>

            <div v-if="loading" class="tree-empty">加载中...</div>
            <div v-else-if="!tree.length" class="tree-empty">暂无区域数据</div>
          </div>
        </div>
      </div>

      <div v-if="modal.open" class="modal-mask" @click.self="modal.open = false">
        <div class="modal-box">
          <h3>{{ modal.mode === 'add' ? (String(modal.parentId) === '0' ? '新增区域' : '新增子区') : '编辑区域' }}</h3>
          <div class="form-grid">
            <label class="full">区域名称<input v-model="modal.form.area_name" placeholder="必填" /></label>
            <label v-if="modal.mode === 'add' && String(modal.parentId) === '0'" class="full">
              行政区划代码<input v-model="modal.form.division_code" placeholder="6 位数字，如 510115" maxlength="6" />
            </label>
            <label v-if="modal.mode === 'edit' && !modal.readonly.division_code" class="full">
              行政区划代码（补录）<input v-model="modal.form.division_code" placeholder="存量区域可补录 6 位数字" maxlength="6" />
            </label>
            <div v-if="modal.mode === 'edit'" class="full code-line">
              <span>区域编号：{{ modal.readonly.area_code || '—' }}</span>
              <span v-if="modal.readonly.division_code">行政区划：{{ modal.readonly.division_code }}</span>
            </div>
            <label class="full">备注<input v-model="modal.form.remark" /></label>
          </div>
          <div class="modal-foot">
            <button class="btn-cancel" @click="modal.open = false">取消</button>
            <button class="btn-save" @click="saveModal">保存</button>
          </div>
        </div>
      </div>

      <div v-if="confirmBox.open" class="modal-mask" @click.self="confirmBox.open = false">
        <div class="modal-box confirm-box">
          <p>{{ confirmBox.message }}</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="confirmBox.open = false">取消</button>
            <button class="btn-danger" @click="confirmBox.action()">确认删除</button>
          </div>
        </div>
      </div>
    </aside>
  </transition>
</template>

<style scoped>
/* 区域管理面板专有样式（共享视觉见 src/styles/admin-panel.css） */
.area-panel { width: 400px; max-width: 92%; z-index: 41; }

.area-slide-enter-active, .area-slide-leave-active {
  transition: transform 0.32s cubic-bezier(0.22, 0.8, 0.32, 1), opacity 0.28s;
}
.area-slide-enter-from, .area-slide-leave-to { transform: translateX(100%); opacity: 0.4; }

/* === 区划卡片与树 === */
.area-body { flex: 1; overflow: hidden; padding: 14px 16px; display: flex; }
.section-card {
  flex: 1; display: flex; flex-direction: column;
  border: 1px solid rgba(120, 170, 210, 0.16);
  background: rgba(2, 16, 32, 0.45);
  border-radius: 6px; overflow: hidden;
}
.section-head {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 12px; flex-shrink: 0;
  border-bottom: 1px solid rgba(148, 200, 235, 0.10);
  background: rgba(8, 30, 52, 0.6);
}
.sec-icon { color: #6fd8ff; display: flex; }
.sec-icon svg { width: 15px; height: 15px; }
.sec-title { font-size: 12px; color: #8fb0c4; letter-spacing: 1.5px; flex: 1; }
.btn-add-round {
  width: 22px; height: 22px; border-radius: 4px;
  background: rgba(62, 200, 130, 0.12);
  border: 1px solid rgba(62, 200, 130, 0.38);
  color: #5ce0a8; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: background 0.15s;
}
.btn-add-round:hover { background: rgba(62, 200, 130, 0.24); }
.btn-add-round svg { width: 12px; height: 12px; }

.tree-wrap { flex: 1; overflow-y: auto; padding: 6px 0; }
.tree-wrap::-webkit-scrollbar { width: 6px; }
.tree-wrap::-webkit-scrollbar-track { background: transparent; }
.tree-wrap::-webkit-scrollbar-thumb { background: rgba(120, 180, 220, 0.18); border-radius: 3px; }

.tree-row {
  display: flex; align-items: center; gap: 6px;
  padding: 8px 10px 8px 6px;
  cursor: pointer;
  transition: background 0.12s;
}
.tree-row:hover { background: rgba(53, 182, 255, 0.06); }
.tree-row.selected {
  background: rgba(53, 182, 255, 0.10);
  box-shadow: inset 2px 0 0 #35b6ff;
}
.child-row { padding-left: 34px; }

.expand-btn {
  width: 16px; height: 16px; flex-shrink: 0;
  background: transparent; border: none; cursor: pointer;
  color: #6f9ab8; padding: 0;
  display: flex; align-items: center; justify-content: center;
  transition: transform 0.2s;
}
.expand-btn svg { width: 11px; height: 11px; }
.expand-btn.open { transform: rotate(90deg); }
.expand-btn.empty { visibility: hidden; }

.person-ic { width: 14px; height: 14px; flex-shrink: 0; color: #5fb8e8; }
.root-row .person-ic { color: #6fd8ff; }

.node-name {
  flex: 1; font-size: 13px; color: rgba(214, 232, 245, 0.85);
  letter-spacing: 0.5px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.root-row .node-name { color: #eaf6ff; font-weight: 600; }
.node-name em {
  font-style: normal; font-size: 12px; color: #6f9ab8;
  margin-left: 2px;
}

.row-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.act {
  width: 22px; height: 22px; border: none; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  background: transparent; padding: 0; border-radius: 4px;
  transition: background 0.12s, color 0.12s;
}
.act svg { width: 13px; height: 13px; }
.act.add { color: #4fbf7f; }
.act.add:hover { color: #93e8b8; background: rgba(62, 200, 130, 0.12); }
.act.edit { color: #5fb8e8; }
.act.edit:hover { color: #a5e2ff; background: rgba(53, 182, 255, 0.12); }
.act.del { color: #e46a76; }
.act.del:hover { color: #ff9aa5; background: rgba(230, 80, 95, 0.12); }

.tree-empty {
  padding: 18px 0; text-align: center;
  font-size: 12px; color: rgba(148, 176, 198, 0.42); letter-spacing: 1px;
}

/* === 弹窗（单列表单） === */
.modal-box { width: 360px; }
.form-grid { grid-template-columns: 1fr; }
.form-grid label.full, .form-grid .full { grid-column: 1 / -1; }
.code-line {
  display: flex; gap: 16px; font-size: 11px;
  color: #6f93ad; letter-spacing: 1px;
}
</style>
