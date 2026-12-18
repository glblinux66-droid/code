/* WebSocket 登录帧凭据（协议 3.3 / 9.4：WS 首条消息必须为登录帧，须带用户名/密码/验证码）。
   登录成功后暂存 sessionStorage：页面刷新后仍可静默重连 WS，关闭标签页即清除。 */
const WS_CRED_KEY = 'uscp_ws_cred'

export function saveWsCredential(username, password) {
  try { sessionStorage.setItem(WS_CRED_KEY, JSON.stringify({ username, password })) } catch {}
}

export function getWsCredential() {
  try {
    const raw = sessionStorage.getItem(WS_CRED_KEY)
    if (!raw) return null
    const cred = JSON.parse(raw)
    return cred && cred.username ? cred : null
  } catch { return null }
}

export function clearWsCredential() {
  try { sessionStorage.removeItem(WS_CRED_KEY) } catch {}
}
