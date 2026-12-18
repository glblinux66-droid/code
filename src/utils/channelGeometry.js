/* ── 渠化图几何计算（共享模块） ──
   从 PlanConfigPanel 提取的核心几何算法，
   用于在 MapLibre 地图上叠加绘制路口渠化图 GeoJSON。 */

/* ===== 常量（与 PlanConfigPanel 一致） ===== */
export const ROAD_CX = 360
export const ROAD_CY = 300
export const ROAD_IN = 94
export const ROAD_LEN = 150
export const LANE_W = 22
export const LANE_Y0 = ROAD_CY - ROAD_IN - ROAD_LEN
export const LANE_Y1 = ROAD_CY - ROAD_IN
export const CROSS_Y0 = LANE_Y1 - 20
export const CROSS_Y1 = LANE_Y1 - 4
export const LANE_CORNER_MARGIN = 36
export const CW_STRIPE_W = 4
export const CW_STRIPE_GAP = 4
export const CW_STRIPE_PERIOD = CW_STRIPE_W + CW_STRIPE_GAP

export const APPROACH_DIR_DEFS = [
  { key: 'N', label: '北', deg: 0 },
  { key: 'NE', label: '东北', deg: 45 },
  { key: 'E', label: '东', deg: 90 },
  { key: 'SE', label: '东南', deg: 135 },
  { key: 'S', label: '南', deg: 180 },
  { key: 'SW', label: '西南', deg: 225 },
  { key: 'W', label: '西', deg: 270 },
  { key: 'NW', label: '西北', deg: 315 },
]

export const TURN_CODE_MAP = {
  11: ['straight'], 12: ['left'], 13: ['right'],
  21: ['straight', 'left'], 22: ['straight', 'right'], 23: ['left', 'right'],
  24: ['straight', 'left', 'right'],
  31: ['uturn'], 32: ['uturn', 'left'], 33: ['uturn', 'straight'], 34: ['uturn', 'right'],
}

export function codeToTurns(code) {
  return TURN_CODE_MAP[Number(code)] || []
}

export function laneWaitFlags(lane) {
  const turns = codeToTurns(lane.turn)
  const w = Number(lane.wait_zone ?? 0)
  const fns = String(lane.functions || '')
  const tags = fns.split(',').map((s) => s.trim()).filter(Boolean)
  const hasWL = tags.includes('WL')
  const hasWS = tags.includes('WS')
  const legacyWait = w === 1 && !fns
  const legacyLeft = legacyWait && turns.length === 1 && turns[0] === 'left'
  const legacyStraight = legacyWait && turns.length === 1 && turns[0] === 'straight'
  return { waitLeft: hasWL || legacyLeft, waitStraight: hasWS || legacyStraight }
}

/* 路段/车道/人行道/灯组四张表 → 监视窗与方案配置共用的路口图几何（不读检测器） */
export function buildChannelRoadsFromTables(segRows, laneRows, crossRows, lgRows = []) {
  if (!segRows.length && !laneRows.length) return []
  const list = segRows.map((rs) => {
    const dir = APPROACH_DIR_DEFS[(Number(rs.direction) || 1) - 1] || APPROACH_DIR_DEFS[0]
    const lanes = laneRows.filter((l) => Number(l.approach) === Number(rs.direction))
    const inLanes = lanes.filter((l) => Number(l.attr) === 0).sort((a, b) => Number(a.lane_no) - Number(b.lane_no))
    const outLanes = lanes.filter((l) => Number(l.attr) === 1).sort((a, b) => Number(a.lane_no) - Number(b.lane_no))
    const cws = crossRows.filter((c) => Number(c.approach) === Number(rs.direction))
    const two = cws.some((c) => Number(c.attr) === 21 || Number(c.attr) === 22)
    return {
      key: dir.key, label: dir.label, deg: dir.deg,
      name: rs.roadseg_name || '',
      inLanes: inLanes.length,
      outLanes: outLanes.length,
      lanesTurns: inLanes.map((l) => codeToTurns(l.turn)),
      laneWaits: inLanes.map((l) => laneWaitFlags(l)),
      inLaneNos: inLanes.map((l) => Number(l.lane_no)),
      outLaneNos: outLanes.map((l) => Number(l.lane_no)),
      crosswalk: cws.length > 0,
      pedMode: two ? 'two' : (cws.length ? 'single' : ''),
    }
  })
  for (const g of lgRows) {
    const t = Number(g.type)
    if (t !== 41 && t !== 42) continue
    const rk = APPROACH_DIR_DEFS[(Number(g.approach) || 1) - 1]?.key
    const road = list.find((r) => r.key === rk)
    if (road && road.crosswalk) road.pedMode = 'two'
  }
  return list
}

