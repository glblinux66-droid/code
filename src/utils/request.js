const BASE_URL = ''

/* 与 store/user.js 的会话键一致：errcode 1104 自愈时从会话缓存取最新 token */
const SESSION_STORAGE_KEY = 'uscp_user_session'

/* 协议 7.19：管理类接口鉴权 token（登录后下发，写操作自动携带） */
let authToken = ''
export function setAuthToken(t) { authToken = t || '' }
export function getAuthToken() { return authToken }
export function clearAuthToken() { authToken = '' }

function readStoredToken() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY)
    if (!raw) return ''
    const data = JSON.parse(raw)
    return typeof data.token === 'string' ? data.token : ''
  } catch { return '' }
}

export async function request(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) }
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`
  }
  const res = await fetch(BASE_URL + url, {
    ...options,
    headers,
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`请求失败 (${res.status}): ${text || res.statusText}`)
  }

  const data = await res.json()

  if (data.code !== 0) {
    /* 协议 7.19：errcode 1104 = 管理类写操作未授权（非超管或 token 缺失/过期）。
       V1.45 起后端同名重复登录不再轮换 token，此分支正常不触发；保留自愈是为兼容
       V1.44 及更早后端（WS 静默登录/重连会作废内存里的旧 token）——从会话缓存取
       最新 token 重试一次，仍失败才报错 */
    if (data.errcode === 1104) {
      const fresh = readStoredToken()
      if (fresh && fresh !== authToken) {
        authToken = fresh
        return request(url, options)
      }
      console.warn('[鉴权] 超管写操作未授权:', data.msg)
    }
    const err = new Error(data.msg || '操作失败')
    err.code = data.code
    err.errcode = data.errcode
    err.msg = data.msg
    throw err
  }

  return data
}

export function getCaptcha() {
  return request('/captcha')
}

export function login(data) {
  return request('/login', {
    method: 'POST',
    body: JSON.stringify({
      msgtype: 'login',
      ...data,
    }),
  })
}

export function logout(username) {
  return request('/logout', {
    method: 'POST',
    body: JSON.stringify({ username }),
  })
}

export function dbList(table, where) {
  const body = where ? { where } : {}
  return request(`/api/${table}/list`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function dbAdd(table, data) {
  return request(`/api/${table}/add`, {
    method: 'POST',
    body: JSON.stringify({ data }),
  })
}

export function dbUpdate(table, where, data) {
  return request(`/api/${table}/update`, {
    method: 'POST',
    body: JSON.stringify({ where, data }),
  })
}

export function dbDelete(table, where) {
  return request(`/api/${table}/delete`, {
    method: 'POST',
    body: JSON.stringify({ where }),
  })
}

export function dbSync(table, intersectionId, items, itemsField = 'detectors') {
  return request(`/api/${table}/sync`, {
    method: 'POST',
    body: JSON.stringify({ intersection_id: intersectionId, [itemsField]: items }),
  })
}

export function dbTree(table, where) {
  const body = where ? { where } : {}
  return request(`/api/${table}/tree`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

/* 协议 11.8（V1.42⑤）：过渡约束单项配置——非 0（1~64/255）upsert 该（源,目标）子行
 * （主表行不存在同事务自动创建，应答含 transition_id）；0=直接跳转时子行存在则删除、
 * 不存在则丢弃（均应答 ok，affected 区分删 1/丢弃 0）。 */
export function setTransitionItem(data) {
  return request('/api/biz_signal_stage_transition/set', {
    method: 'POST',
    body: JSON.stringify({ data }),
  })
}

/* 协议 7.18：路口配置统计（全局，无请求体）
   应答：{ intersection_total, channel_unconfigured, coordinate_unconfigured }
   注意：后端实际返回"未配置"计数（channel_unconfigured / coordinate_unconfigured），
   与协议文档字段名（channel_configured / coordinate_configured）不一致，
   以前端实测为准。 */
export function fetchIntersectionStats() {
  return request('/api/biz_intersection/stat', { method: 'POST' })
}

export function getUserPerms(userId) {
  return request('/api/sys_user/perms', {
    method: 'POST',
    body: JSON.stringify({ where: { user_id: userId } }),
  })
}

export async function loadUserPermissions(username) {
  const userData = await dbList('sys_user', { username })
  const user = (userData.rows || [])[0]
  if (!user) throw new Error('用户信息不存在')

  // 协议 7.17.14：后端按启用角色聚合功能权限(func_perms)/数据权限(area_perms)
  const perms = await getUserPerms(user.user_id)

  const roles = perms.roles || []
  const roleIds = roles.map(r => Number(r.role_id))

  const allowedSubsystemIds = new Set()
  const allowedMenuIds = new Set()
  ;(perms.func_perms || []).forEach(g => {
    allowedSubsystemIds.add(String(g.subsystem_id))
    ;(g.menus || []).forEach(m => allowedMenuIds.add(String(m.menu_id)))
  })

  const allowedAreaIds = new Set()
  ;(perms.area_perms || []).forEach(g => {
    allowedAreaIds.add(String(g.area_id))
    ;(g.sub_areas || []).forEach(s => allowedAreaIds.add(String(s.area_id)))
  })

  const bySort = (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)

  // 超级管理员：加载全部启用子系统与菜单，不受 func_perms 过滤
  const isSuper = !!perms.is_super
  let subsystems = []
  let menus = []

  if (isSuper) {
    const [subRes, menuRes] = await Promise.all([
      dbList('sys_subsystem', { status: '1' }),
      dbList('sys_menu', { status: '1' }),
    ])
    subsystems = (subRes.rows || []).sort(bySort)
    menus = (menuRes.rows || []).sort(bySort)
  } else {
    // 普通用户：按 func_perms 白名单过滤
    const [subRes, menuRes] = await Promise.all([
      allowedSubsystemIds.size ? dbList('sys_subsystem', { status: '1' }) : Promise.resolve({ rows: [] }),
      allowedMenuIds.size ? dbList('sys_menu', { status: '1' }) : Promise.resolve({ rows: [] }),
    ])
    subsystems = (subRes.rows || [])
      .filter(s => allowedSubsystemIds.has(String(s.subsystem_id)))
      .sort(bySort)
    menus = (menuRes.rows || [])
      .filter(m => allowedMenuIds.has(String(m.menu_id)))
      .sort(bySort)
  }

  let areas = []
  if (allowedAreaIds.size) {
    const areaRes = await dbList('sys_area', { status: '1' })
    areas = (areaRes.rows || [])
      .filter(a => allowedAreaIds.has(String(a.area_id)))
      .sort(bySort)
  }

  return {
    user,
    roleIds,
    roles,
    isSuper: !!perms.is_super,
    subsystems,
    areas,
    menus,
    funcPerms: perms.func_perms || [],
    areaPerms: perms.area_perms || [],
  }
}
