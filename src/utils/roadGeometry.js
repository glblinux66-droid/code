/**
 * 道路/路段几何工具（协议 7.23，V1.40）。
 * 坐标统一 [经度, 纬度]；折线 = [[lon,lat],...]；里程单位米。
 * 画线、路口投影挂接、相邻判定、按里程截取均为前端地图行为，后端只存数组文本。
 */

const EARTH_R = 6371008.8
const DEG = Math.PI / 180

/* 两经纬度球面距离（米） */
export function haversineMeters(a, b) {
  const dLat = (b[1] - a[1]) * DEG
  const dLon = (b[0] - a[0]) * DEG
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(a[1] * DEG) * Math.cos(b[1] * DEG) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)))
}

/* 折线总长（米） */
export function polylineLengthMeters(coords) {
  let total = 0
  for (let i = 1; i < coords.length; i++) total += haversineMeters(coords[i - 1], coords[i])
  return total
}

/* 各顶点累计里程（首点 0，长度与 coords 一致） */
export function cumulativeMiles(coords) {
  const miles = [0]
  for (let i = 1; i < coords.length; i++) miles.push(miles[i - 1] + haversineMeters(coords[i - 1], coords[i]))
  return miles
}

/* 按里程取折线上的插值点；mile 自动收敛到 [0, 总长] */
export function pointAtMile(coords, mile) {
  if (!coords.length) return null
  if (coords.length === 1) return coords[0].slice()
  const miles = cumulativeMiles(coords)
  const total = miles[miles.length - 1]
  const m = Math.max(0, Math.min(total, mile))
  for (let i = 1; i < coords.length; i++) {
    if (m <= miles[i] || i === coords.length - 1) {
      const segLen = miles[i] - miles[i - 1]
      const t = segLen > 0 ? (m - miles[i - 1]) / segLen : 0
      return [
        coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t,
        coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t,
      ]
    }
  }
  return coords[coords.length - 1].slice()
}

/**
 * 点投影到折线：返回最近垂足信息。
 * { point:[lon,lat], segIndex, t, mile, distance }，distance 为路口到折线的垂距（米）。
 * 平面近似以参考点纬度展开（城市道路尺度误差可忽略）。
 */
export function projectToPolyline(pt, coords) {
  if (!coords.length) return null
  if (coords.length === 1) {
    return { point: coords[0].slice(), segIndex: 0, t: 0, mile: 0, distance: haversineMeters(pt, coords[0]) }
  }
  const kx = 111320 * Math.cos(pt[1] * DEG)
  const ky = 110540
  const xy = coords.map(c => [(c[0] - pt[0]) * kx, (c[1] - pt[1]) * ky])
  const miles = cumulativeMiles(coords)
  let best = null
  for (let i = 1; i < xy.length; i++) {
    const p = xy[i - 1]
    const vx = xy[i][0] - p[0]
    const vy = xy[i][1] - p[1]
    const vv = vx * vx + vy * vy
    const t = vv > 0 ? Math.max(0, Math.min(1, -(p[0] * vx + p[1] * vy) / vv)) : 0
    const hx = p[0] + vx * t
    const hy = p[1] + vy * t
    const d = Math.hypot(hx, hy)
    if (!best || d < best.distance) {
      best = { segIndex: i - 1, t, distance: d }
    }
  }
  const i = best.segIndex
  const segLen = miles[i + 1] - miles[i]
  return {
    point: [
      coords[i][0] + (coords[i + 1][0] - coords[i][0]) * best.t,
      coords[i][1] + (coords[i + 1][1] - coords[i][1]) * best.t,
    ],
    segIndex: i,
    t: best.t,
    mile: miles[i] + best.t * segLen,
    distance: best.distance,
  }
}

/** 按里程截取子折线（含插值端点与中间顶点）；mileA > mileB 时返回反向序列 */
export function slicePolyline(coords, mileA, mileB) {
  if (coords.length < 2) return coords.map(c => c.slice())
  const reversed = mileA > mileB
  const a = Math.min(mileA, mileB)
  const b = Math.max(mileA, mileB)
  const miles = cumulativeMiles(coords)
  const total = miles[miles.length - 1]
  const lo = Math.max(0, Math.min(total, a))
  const hi = Math.max(0, Math.min(total, b))
  const out = [pointAtMile(coords, lo)]
  for (let i = 1; i < coords.length - 1; i++) {
    if (miles[i] > lo && miles[i] < hi) out.push(coords[i].slice())
  }
  out.push(pointAtMile(coords, hi))
  const dedup = out.filter((p, i) => i === 0 || Math.abs(p[0] - out[i - 1][0]) > 1e-10 || Math.abs(p[1] - out[i - 1][1]) > 1e-10)
  return reversed ? dedup.reverse() : dedup
}

/**
 * 道路上可挂接路口锚点：有经纬度的路口投影到折线，垂距 ≤ maxDistMeters 才收录，按里程升序。
 * intersections: [{ id, name, lon, lat }]；返回 [{ id, name, lon, lat, point, mile, distance }]
 */
export function buildAnchors(coords, intersections, maxDistMeters = 200) {
  if (coords.length < 2) return []
  return intersections
    .map(it => {
      const pr = projectToPolyline([it.lon, it.lat], coords)
      return { id: it.id, name: it.name, lon: it.lon, lat: it.lat, point: pr.point, mile: pr.mile, distance: pr.distance }
    })
    .filter(a => a.distance <= maxDistMeters)
    .sort((a, b) => a.mile - b.mile)
}

/* 相邻路口对（仅允许相邻建段）：[{ start: anchor, end: anchor }] */
export function adjacentPairs(anchors) {
  const pairs = []
  for (let i = 1; i < anchors.length; i++) pairs.push({ start: anchors[i - 1], end: anchors[i] })
  return pairs
}

/* 里程显示：≥1000 用 km，否则米 */
export function formatMeters(m) {
  const n = Number(m) || 0
  return n >= 1000 ? (n / 1000).toFixed(2) + ' km' : n.toFixed(0) + ' m'
}

/* 解析后端 geometry/congestion 文本（list 回显为字符串）；容错返回 fallback */
export function parseJsonArray(text, fallback = []) {
  if (Array.isArray(text)) return text
  if (typeof text !== 'string' || !text.trim()) return fallback
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? v : fallback
  } catch { return fallback }
}