/* 待行区几何（与基础数据管理系统 IntersectionConfigPanel 一致） */
export const WAIT_LEN = 80
export const WAIT_Y0 = LANE_Y1 - 26
export const WAIT_FRONT = WAIT_Y0 + WAIT_LEN
export function laneXL(r, i) { return ROAD_CX - r.inLanes * LANE_W + i * LANE_W }
export function laneWaitLeft(r, i) { return !!(r.laneWaits?.[i]?.waitLeft) }
export function laneWaitStraight(r, i) { return !!(r.laneWaits?.[i]?.waitStraight) }
export function straightWaitPath(r, i) {
  const xl = laneXL(r, i)
  const xr = xl + LANE_W
  return `M ${xl} ${WAIT_Y0} L ${xl} ${WAIT_FRONT} M ${xr} ${WAIT_Y0} L ${xr} ${WAIT_FRONT} M ${xl} ${WAIT_FRONT} L ${xr} ${WAIT_FRONT}`
}
export function leftWaitSides(r, i) {
  const xl = laneXL(r, i)
  const xr = xl + LANE_W
  const yStr = WAIT_Y0 + WAIT_LEN * 0.45
  const bend = LANE_W * 0.7
  const c1y = yStr + (WAIT_FRONT - yStr) * 0.5
  const c2y = WAIT_FRONT - (WAIT_FRONT - yStr) * 0.5
  const side = (x0) => `M ${x0} ${WAIT_Y0} L ${x0} ${yStr} C ${x0} ${c1y} ${x0 + bend * 0.3} ${c2y} ${x0 + bend} ${WAIT_FRONT}`
  return `${side(xl)} ${side(xr)}`
}
export function leftWaitCap(r, i) {
  const xl = laneXL(r, i)
  const xr = xl + LANE_W
  const bend = LANE_W * 0.7
  return `M ${xl + bend} ${WAIT_FRONT} L ${xr + bend} ${WAIT_FRONT}`
}

/* ===== 坐标换算 ===== */
export function laneLocalToGlobal(r, lx, ly, off = 0) {
  const th = (r.deg * Math.PI) / 180
  const dx = lx - ROAD_CX
  const dy = ly - off - ROAD_CY
  return {
    x: ROAD_CX + dx * Math.cos(th) - dy * Math.sin(th),
    y: ROAD_CY + dx * Math.sin(th) + dy * Math.cos(th),
  }
}

function laneAxis(r) {
  const th = (r.deg * Math.PI) / 180
  return { x: -Math.sin(th), y: Math.cos(th) }
}

