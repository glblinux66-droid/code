<script setup>
import { ref, reactive, computed, watch, nextTick } from 'vue'

/* 路口树面板：统计指标 + 所有/收藏页签 + 名称模糊检索 + 区域层级树。
   数据均由父级传入（已做数据权限过滤），组件只负责组织与交互：
   - 路口按 area_id 挂到区域树下（层级父级 → 子级），未挂上的进入「未划分区域」
   - 路口节点前置状态点：绿色=在线，灰色=离线（V1.29 起为 WebSocket 推送的
     实时在线态，行携带 online 字段；无该字段时回退启用/停用 status）
   - 收藏状态由父级维护（favorites 为 id 集合），本组件只发 toggle-favorite 事件 */

const props = defineProps({
  intersections: { type: Array, default: () => [] },
  areaTree: { type: Array, default: () => [] },
  favorites: { type: Set, default: () => new Set() },
  loading: { type: Boolean, default: false },
  selectedId: { type: [String, Number], default: null },
  hoveredId: { type: [String, Number], default: null },
})

const emit = defineEmits(['select', 'toggle-favorite', 'node-dblclick'])

const TABS = [
  { key: 'all', label: '所有路口' },
  { key: 'fav', label: '收藏路口' },
]

const activeTab = ref('all')
const keyword = ref('')
const expandedKeys = reactive(new Set())
const selectedKey = ref(null)
const hoveredKey = ref(null)
const treeBodyEl = ref(null)
const tabsEl = ref(null)

/* ===== 归一化路口 ===== */
const items = computed(() => (props.intersections || []).map(r => ({
  id: String(r.intersection_id),
  name: String(r.intersection_name || '').trim() || '未命名路口',
  areaId: r.area_id != null ? String(r.area_id) : null,
  online: r.online != null ? Number(r.online) === 1 : String(r.status ?? '1') === '1',
  raw: r,
})))

const favSet = computed(() => new Set([...props.favorites].map(String)))

/* ===== 统计指标（与页签无关，始终全量） ===== */
const stats = computed(() => {
  const total = items.value.length
  const online = items.value.filter(i => i.online).length
  const fav = items.value.filter(i => favSet.value.has(i.id)).length
  return { total, online, offline: total - online, fav }
})

/* ===== 页签 + 检索过滤 ===== */
const trimmedKeyword = computed(() => keyword.value.trim())
const lowerKeyword = computed(() => trimmedKeyword.value.toLowerCase())

const visibleItems = computed(() => items.value.filter(it => {
  if (activeTab.value === 'fav' && !favSet.value.has(it.id)) return false
  if (lowerKeyword.value && !it.name.toLowerCase().includes(lowerKeyword.value)) return false
  return true
}))

/* ===== 树构建：区域层级 + 路口叶子 ===== */
const UNASSIGNED_KEY = 'a:__unassigned__'

const treeData = computed(() => {
  const areaIndex = new Map()
  const nodeIndex = new Map()
  const roots = []

  const walkArea = (a, target, parentKey) => {
    const node = {
      key: 'a:' + a.area_id,
      type: 'area',
      label: a.area_name || '未命名区域',
      areaId: String(a.area_id),
      parentKey,
      children: [],
    }
    areaIndex.set(String(a.area_id), node)
    nodeIndex.set(node.key, node)
    target.push(node)
    ;(a.children || []).forEach(c => walkArea(c, node.children, node.key))
    return node
  }
  ;(props.areaTree || []).forEach(a => walkArea(a, roots, null))

  const unassigned = {
    key: UNASSIGNED_KEY,
    type: 'area',
    label: '未划分区域',
    areaId: null,
    parentKey: null,
    children: [],
  }
  nodeIndex.set(unassigned.key, unassigned)

  visibleItems.value.forEach(it => {
    const parent = it.areaId != null ? areaIndex.get(it.areaId) : null
    const node = {
      key: 'i:' + it.id,
      type: 'intersection',
      label: it.name,
      item: it,
      parentKey: parent ? parent.key : UNASSIGNED_KEY,
      children: [],
    }
    nodeIndex.set(node.key, node)
    ;(parent || unassigned).children.push(node)
  })
  if (unassigned.children.length) roots.push(unassigned)

  /* 区域在前、路口在后；路口按名称排序，区域保持数据源顺序 */
  const sortChildren = (list) => {
    list.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'area' ? -1 : 1
      if (a.type === 'intersection') return a.label.localeCompare(b.label, 'zh-CN')
      return 0
    })
    list.forEach(n => sortChildren(n.children))
  }
  sortChildren(roots)

  /* 裁掉空区域分支并统计子树路口数 */
  const prune = (node) => {
    node.children = node.children.filter(c => c.type === 'intersection' || prune(c))
    node.count = node.children.reduce((s, c) => s + (c.type === 'intersection' ? 1 : c.count), 0)
    return node.count > 0
  }
  const out = roots.filter(r => prune(r))
  return { roots: out, nodeIndex }
})

