import { reactive, computed } from 'vue'
import { setAuthToken, clearAuthToken } from '../utils/request'
import { clearWsCredential } from './wsCred'
import { stopInterStatusWs, resetOnlineStore } from '../utils/interStatus'

const STORAGE_KEY = 'uscp_user_session'

const state = reactive({
  username: '',
  realname: '',
  userId: null,
  roleIds: [],
  isSuper: false,
  token: '',
  subsystems: [],
  areas: [],
  menus: [],
  mapStyle: null,
})

function saveToStorage() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      username: state.username,
      realname: state.realname,
      userId: state.userId,
      roleIds: state.roleIds,
      isSuper: state.isSuper,
      token: state.token,
      subsystems: state.subsystems,
      areas: state.areas,
      menus: state.menus,
      mapStyle: state.mapStyle,
    }))
  } catch {}
}

function loadFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return false
    const data = JSON.parse(raw)
    if (!data.username) return false
    state.username = data.username
    state.realname = data.realname || data.username
    state.userId = data.userId
    state.roleIds = data.roleIds || []
    state.isSuper = !!data.isSuper
    state.token = data.token || ''
    state.subsystems = data.subsystems || []
    state.areas = data.areas || []
    state.menus = data.menus || []
    state.mapStyle = data.mapStyle && typeof data.mapStyle === 'object' ? data.mapStyle : null
    /* 恢复会话时将 token 同步到请求层 */
    if (state.token) setAuthToken(state.token)
    return true
  } catch {
    return false
  }
}

/* 跨窗口 token 同步：V1.45 起后端同名重复登录不再轮换会话 token（多端共存共享同一
   token），正常情况下各窗口 token 一致、此处为幂等无操作；保留是为兼容 V1.44 及更早
   后端（每次登录轮换 token）与原 token 过期后重新激活的场景——其它窗口拿到新 token
   写入会话缓存时，经 storage 事件同步到本窗口的内存态与请求层（不回写 localStorage，
   避免循环触发），管理类写操作因此不会拿着已作废的旧 token 被 center 以
   errcode 1104 拒绝 */
window.addEventListener('storage', (e) => {
  if (e.key !== STORAGE_KEY || !e.newValue) return
  try {
    const data = JSON.parse(e.newValue)
    if (data && typeof data.token === 'string' && data.token !== state.token) {
      state.token = data.token
      setAuthToken(data.token)
    }
  } catch { /* 异常包忽略，不影响其它字段 */ }
})

export function useUserStore() {
  const isLoggedIn = computed(() => !!state.username)

  function setLoginInfo({ username, realname, userId }) {
    state.username = username
    state.realname = realname || username
    state.userId = userId
    saveToStorage()
  }

  function setRoleIds(ids) {
    state.roleIds = ids
    saveToStorage()
  }

  function setIsSuper(val) {
    state.isSuper = !!val
    saveToStorage()
  }

  function setToken(val) {
    state.token = val || ''
    setAuthToken(state.token)
    saveToStorage()
  }

  function setSubsystems(list) {
    state.subsystems = list
    saveToStorage()
  }

  function setAreas(list) {
    state.areas = list
    saveToStorage()
  }

  function setMenus(list) {
    state.menus = list
    saveToStorage()
  }

  /* 登录成功后缓存的地图样式（biz_map_style 最新一条），保存样式后立即更新 */
  function setMapStyle(style) {
    state.mapStyle = style && typeof style === 'object' ? style : null
    saveToStorage()
  }

  function hasSubsystem(id) {
    return state.subsystems.some(s => String(s.subsystem_id) === String(id))
  }

  function hasMenu(id) {
    return state.menus.some(m => String(m.menu_id) === String(id))
  }

  function logout() {
    state.username = ''
    state.realname = ''
    state.userId = null
    state.roleIds = []
    state.isSuper = false
    state.token = ''
    state.subsystems = []
    state.areas = []
    state.menus = []
    state.mapStyle = null
    clearAuthToken()
    clearWsCredential()
    /* 在线态 WS 应用级常驻：注销时停止连接并清空权威在线表 */
    stopInterStatusWs()
    resetOnlineStore()
    try { localStorage.removeItem(STORAGE_KEY) } catch {}
  }

  function restoreSession() {
    return loadFromStorage()
  }

  return {
    state,
    isLoggedIn,
    setLoginInfo,
    setRoleIds,
    setIsSuper,
    setToken,
    setSubsystems,
    setAreas,
    setMenus,
    setMapStyle,
    hasSubsystem,
    hasMenu,
    logout,
    restoreSession,
  }
}
