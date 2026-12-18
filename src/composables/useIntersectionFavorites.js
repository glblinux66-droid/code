/* 路口收藏状态管理：按登录用户隔离，localStorage 持久化。
   同一用户名在同一页面会话内共享同一份响应式 Set，切换收藏即时生效。
   仅存路口 id，不含敏感信息。 */
import { reactive } from 'vue'

const STORAGE_PREFIX = 'uscp_signal_fav_'
const instances = new Map()

function loadIds(username) {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + username)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.map(v => String(v)).filter(Boolean) : []
  } catch {
    return []
  }
}

export function useIntersectionFavorites(username) {
  const name = String(username || 'default')
  if (!instances.has(name)) {
    instances.set(name, reactive(new Set(loadIds(name))))
  }
  const favorites = instances.get(name)

  function persist() {
    try {
      localStorage.setItem(STORAGE_PREFIX + name, JSON.stringify([...favorites]))
    } catch {}
  }

  function isFavorite(id) {
    return favorites.has(String(id))
  }

  function toggleFavorite(id) {
    const key = String(id)
    if (favorites.has(key)) favorites.delete(key)
    else favorites.add(key)
    persist()
    return favorites.has(key)
  }

  return { favorites, isFavorite, toggleFavorite }
}
