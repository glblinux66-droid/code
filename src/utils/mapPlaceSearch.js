import { PbfReader } from 'pbf'
import { VectorTile } from '@mapbox/vector-tile'

const TILE_URL = '/map/tiles/{z}/{x}/{y}.pbf'
const NAMED_LAYERS = ['place', 'road', 'poi', 'building', 'landuse', 'railway', 'water', 'waterway']

const KIND = {
  place: '地名',
  road: '道路',
  poi: '地点',
  building: '地点',
  landuse: '地名',
  railway: '线路',
  water: '水系',
  waterway: '水系',
}
const KIND_RANK = { 地名: 0, 道路: 1, 路口: 1, 地点: 2, 线路: 3, 水系: 4 }

const tileCache = new Map()

function norm(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '')
}

function lngLatToTile(lng, lat, z) {
  const n = 2 ** z
  const x = Math.floor(((lng + 180) / 360) * n)
  const latRad = (lat * Math.PI) / 180
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
  return {
    x: Math.min(n - 1, Math.max(0, x)),
    y: Math.min(n - 1, Math.max(0, y)),
  }
}

function tilePointToLngLat(z, x, y, px, py, extent) {
  const n = 2 ** z
  const lng = ((x + px / extent) / n) * 360 - 180
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + py / extent)) / n)))
  return [lng, (latRad * 180) / Math.PI]
}

function featurePoint(feature, z, x, y) {
  const geom = feature.loadGeometry()
  if (!geom.length || !geom[0]?.length) return null
  const extent = feature.extent || 4096
  let px
  let py
  if (feature.type === 1) {
    px = geom[0][0].x
    py = geom[0][0].y
  } else if (feature.type === 3) {
    const ring = geom[0]
    let sx = 0
    let sy = 0
    for (const p of ring) {
      sx += p.x
      sy += p.y
    }
    px = sx / ring.length
    py = sy / ring.length
  } else {
    let line = geom[0]
    for (const part of geom) {
      if (part.length > line.length) line = part
    }
    const mid = line[Math.floor((line.length - 1) / 2)]
    px = mid.x
    py = mid.y
  }
  return tilePointToLngLat(z, x, y, px, py, extent)
}

function indexTile(buf, z, x, y) {
  const tile = new VectorTile(new PbfReader(buf))
  const records = []
  for (const layerName of NAMED_LAYERS) {
    const layer = tile.layers[layerName]
    if (!layer) continue
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i)
      const name = String(feature.properties.name || '').trim()
      if (!name) continue
      let point
      try {
        point = featurePoint(feature, z, x, y)
      } catch {
        point = null
      }
      if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue
      const fclass = String(feature.properties.fclass || '')
      let kind = KIND[layerName]
      if (layerName === 'poi' && /crossing|junction|intersection/.test(fclass)) kind = '路口'
      records.push({ name, kind, lng: point[0], lat: point[1] })
    }
  }
  return records
}

function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`
  const cached = tileCache.get(key)
  if (cached) return cached
  const job = (async () => {
    const res = await fetch(TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y))
    if (!res.ok) return []
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.length < 2) return []
    return indexTile(buf, z, x, y)
  })().catch(() => {
    tileCache.delete(key)
    return []
  })
  tileCache.set(key, job)
  return job
}

function grid(lng, lat, z, radius) {
  const { x, y } = lngLatToTile(lng, lat, z)
  const n = 2 ** z
  const tiles = []
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      const tx = x + dx
      const ty = y + dy
      if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue
      tiles.push([z, tx, ty])
    }
  }
  return tiles
}

async function pool(tiles, limit) {
  const out = new Array(tiles.length)
  let cursor = 0
  async function worker() {
    while (cursor < tiles.length) {
      const index = cursor++
      const [z, x, y] = tiles[index]
      out[index] = await loadTile(z, x, y)
    }
  }
  const size = Math.min(limit, tiles.length)
  await Promise.all(Array.from({ length: size }, () => worker()))
  return out
}

function matchRecords(lists, query, center) {
  const seen = new Map()
  const [lng, lat] = center
  for (const list of lists) {
    if (!list) continue
    for (const rec of list) {
      const nameKey = norm(rec.name)
      let score
      if (nameKey === query) score = 0
      else if (nameKey.startsWith(query)) score = 1
      else if (nameKey.includes(query)) score = 2
      else continue
      const cluster = `${rec.kind}|${rec.name}`
      const dist = (rec.lng - lng) ** 2 + (rec.lat - lat) ** 2
      const prev = seen.get(cluster)
      if (prev && prev.dist <= dist) continue
      seen.set(cluster, { name: rec.name, kind: rec.kind, lng: rec.lng, lat: rec.lat, score, dist })
    }
  }
  return [...seen.values()]
    .sort((a, b) => a.score - b.score
      || a.name.length - b.name.length
      || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9)
      || a.dist - b.dist)
    .slice(0, 8)
    .map(({ name, kind, lng, lat }) => ({ name, kind, lng, lat }))
}

export function createPlaceSearch() {
  return {
    async search(query, center) {
      const q = norm(query)
      if (!q || !center) return []
      const [lng, lat] = center
      const near = [...grid(lng, lat, 14, 2), ...grid(lng, lat, 12, 2), ...grid(lng, lat, 8, 0)]
      let lists = await pool(near, 6)
      let hits = matchRecords(lists, q, center)
      if (!hits.length && q.length >= 2) {
        const wide = grid(lng, lat, 12, 4)
        lists = lists.concat(await pool(wide, 6))
        hits = matchRecords(lists, q, center)
      }
      return hits
    },
  }
}