/* ===== 扁平可见节点（渲染 + 键盘导航用） ===== */
const isExpanded = (node) => !!trimmedKeyword.value || expandedKeys.has(node.key)

const flatVisible = computed(() => {
  const list = []
  const walk = (nodes, depth) => {
    nodes.forEach(n => {
      list.push({ node: n, depth })
      if (n.type === 'area' && isExpanded(n)) walk(n.children, depth + 1)
    })
  }
  walk(treeData.value.roots, 0)
  return list
})

/* 首批数据到达后默认展开第一层区域 */
let expandedInit = false
watch(() => [props.areaTree, props.intersections], () => {
  if (expandedInit || !props.areaTree.length || !props.intersections.length) return
  expandedInit = true
  props.areaTree.forEach(a => expandedKeys.add('a:' + a.area_id))
}, { immediate: true })

function toggleExpand(node) {
  if (node.type !== 'area') return
  if (expandedKeys.has(node.key)) expandedKeys.delete(node.key)
  else expandedKeys.add(node.key)
}

function ensureAncestorsExpanded(nodeKey) {
  let node = treeData.value.nodeIndex.get(nodeKey)
  while (node && node.parentKey) {
    expandedKeys.add(node.parentKey)
    node = treeData.value.nodeIndex.get(node.parentKey)
  }
}

function activateNode(node) {
  if (node.type === 'area') { toggleExpand(node); return }
  selectedKey.value = node.key
  emit('select', node.item.raw)
}

function onRowClick(node) {
  activateNode(node)
}

function onRowDblClick(node) {
  if (node.type !== 'intersection') return
  emit('node-dblclick', node.item.raw)
}

function onFavClick(node, e) {
  e.stopPropagation()
  emit('toggle-favorite', node.item.raw)
}

/* ===== 外部选中/hover 同步（地图 ↔ 树联动） ===== */
watch(() => props.selectedId, v => {
  selectedKey.value = v != null ? 'i:' + v : null
  if (selectedKey.value) {
    ensureAncestorsExpanded(selectedKey.value)
    nextTick(() => scrollKeyIntoView(selectedKey.value))
  }
})

watch(() => props.hoveredId, v => {
  hoveredKey.value = v != null ? 'i:' + v : null
  if (hoveredKey.value) nextTick(() => scrollKeyIntoView(hoveredKey.value))
})

function scrollKeyIntoView(key) {
  const el = treeBodyEl.value?.querySelector(`[data-key="${key}"]`)
  el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

/* ===== 键盘导航（ARIA tree 惯例） ===== */
function focusNode(key) {
  treeBodyEl.value?.querySelector(`[data-key="${key}"]`)?.focus()
}

function onTreeKeydown(e) {
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(e.key)) return
  const currentKey = e.target?.dataset?.key
  if (!currentKey) return
  const idx = flatVisible.value.findIndex(f => f.node.key === currentKey)
  if (idx < 0) return
  e.preventDefault()
  const cur = flatVisible.value[idx]
  if (e.key === 'ArrowDown' && idx < flatVisible.value.length - 1) {
    focusNode(flatVisible.value[idx + 1].node.key)
  } else if (e.key === 'ArrowUp' && idx > 0) {
    focusNode(flatVisible.value[idx - 1].node.key)
  } else if (e.key === 'ArrowRight' && cur.node.type === 'area' && !isExpanded(cur.node)) {
    toggleExpand(cur.node)
  } else if (e.key === 'ArrowLeft') {
    if (cur.node.type === 'area' && isExpanded(cur.node)) toggleExpand(cur.node)
    else if (cur.node.parentKey) focusNode(cur.node.parentKey)
  } else if (e.key === 'Enter' || e.key === ' ') {
    activateNode(cur.node)
  }
}

