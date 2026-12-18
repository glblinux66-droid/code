<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { dbList, dbAdd, dbUpdate, dbDelete, request } from '../utils/request'
import '../styles/admin-panel.css'

const USER_TABLE = 'sys_user'
const ROLE_TABLE = 'sys_role'

const props = defineProps({
  visible: { type: Boolean, default: false },
})
const emit = defineEmits(['close'])

const rows = ref([])
const loading = ref(false)
const loaded = ref(false)
const filters = ref({ name: '' })
const roleOptions = ref([])

const modal = ref({ open: false, mode: 'add', form: emptyForm(), saving: false })
const confirmBox = ref({ open: false, message: '', action: null })
const perms = ref(null)
const permsLoading = ref(false)
const permsUser = ref('')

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

const DEFAULT_VALID_START = '2026-01-01T00:00'
const DEFAULT_VALID_END = '2099-01-01T00:00'

function emptyForm() {
  return {
    user_id: null,
    username: '',
    password: '',
    realname: '',
    valid_start: DEFAULT_VALID_START,
    valid_end: DEFAULT_VALID_END,
    status: '1',
    remark: '',
    roleIds: [],
  }
}

/* '2026-01-01 00:00:00' <-> '2026-01-01T00:00' */
function toLocalInput(v) {
  if (!v) return ''
  return String(v).replace(' ', 'T').slice(0, 16)
}
function fromLocalInput(v) {
  if (!v) return ''
  return v.replace('T', ' ') + ':00'
}