/* ===== 路缘石 ===== */
export function solveLaneLayout(roads) {
  const segs = []
  const offsets = {}
  if (roads.length >= 2) {
    const sorted = [...roads].sort((a, b) => a.deg - b.deg)
    const K = 46
    const req = {}
    const pairs = []
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i]
      const b = sorted[(i + 1) % sorted.length]
      const ua = laneAxis(a)
      const ub = laneAxis(b)
      const cross = ua.x * ub.y - ua.y * ub.x
      const paY0 = a.outLanes === 0 && a.inLanes > 0 ? LANE_Y1 - 26 : LANE_Y1
      const pa0 = laneLocalToGlobal(a, ROAD_CX + a.outLanes * LANE_W, paY0)
      const pb0 = laneLocalToGlobal(b, ROAD_CX - b.inLanes * LANE_W, LANE_Y1)
      let s = null, t = null
      if (Math.abs(cross) > 1e-6) {
        const dx = pb0.x - pa0.x, dy = pb0.y - pa0.y
        s = (dx * ub.y - dy * ub.x) / cross
        t = (dx * ua.y - dy * ub.x) / cross
        if (s < LANE_CORNER_MARGIN) req[a.key] = Math.max(req[a.key] ?? 0, LANE_CORNER_MARGIN - s)
        if (t < LANE_CORNER_MARGIN) req[b.key] = Math.max(req[b.key] ?? 0, LANE_CORNER_MARGIN - t)
      }
      pairs.push({ a, b, ua, ub, paY0, s, t })
    }
    for (const r of roads) offsets[r.key] = req[r.key] ?? 0
    for (const p of pairs) {
      const oa = offsets[p.a.key], ob = offsets[p.b.key]
      const pa = laneLocalToGlobal(p.a, ROAD_CX + p.a.outLanes * LANE_W, p.paY0, oa)
      const pb = laneLocalToGlobal(p.b, ROAD_CX - p.b.inLanes * LANE_W, LANE_Y1, ob)
      let t1 = K, t2 = K
      if (p.s != null) {
        t1 = Math.min(K, Math.max(8, (p.s + oa) * 0.92))
        t2 = Math.min(K, Math.max(8, (p.t + ob) * 0.92))
      }
      segs.push({
        pa,
        c1: { x: pa.x + p.ua.x * t1, y: pa.y + p.ua.y * t1 },
        c2: { x: pb.x + p.ub.x * t2, y: pb.y + p.ub.y * t2 },
        pb,
      })
    }
  }
  return { segs, offsets }
}

/* ===== 车道转向箭头 ===== */
function laneArrowType(i, n) {
  if (n === 1) return 'straight'
  if (i === 0) return 'right'
  if (i === n - 1) return 'left'
  return 'straight'
}

function laneTurnsOf(r, i) {
  const t = r.lanesTurns?.[i]
  if (Array.isArray(t) && t.length) return t
  return [laneArrowType(i, r.inLanes)]
}

export function laneTurnArrowPath(xi, types, ybMax) {
  const ya = LANE_Y0 + 44
  let yb = LANE_Y0 + 87
  if (ybMax != null) yb = Math.min(yb, ybMax)
  yb = Math.max(yb, ya + 30)
  const has = (t) => types.indexOf(t) >= 0
  const L = has('left'), R = has('right'), U = has('uturn')
  const S = has('straight') || (!L && !R && !U)
  const GAP = 14, LAT = 9, rad = 4
  const needGap = S && (L || R || U)
  const turnTop = needGap ? yb - GAP : yb
  const yBr = turnTop - 4
  const ySplit = yBr - 10
  const yUt = Math.max(turnTop - rad - (U && L ? 18 : 0), ya + 12)
  let shaftEnd = ya
  if (S) shaftEnd = Math.max(shaftEnd, yb)
  if (L || R) shaftEnd = Math.max(shaftEnd, ySplit)
  if (U) shaftEnd = Math.max(shaftEnd, yUt)
  const seg = [`M ${xi} ${ya} L ${xi} ${shaftEnd}`]
  if (S) seg.push(`M ${xi - 4} ${yb - 7} L ${xi} ${yb} L ${xi + 4} ${yb - 7}`)
  if (L) {
    seg.push(
      `M ${xi} ${ySplit} Q ${xi} ${yBr} ${xi + LAT} ${yBr}`,
      `M ${xi + LAT - 4} ${yBr - 4} L ${xi + LAT} ${yBr} L ${xi + LAT - 4} ${yBr + 4}`
    )
  }
  if (R) {
    seg.push(
      `M ${xi} ${ySplit} Q ${xi} ${yBr} ${xi - LAT} ${yBr}`,
      `M ${xi - LAT + 4} ${yBr - 4} L ${xi - LAT} ${yBr} L ${xi - LAT + 4} ${yBr + 4}`
    )
  }
  if (U) {
    const apex = yUt + rad
    seg.push(
      `M ${xi} ${yUt} Q ${xi} ${apex} ${xi + rad} ${apex} Q ${xi + 2 * rad} ${apex} ${xi + 2 * rad} ${yUt} L ${xi + 2 * rad} ${yUt - 10}`,
      `M ${xi + 2 * rad - 2.5} ${yUt - 6} L ${xi + 2 * rad} ${yUt - 10} L ${xi + 2 * rad + 2.5} ${yUt - 6}`
    )
  }
  return seg.join(' ')
}