function switchTab(key) {
  activeTab.value = key
}

function onTabsKeydown(e) {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
  e.preventDefault()
  const next = activeTab.value === 'all' ? 'fav' : 'all'
  switchTab(next)
  nextTick(() => {
    tabsEl.value?.querySelector(`[role="tab"][data-tab="${next}"]`)?.focus()
  })
}

const emptyHint = computed(() => {
  if (props.loading) return ''
  if (trimmedKeyword.value) return `未找到与「${trimmedKeyword.value}」匹配的路口`
  if (activeTab.value === 'fav' && stats.value.fav === 0) return '暂无收藏路口，点击路口行右侧星标收藏'
  if (!items.value.length) return '暂无路口数据'
  return ''
})
</script>

<template>
  <div class="itree-panel">
    <!-- 统计指标 -->
    <div class="itree-stats" role="group" aria-label="路口统计指标">
      <div class="stat-cell stat-total">
        <span class="stat-ic" aria-hidden="true">
          <svg viewBox="0 0 48 48" fill="none" shape-rendering="geometricPrecision">
            <ellipse cx="24" cy="44.6" rx="13" ry="2.3" fill="#02141e" opacity="0.42"/>
            <path d="M29.4 5l2.8-1.4v36.6L29.4 41.8z" fill="#073a56"/>
            <path d="M18.4 4.2h11v38H18.4z" fill="#3aadd8"/>
            <path d="M18.4 4.2h11l-1.7 2.1H20.1z" fill="#c8f0ff"/>
            <path d="M42.6 18.4l2.2-1.1v11.2l-2.2 1.3z" fill="#073a56"/>
            <path d="M4.2 17.4h38.4v11.2H4.2z" fill="#2a8fc0"/>
            <path d="M4.2 17.4h38.4l-2 1.8H6.2z" fill="#b6e9ff" opacity="0.45"/>
            <circle cx="24" cy="23" r="4.4" fill="#0d5274" stroke="#d8f2ff" stroke-width="1.2"/>
            <circle cx="24" cy="23" r="2.1" fill="#7ec8e8"/>
            <circle cx="23.1" cy="22.1" r="0.8" fill="#e4f7ff"/>
          </svg>
        </span>
        <span class="stat-txt">
          <span class="stat-label">路口总数</span>
          <span class="stat-num">{{ stats.total }}</span>
        </span>
      </div>
      <div class="stat-cell stat-online">
        <span class="stat-ic" aria-hidden="true">
          <svg viewBox="0 0 48 48" fill="none" shape-rendering="geometricPrecision">
            <ellipse cx="24" cy="44.6" rx="12" ry="2.3" fill="#02141e" opacity="0.42"/>
            <circle cx="25.6" cy="24.6" r="12.4" fill="#146a42"/>
            <circle cx="24" cy="23" r="12.4" fill="#2fbf78"/>
            <ellipse cx="19.2" cy="18" rx="5.6" ry="4.4" fill="#8af0b8" opacity="0.72"/>
            <circle cx="24" cy="23" r="5" fill="#0d5274"/>
            <circle cx="24" cy="23" r="2.8" fill="#8af0b8"/>
            <circle cx="22.8" cy="21.8" r="1" fill="#e8fff4"/>
          </svg>
        </span>
        <span class="stat-txt">
          <span class="stat-label">在线数量</span>
          <span class="stat-num">{{ stats.online }}</span>
        </span>
      </div>
      <div class="stat-cell stat-offline">
        <span class="stat-ic" aria-hidden="true">
          <svg viewBox="0 0 48 48" fill="none" shape-rendering="geometricPrecision">
            <ellipse cx="24" cy="44.6" rx="12" ry="2.3" fill="#02141e" opacity="0.42"/>
            <circle cx="25.6" cy="24.6" r="12.4" fill="#3a4450"/>
            <circle cx="24" cy="23" r="12.4" fill="#6a7684"/>
            <ellipse cx="19.2" cy="18" rx="5.6" ry="4.4" fill="#c2cfda" opacity="0.32"/>
            <path d="M13.4 33.6L32.2 12.8l2.6 1.8-18.8 20.8z" fill="#8a3040"/>
            <path d="M13.4 33.6L32.2 12.8l-1.6-1.4L11.6 32.4z" fill="#d46570"/>
          </svg>
        </span>
        <span class="stat-txt">
          <span class="stat-label">离线数量</span>
          <span class="stat-num">{{ stats.offline }}</span>
        </span>
      </div>
      <div class="stat-cell stat-fav">
        <span class="stat-ic" aria-hidden="true">
          <svg viewBox="0 0 48 48" fill="none" shape-rendering="geometricPrecision">
            <ellipse cx="24" cy="44.6" rx="13" ry="2.3" fill="#02141e" opacity="0.42"/>
            <path d="M26.2 7.4l4.8 11.4 12.4 1.5-9.4 8.4 2.7 12.4-10.7-6.8-10.7 6.8 2.7-12.4-9.4-8.4 12.4-1.5z" fill="#8a6a28" transform="translate(1.8 2.4)"/>
            <path d="M24 5l4.8 11.4 12.4 1.5-9.4 8.4 2.7 12.4L24 31.9 13.5 38.7l2.7-12.4-9.4-8.4 12.4-1.5z" fill="#e2c27a"/>
            <path d="M24 5l4.8 11.4H19.2z" fill="#f6e7b0"/>
            <path d="M24 5l4.8 11.4 12.4 1.5-9.4 8.4L24 22z" fill="#f0d78a" opacity="0.45"/>
          </svg>
        </span>
        <span class="stat-txt">
          <span class="stat-label">收藏路口</span>
          <span class="stat-num">{{ stats.fav }}</span>
        </span>
      </div>
    </div>

    <!-- 页签 -->
    <div ref="tabsEl" class="itree-tabs" role="tablist" aria-label="路口列表页签" @keydown="onTabsKeydown">
      <button
        v-for="t in TABS"
        :key="t.key"
        class="itree-tab"
        role="tab"
        :data-tab="t.key"
        :aria-selected="activeTab === t.key"
        :tabindex="activeTab === t.key ? 0 : -1"
        @click="switchTab(t.key)"
      >
        <svg v-if="t.key === 'all'" class="tab-ic" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M9.2 2.4v19.2M14.8 2.4v19.2M2.4 9.2h19.2M2.4 14.8h19.2" stroke="currentColor" stroke-width="1.8"/>
          <circle cx="12" cy="12" r="2.1" fill="currentColor"/>
        </svg>
        <svg v-else class="tab-ic" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2.4l2.9 6.8 7.3.9-5.4 5 1.5 7.2L12 18.6l-6.3 3.7 1.5-7.2-5.4-5 7.3-.9z"/>
        </svg>
        <span class="tab-label">{{ t.label }}</span>
        <span class="tab-badge" :class="{ 'tab-badge-fav': t.key === 'fav' }">{{ t.key === 'all' ? stats.total : stats.fav }}</span>
      </button>
    </div>

    <!-- 模糊检索 -->
    <div class="itree-search">
      <svg class="search-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M21 21l-4.35-4.35" />
      </svg>
      <input
        v-model="keyword"
        type="text"
        placeholder="搜索路口名称"
        aria-label="按路口名称模糊搜索"
      />
      <button v-if="keyword" class="clear-btn" type="button" aria-label="清空搜索" @click="keyword = ''">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- 树主体 -->
    <div ref="treeBodyEl" class="itree-body" role="tree" aria-label="路口树" tabindex="-1" @keydown="onTreeKeydown">
      <template v-if="loading">
        <div class="tree-skeleton" aria-hidden="true">
          <div v-for="n in 8" :key="n" class="sk-row" :style="{ width: 55 + (n * 13) % 35 + '%' }"></div>
        </div>
      </template>
      <template v-else-if="emptyHint">
        <div class="tree-empty">
          <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
            <circle cx="24" cy="24" r="18" opacity="0.4" />
            <path d="M15 24h18M21 18l-6 6 6 6" opacity="0.6" />
          </svg>
          <span>{{ emptyHint }}</span>
        </div>
      </template>
      <template v-else>
        <div
          v-for="f in flatVisible"
          :key="f.node.key"
          class="tree-row"
          :class="[
            `type-${f.node.type}`,
            { selected: selectedKey === f.node.key, hovered: hoveredKey === f.node.key },
            f.node.type === 'intersection' ? (f.node.item.online ? 'online' : 'offline') : {},
          ]"
          :style="{ '--depth': f.depth }"
          role="treeitem"
          :data-key="f.node.key"
          :tabindex="0"
          :aria-level="f.depth + 1"
          :aria-expanded="f.node.type === 'area' ? isExpanded(f.node) : undefined"
          :aria-selected="f.node.type === 'intersection' ? (selectedKey === f.node.key) : undefined"
          @click="onRowClick(f.node)"
          @dblclick="onRowDblClick(f.node)"
        >
          <template v-if="f.node.type === 'area'">
            <span class="row-arrow" :class="{ expanded: isExpanded(f.node) }" aria-hidden="true"></span>
            <svg
              v-if="f.depth === 0"
              class="ic-area"
              viewBox="0 0 48 48"
              fill="none"
              shape-rendering="geometricPrecision"
              role="img"
              aria-label="区域"
            >
              <path d="M24 26L41.6 16.2v12.2L24 38.2z" fill="#0a4a68"/>
              <path d="M6.4 16.2L24 26v12.2L6.4 28.4z" fill="#1a6fa8"/>
              <path d="M24 6.4L41.6 16.2 24 26 6.4 16.2z" fill="#7ec8e8"/>
              <path d="M24 6.4L41.6 16.2 24 12.6 9.2 15.4z" fill="#d8f4ff" opacity="0.5"/>
              <circle cx="24" cy="16.4" r="2.8" fill="#0d5274"/>
              <circle cx="24" cy="16.4" r="1.3" fill="#fff"/>
            </svg>
            <svg
              v-else
              class="ic-subarea"
              viewBox="0 0 48 48"
              fill="none"
              shape-rendering="geometricPrecision"
              role="img"
              aria-label="子区"
            >
              <path d="M24 30L38.4 21.8v10.4L24 40.4z" fill="#083850"/>
              <path d="M9.6 21.8L24 30v10.4L9.6 32.2z" fill="#0d5274"/>
              <path d="M24 13.6L38.4 21.8 24 30 9.6 21.8z" fill="#4aa3c8"/>
              <path d="M24 6.2L34.4 12.2 24 18.2 13.6 12.2z" fill="#b6e9ff"/>
              <path d="M13.6 12.2L24 18.2v6.4L13.6 18.6z" fill="#2a8fc0"/>
              <path d="M24 18.2L34.4 12.2v6.4L24 24.6z" fill="#1a6fa8"/>
            </svg>
            <span class="row-label">{{ f.node.label }}</span>
            <span class="row-count" aria-hidden="true">{{ f.node.count }}</span>
          </template>
          <template v-else>
            <svg
              v-if="f.node.item.online"
              class="ic-cross on"
              viewBox="0 0 48 48"
              fill="none"
              shape-rendering="geometricPrecision"
              role="img"
              aria-label="在线"
            >
              <path d="M28.4 4.4l2.6-1.3v38.2l-2.6 1.5z" fill="#146a42"/>
              <path d="M19.6 3.4h8.8v40h-8.8z" fill="#2fbf78"/>
              <path d="M19.6 3.4h8.8l-1.5 2H21.1z" fill="#8af0b8"/>
              <path d="M42.4 19.6l2.2-1.1v11l-2.2 1.3z" fill="#146a42"/>
              <path d="M4.2 18.6h38.2v11H4.2z" fill="#1a8a54"/>
              <path d="M4.2 18.6h38.2l-2 1.7H6.2z" fill="#8af0b8" opacity="0.4"/>
              <circle cx="24" cy="24.1" r="4.2" fill="#0d5274"/>
              <circle cx="24" cy="24.1" r="2" fill="#8af0b8"/>
            </svg>
            <svg
              v-else
              class="ic-cross off"
              viewBox="0 0 48 48"
              fill="none"
              shape-rendering="geometricPrecision"
              role="img"
              aria-label="离线"
            >
              <path d="M28.4 4.4l2.6-1.3v38.2l-2.6 1.5z" fill="#3a4450"/>
              <path d="M19.6 3.4h8.8v40h-8.8z" fill="#6a7684"/>
              <path d="M19.6 3.4h8.8l-1.5 2H21.1z" fill="#c2cfda"/>
              <path d="M42.4 19.6l2.2-1.1v11l-2.2 1.3z" fill="#3a4450"/>
              <path d="M4.2 18.6h38.2v11H4.2z" fill="#4e5864"/>
              <path d="M4.2 18.6h38.2l-2 1.7H6.2z" fill="#c2cfda" opacity="0.35"/>
              <circle cx="24" cy="24.1" r="4.2" fill="#2a323c"/>
              <circle cx="24" cy="24.1" r="2" fill="#9aa8b6"/>
            </svg>
            <span class="row-label">{{ f.node.label }}</span>
            <button
              class="fav-btn"
              :class="{ active: favSet.has(f.node.item.id) }"
              type="button"
              :aria-label="(favSet.has(f.node.item.id) ? '取消收藏 ' : '收藏 ') + f.node.label"
              :aria-pressed="favSet.has(f.node.item.id)"
              @click="onFavClick(f.node, $event)"
            >
              <svg viewBox="0 0 24 24" :fill="favSet.has(f.node.item.id) ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
              </svg>
            </button>
          </template>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.itree-panel {
  --ink-dim: rgba(158, 214, 246, 0.74);
  --ink-faint: rgba(142, 200, 236, 0.52);

  width: 100%; height: 100%;
  display: flex; flex-direction: column;
  background: transparent;
  position: relative; overflow: hidden;
  font-family: 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif;
  color: #e4f4ff;
}