const filteredRows = computed(() => {
  return rows.value.filter(r => {
    if (filters.value.name) {
      const kw = filters.value.name
      if (!String(r.username).includes(kw) && !String(r.realname).includes(kw)) return false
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
    const res = await dbList(USER_TABLE, {})
    rows.value = (res.rows || []).map(normalize)
  } catch (err) {
    console.warn('[用户管理] 加载失败:', err.message || err)
    rows.value = []
  }
  loading.value = false
  try {
    const roleRes = await dbList(ROLE_TABLE, {})
    roleOptions.value = (roleRes.rows || []).map(r => ({
      role_id: String(r.role_id),
      role_name: r.role_name || '',
      role_code: r.role_code || '',
      status: String(r.status ?? '1'),
    }))
  } catch (err) {
    console.warn('[用户管理] 角色加载失败:', err.message || err)
    roleOptions.value = []
  }
}

/* 协议 7.17.8：专用 list 已屏蔽 password 列，并附 role_ids / role_names */
function normalize(r) {
  return {
    user_id: r.user_id,
    username: r.username || '',
    realname: r.realname || '',
    status: String(r.status ?? '1'),
    valid_start: r.valid_start || '',
    valid_end: r.valid_end || '',
    remark: r.remark || '',
    create_time: r.create_time || '',
    last_login_time: r.last_login_time || '',
    role_ids: Array.isArray(r.role_ids) ? r.role_ids.map(Number) : [],
    role_names: Array.isArray(r.role_names) ? r.role_names : [],
  }
}

function toggleRole(id) {
  const arr = modal.value.form.roleIds
  const i = arr.indexOf(id)
  if (i >= 0) arr.splice(i, 1)
  else arr.push(id)
}

function openAdd() {
  modal.value = { open: true, mode: 'add', form: emptyForm(), saving: false }
}

function openEdit(row) {
  const form = {
    user_id: row.user_id,
    username: row.username,
    password: '',
    realname: row.realname,
    valid_start: toLocalInput(row.valid_start) || DEFAULT_VALID_START,
    valid_end: toLocalInput(row.valid_end) || DEFAULT_VALID_END,
    status: row.status,
    remark: row.remark,
    roleIds: (row.role_ids || []).map(String),
  }
  modal.value = { open: true, mode: 'edit', form, saving: false }
}

async function saveModal() {
  const f = modal.value.form
  if (!f.username.trim()) return toast('请输入登录账号', 'error')
  if (modal.value.mode === 'add' && !f.password) return toast('请输入密码', 'error')
  const payload = {
    username: f.username.trim(),
    realname: f.realname,
    status: f.status,
    remark: f.remark,
    role_ids: f.roleIds.map(Number),
  }
  const vs = fromLocalInput(f.valid_start)
  const ve = fromLocalInput(f.valid_end)
  if (vs) payload.valid_start = vs
  if (ve) payload.valid_end = ve
  if (f.password) payload.password = f.password

  modal.value.saving = true
  try {
    if (modal.value.mode === 'add') {
      await dbAdd(USER_TABLE, payload)
      toast('新增用户成功')
    } else {
      await dbUpdate(USER_TABLE, { user_id: f.user_id }, payload)
      toast('修改用户成功')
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
    message: `确认删除用户「${row.username}」？其角色关联将被级联清理`,
    action: () => doDelete(row),
  }
}

async function doDelete(row) {
  try {
    await dbDelete(USER_TABLE, { user_id: row.user_id })
    toast('删除用户成功')
  } catch (err) {
    confirmBox.value.open = false
    toast('删除失败: ' + (err.message || err), 'error')
    return
  }
  confirmBox.value.open = false
  await load()
}

/* ===== 7.17.14 用户完整权限：func_perms / area_perms 已由后端按子系统 / 区域分组 ===== */

async function openPerms(row) {
  permsUser.value = row.username
  perms.value = null
  permsLoading.value = true
  try {
    const res = await request('/api/sys_user/perms', {
      method: 'POST',
      body: JSON.stringify({ where: { user_id: row.user_id } }),
    })
    perms.value = res
  } catch (err) {
    toast('查询权限失败: ' + (err.message || err), 'error')
  }
  permsLoading.value = false
}

function closePerms() {
  perms.value = null
}

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer)
})
</script>

<template>
  <transition name="panel-slide">
    <aside v-if="visible" class="user-panel admin-panel">
      <header class="panel-head">
        <div class="panel-title">
          <span class="title-bar"></span>
          <h2>用户管理</h2>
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
          <input v-model="filters.name" class="filter-input" placeholder="登录账号 / 真实姓名" />
        </div>
      </div>

      <div class="panel-table-wrap">
        <table class="panel-table">
          <thead>
            <tr>
              <th class="col-user">登录账号</th>
              <th class="col-roles">角色</th>
              <th class="col-status">状态</th>
              <th class="col-ops">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in filteredRows" :key="row.user_id">
              <td class="cell-user">{{ row.username }}</td>
              <td class="cell-roles" :title="row.role_names.join('、') || '未分配角色'">
                <template v-if="row.role_names.length">
                  <span v-for="(rn, i) in row.role_names" :key="i" class="role-chip">{{ rn }}</span>
                </template>
                <span v-else class="role-none">未分配</span>
              </td>
              <td>
                <span class="status-tag" :class="row.status === '1' ? 'on' : 'off'">
                  {{ row.status === '1' ? '启用' : '停用' }}
                </span>
              </td>
              <td class="col-ops">
                <button class="op-perm" title="查看权限" @click="openPerms(row)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z"/><path d="M9 12l2 2 4-4"/></svg>
                </button>
                <button class="op-edit" title="编辑" @click="openEdit(row)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5z"/></svg>
                </button>
                <button class="op-del" title="删除" @click="askDelete(row)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                </button>
              </td>
            </tr>
            <tr v-if="loading">
              <td colspan="4" class="empty">加载中...</td>
            </tr>
            <tr v-else-if="!filteredRows.length">
              <td colspan="4" class="empty">暂无数据</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 新增/编辑弹窗 -->
      <div v-if="modal.open" class="modal-mask" @click.self="!modal.saving && (modal.open = false)">
        <div class="modal-box">
          <h3>{{ modal.mode === 'add' ? '新增用户' : '编辑用户' }}</h3>
          <div class="form-grid">
            <label>登录账号
              <input v-model="modal.form.username" placeholder="必填，全局唯一" />
            </label>
            <label>{{ modal.mode === 'add' ? '密码' : '重置密码' }}
              <input v-model="modal.form.password" type="password" :placeholder="modal.mode === 'add' ? '必填' : '留空则不修改'" />
            </label>
            <label>真实姓名
              <input v-model="modal.form.realname" placeholder="选填" />
            </label>
            <label>状态
              <select v-model="modal.form.status">
                <option value="1">启用</option>
                <option value="0">停用</option>
              </select>
            </label>
            <label>使用期限开始
              <input v-model="modal.form.valid_start" type="datetime-local" />
            </label>
            <label>使用期限结束
              <input v-model="modal.form.valid_end" type="datetime-local" />
            </label>
            <label class="span2">备注
              <input v-model="modal.form.remark" placeholder="选填" />
            </label>
          </div>

          <div class="grant-box role-box">
            <div class="grant-head">
              分配角色
              <span class="grant-count">{{ modal.form.roleIds.length }}</span>
            </div>
            <div class="grant-list">
              <label v-for="r in roleOptions" :key="r.role_id" class="grant-item">
                <input type="checkbox" :checked="modal.form.roleIds.includes(r.role_id)" @change="toggleRole(r.role_id)" />
                <span class="grant-name">{{ r.role_name }}</span>
                <span class="grant-code">{{ r.role_code }}</span>
                <span v-if="r.status === '0'" class="grant-off">停用</span>
              </label>
              <span v-if="!roleOptions.length" class="grant-empty">暂无角色</span>
            </div>
          </div>

          <p class="form-hint">密码由后端 SHA256 哈希入库；角色授权保存时全量覆盖；账号全局唯一，重复将被后端拒绝</p>
          <div class="modal-foot">
            <button class="btn-cancel" @click="modal.open = false">取消</button>
            <button class="btn-save" :disabled="modal.saving" @click="saveModal">保存</button>
          </div>
        </div>
      </div>

      <!-- 权限查看弹窗 -->
      <div v-if="permsLoading || perms" class="modal-mask" @click.self="closePerms">
        <div class="modal-box">
          <h3>用户权限 · {{ permsUser }}</h3>
          <div v-if="permsLoading" class="perms-loading">加载中...</div>
          <template v-else>
            <div class="perms-counts">
              <span>启用角色 <b>{{ perms.role_count }}</b></span>
              <span>菜单 <b>{{ perms.menu_count }}</b></span>
              <span>区域 <b>{{ perms.area_count }}</b></span>
            </div>
            <div class="perms-sec">
              <div class="grant-head">角色</div>
              <div class="perms-tags">
                <span v-for="r in perms.roles" :key="r.role_id" class="perm-tag">{{ r.role_name }}</span>
                <span v-if="!perms.roles.length" class="grant-empty">无启用角色</span>
              </div>
            </div>
            <div class="perms-sec">
              <div class="grant-head">功能权限（按子系统）</div>
              <div class="perms-groups func">
                <div v-for="fp in perms.func_perms" :key="fp.subsystem_id" class="perm-group">
                  <div class="perm-group-title">{{ fp.subsystem_name }}</div>
                  <div class="perms-tags">
                    <span v-for="m in fp.menus" :key="m.menu_id" class="perm-tag">{{ m.menu_name }}</span>
                    <span v-if="!fp.menus || !fp.menus.length" class="perm-none">无菜单</span>
                  </div>
                </div>
                <span v-if="!perms.func_perms || !perms.func_perms.length" class="grant-empty">无功能权限</span>
              </div>
            </div>
            <div class="perms-sec">
              <div class="grant-head">数据权限（按区域）</div>
              <div class="perms-groups">
                <div v-for="ap in perms.area_perms" :key="ap.area_id" class="perm-group">
                  <div class="perm-group-title">{{ ap.area_name }}</div>
                  <div v-if="ap.sub_areas && ap.sub_areas.length" class="perms-tags">
                    <span v-for="sa in ap.sub_areas" :key="sa.area_id" class="perm-tag sub">{{ sa.area_name }}</span>
                  </div>
                </div>
                <span v-if="!perms.area_perms || !perms.area_perms.length" class="grant-empty">无数据权限</span>
              </div>
            </div>
          </template>
          <div class="modal-foot">
            <button class="btn-cancel" @click="closePerms">关闭</button>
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
/* 用户面板专有样式（共享视觉见 src/styles/admin-panel.css） */
.user-panel { width: 480px; max-width: 94%; }

.col-user { width: 92px; }
.col-roles { width: auto; }
.col-status { width: 92px; }
.col-ops { width: 88px; }

.modal-box { width: 440px; }
.form-grid input[type='datetime-local'] { color-scheme: dark; }

.role-box { margin-top: 14px; }
.grant-list { max-height: 150px; }

.role-chip {
  display: inline-block; margin: 1px 4px 1px 0; padding: 1px 7px;
  font-size: 10px; letter-spacing: 0.5px; color: #b9dcf2;
  background: rgba(53, 182, 255, 0.10);
  border: 1px solid rgba(111, 216, 255, 0.24); border-radius: 999px;
  white-space: nowrap;
}
.role-none { color: rgba(148, 176, 198, 0.45); font-size: 11px; }

/* === 权限弹窗 === */
.perms-loading {
  padding: 24px; text-align: center; font-size: 12px;
  color: #6f93ad; letter-spacing: 2px;
}
.perms-counts {
  display: flex; gap: 18px; margin-bottom: 12px;
  font-size: 12px; color: #7ea9c6; letter-spacing: 1px;
}
.perms-counts b {
  color: #6fd8ff; font-family: 'Cascadia Mono', Consolas, monospace; margin-left: 4px;
}
.perms-sec { margin-bottom: 12px; }
.perms-sec .grant-head { justify-content: flex-start; }
.perms-tags { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; }
.perm-tag {
  font-size: 11px; color: #b9dcf2; letter-spacing: 0.5px;
  background: rgba(53, 182, 255, 0.08);
  border: 1px solid rgba(111, 216, 255, 0.20);
  padding: 3px 9px; border-radius: 999px;
}
.perm-tag.sub {
  color: #cde9f5; background: rgba(53, 182, 255, 0.04);
  border-color: rgba(111, 216, 255, 0.14);
}
.perms-groups {
  max-height: 200px; overflow-y: auto;
  border: 1px solid rgba(120, 170, 210, 0.14); border-radius: 6px;
}
.perms-groups.func { max-height: 400px; }
.perms-groups::-webkit-scrollbar { width: 6px; }
.perms-groups::-webkit-scrollbar-track { background: transparent; }
.perms-groups::-webkit-scrollbar-thumb { background: rgba(120, 180, 220, 0.18); border-radius: 3px; }
.perm-group { border-bottom: 1px solid rgba(148, 200, 235, 0.07); }
.perm-group:last-child { border-bottom: none; }
.perm-group-title {
  padding: 8px 12px 2px; font-size: 11px; letter-spacing: 1px;
  color: #6f9ab8;
}
.perm-group .perms-tags { padding: 6px 12px 9px; }
.perm-none {
  display: block; font-size: 11px; color: rgba(148, 176, 198, 0.4);
  padding: 2px 12px 9px;
}
</style>
