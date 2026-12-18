export function isPedGroup(type) { return type === 40 || type === 41 || type === 42 }

const TURN_CODE_SETS = {
  1: ['straight'], 2: ['left'], 3: ['right'], 4: ['uturn'],
  5: ['straight', 'left'], 6: ['straight', 'right'], 7: ['straight', 'uturn'], 8: ['left', 'right'],
  9: ['left', 'uturn'], 10: ['right', 'uturn'], 11: ['straight', 'left', 'right'],
  12: ['straight', 'left', 'uturn'], 13: ['straight', 'right', 'uturn'], 14: ['left', 'right', 'uturn'],
  15: ['straight', 'left', 'right', 'uturn'],
}
export function lightgroupTurnKeys(lg) {
  return TURN_CODE_SETS[Number(lg?.turn) || 1] || ['straight']
}
export const ML_W = 16, ML_H = 24
const ML_GAP = 1

function comboLaneWidth() {
  return ML_W
}
function comboLaneHeight(turns) {
  return turns.includes('uturn') && turns.length > 1 ? 32 : ML_H
}
export function signalGroupMiniLanes(lg) {
  const turns = lightgroupTurnKeys(lg)
  return [{ turns, laneNo: null, w: comboLaneWidth(), h: comboLaneHeight(turns) }]
}
export function laneW(ml) { return ml.w || ML_W }
export function laneH(ml) { return ml.h || ML_H }
export function lanesTotalW(lanes) {
  const arr = lanes || []
  return arr.reduce((s, ml) => s + laneW(ml), 0) + Math.max(0, arr.length - 1) * ML_GAP
}
export function miniLaneOffset(lanes, i) {
  let off = 0
  for (let k = 0; k < i; k++) off += laneW(lanes[k]) + ML_GAP
  return off
}

// 地图局部车流朝下，随后由调用方按进口方向旋转。
export function miniLaneArrowPath(xi, types, cy, w = ML_W, h = ML_H) {
  return signalArrowPath(xi, types, cy, w, h, -1)
}
function signalArrowPath(xi, types, cy, w, h, facing) {
  const L = types.includes('left'), R = types.includes('right'), U = types.includes('uturn')
  const S = types.includes('straight') || (!L && !R && !U)
  const half = 0.5
  const bottom = h - 3
  const bend = S ? 10 : 6
  const r = 2.4
  const parts = []
  const arc = (cx, yy, radius, from, to) => Array.from({ length: 13 }, (_, i) => {
    const a = from + (to - from) * i / 12
    return [cx + radius * Math.cos(a), yy + radius * Math.sin(a)]
  })
  const polygon = (points) => {
    const area = points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length]
      return sum + p[0] * q[1] - q[0] * p[1]
    }, 0)
    // 同向闭合填充保留连接处，避免子路径反向抵消成空洞。
    const ordered = area < 0 ? [...points].reverse() : points
    parts.push(ordered.map(([x, y], i) => {
      const px = Number((xi + facing * x * w / ML_W).toFixed(3))
      const py = Number((cy + facing * (y - h / 2)).toFixed(3))
      return `${i ? 'L' : 'M'}${px} ${py}`
    }).join('') + 'Z')
  }
  if (S) {
    polygon([[-half, bottom], [half, bottom], [half, 6], [2.2, 6], [0, 3], [-2.2, 6], [-half, 6]])
  }
  const turnBranch = (side) => {
    const points = [
      [half, bottom],
      ...arc(-r, bend + r, r + half, 0, -Math.PI / 2),
      [-3.9, bend - half], [-3.9, bend - 1.9], [-6.8, bend],
      [-3.9, bend + 1.9], [-3.9, bend + half],
      ...arc(-r, bend + r, r - half, -Math.PI / 2, 0),
      [-half, bottom],
    ]
    polygon(points.map(([x, y]) => [x * side, y]))
  }
  if (L) turnBranch(1)
  if (R) turnBranch(-1)
  if (U) {
    const hookTop = L || R ? bend + 6 : S ? 11 : 4
    const hookY = hookTop + r + half
    const headY = hookY + 3
    polygon([
      [half, bottom],
      ...arc(-r, hookY, r + half, 0, -Math.PI),
      [-2 * r - half, headY], [-2 * r - 1.8, headY],
      [-2 * r, headY + 3], [-2 * r + 1.8, headY], [-2 * r + half, headY],
      ...arc(-r, hookY, r - half, -Math.PI, 0),
      [-half, bottom],
    ])
  }
  return parts.join(' ')
}

export function miniLanesRect(lanes) {
  const arr = lanes || []
  const w = lanesTotalW(arr)
  const h = Math.max(ML_H, ...arr.map(laneH))
  return { x: -w / 2 - 2, y: -h / 2 - 1, w: w + 4, h: h + 2 }
}
export function signalGroupViewBox(lg) {
  const lanes = signalGroupMiniLanes(lg)
  const w = lanesTotalW(lanes) || ML_W
  const h = Math.max(ML_H, ...lanes.map(laneH))
  const side = Math.max(w, h) + 4
  return `${-side / 2} ${-side / 2} ${side} ${side}`
}