/* ===== 斑马线 ===== */
export function crosswalkStripes(r) {
  const y = CROSS_Y0
  const h = CROSS_Y1 - CROSS_Y0
  const xL = ROAD_CX - r.inLanes * LANE_W
  const xR = ROAD_CX + r.outLanes * LANE_W
  const seg = (a, b) => {
    const w = b - a
    if (w <= 0) return []
    const n = Math.max(1, Math.floor((w + CW_STRIPE_GAP) / CW_STRIPE_PERIOD))
    const total = n * CW_STRIPE_W + (n - 1) * CW_STRIPE_GAP
    const s0 = a + (w - total) / 2
    return Array.from({ length: n }, (_, i) => ({ x: s0 + i * CW_STRIPE_PERIOD, y, w: CW_STRIPE_W, h }))
  }
  if (r.pedMode === 'two') {
    return [
      ...seg(xL, ROAD_CX).map(s => ({ ...s, half: 'in' })),
      ...seg(ROAD_CX, xR).map(s => ({ ...s, half: 'out' })),
    ]
  }
  return seg(xL, xR)
}

/* ===== SVG path → 多条子路径（处理 M 指令作为新起点） ===== */
function parseSvgPath(d) {
  const subpaths = []
  let current = []
  const re = /([MLQCZ])\s*([^MLQCZ]*)/gi
  let m
  let cx = 0, cy = 0
  while ((m = re.exec(d)) !== null) {
    const cmd = m[1].toUpperCase()
    const args = m[2].trim().split(/[\s,]+/).map(Number)
    if (cmd === 'M') {
      if (current.length) subpaths.push(current)
      current = []
      cx = args[0]; cy = args[1]
      current.push([cx, cy])
    } else if (cmd === 'L') {
      cx = args[0]; cy = args[1]
      current.push([cx, cy])
    } else if (cmd === 'Q') {
      const [cpx, cpy, ex, ey] = args
      for (let t = 0.1; t <= 1.0; t += 0.1) {
        const x = (1 - t) * (1 - t) * cx + 2 * (1 - t) * t * cpx + t * t * ex
        const y = (1 - t) * (1 - t) * cy + 2 * (1 - t) * t * cpy + t * t * ey
        current.push([x, y])
      }
      cx = ex; cy = ey
    } else if (cmd === 'C') {
      const [c1x, c1y, c2x, c2y, ex, ey] = args
      for (let t = 0.1; t <= 1.0; t += 0.1) {
        const mt = 1 - t
        const x = mt * mt * mt * cx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * ex
        const y = mt * mt * mt * cy + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ey
        current.push([x, y])
      }
      cx = ex; cy = ey
    }
  }
  if (current.length) subpaths.push(current)
  return subpaths
}

/* ===== SVG → GeoJSON 坐标换算 ===== */
function svgToGeo(svgX, svgY, centerLng, centerLat, scale) {
  const mPerDegLat = 111320
  const mPerDegLng = 111320 * Math.cos(centerLat * Math.PI / 180)
  const dxMeters = (svgX - ROAD_CX) * scale
  const dyMeters = -(svgY - ROAD_CY) * scale
  return [centerLng + dxMeters / mPerDegLng, centerLat + dyMeters / mPerDegLat]
}

function svgPtToGeo(pt, centerLng, centerLat, scale) {
  return svgToGeo(pt.x, pt.y, centerLng, centerLat, scale)
}

