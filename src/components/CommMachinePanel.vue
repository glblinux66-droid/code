<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete } from '../utils/request'
import '../styles/admin-panel.css'

const TABLE = 'biz_comm_machine'

const props = defineProps({
  visible: { type: Boolean, default: false },
})
const emit = defineEmits(['close'])

const rows = ref([])
const loading = ref(false)
const loaded = ref(false)
const filters = ref({ name: '' })
const sort = ref({ key: '', dir: 1 })
const selected = ref(new Set())
const page = ref(1)
const pageSize = 15

const modal = ref({ open: false, mode: 'add', form: emptyForm() })
const modalTitle = computed(() => (modal.value.mode === 'add' ? '新增通信机' : '编辑通信机'))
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
    comm_id: null,
    comm_name: '',
    comm_ip: '',
    ipParts: ['', '', '', ''],
    hb_center: '',
    hb_signal: '',
    max_signal: '',
    push_msg_port: '',
  }
}

const filteredRows = computed(() => {
  return rows.value.filter(r => {
    if (filters.value.name && !String(r.comm_name).includes(filters.value.name)) return false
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
  pagedRows.value.length > 0 && pagedRows.value.every(r => selected.value.has(r.comm_id))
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
    console.warn('[通信机配置] 加载失败:', err.message || err)
    rows.value = []
  }
  loading.value = false
}

function normalize(r) {
  return {
    comm_id: r.comm_id,
    comm_no: r.comm_no || '',
    comm_name: r.comm_name || '',
    comm_ip: r.comm_ip || '',
    hb_center: r.hb_center || '',
    hb_signal: r.hb_signal || '',
    max_signal: r.max_signal || '',
    push_msg_port: r.push_msg_port || '',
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

function toggleSelectAll() {
  const next = new Set(selected.value)
  if (allChecked.value) {
    pagedRows.value.forEach(r => next.delete(r.comm_id))
  } else {
    pagedRows.value.forEach(r => next.add(r.comm_id))
  }
  selected.value = next
}

function toggleSelect(id) {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

function openAdd() {
  modal.value = { open: true, mode: 'add', form: emptyForm() }
}

function openEdit(row) {
  const ip = row.comm_ip || ''
  const segs = ip ? ip.split('.') : ['', '', '', '']
  while (segs.length < 4) segs.push('')
  modal.value = {
    open: true,
    mode: 'edit',
    form: {
      comm_id: row.comm_id,
      comm_name: row.comm_name,
      comm_ip: ip,
      ipParts: segs,
      hb_center: String(row.hb_center),
      hb_signal: String(row.hb_signal),
      max_signal: String(row.max_signal),
      push_msg_port: String(row.push_msg_port ?? ''),
    },
  }
}

function validIp(ip) {
  if (!ip) return false
  const segs = String(ip).split('.')
  if (segs.length !== 4) return false
  return segs.every(s => /^\d{1,3}$/.test(s) && Number(s) <= 255)
}

const ipError = ref(false)
const ipRefs = []
function setIpRef(el, i) {
  if (el) ipRefs[i] = el
}

function composeIp() {
  const f = modal.value.form
  if (!f.ipParts || f.ipParts.every(p => p === '')) f.comm_ip = ''
  else f.comm_ip = f.ipParts.join('.')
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
  if (el) { el.focus(); el.select() }
}

async function saveModal() {
  const f = modal.value.form
  if (!f.comm_name.trim()) return alert('请输入通信机名称')
  if (!f.comm_ip || !f.comm_ip.trim()) { ipError.value = true; return alert('请输入通信机IP') }
  if (!validIp(f.comm_ip)) { ipError.value = true; return alert('IP格式不合法（需为 x.x.x.x，每段 0-255）') }
  ipError.value = false
  const hbCenter = Number(f.hb_center)
  if (!f.hb_center || isNaN(hbCenter) || hbCenter < 1 || hbCenter > 3600) return alert('与中心机心跳间隔需为 1~3600 秒')
  const hbSignal = Number(f.hb_signal)
  if (!f.hb_signal || isNaN(hbSignal) || hbSignal < 1 || hbSignal > 3600) return alert('与信号机心跳间隔需为 1~3600 秒')
  const maxSig = Number(f.max_signal)
  if (!f.max_signal || isNaN(maxSig) || maxSig < 1 || maxSig > 65535) return alert('最大连接信号机数量需为 1~65535')
  const pushPort = Number(f.push_msg_port)
  if (!f.push_msg_port || isNaN(pushPort) || pushPort < 1 || pushPort > 65535) return alert('信号机推送端口需为 1~65535')
  /* V1.28：comm_name 全局唯一，前端预校验（后端兜底应答 comm_name already exists） */
  const name = f.comm_name.trim()
  const dup = rows.value.some(r =>
    String(r.comm_name) === name && (modal.value.mode === 'add' || String(r.comm_id) !== String(f.comm_id)))
  if (dup) return alert('通信机名称已存在，须全局唯一')

  try {
    if (modal.value.mode === 'add') {
      await dbAdd(TABLE, {
        comm_name: name,
        comm_ip: f.comm_ip.trim(),
        hb_center: hbCenter,
        hb_signal: hbSignal,
        max_signal: maxSig,
        push_msg_port: pushPort,
      })
      toast('新增通信机成功')
    } else {
      const res = await dbUpdate(TABLE, { comm_id: f.comm_id }, {
        comm_name: name,
        comm_ip: f.comm_ip.trim(),
        hb_center: hbCenter,
        hb_signal: hbSignal,
        max_signal: maxSig,
        push_msg_port: pushPort,
      })
      /* V1.28：改名时后端同事务同步 biz_intersection 绑定行，应答附 sync_count */
      const synced = res && res.sync_count ? Number(res.sync_count) : 0
      toast(synced > 0 ? `修改通信机成功，已同步 ${synced} 个路口的绑定` : '修改通信机成功')
    }
    modal.value.open = false
    await load()
  } catch (err) {
    toast(err.message || '操作失败', 'error')
  }
}

/* V1.28：名下仍有绑定路口的通信机禁止删除（后端兜底应答 bound intersections exist），
   前端删除前按 comm_machine 过滤预查绑定路口数，提前以中文提示。 */
async function boundIntersectionCount(name) {
  try {
    const res = await dbList('biz_intersection', { comm_machine: String(name || '') })
    return (res.rows || []).length
  } catch (err) {
    console.warn('[通信机配置] 预查绑定路口失败:', err.message || err)
    return -1
  }
}

async function askDelete(row) {
  const bound = await boundIntersectionCount(row.comm_name)
  if (bound > 0) {
    return toast(`通信机「${row.comm_name}」名下仍有 ${bound} 个绑定路口，请先在路口管理中解绑或改绑后再删除`, 'error')
  }
  confirmBox.value = {
    open: true,
    message: `确认删除通信机「${row.comm_name}」？`,
    action: () => doDelete([row]),
  }
}

async function askBulkDelete() {
  const list = rows.value.filter(r => selected.value.has(r.comm_id))
  if (!list.length) return
  for (const row of list) {
    const bound = await boundIntersectionCount(row.comm_name)
    if (bound > 0) {
      selected.value = new Set()
      return toast(`通信机「${row.comm_name}」名下仍有 ${bound} 个绑定路口，请先在路口管理中解绑或改绑后再删除`, 'error')
    }
  }
  confirmBox.value = {
    open: true,
    message: `确认删除选中的 ${list.length} 台通信机？`,
    action: () => doDelete(list),
  }
}

async function doDelete(list) {
  try {
    for (const row of list) {
      await dbDelete(TABLE, { comm_id: row.comm_id })
    }
    toast(`成功删除 ${list.length} 台通信机`)
  } catch (err) {
    confirmBox.value.open = false
    toast('删除失败: ' + (err.message || err), 'error')
    return
  }
  confirmBox.value.open = false
  selected.value = new Set()
  await load()
}

function resetFilters() {
  filters.value = { name: '' }
  sort.value = { key: '', dir: 1 }
  page.value = 1
}

function exportCsv() {
  const head = ['序号', '通信机名称', '通信机IP', '中心机心跳(秒)', '信号机心跳(秒)', '最大连接数', '推送端口', '创建时间']
  const lines = [head.join(',')]
  sortedRows.value.forEach(r => {
    lines.push([r.comm_no, r.comm_name, r.comm_ip, r.hb_center, r.hb_signal, r.max_signal, r.push_msg_port, r.create_time]
      .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
  })
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = '通信机配置.csv'
  a.click()
  URL.revokeObjectURL(url)
}

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
})
</script>

<template>
  <transition name="panel-slide">
    <aside v-if="visible" class="comm-panel admin-panel">
      <header class="panel-head">
        <div class="panel-title">
          <span class="title-bar"></span>
          <h2>通信机配置</h2>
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
          <input
            v-model="filters.name"
            class="filter-input"
            placeholder="通信机名称"
            @input="page = 1"
          />
          <button class="btn-reset" @click="resetFilters">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
            重置
          </button>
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
              <th class="col-no sortable" @click="toggleSort('comm_no')">
                序号
                <svg class="sort-ic" :class="{ on: sort.key === 'comm_no' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="col-name sortable" @click="toggleSort('comm_name')">
                通信机名称
                <svg class="sort-ic" :class="{ on: sort.key === 'comm_name' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="col-ip">通信机IP</th>
              <th class="col-max sortable" @click="toggleSort('max_signal')">
                最大连接
                <svg class="sort-ic" :class="{ on: sort.key === 'max_signal' }" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5l4 5H8z"/><path d="M12 19l-4-5h8z" opacity="0.35"/></svg>
              </th>
              <th class="col-ops">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in pagedRows" :key="row.comm_id" :class="{ selected: selected.has(row.comm_id) }">
              <td class="col-check"><input type="checkbox" :checked="selected.has(row.comm_id)" @change="toggleSelect(row.comm_id)" /></td>
              <td class="cell-no">{{ row.comm_no }}</td>
              <td class="cell-name">{{ row.comm_name }}</td>
              <td>{{ row.comm_ip }}</td>
              <td>{{ row.max_signal }}</td>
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

      <div v-if="modal.open" class="cm-mask" @click.self="modal.open = false">
        <div class="cm-dialog" role="dialog" aria-modal="true" :aria-label="modalTitle">
          <header class="cm-head">
            <h3>{{ modalTitle }}</h3>
            <button type="button" class="cm-close" aria-label="关闭" @click="modal.open = false">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
            </button>
          </header>
          <div class="cm-form">
            <label class="cm-field">
              <span class="cm-label">通信机名称<em class="req">*</em></span>
              <input v-model="modal.form.comm_name" placeholder="请输入" />
            </label>
            <label class="cm-field">
              <span class="cm-label">通信机IP<em class="req">*</em></span>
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
            <label class="cm-field">
              <span class="cm-label">中心机心跳间隔（秒）<em class="req">*</em></span>
              <input v-model="modal.form.hb_center" type="text" inputmode="numeric" maxlength="4" placeholder="1~3600" />
            </label>
            <label class="cm-field">
              <span class="cm-label">信号机心跳间隔（秒）<em class="req">*</em></span>
              <input v-model="modal.form.hb_signal" type="text" inputmode="numeric" maxlength="4" placeholder="1~3600" />
            </label>
            <label class="cm-field">
              <span class="cm-label">最大连接信号机数量<em class="req">*</em></span>
              <input v-model="modal.form.max_signal" type="text" inputmode="numeric" maxlength="5" placeholder="1~65535" />
            </label>
            <label class="cm-field">
              <span class="cm-label">信号机推送端口<em class="req">*</em></span>
              <input v-model="modal.form.push_msg_port" type="text" inputmode="numeric" maxlength="5" placeholder="1~65535" />
            </label>
          </div>
          <footer class="cm-foot">
            <button type="button" class="btn-cancel" @click="modal.open = false">取消</button>
            <button type="button" class="btn-save" @click="saveModal">保存</button>
          </footer>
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
/* 通信机配置面板专有样式（共享视觉见 src/styles/admin-panel.css） */
.comm-panel { width: 540px; max-width: 94%; z-index: 40; }

.cell-no { color: #7fc4e8; font-family: 'Cascadia Mono', Consolas, 'Courier New', monospace; }

.col-check { width: 56px; }
.col-no { width: 50px; }
.col-name { width: 100px; }
.col-ip { width: 124px; }
.col-max { width: 84px; }
.col-ops { width: 70px; }

.modal-box { width: 380px; }

.cm-mask {
  position: absolute;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(1, 10, 20, 0.55);
}
.cm-dialog {
  position: relative;
  width: 520px;
  max-width: calc(100% - 24px);
  max-height: 92%;
  overflow: auto;
  border-radius: 2px;
  border: 1px solid rgba(111, 196, 230, 0.32);
  background:
    radial-gradient(420px 140px at 18% 0%, rgba(80, 206, 255, 0.16), transparent 68%),
    linear-gradient(180deg, #06344e 0%, #04283f 46%, #021c30 100%);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.46);
}
.cm-dialog::before {
  content: '';
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 2px;
  background: linear-gradient(90deg, rgba(53, 182, 255, 0), rgba(126, 220, 255, 0.9) 50%, rgba(53, 182, 255, 0));
  pointer-events: none;
}
.cm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 14px 12px 16px;
  border-bottom: 1px solid rgba(148, 200, 235, 0.14);
}
.cm-head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #f2f7fb;
  letter-spacing: 0.4px;
}
.cm-close {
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
.cm-close:hover { color: #eef6fc; border-color: rgba(148, 200, 235, 0.45); }
.cm-close svg { width: 13px; height: 13px; }
.cm-form {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px 16px;
  padding: 16px 16px 4px;
}
.cm-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.cm-label {
  font-size: 12px;
  line-height: 1.2;
  color: #c5d7e4;
}
.req {
  margin-left: 2px;
  color: #d46570;
  font-style: normal;
}
.cm-form input:not(.ip-seg) {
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
.cm-form input:not(.ip-seg)::placeholder { color: rgba(168, 190, 206, 0.45); }
.cm-form input:not(.ip-seg):focus { border-color: #3aa4d4; }
.cm-form .ip-input {
  box-sizing: border-box;
  height: 32px;
  padding: 0 6px;
  border-radius: 2px;
  border-color: rgba(130, 170, 198, 0.32);
  background: rgba(2, 14, 26, 0.55);
  box-shadow: none;
}
.cm-form .ip-input:focus-within {
  border-color: #3aa4d4;
  box-shadow: none;
}
.cm-form .ip-input.invalid {
  border-color: #d46570;
  box-shadow: none;
}
.cm-form .ip-seg {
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
.cm-form .ip-seg::placeholder { color: rgba(168, 190, 206, 0.45); }
.cm-form .ip-seg:focus { background: rgba(58, 164, 212, 0.12); }
.cm-form .ip-dot { color: #8eb4c8; }
.cm-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
  padding: 12px 16px;
  border-top: 1px solid rgba(148, 200, 235, 0.14);
}
.cm-foot .btn-cancel,
.cm-foot .btn-save {
  height: 32px;
  padding: 0 16px;
  border-radius: 2px;
}
.cm-foot .btn-save { background: #1a6fa8; border-color: #1a6fa8; }
.cm-foot .btn-save:hover:not(:disabled) { background: #2180c0; border-color: #2180c0; }
</style>