/* ===== 统计指标（立体图标 + 指标色数字） ===== */
.itree-stats {
  display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
  padding: 12px 12px 8px; flex-shrink: 0;
}
.stat-cell {
  position: relative;
  display: flex; align-items: center; gap: 10px;
  padding: 9px 10px 9px 10px;
  background: linear-gradient(180deg, rgba(12, 48, 80, 0.55), rgba(6, 28, 50, 0.48));
  border: 1px solid rgba(96, 216, 255, 0.14);
  border-radius: 6px;
}
.stat-cell::after {
  content: ''; position: absolute; left: 10px; right: 10px; bottom: 0; height: 2px;
  border-radius: 1px 1px 0 0;
  background: var(--stat-accent, rgba(111, 216, 255, 0.7));
}
.stat-total { --stat-accent: #56c8ff; }
.stat-online { --stat-accent: #2fbf78; }
.stat-offline { --stat-accent: #8a94a6; }
.stat-fav { --stat-accent: #e2c27a; }
.stat-ic {
  display: grid; place-items: center;
  width: 36px; height: 36px; flex-shrink: 0;
  overflow: visible;
  filter:
    drop-shadow(1px 1.5px 0 #041820)
    drop-shadow(0 3px 2px rgba(2, 16, 28, 0.4));
}
.stat-ic svg { width: 32px; height: 32px; display: block; overflow: visible; }
.stat-txt { display: flex; flex-direction: column; gap: 2px; line-height: 1.1; min-width: 0; }
.stat-label {
  font-size: 12px; font-weight: 600; letter-spacing: 0;
  white-space: nowrap; color: var(--ink-dim);
}
.stat-total .stat-label { color: #8fd4ef; }
.stat-online .stat-label { color: #7ad4a8; }
.stat-offline .stat-label { color: #9aa8b6; }
.stat-fav .stat-label { color: #e2c27a; }
.stat-num {
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 22px; font-weight: 700; letter-spacing: 0;
  font-variant-numeric: tabular-nums;
  color: #d9f3ff;
}
.stat-online .stat-num { color: #8af0b8; }
.stat-offline .stat-num { color: #c2cfda; }
.stat-fav .stat-num { color: #f2d69a; }

/* ===== 页签（分段切换） ===== */
.itree-tabs {
  display: grid; grid-template-columns: 1fr 1fr; gap: 3px;
  margin: 6px 12px 0; padding: 3px; flex-shrink: 0;
  background: rgba(4, 18, 34, 0.72);
  border: 1px solid rgba(96, 216, 255, 0.16);
  border-radius: 6px;
}
.itree-tab {
  position: relative;
  display: flex; align-items: center; justify-content: center; gap: 6px;
  height: 34px; padding: 0 6px;
  background: none; border: none; border-radius: 4px;
  cursor: pointer;
  font-family: inherit;
  color: var(--ink-dim);
}
.itree-tab:hover { color: #d5e6f0; background: rgba(96, 216, 255, 0.06); }
.itree-tab[aria-selected='true'] {
  background: linear-gradient(180deg, rgba(36, 110, 156, 0.55), rgba(14, 62, 98, 0.72));
  color: #8fecff;
}
.itree-tab[aria-selected='true']::after {
  content: '';
  position: absolute; left: 18%; right: 18%; bottom: 0; height: 2px;
  border-radius: 1px 1px 0 0;
  background: #56c8ff;
}
.itree-tab:focus-visible { outline: 2px solid #9fe3ff; outline-offset: 1px; }
.tab-ic { width: 15px; height: 15px; flex-shrink: 0; }
.itree-tab[aria-selected='true'][data-tab='fav'] { color: #f2d69a; }
.itree-tab[aria-selected='true'][data-tab='fav']::after { background: #e2c27a; }
.tab-label { font-size: 13px; font-weight: 600; letter-spacing: 0; }
.tab-badge {
  min-width: 22px; height: 18px; padding: 0 6px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 9px;
  background: rgba(8, 32, 52, 0.75);
  font-size: 12px; font-weight: 700; line-height: 1;
  font-variant-numeric: tabular-nums;
  font-family: 'Bahnschrift', 'Consolas', monospace;
  color: #8fd4ef;
}
.tab-badge-fav { color: #e2c27a; }
.itree-tab[aria-selected='true'] .tab-badge {
  background: rgba(86, 200, 255, 0.22);
  color: #8fecff;
}
.itree-tab[aria-selected='true'] .tab-badge-fav {
  background: rgba(226, 194, 122, 0.22);
  color: #f2d69a;
}

/* ===== 检索 ===== */
.itree-search { position: relative; margin: 10px 12px; flex-shrink: 0; }
.search-ic {
  position: absolute; left: 10px; top: 50%; transform: translateY(-50%);
  width: 14px; height: 14px; color: var(--ink-faint); pointer-events: none;
}
.itree-search input {
  width: 100%; box-sizing: border-box;
  height: 32px; padding: 0 28px;
  background: rgba(4, 20, 36, 0.55);
  border: 1px solid rgba(96, 216, 255, 0.16);
  border-radius: 4px;
  color: #e7f2f8; font-size: 13px; font-family: inherit;
  letter-spacing: 0; outline: none;
  transition: border-color 0.25s ease;
}
.itree-search input:focus { border-color: rgba(111, 216, 255, 0.55); }
.itree-search input::placeholder { color: rgba(183, 223, 245, 0.4); }
.clear-btn {
  position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
  width: 20px; height: 20px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  background: none; border: none; border-radius: 3px; cursor: pointer;
  color: #8eacbf;
}
.clear-btn:hover { color: #f2fbff; }
.clear-btn:focus-visible { outline: 1px solid #9fe3ff; }
.clear-btn svg { width: 11px; height: 11px; }

/* ===== 树 ===== */
.itree-body {
  flex: 1; overflow-y: auto; overflow-x: hidden;
  padding: 6px 8px 14px;
}
.itree-body::-webkit-scrollbar { width: 4px; }
.itree-body::-webkit-scrollbar-track { background: transparent; }
.itree-body::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.28); border-radius: 2px; }
.itree-body:focus { outline: none; }

.tree-row {
  position: relative;
  display: flex; align-items: center; gap: 6px;
  height: 30px; padding-right: 6px;
  padding-left: calc(6px + var(--depth, 0) * 16px);
  border-radius: 3px; cursor: pointer;
  font-size: 13px; letter-spacing: 0;
  outline: none;
  transition: background-color 0.2s ease;
}
.tree-row:hover { background: rgba(96, 216, 255, 0.08); }
.tree-row.hovered { background: rgba(96, 216, 255, 0.12); }
.tree-row.selected { background: rgba(20, 90, 120, 0.6); }
.tree-row.selected::before {
  content: ''; position: absolute; left: 0; top: 6px; bottom: 6px; width: 2px;
  border-radius: 1px;
  background: #8fd4ef;
}
.tree-row:focus-visible { outline: 2px solid #3aa4d4; outline-offset: -2px; }

/* 区域行 */
.row-arrow {
  width: 0; height: 0; flex-shrink: 0;
  border-left: 4px solid rgba(143, 212, 239, 0.75);
  border-top: 3px solid transparent;
  border-bottom: 3px solid transparent;
  transition: transform 0.25s;
}
.row-arrow.expanded { transform: rotate(90deg); }
.ic-area, .ic-subarea {
  width: 18px; height: 18px; flex-shrink: 0; overflow: visible;
  filter: drop-shadow(0.6px 1px 0 #041820);
}
.ic-subarea { width: 16px; height: 16px; }
.type-area .row-label {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: #e7f2f8; font-weight: 600;
}
.row-count {
  flex-shrink: 0;
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 12px; font-variant-numeric: tabular-nums;
  color: #d5e6f0; line-height: 1;
  padding: 2px 0;
}

/* 路口行 */
.ic-cross {
  width: 16px; height: 16px; flex-shrink: 0; overflow: visible;
  filter: drop-shadow(0.6px 1px 0 #041820);
}

.type-intersection .row-label {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.type-intersection.online .row-label { color: #e7f2f8; }
.type-intersection.offline .row-label { color: #8eacbf; }
.tree-row.selected.type-intersection .row-label { color: #f2fbff; }

.fav-btn {
  width: 22px; height: 22px; flex-shrink: 0; padding: 0;
  display: flex; align-items: center; justify-content: center;
  background: none; border: none; border-radius: 3px; cursor: pointer;
  color: #6a8494;
}
.fav-btn svg { width: 13px; height: 13px; }
.fav-btn:hover { color: #e2c27a; }
.fav-btn:focus-visible { outline: 1px solid #e2c27a; }
.fav-btn.active { color: #e2c27a; }

/* ===== 加载骨架 / 空态 ===== */
.tree-skeleton { padding: 4px 2px; }
.sk-row {
  height: 30px; margin-bottom: 6px; border-radius: 3px;
  background: linear-gradient(90deg, rgba(96, 216, 255, 0.05), rgba(96, 216, 255, 0.14), rgba(96, 216, 255, 0.05));
  background-size: 200% 100%;
  animation: skPulse 1.4s ease-in-out infinite;
}
@keyframes skPulse { 0%, 100% { background-position: 0% 0; } 50% { background-position: 100% 0; } }

.tree-empty {
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  padding: 44px 18px;
  color: #8eacbf;
  font-size: 13px; letter-spacing: 0;
  text-align: center; line-height: 1.6;
}
.tree-empty svg { width: 36px; height: 36px; color: #6a90a6; }
</style>
