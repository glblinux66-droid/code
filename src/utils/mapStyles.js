/**
 * 地图样式预设与切换。
 *
 * 两种内置风格：
 *   original —— 原始样式，直接使用 /map/style.json，不做任何改写
 *   dark     —— 深色风格：透明底色（透出页面 CSS 的深青蓝渐变 + 青色高光背景），
 *               地块/绿地/建筑与背景保持一致（透明）；水系中亮青蓝；
 *               道路高亮并区分三档：主干线亮青、支线青蓝、次支线暗青
 *
 * 使用方式：
 *   import { loadBaseStyle, applyStylePreset, saveStyleContent, readSavedStyleContent, STYLE_PRESETS } from '@/utils/mapStyles'
 *   const base = await loadBaseStyle()
 *   const styled = applyStylePreset(base, 'dark')   // 给预览地图用
 *   await saveStyleContent('深色风格', styled)       // 落库：style_name + style_content
 *   const saved = await readSavedStyleContent()     // 读取已保存的 style 对象（无记录返回 null）
 *
 * 协议依据：web通信协议 7.22（POST /api/biz_map_style/{add,update,list,delete}，style_content 为大 JSON 文本）。
 */

import { dbList, dbAdd, dbUpdate } from './request'

export const STYLE_PRESETS = [
  { value: 'original', label: '原始样式' },
  { value: 'dark',     label: '深色风格' },
]

const STYLE_TABLE = 'biz_map_style'

const PALETTES = {
  original: null,
  dark: {
    /* 深色风格：样式背景透明，由地图容器下的页面 CSS 渐变（深青蓝渐变 + 青色高光）透出；
       地块/绿地/建筑与背景保持一致（透明）；仅道路三档 + 水系高亮 */
    bg:        'rgba(0,0,0,0)',
    water:     '#1178a8',
    land:      'rgba(0,0,0,0)',
    park:      'rgba(0,0,0,0)',
    building:  'rgba(0,0,0,0)',
    road:      '#2e9ec8',
    major:     '#6fd8ff',
    minor:     '#14506c',
    rail:      '#8a2be2',
    boundary:  '#2f7c9e',
    text:      '#a8f0ff',
    halo:      '#062741',
  },
}

function deepClone(obj) {
  if (obj === null || typeof obj !== 'object') return obj
  if (Array.isArray(obj)) return obj.map(deepClone)
  const out = {}
  for (const k in obj) out[k] = deepClone(obj[k])
  return out
}

/**
 * 加载 /map/style.json 并标准化资源路径（tiles/glyphs/sprite 前缀 / → /map/）。
 * 失败时返回最小可用的纯色降级 style。
 */