/* ===== 主函数：为单个路口生成渠化图 GeoJSON features ===== */
export function buildChannelGeoJSON(centerLng, centerLat, roadsRaw, _lightgroups = [], scale = 0.15) {
  const roads = roadsRaw
    .map(r => {
      const meta = APPROACH_DIR_DEFS.find(d => d.key === r.key) || {}
      return { inLanes: 1, outLanes: 1, ...r, label: r.label || meta.label || r.key, deg: r.deg ?? meta.deg ?? 0 }
    })
    .sort((a, b) => a.deg - b.deg)
  if (!roads.length) return []

  const layout = solveLaneLayout(roads)
  const features = []

  function off(r) { return layout.offsets[r.key] ?? 0 }

  /* 1. 路缘石曲线 → 路口中心多边形 */
  if (layout.segs.length >= 2) {
    const curbPts = []
    for (const seg of layout.segs) {
      const steps = 8
      for (let i = 0; i <= steps; i++) {
        const t = i / steps
        const mt = 1 - t
        const x = mt * mt * mt * seg.pa.x + 3 * mt * mt * t * seg.c1.x + 3 * mt * t * t * seg.c2.x + t * t * t * seg.pb.x
        const y = mt * mt * mt * seg.pa.y + 3 * mt * mt * t * seg.c1.y + 3 * mt * t * t * seg.c2.y + t * t * t * seg.pb.y
        curbPts.push({ x, y })
      }
    }
    const polyCoords = curbPts.map(p => svgPtToGeo(p, centerLng, centerLat, scale))
    polyCoords.push(polyCoords[0])
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [polyCoords] },
      properties: { type: 'curb' },
    })
  }

  /* 2. 每条路段的路面 + 车道线 */
  for (const r of roads) {
    const o = off(r)
    const xIn = ROAD_CX - r.inLanes * LANE_W
    const xOut = ROAD_CX + r.outLanes * LANE_W

    /* 路段路面矩形 */
    const corners = [
      laneLocalToGlobal(r, xIn, LANE_Y0, o),
      laneLocalToGlobal(r, xOut, LANE_Y0, o),
      laneLocalToGlobal(r, xOut, LANE_Y1, o),
      laneLocalToGlobal(r, xIn, LANE_Y1, o),
    ]
    const roadCoords = [...corners, corners[0]].map(p => svgPtToGeo(p, centerLng, centerLat, scale))
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [roadCoords] },
      properties: { type: 'road', name: r.name || r.label },
    })

    /* 每条进口车道单独多边形（用于点击选择，不超过停止线） */
    const APPROACH_CODE = { N: 1, NE: 2, E: 3, SE: 4, S: 5, SW: 6, W: 7, NW: 8 }
    const STOP_Y = LANE_Y1 - 26 /* 停车线 y 坐标，与 PlanConfigPanel 一致 */
    for (let i = 0; i < r.inLanes; i++) {
      const lx0 = ROAD_CX - (r.inLanes - i) * LANE_W
      const lx1 = lx0 + LANE_W
      const laneCorners = [
        laneLocalToGlobal(r, lx0, LANE_Y0, o),
        laneLocalToGlobal(r, lx1, LANE_Y0, o),
        laneLocalToGlobal(r, lx1, STOP_Y, o),
        laneLocalToGlobal(r, lx0, STOP_Y, o),
      ]
      const laneCoords = [...laneCorners, laneCorners[0]].map(p => svgPtToGeo(p, centerLng, centerLat, scale))
      const turns = laneTurnsOf(r, i)
      features.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [laneCoords] },
        properties: {
          type: 'lane', road_key: r.key, approach: APPROACH_CODE[r.key] || 1,
          lane_index: i, deg: r.deg,
          turns: turns.join(','),
          lane_no: (r.inLaneNos || [])[i] ?? (i + 1),
        },
      })
    }

    /* 中央黄色分隔线（进出之间）—— 不超过停止线 */
    const centerLine = [
      laneLocalToGlobal(r, ROAD_CX, LANE_Y0, o),
      laneLocalToGlobal(r, ROAD_CX, STOP_Y, o),
    ]
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: centerLine.map(p => svgPtToGeo(p, centerLng, centerLat, scale)) },
      properties: { type: 'center' },
    })

    /* 进口车道分隔线（白色实线）—— 不超过停止线 */
    for (let i = 1; i < r.inLanes; i++) {
      const x = ROAD_CX - i * LANE_W
      const pts = [
        laneLocalToGlobal(r, x, LANE_Y0, o),
        laneLocalToGlobal(r, x, STOP_Y, o),
      ]
      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: pts.map(p => svgPtToGeo(p, centerLng, centerLat, scale)) },
        properties: { type: 'divider', dir: 'in' },
      })
    }
    /* 出口车道分隔线（白色虚线） */
    for (let i = 1; i < r.outLanes; i++) {
      const x = ROAD_CX + i * LANE_W
      const pts = [
        laneLocalToGlobal(r, x, LANE_Y0, o),
        laneLocalToGlobal(r, x, LANE_Y1, o),
      ]
      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: pts.map(p => svgPtToGeo(p, centerLng, centerLat, scale)) },
        properties: { type: 'divider', dir: 'out' },
      })
    }

    /* 路缘白线 */
    const edgeL = [
      laneLocalToGlobal(r, xIn, LANE_Y0, o),
      laneLocalToGlobal(r, xIn, LANE_Y1, o),
    ]
    const edgeR = [
      laneLocalToGlobal(r, xOut, LANE_Y0, o),
      laneLocalToGlobal(r, xOut, LANE_Y1, o),
    ]
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: edgeL.map(p => svgPtToGeo(p, centerLng, centerLat, scale)) },
      properties: { type: 'edge' },
    })
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: edgeR.map(p => svgPtToGeo(p, centerLng, centerLat, scale)) },
      properties: { type: 'edge' },
    })

    /* 停车线（在进口道停止位置，y = LANE_Y1 - 26） */
    const stopPts = [
      laneLocalToGlobal(r, xIn, STOP_Y, o),
      laneLocalToGlobal(r, ROAD_CX, STOP_Y, o),
    ]
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: stopPts.map(p => svgPtToGeo(p, centerLng, centerLat, scale)) },
      properties: { type: 'stop' },
    })

    /* 斑马线条纹 */
    const stripes = crosswalkStripes(r)
    for (const s of stripes) {
      const corners4 = [
        laneLocalToGlobal(r, s.x, s.y, o),
        laneLocalToGlobal(r, s.x + s.w, s.y, o),
        laneLocalToGlobal(r, s.x + s.w, s.y + s.h, o),
        laneLocalToGlobal(r, s.x, s.y + s.h, o),
      ]
      const geoCorners = [...corners4, corners4[0]].map(p => svgPtToGeo(p, centerLng, centerLat, scale))
      features.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [geoCorners] },
        properties: {
          type: 'crosswalk', road_key: r.key,
          approach: APPROACH_CODE[r.key] || 1, deg: r.deg,
          ped_mode: r.pedMode === 'two' ? 'two' : 'single',
          half: s.half || '',
        },
      })
    }

    /* 车道转向箭头 */
    for (let i = 0; i < r.inLanes; i++) {
      const turns = laneTurnsOf(r, i)
      const xi = ROAD_CX - r.inLanes * LANE_W + (i + 0.5) * LANE_W
      const pathD = laneTurnArrowPath(xi, turns)
      const subpaths = parseSvgPath(pathD)
      for (const pts of subpaths) {
        if (pts.length >= 2) {
          const geoPts = pts.map(([sx, sy]) => {
            const gp = laneLocalToGlobal(r, sx, sy, o)
            return svgPtToGeo(gp, centerLng, centerLat, scale)
          })
          features.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: geoPts },
            properties: { type: 'arrow' },
          })
        }
      }
    }
  }

  return features
}