export async function loadBaseStyle() {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const res = await fetch('/map/style.json', { signal: controller.signal })
    clearTimeout(timeout)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const style = await res.json()
    if (style.sources) {
      Object.values(style.sources).forEach(s => {
        if (s.tiles) s.tiles = s.tiles.map(url => url.replace(/^\//, '/map/'))
      })
    }
    if (style.glyphs) style.glyphs = style.glyphs.replace(/^\//, '/map/')
    if (style.sprite) style.sprite = style.sprite.replace(/^\//, '/map/')
    return style
  } catch (err) {
    console.warn('[地图样式] 加载失败，使用默认样式:', err.message || err)
    return {
      version: 8,
      sources: {
        osm: {
          type: 'vector',
          tiles: ['/map/tiles/{z}/{x}/{y}.pbf'],
          maxzoom: 14,
        },
      },
      glyphs: '/map/glyphs/{fontstack}/{range}.pbf',
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#0a1628' } },
      ],
    }
  }
}

/**
 * 将 base style 按预设改写颜色并返回新 style。preset 为 'original' 时返回原始 style 深拷贝。
 */
export function applyStylePreset(baseStyle, preset) {
  if (!baseStyle) return baseStyle
  const style = deepClone(baseStyle)
  if (preset === 'original' || !PALETTES[preset]) return style

  const p = PALETTES[preset]
  style.layers = (style.layers || []).map(layer => rewriteLayer(layer, p, preset))

  if (preset === 'dark') {
    style.metadata = { ...(style.metadata || {}), __preset: 'dark' }
  }
  return style
}

/* ---- 内部：逐 layer 改写 paint / layout 颜色 ---- */
function rewriteLayer(layer, p, preset) {
  const L = { ...layer }
  if (L.paint) L.paint = { ...L.paint }
  if (L.layout) L.layout = { ...L.layout }
  const id = (L.id || '').toLowerCase()
  const type = L.type

  if (type === 'background') {
    if (L.paint) L.paint['background-color'] = p.bg
    return L
  }
  if (type === 'fill' && isWater(id)) {
    if (L.paint) L.paint['fill-color'] = p.water
    return L
  }
  if (type === 'line' && isWater(id)) {
    if (L.paint) {
      L.paint['line-color'] = p.water
      /* line-width 可能是 zoom 表达式（数组）：仅纯数字才加粗，
         否则 Math.max(表达式) 会算出 NaN，导致整个 style 校验失败、地图加载不出 */
      const w = L.paint['line-width']
      if (preset === 'dark' && typeof w === 'number') {
        L.paint['line-width'] = Math.max(w, 1.5)
      }
    }
    return L
  }
  if (type === 'fill' && (id.includes('land') || id.includes('park') || id.includes('grass') || id.includes('wood'))) {
    if (L.paint) L.paint['fill-color'] = isGreen(id) ? p.park : p.land
    return L
  }
  if (type === 'fill' && id.includes('build')) {
    if (L.paint) {
      L.paint['fill-color'] = p.building
      /* 描边随主体一起透明：深色风格下若沿用原始描边色，会在透明地块上露出建筑轮廓 */
      if (L.paint['fill-outline-color'] != null) {
        L.paint['fill-outline-color'] = p.building
      }
    }
    return L
  }
  if (type === 'fill-extrusion' && id.includes('build')) {
    if (L.paint) {
      L.paint['fill-extrusion-color'] = p.building
      if (preset === 'dark' && L.paint['fill-extrusion-opacity'] == null) {
        L.paint['fill-extrusion-opacity'] = 0.85
      }
    }
    return L
  }
  if (type === 'line' && (id.includes('boundary') || id.includes('admin'))) {
    if (L.paint) {
      L.paint['line-color'] = p.boundary
      if (preset === 'dark') L.paint['line-opacity'] = 0.5
    }
    return L
  }
  if (type === 'line' && (id.includes('rail') || id.includes('train'))) {
    if (L.paint) L.paint['line-color'] = p.rail
    return L
  }
  if (type === 'line' && isRoad(id)) {
    if (L.paint) {
      L.paint['line-color'] = pickRoadColor(id, p)
      if (preset === 'dark') {
        /* 主干线加粗、支线略加粗、次支线保持纤细，配合三档颜色区分层级 */
        const w = L.paint['line-width']
        if (typeof w === 'number') {
          if (isMajorRoad(id)) L.paint['line-width'] = Math.max(w * 1.35, 1.6)
          else if (isBranchRoad(id)) L.paint['line-width'] = Math.max(w * 1.2, 1.1)
          else L.paint['line-width'] = Math.max(w * 1.05, 0.75)
        }
      }
    }
    return L
  }
  if (type === 'symbol') {
    if (L.paint) {
      if (L.paint['text-color'] != null) L.paint['text-color'] = p.text
      if (L.paint['text-halo-color'] != null) L.paint['text-halo-color'] = p.halo
      if (L.paint['icon-color'] != null) L.paint['icon-color'] = p.text
      if (L.paint['icon-halo-color'] != null) L.paint['icon-halo-color'] = p.halo
      if (L.paint['text-color'] == null && !L.paint['text-halo-color']) {
        L.paint['text-color'] = p.text
        L.paint['text-halo-color'] = p.halo
      }
    }
    return L
  }
  if (type === 'fill' && L.paint && L.paint['fill-color'] != null) {
    L.paint['fill-color'] = p.land
  }
  if (type === 'line' && L.paint && L.paint['line-color'] != null) {
    L.paint['line-color'] = p.road
  }
  return L
}

function isWater(id) {
  return id.includes('water') || id.includes('river') || id.includes('lake') || id.includes('sea') || id.includes('ocean')
}
function isGreen(id) {
  return id.includes('park') || id.includes('grass') || id.includes('wood') || id.includes('garden') || id.includes('forest')
}
function isRoad(id) {
  return id.includes('road') || id.includes('highway') || id.includes('street') || id.includes('motorway')
    || id.includes('trunk') || id.includes('primary') || id.includes('secondary') || id.includes('tertiary')
    || id.includes('residential') || id.includes('service')
}
/* 道路三档：主干线（高速/快速路/主干道）/ 支线（次干道）/ 次支线（支路街巷） */
function isMajorRoad(id) {
  return id.includes('motorway') || id.includes('trunk') || id.includes('primary') || id.includes('highway')
}
function isBranchRoad(id) {
  return id.includes('secondary') || id.includes('tertiary')
}
function pickRoadColor(id, p) {
  if (isMajorRoad(id)) return p.major
  if (isBranchRoad(id)) return p.road
  return p.minor
}

/* ═══════════════════════════════════════════════
   持久化：7.22 biz_map_style 专用接口

   序列化约定（前端 ↔ 后端 ↔ 数据库）：
     style_content 列存储 "v1:" + Base64(JSON.stringify(styleObject))
     - 列类型为 text，存纯 ASCII，永不触发后端 JSON 嵌套解析
     - 读写端用前缀 "v1:" 区分版本；无前缀视为历史 raw-JSON 记录
     - 读取兼容三种形态：对象（后端反序列化）、"v1:" 包络、raw JSON 字符串
   ═══════════════════════════════════════════════ */

const STYLE_ENVELOPE_PREFIX = 'v1:'

function encodeStyleEnvelope(styleObject) {
  const json = JSON.stringify(styleObject)
  /* btoa 仅支持 Latin-1；先用 encodeURIComponent 把多字节字符转成 %XX 序列再编码 */
  const b64 = btoa(unescape(encodeURIComponent(json)))
  return STYLE_ENVELOPE_PREFIX + b64
}

function decodeStyleEnvelope(raw) {
  if (raw == null) return null
  if (typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  if (raw.startsWith(STYLE_ENVELOPE_PREFIX)) {
    const b64 = raw.slice(STYLE_ENVELOPE_PREFIX.length)
    try {
      const json = decodeURIComponent(escape(atob(b64)))
      return JSON.parse(json)
    } catch (e) {
      console.warn('[地图样式] v1 包络解码失败:', e.message)
      return null
    }
  }
  /* 兼容旧记录：raw JSON 字符串 */
  try { return JSON.parse(raw) }
  catch (e) {
    console.warn('[地图样式] style_content 解析失败:', e.message)
    return null
  }
}

/**
 * 读取已保存的 style 对象。无记录/失败/解析失败返回 null（上层应降级到 base style）。
 * list 应答 rows 按 style_id 升序；取最新一条。
 */
export async function readSavedStyleContent() {
  try {
    const res = await dbList(STYLE_TABLE, {})
    const rows = res?.rows || []
    if (!rows.length) return null
    const last = rows[rows.length - 1]
    return decodeStyleEnvelope(last.style_content)
  } catch (err) {
    console.warn('[地图样式] 读取失败:', err.message || err)
    return null
  }
}

/**
 * 保存 style 内容（按协议 7.22）。策略：列表有记录则 update 最新一行；否则 add 新记录。
 * style_content 以 "v1:" + Base64(JSON) 包络落库，避开后端嵌套 JSON 解析问题。
 *
 * @param {string} styleName 样式名称（必填，≤128 字符）
 * @param {object} styleContent 完整 MapLibre style 对象
 */
export async function saveStyleContent(styleName, styleContent) {
  if (!styleName || typeof styleName !== 'string') {
    throw new Error('style_name required')
  }
  if (!styleContent || typeof styleContent !== 'object') {
    throw new Error('style_content must be object')
  }
  /* round-trip 校验：捕获循环引用 / 不可序列化值 */
  let json
  try {
    json = JSON.stringify(styleContent)
    JSON.parse(json)
  } catch (err) {
    throw new Error(
      'style_content 序列化失败（可能存在循环引用或不可序列化值）: ' +
      (err.message || err)
    )
  }
  if (!json || json.length < 2) {
    throw new Error('style_content 序列化结果为空')
  }
  const payload = {
    style_name: styleName.slice(0, 128),
    style_content: encodeStyleEnvelope(styleContent),
  }

  const listRes = await dbList(STYLE_TABLE, {}).catch(() => ({ rows: [] }))
  const rows = listRes?.rows || []

  if (rows.length) {
    const latest = rows[rows.length - 1]
    const whereId = Number(latest.style_id)
    if (!whereId) throw new Error('invalid style_id')
    await dbUpdate(STYLE_TABLE, { style_id: whereId }, payload)
    return { style_id: whereId }
  }

  const addRes = await dbAdd(STYLE_TABLE, payload)
  return { style_id: addRes?.style_id ?? null }
}

/* ═══════════════════════════════════════════════
   跨窗口样式变更广播（与重登信号同一模式）：
   保存样式后写一个 localStorage 信号键；storage 事件只在其它窗口触发，
   各地图页面订阅后从后台读取最新样式并立即重建地图。
   ═══════════════════════════════════════════════ */
const MAP_STYLE_SIGNAL_KEY = 'uscp_map_style_signal'

export function broadcastMapStyleSignal() {
  try { localStorage.setItem(MAP_STYLE_SIGNAL_KEY, String(Date.now())) } catch {}
}

export function subscribeMapStyleSignal(handler) {
  const fn = (e) => {
    if (e.key === MAP_STYLE_SIGNAL_KEY && e.newValue != null) handler()
  }
  window.addEventListener('storage', fn)
  return () => window.removeEventListener('storage', fn)
}
