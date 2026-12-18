<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { useUserStore } from '../store/user'
import { logout as logoutApi, dbList } from '../utils/request'
import cityRoadBg from '../assets/login-city-road-network.jpg'
import SubsystemManagePanel from '../components/SubsystemManagePanel.vue'

const router = useRouter()
const userStore = useUserStore()
const currentTime = ref('')
const managePanelVisible = ref(false)
const stats = ref({ intersections: null, areas: null, machines: null, roads: null })
let timer = null

/* —— 子系统业务系统图标（按子系统名称匹配，内嵌于六边形基座，v-html 注入） —— */
const ICONS = {
  database: '<ellipse cx="32" cy="18" rx="12" ry="5" fill="none" stroke="currentColor" stroke-width="3"/>'
    + '<path d="M20 18v28c0 3.4 5.4 5.8 12 5.8s12-2.4 12-5.8V18" fill="none" stroke="currentColor" stroke-width="3"/>'
    + '<path d="M20 32c0 3.4 5.4 5.8 12 5.8s12-2.4 12-5.8" fill="none" stroke="currentColor" stroke-width="2.4" opacity="0.55"/>',
  signal: '<rect x="24" y="8" width="16" height="36" rx="6" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="3"/>'
    + '<circle cx="32" cy="16" r="4" fill="#ff5b5b" stroke="none"/>'
    + '<circle cx="32" cy="26" r="4" fill="#ffd24d" stroke="none"/>'
    + '<circle cx="32" cy="36" r="4" fill="#3df58f" stroke="none"/>',
  diagnosis: '<polyline points="10 46 22 32 30 38 42 22 54 14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<circle cx="22" cy="32" r="3" fill="currentColor" stroke="none"/>'
    + '<circle cx="30" cy="38" r="3" fill="currentColor" stroke="none"/>'
    + '<circle cx="42" cy="22" r="3" fill="currentColor" stroke="none"/>'
    + '<path d="M10 52h44" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.25" stroke-linecap="round"/>',
  analysis: '<rect x="12" y="38" width="8" height="16" rx="1.5" fill="currentColor" fill-opacity="0.5" stroke="none"/>'
    + '<rect x="23" y="30" width="8" height="24" rx="1.5" fill="currentColor" fill-opacity="0.7" stroke="none"/>'
    + '<rect x="34" y="22" width="8" height="32" rx="1.5" fill="currentColor" fill-opacity="0.85" stroke="none"/>'
    + '<rect x="45" y="14" width="8" height="40" rx="1.5" fill="currentColor" stroke="none"/>'
    + '<polyline points="10 24 22 30 34 18 50 12" fill="none" stroke="currentColor" stroke-width="2" opacity="0.6"/>',
  ai: '<circle cx="32" cy="32" r="15" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="3"/>'
    + '<circle cx="32" cy="32" r="5" fill="currentColor" stroke="none"/>'
    + '<path d="M32 13v7M32 44v7M13 32h7M44 32h7" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>'
    + '<path d="M19 19l5 5M40 40l5 5M45 19l-5 5M24 40l-5 5" fill="none" stroke="currentColor" stroke-width="2.2" opacity="0.5"/>',
  video: '<rect x="8" y="21" width="28" height="22" rx="4" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="3"/>'
    + '<polygon points="36 27 56 17 56 47 36 37" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-width="3"/>'
    + '<circle cx="22" cy="32" r="5" fill="none" stroke="currentColor" stroke-width="2.5" opacity="0.8"/>',
  settings: '<circle cx="32" cy="32" r="12" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="3"/>'
    + '<circle cx="32" cy="32" r="4" fill="currentColor" stroke="none"/>'
    + '<path d="M32 12v7M32 45v7M12 32h7M45 32h7" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>'
    + '<path d="M18 18l5 5M41 41l5 5M46 18l-5 5M23 41l-5 5" fill="none" stroke="currentColor" stroke-width="2.2" opacity="0.55"/>',
  default: '<polygon points="32,14 47,23 47,41 32,50 17,41 17,23" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="3"/>'
    + '<circle cx="32" cy="32" r="5" fill="currentColor" stroke="none"/>',
}
function iconSvg(type) {
  return `<svg viewBox="0 0 64 64" fill="none" aria-hidden="true">${ICONS[type] || ICONS.default}</svg>`
}

async function refreshSubsystems() {
  try {
    const res = await dbList('sys_subsystem', { status: '1' })
    const list = (res.rows || []).sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0))
    userStore.setSubsystems(list)
  } catch (err) {
    console.warn('[子系统] 刷新失败:', err.message || err)
  }
}

function matchIcon(name) {
  if (!name) return { icon: 'default', color: '#6fd8ff' }
  if (name.includes('基础数据')) return { icon: 'database', color: '#6fd8ff' }
  if (name.includes('信号控制')) return { icon: 'signal', color: '#35e08f' }
  if (name.includes('诊断')) return { icon: 'diagnosis', color: '#ffc857' }
  if (name.includes('态势') || name.includes('交通态势')) return { icon: 'analysis', color: '#79b8ff' }
  if (name.includes('大模型') || name.includes('AI大模型')) return { icon: 'ai', color: '#8fb4e8' }
  if (name.includes('视频') || name.includes('视频AI')) return { icon: 'video', color: '#ff9aa8' }
  if (name.includes('系统管理')) return { icon: 'settings', color: '#42d6c4' }
  return { icon: 'default', color: '#6fd8ff' }
}

const iconDescs = {
  database: '管理路口、路段、区域等基础交通数据',
  signal: '实时信号配时优化与智能控制',
  diagnosis: '交通问题智能诊断与方案优化',
  analysis: '多维交通数据可视化态势分析',
  ai: '大模型驱动的智能交互与决策',
  video: '视频流AI识别与智能分析',
  settings: '用户、角色、权限及系统配置',
  default: '',
}

/* 业务子系统：以登录用户授权列表为准（2~8 个），沿椭圆轨道环绕地图分布 */
const orbitSubsystems = computed(() => {
  const list = userStore.state.subsystems.map(s => {
    const matched = matchIcon(s.subsystem_name)
    return {
      ...s,
      iconType: matched.icon,
      accentColor: matched.color,
      description: s.remark || iconDescs[matched.icon] || '',
    }
  })
  const n = list.length
  if (!n) return []
  return list.map((sys, i) => {
    const angle = i * (360 / n)
    const rad = (angle * Math.PI) / 180
    return {
      ...sys,
      x: 50 + 43 * Math.cos(rad),
      y: 52 - 33 * Math.sin(rad),
    }
  })
})

/* 左栏区域列表：取顶级区域 */
const areaRows = computed(() => {
  const areas = userStore.state.areas || []
  const roots = areas.filter(a => a && !a.parent_id)
  return (roots.length ? roots : areas).slice(0, 10)
})

/* 地图城市标注：取顶级区域名，最多 6 个 */
const mapLabels = computed(() => {
  const areas = userStore.state.areas || []
  const roots = areas.filter(a => a && !a.parent_id)
  const picked = (roots.length ? roots : areas).slice(0, 6)
  const slots = [
    { x: 20, y: 22 }, { x: 58, y: 14 }, { x: 36, y: 44 },
    { x: 68, y: 50 }, { x: 14, y: 60 }, { x: 50, y: 72 },
  ]
  return picked.map((a, i) => ({ name: a.area_name || a.name || `区域${i + 1}`, ...slots[i] }))
})

/* 左栏 KPI：真实平台数据计数 */
async function loadStats() {
  const [it, ar, mc, rd] = await Promise.allSettled([
    dbList('biz_intersection'),
    dbList('sys_area'),
    dbList('biz_signal_machine'),
    dbList('biz_channel_roadseg'),
  ])
  const count = r => {
    if (r.status !== 'fulfilled') return null
    const v = r.value
    if (typeof v?.total === 'number') return v.total
    return Array.isArray(v?.rows) ? v.rows.length : null
  }
  stats.value = {
    intersections: count(it),
    areas: count(ar),
    machines: count(mc),
    roads: count(rd),
  }
}

function updateTime() {
  const now = new Date()
  currentTime.value = now.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

async function handleLogout() {
  try { await logoutApi(userStore.state.username) } catch {}
  userStore.logout()
  router.push('/login')
}

function enterSubsystem(subsystem) {
  const isSignalControl = (subsystem.subsystem_name || '').includes('信号控制')
  const resolved = isSignalControl
    ? router.resolve({ name: 'SignalControl', params: { id: subsystem.subsystem_id } })
    : router.resolve({ name: 'Subsystem', params: { id: subsystem.subsystem_id } })
  window.open(resolved.href, '_blank')
}

onMounted(() => {
  updateTime()
  timer = setInterval(updateTime, 1000)
  loadStats()
})

onUnmounted(() => {
  clearInterval(timer)
})
</script>

<template>
  <div class="cockpit">
    <!-- 背景层：深青蓝渐变 + 青色高光 + 顶部细网格 + 底部透视地面 -->
    <div class="grid-floor" aria-hidden="true"></div>

    <!-- 顶部：左标识 / 中央主标题（行业指挥中心范式） / 右操作区 -->
    <header class="top-bar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <span class="mark-orbit"></span>
          <svg class="mark-signal" viewBox="0 0 26 40" fill="none">
            <rect x="4" y="3" width="18" height="26" rx="6" fill="rgba(2,26,20,0.55)" stroke="rgba(190,255,220,0.9)" stroke-width="1.6" />
            <circle cx="13" cy="10" r="3.4" fill="#ff5b5b" opacity="0.85" />
            <circle cx="13" cy="16" r="3.4" fill="#ffd24d" opacity="0.85" />
            <circle cx="13" cy="22" r="3.4" fill="#3df58f" />
            <path d="M13 29v9" stroke="rgba(190,255,220,0.8)" stroke-width="2" stroke-linecap="round" />
          </svg>
        </div>
        <div class="brand-text">
          <p class="brand-code">USCP · TERMINAL</p>
          <h2 class="brand-name">信号智能控制</h2>
        </div>
      </div>

      <div class="title-center">
        <span class="title-wing wing-left" aria-hidden="true">
          <i class="wing-line"></i><i class="wing-node"></i><i class="wing-tip"></i>
        </span>
        <div class="title-block">
          <h1>统一信号智能控制平台</h1>
          <p>UNIFIED SIGNAL INTELLIGENT CONTROL PLATFORM</p>
        </div>
        <span class="title-wing wing-right" aria-hidden="true">
          <i class="wing-tip"></i><i class="wing-node"></i><i class="wing-line"></i>
        </span>
      </div>

      <div class="top-actions">
        <div class="pill clock-pill" aria-label="当前系统时间">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
          </svg>
          <span>{{ currentTime }}</span>
        </div>
        <div class="pill user-pill">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
            <circle cx="12" cy="7" r="4" />
          </svg>
          <span>{{ userStore.state.realname }}</span>
          <i class="online-dot"></i>
        </div>
        <button v-if="userStore.state.isSuper" type="button" class="pill action-pill" @click="managePanelVisible = true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" />
            <rect x="3" y="14" width="7" height="7" /><rect x="14" y="14" width="7" height="7" />
          </svg>
          <span>管理子系统</span>
        </button>
        <button type="button" class="pill action-pill exit-pill" @click="handleLogout">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" y1="12" x2="9" y2="12" />
          </svg>
          <span>退出</span>
        </button>
      </div>
    </header>

    <!-- 主体：左数据栏 / 中央可视化舞台 / 右数据栏（三分屏） -->
    <main class="deck">
      <!-- 左栏：运行总览 KPI + 区域概览 -->
      <aside class="rail rail-left" aria-label="运行数据面板">
        <div class="panel">
          <div class="panel-head">
            <span class="head-bar" aria-hidden="true"></span>
            <h2>运行总览</h2>
            <span class="head-tag">OVERVIEW</span>
            <span class="head-line" aria-hidden="true"></span>
          </div>
          <div class="panel-body">
            <div class="stat-grid">
              <div class="stat-card">
                <span class="stat-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="M12 2v20M2 12h20" />
                    <rect x="10.5" y="10.5" width="3" height="3" rx="0.5" />
                    <path d="M9.5 3.5h5M9.5 20.5h5M3.5 9.5v5M20.5 9.5v5" opacity="0.4" />
                  </svg>
                </span>
                <span class="stat-info">
                  <span class="stat-num">{{ stats.intersections ?? '—' }}</span>
                  <span class="stat-label">管控路口</span>
                </span>
              </div>
              <div class="stat-card">
                <span class="stat-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="M12 21s-7-6-7-11a7 7 0 1 1 14 0c0 5-7 11-7 11z" />
                    <circle cx="12" cy="10" r="2.6" />
                  </svg>
                </span>
                <span class="stat-info">
                  <span class="stat-num">{{ stats.areas ?? '—' }}</span>
                  <span class="stat-label">行政区域</span>
                </span>
              </div>
              <div class="stat-card">
                <span class="stat-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <rect x="6" y="4" width="12" height="9" rx="1.5" />
                    <path d="M9 13v7M15 13v7" opacity="0.6" />
                    <circle cx="9.5" cy="8.5" r="1.2" />
                    <circle cx="14.5" cy="8.5" r="1.2" />
                  </svg>
                </span>
                <span class="stat-info">
                  <span class="stat-num">{{ stats.machines ?? '—' }}</span>
                  <span class="stat-label">接入信号机</span>
                </span>
              </div>
              <div class="stat-card">
                <span class="stat-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="M7 3 4 21M17 3l3 18" />
                    <path d="M12 4v16" stroke-dasharray="3 3" opacity="0.55" />
                  </svg>
                </span>
                <span class="stat-info">
                  <span class="stat-num">{{ stats.roads ?? '—' }}</span>
                  <span class="stat-label">管控路段</span>
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="panel panel-grow">
          <div class="panel-head">
            <span class="head-bar" aria-hidden="true"></span>
            <h2>区域概览</h2>
            <span class="head-tag">AREAS</span>
            <span class="head-line" aria-hidden="true"></span>
          </div>
          <div class="panel-body">
            <div v-for="(a, i) in areaRows" :key="`area-${a.area_id ?? i}`" class="area-row">
              <span class="area-idx">{{ String(i + 1).padStart(2, '0') }}</span>
              <span class="area-name">{{ a.area_name }}</span>
              <i class="area-dot" aria-hidden="true"></i>
            </div>
            <p v-if="areaRows.length === 0" class="list-empty">暂无区域数据</p>
          </div>
        </div>
      </aside>

      <!-- 中央：轨道子系统矩阵（地图 + 仪表弧线 + 悬浮子系统入口） -->
      <section class="viz" aria-label="平台可视化总览">
        <div class="stage-caption" aria-hidden="true">
          <span class="caption-dot"></span>
          <span class="caption-text">全域态势 · 子系统矩阵</span>
          <span class="caption-line"></span>
        </div>

        <svg class="stage-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line
            v-for="sys in orbitSubsystems"
            :key="`line-${sys.subsystem_id}`"
            class="connector"
            vector-effect="non-scaling-stroke"
            x1="50"
            y1="52"
            :x2="sys.x"
            :y2="sys.y"
          />
        </svg>

        <p v-if="orbitSubsystems.length === 0" class="empty-hint">暂无可用子系统</p>

        <div class="map-core">
          <div class="map-glow" aria-hidden="true"></div>
          <svg class="gauge gauge-a" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 50 A50 50 0 0 1 100 50" />
          </svg>
          <svg class="gauge gauge-b" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 50 A50 50 0 0 1 100 50" />
          </svg>
          <svg class="gauge gauge-c" viewBox="0 0 100 50" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 50 A50 50 0 0 1 100 50" />
          </svg>
          <div class="map-disc" :style="{ backgroundImage: `url(${cityRoadBg})` }">
            <div class="map-sweep" aria-hidden="true"></div>
            <span
              v-for="label in mapLabels"
              :key="`label-${label.name}`"
              class="map-label"
              :style="{ left: `${label.x}%`, top: `${label.y}%` }"
            >
              <i></i>{{ label.name }}
            </span>
            <div class="map-center" aria-hidden="true"></div>
          </div>
          <div class="map-ring-outer" aria-hidden="true"></div>
          <div class="map-ring-tick" aria-hidden="true"></div>
        </div>

        <!-- 悬浮子系统图标：沿轨道环绕地图 -->
        <div class="node-layer">
          <button
            v-for="(sys, index) in orbitSubsystems"
            :key="sys.subsystem_id"
            type="button"
            class="map-node"
            :style="{ left: `${sys.x}%`, top: `${sys.y}%`, '--accent': sys.accentColor, '--i': index, '--delay': `${index * 0.08 + 0.2}s` }"
            :aria-label="`进入${sys.subsystem_name}`"
            @click="enterSubsystem(sys)"
          >
            <span class="node-aura" aria-hidden="true"></span>
            <span class="float-shadow" aria-hidden="true"></span>
            <span class="floaty">
              <span class="node-hex">
                <span class="hex-side" aria-hidden="true"></span>
                <svg class="hex-face" viewBox="0 0 100 100" aria-hidden="true">
                  <polygon points="50,3 92,26 92,74 50,97 8,74 8,26" />
                  <polygon points="50,13 83,31 83,69 50,87 17,69 17,31" />
                </svg>
                <span class="node-ring" aria-hidden="true"></span>
                <span class="node-icon" aria-hidden="true" v-html="iconSvg(sys.iconType)"></span>
              </span>
              <span class="node-caption">
                <span class="node-name">{{ sys.subsystem_name }}</span>
                <span class="node-desc">{{ sys.description }}</span>
              </span>
            </span>
          </button>
        </div>
      </section>

      <!-- 右栏：子系统接入 + 平台状态 -->
      <aside class="rail rail-right" aria-label="子系统与平台状态面板">
        <div class="panel panel-grow">
          <div class="panel-head">
            <span class="head-bar" aria-hidden="true"></span>
            <h2>子系统接入</h2>
            <span class="head-tag">MODULES</span>
            <span class="head-count">{{ orbitSubsystems.length }}</span>
            <span class="head-line" aria-hidden="true"></span>
          </div>
          <div class="panel-body">
            <button
              v-for="sys in orbitSubsystems"
              :key="`sys-${sys.subsystem_id}`"
              type="button"
              class="sys-row"
              :style="{ '--accent': sys.accentColor }"
              :aria-label="`进入${sys.subsystem_name}`"
              @click="enterSubsystem(sys)"
            >
              <span class="sys-icon" aria-hidden="true" v-html="iconSvg(sys.iconType)"></span>
              <span class="sys-info">
                <span class="sys-name">{{ sys.subsystem_name }}</span>
                <span class="sys-desc">{{ sys.description }}</span>
              </span>
              <span class="sys-state" aria-hidden="true">
                <i class="sys-state-dot"></i>
                <svg class="sys-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M5 12h14M13 6l6 6-6 6" />
                </svg>
              </span>
            </button>
            <p v-if="orbitSubsystems.length === 0" class="list-empty">暂无接入子系统</p>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <span class="head-bar" aria-hidden="true"></span>
            <h2>平台状态</h2>
            <span class="head-tag">STATUS</span>
            <span class="head-line" aria-hidden="true"></span>
          </div>
          <div class="panel-body status-list">
            <div class="status-row">
              <span>运行状态</span>
              <em class="ok"><i class="ok-dot"></i>在线</em>
            </div>
            <div class="status-row">
              <span>当前时间</span>
              <em class="mono">{{ currentTime }}</em>
            </div>
            <div class="status-row">
              <span>业务子系统</span>
              <em>{{ orbitSubsystems.length }}</em>
            </div>
            <div class="status-row">
              <span>授权区域</span>
              <em>{{ userStore.state.areas.length }}</em>
            </div>
            <div class="status-row">
              <span>当前用户</span>
              <em>{{ userStore.state.realname }}</em>
            </div>
            <div class="status-row">
              <span>平台版本</span>
              <em>v1.0</em>
            </div>
          </div>
        </div>
      </aside>
    </main>

    <footer class="bottom-bar">
      <div class="footer-left">
        <span class="footer-indicator"><i class="sys-dot"></i>SYSTEM ONLINE</span>
        <span class="footer-divider"></span>
        <span class="footer-indicator">MODULES {{ orbitSubsystems.length }}</span>
        <span class="footer-divider"></span>
        <span class="footer-indicator">AREAS {{ userStore.state.areas.length }}</span>
      </div>
      <span class="footer-ver">统一信号智能控制平台 v1.0</span>
    </footer>

    <SubsystemManagePanel
      :visible="managePanelVisible"
      @close="managePanelVisible = false"
      @data-changed="refreshSubsystems"
    />
  </div>
</template>

<style scoped>
.cockpit {
  --ink: #e4f4ff;
  --ink-dim: rgba(158, 214, 246, 0.74);
  --ink-faint: rgba(142, 200, 236, 0.52);
  --accent: #56c8ff;
  --line: rgba(96, 216, 255, 0.18);
  --line-strong: rgba(111, 216, 255, 0.42);
  --panel-bg: linear-gradient(175deg, rgba(9, 36, 60, 0.72), rgba(5, 22, 38, 0.78));
  --ok: #3ddc91;

  position: relative;
  width: 100%;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--ink);
  font-family: 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif;
  /* 深青蓝渐变 + 青色高光：顶部一道冷青高光，底部深海沉色 */
  background:
    radial-gradient(1100px 560px at 50% -12%, rgba(64, 196, 255, 0.16), transparent 62%),
    radial-gradient(880px 560px at 50% 110%, rgba(22, 116, 190, 0.16), transparent 64%),
    radial-gradient(560px 380px at 86% 10%, rgba(52, 226, 200, 0.05), transparent 58%),
    linear-gradient(180deg, #041624 0%, #062a3f 44%, #083a55 72%, #04182b 100%);
}
.cockpit::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    linear-gradient(rgba(255, 255, 255, 0.025) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.025) 1px, transparent 1px);
  background-size: 56px 56px;
  mask-image: radial-gradient(ellipse at 50% 26%, rgba(0, 0, 0, 0.55), transparent 78%);
}

/* 底部透视网格地面（低强度） */
.grid-floor {
  position: absolute;
  left: -45%;
  right: -45%;
  bottom: -8%;
  height: 34%;
  pointer-events: none;
  z-index: 0;
  background-image:
    linear-gradient(rgba(86, 214, 255, 0.09) 1px, transparent 1px),
    linear-gradient(90deg, rgba(86, 214, 255, 0.09) 1px, transparent 1px);
  background-size: 48px 48px;
  transform: perspective(700px) rotateX(63deg);
  transform-origin: 50% 0;
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0, 0, 0, 0.85) 36%, transparent 96%);
  mask-image: linear-gradient(to bottom, transparent 0%, rgba(0, 0, 0, 0.85) 36%, transparent 96%);
  opacity: 0.5;
}

/* === 顶部：三段式指挥台头 === */
.top-bar {
  position: relative;
  z-index: 2;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 16px;
  padding: 14px 28px 10px;
  animation: headIn 0.6s ease both;
}
@keyframes headIn {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: none; }
}
.top-bar::after {
  content: '';
  position: absolute;
  left: 24px;
  right: 24px;
  bottom: 0;
  height: 1px;
  background:
    linear-gradient(90deg, rgba(96, 216, 255, 0.28), rgba(96, 216, 255, 0.06) 30%),
    linear-gradient(90deg, rgba(96, 216, 255, 0.06) 70%, rgba(96, 216, 255, 0.28));
  pointer-events: none;
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  justify-self: start;
}
.brand-mark {
  position: relative;
  flex-shrink: 0;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: radial-gradient(circle at 32% 28%, rgba(96, 240, 168, 0.3), rgba(8, 52, 44, 0.85) 62%, rgba(4, 30, 40, 0.96));
  border: 1px solid rgba(82, 232, 160, 0.62);
  box-shadow: 0 4px 14px rgba(2, 14, 26, 0.5);
}
.mark-signal {
  width: 21px;
  height: 32px;
}
.mark-orbit {
  position: absolute;
  inset: -6px;
  border-radius: 50%;
  border: 1px dashed rgba(82, 232, 160, 0.32);
  animation: spin 30s linear infinite;
}
.brand-text { min-width: 0; }
.brand-code {
  margin: 0;
  color: var(--ink-faint);
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 10px;
  letter-spacing: 3px;
  white-space: nowrap;
}
.brand-name {
  margin: 3px 0 0;
  color: #f3fbff;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 3px;
  white-space: nowrap;
}

/* 中央主标题 + 对称羽翼线 */
.title-center {
  display: flex;
  align-items: center;
  gap: 22px;
  justify-self: center;
}
.title-block { text-align: center; }
.title-block h1 {
  margin: 0;
  color: #ffffff;
  font-size: clamp(22px, 2.3vw, 34px);
  font-weight: 700;
  letter-spacing: 6px;
  text-shadow: 0 2px 10px rgba(2, 14, 26, 0.6);
  white-space: nowrap;
}
.title-block p {
  margin: 6px 0 0;
  color: var(--ink-dim);
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: clamp(8.5px, 0.7vw, 10.5px);
  letter-spacing: 4px;
  white-space: nowrap;
}
.title-wing {
  display: flex;
  align-items: center;
  gap: 6px;
  width: clamp(60px, 9vw, 150px);
}
.wing-line {
  flex: 1;
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(111, 216, 255, 0.55));
}
.wing-right .wing-line { background: linear-gradient(90deg, rgba(111, 216, 255, 0.55), transparent); }
.wing-node {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: rgba(111, 216, 255, 0.75);
  flex-shrink: 0;
}
.wing-tip {
  width: 8px;
  height: 8px;
  border-radius: 1px;
  border: 1px solid rgba(111, 216, 255, 0.7);
  transform: rotate(45deg);
  background: rgba(111, 216, 255, 0.14);
  flex-shrink: 0;
}

/* 右上胶囊按钮 */
.top-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-self: end;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 16px;
  border-radius: 4px;
  background: linear-gradient(180deg, rgba(10, 52, 88, 0.82), rgba(6, 30, 54, 0.86));
  border: 1px solid var(--line);
  box-shadow: 0 4px 12px rgba(2, 14, 28, 0.4);
  color: #dff3ff;
  font-family: inherit;
  font-size: 13px;
  letter-spacing: 1px;
  white-space: nowrap;
  transition: border-color 0.25s ease, box-shadow 0.25s ease, background-color 0.25s ease, transform 0.25s ease;
}
.pill svg { width: 15px; height: 15px; color: #8fd9ff; flex-shrink: 0; }
.pill.action-pill { cursor: pointer; }
.pill.action-pill:hover {
  border-color: rgba(96, 216, 255, 0.6);
  background: linear-gradient(180deg, rgba(14, 70, 112, 0.9), rgba(8, 40, 68, 0.92));
  box-shadow: 0 6px 16px rgba(2, 16, 30, 0.5);
  transform: translateY(-1px);
}
.pill.action-pill:focus-visible { outline: 2px solid #b7e7ff; outline-offset: 3px; }
.pill.exit-pill { border-color: rgba(255, 130, 130, 0.32); color: #ffdada; }
.pill.exit-pill svg { color: #ffb0b0; }
.pill.exit-pill:hover {
  border-color: rgba(255, 130, 130, 0.6);
  background: linear-gradient(180deg, rgba(110, 44, 52, 0.85), rgba(66, 22, 30, 0.9));
}
.online-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #3df58f;
  box-shadow: 0 0 6px rgba(61, 245, 143, 0.8);
  animation: blink 2.4s ease-in-out infinite;
}
.clock-pill span {
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 12.5px;
  letter-spacing: 1px;
}
@keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
@keyframes spin { to { transform: rotate(360deg); } }

/* === 主体：三分屏 === */
.deck {
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 296px minmax(0, 1fr) 316px;
  gap: 16px;
  padding: 8px 24px 12px;
}

/* 左右数据栏 */
.rail {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
}
.panel {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-radius: 6px;
  background: var(--panel-bg);
  border: 1px solid var(--line);
  backdrop-filter: blur(8px);
  box-shadow: 0 8px 24px rgba(2, 12, 24, 0.32);
  animation: panelIn 0.6s ease both;
}
.rail-left .panel:nth-child(1) { animation-delay: 0.08s; }
.rail-left .panel:nth-child(2) { animation-delay: 0.16s; }
.rail-right .panel:nth-child(1) { animation-delay: 0.12s; }
.rail-right .panel:nth-child(2) { animation-delay: 0.2s; }
/* 角标：行业大屏签名元素，1px 细线克制呈现 */
.panel::before,
.panel::after {
  content: '';
  position: absolute;
  width: 12px;
  height: 12px;
  pointer-events: none;
  z-index: 1;
  opacity: 0.55;
}
.panel::before {
  top: -1px;
  left: -1px;
  border-top: 1px solid var(--line-strong);
  border-left: 1px solid var(--line-strong);
}
.panel::after {
  bottom: -1px;
  right: -1px;
  border-bottom: 1px solid var(--line-strong);
  border-right: 1px solid var(--line-strong);
}
@keyframes panelIn {
  from { opacity: 0; transform: translateY(16px); }
  to { opacity: 1; transform: none; }
}
.panel-grow { flex: 1; }
.panel-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 14px 10px;
  border-bottom: 1px solid rgba(96, 216, 255, 0.12);
}
.panel-head h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 3px;
  color: #ecf8ff;
  white-space: nowrap;
}
.head-bar {
  width: 3px;
  height: 13px;
  border-radius: 1px;
  background: linear-gradient(180deg, #6fd8ff, #2f9cff);
  flex-shrink: 0;
}
.head-tag {
  color: var(--ink-faint);
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 9px;
  letter-spacing: 2px;
  white-space: nowrap;
}
.head-count {
  min-width: 20px;
  padding: 0 6px;
  border-radius: 2px;
  border: 1px solid rgba(111, 216, 255, 0.35);
  background: rgba(96, 216, 255, 0.08);
  color: #9fe3ff;
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 11px;
  line-height: 16px;
  text-align: center;
}
.head-line {
  flex: 1;
  height: 1px;
  background: linear-gradient(90deg, rgba(111, 216, 255, 0.28), transparent);
}
.panel-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 14px 14px;
  scrollbar-width: thin;
  scrollbar-color: rgba(96, 216, 255, 0.28) transparent;
}
.panel-body::-webkit-scrollbar { width: 4px; }
.panel-body::-webkit-scrollbar-thumb { background: rgba(96, 216, 255, 0.28); border-radius: 2px; }
.list-empty {
  margin: 8px 0;
  color: var(--ink-faint);
  font-size: 12px;
  letter-spacing: 2px;
  text-align: center;
}

/* KPI 指标卡 */
.stat-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.stat-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 10px;
  border-radius: 5px;
  background: linear-gradient(160deg, rgba(12, 48, 80, 0.5), rgba(6, 28, 50, 0.42));
  border: 1px solid rgba(96, 216, 255, 0.14);
  transition: border-color 0.25s ease, background-color 0.25s ease, transform 0.25s ease;
}
.stat-card::after {
  content: '';
  position: absolute;
  left: 0;
  top: 22%;
  bottom: 22%;
  width: 2px;
  border-radius: 1px;
  background: linear-gradient(180deg, rgba(111, 216, 255, 0.55), rgba(111, 216, 255, 0.1));
  opacity: 0.7;
}
.stat-card:hover {
  border-color: rgba(96, 216, 255, 0.4);
  background: linear-gradient(160deg, rgba(16, 62, 100, 0.55), rgba(8, 36, 62, 0.48));
  transform: translateY(-1px);
}
.stat-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  border-radius: 5px;
  color: #6fd8ff;
  background: rgba(96, 216, 255, 0.08);
  border: 1px solid rgba(96, 216, 255, 0.2);
}
.stat-icon svg { width: 18px; height: 18px; }
.stat-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.stat-num {
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 23px;
  font-weight: 700;
  line-height: 1;
  color: #d9f3ff;
}
.stat-label {
  font-size: 11px;
  letter-spacing: 2px;
  color: var(--ink-dim);
  white-space: nowrap;
}

/* 区域概览列表 */
.area-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 4px;
  background: rgba(8, 36, 62, 0.28);
  border: 1px solid rgba(96, 216, 255, 0.08);
  transition: background-color 0.25s ease, border-color 0.25s ease;
}
.area-row + .area-row { margin-top: 8px; }
.area-row:hover {
  background: rgba(14, 56, 92, 0.42);
  border-color: rgba(96, 216, 255, 0.26);
}
.area-idx {
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 13px;
  font-weight: 700;
  color: rgba(111, 216, 255, 0.8);
}
.area-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: #e3f2fc;
  letter-spacing: 1px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.area-dot {
  flex-shrink: 0;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #3df58f;
  box-shadow: 0 0 5px rgba(61, 245, 143, 0.7);
}

/* 子系统接入列表（整行可点击进入） */
.sys-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 9px 10px;
  border-radius: 4px;
  background: rgba(8, 36, 62, 0.28);
  border: 1px solid rgba(96, 216, 255, 0.08);
  color: inherit;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.25s ease, border-color 0.25s ease, transform 0.25s ease;
}
.sys-row + .sys-row { margin-top: 8px; }
.sys-row:hover,
.sys-row:focus-visible {
  background: rgba(14, 56, 92, 0.42);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  transform: translateX(2px);
}
.sys-row:focus-visible { outline: 2px solid #9fe3ff; outline-offset: 2px; }
.sys-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 34px;
  height: 34px;
  border-radius: 5px;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 9%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
}
.sys-icon svg { width: 22px; height: 22px; }
.sys-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.sys-name {
  font-size: 13px;
  font-weight: 600;
  color: #eaf6ff;
  letter-spacing: 1px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sys-desc {
  font-size: 10.5px;
  color: var(--ink-dim);
  letter-spacing: 0.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sys-state {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.sys-state-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 5px color-mix(in srgb, var(--accent) 70%, transparent);
}
.sys-arrow {
  width: 14px;
  height: 14px;
  color: var(--ink-faint);
  transition: color 0.25s ease, transform 0.25s ease;
}
.sys-row:hover .sys-arrow,
.sys-row:focus-visible .sys-arrow {
  color: var(--accent);
  transform: translateX(2px);
}

/* 平台状态 */
.status-list { display: flex; flex-direction: column; gap: 0; }
.status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 2px;
  border-bottom: 1px dashed rgba(96, 216, 255, 0.12);
}
.status-row:last-child { border-bottom: none; }
.status-row span {
  font-size: 12px;
  letter-spacing: 2px;
  color: var(--ink-dim);
  white-space: nowrap;
}
.status-row em {
  font-style: normal;
  font-size: 12.5px;
  color: #eaf6ff;
  letter-spacing: 1px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-row em.mono { font-family: 'Bahnschrift', 'Consolas', monospace; }
.status-row em.ok { display: inline-flex; align-items: center; gap: 6px; color: #7dfcb2; }
.ok-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #3df58f;
  box-shadow: 0 0 6px rgba(61, 245, 143, 0.8);
  animation: blink 2s ease-in-out infinite;
}

/* === 中央可视化舞台 === */
.viz {
  position: relative;
  min-height: 540px;
  overflow: hidden;
  animation: panelIn 0.7s ease both;
  animation-delay: 0.05s;
}
/* 舞台左上角标签：层次指示 */
.stage-caption {
  position: absolute;
  left: 6px;
  top: 8px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 10px;
}
.caption-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #6fd8ff;
  box-shadow: 0 0 6px rgba(111, 216, 255, 0.7);
}
.caption-text {
  font-size: 12px;
  letter-spacing: 4px;
  color: var(--ink-dim);
}
.caption-line {
  width: 120px;
  height: 1px;
  background: linear-gradient(90deg, rgba(111, 216, 255, 0.4), transparent);
}

/* 连接线（地图圆心 → 各悬浮图标） */
.stage-lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 1;
}
.connector {
  stroke: rgba(111, 216, 255, 0.22);
  stroke-width: 1;
  stroke-dasharray: 5 7;
  animation: dashFlow 2.4s linear infinite;
}
@keyframes dashFlow { to { stroke-dashoffset: -12; } }
@keyframes dashFlowA { to { stroke-dashoffset: -11; } }
.empty-hint {
  position: absolute;
  left: 50%;
  top: 46%;
  transform: translate(-50%, -50%);
  margin: 0;
  color: var(--ink-faint);
  font-size: 13px;
  letter-spacing: 3px;
}

/* 三根半圆形仪表线：锚定地图圆心，真圆弧（半径 = 地图半径 + 偏移） */
.gauge {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -100%);
  overflow: visible;
  pointer-events: none;
}
.gauge path {
  fill: none;
  vector-effect: non-scaling-stroke;
}
.gauge-a {
  width: min(calc(29vw + 104px), calc(42vh + 104px), 516px);
  height: min(calc(14.5vw + 52px), calc(21vh + 52px), 258px);
}
.gauge-a path {
  stroke: rgba(111, 216, 255, 0.34);
  stroke-width: 1.2;
  stroke-dasharray: 6 5;
  animation: dashFlowA 4.5s linear infinite;
}
.gauge-b {
  width: min(calc(29vw + 52px), calc(42vh + 52px), 464px);
  height: min(calc(14.5vw + 26px), calc(21vh + 26px), 232px);
}
.gauge-b path {
  stroke: rgba(150, 235, 255, 0.44);
  stroke-width: 1.6;
  stroke-dasharray: 0.5 3.5;
  stroke-linecap: round;
  animation: dashFlow 8s linear infinite;
}
.gauge-c {
  width: min(calc(29vw + 16px), calc(42vh + 16px), 428px);
  height: min(calc(14.5vw + 8px), calc(21vh + 8px), 214px);
}
.gauge-c path { stroke: rgba(111, 216, 255, 0.15); stroke-width: 1; }

.map-core {
  position: absolute;
  left: 50%;
  top: 52%;
  transform: translate(-50%, -50%);
  width: min(29vw, 42vh, 400px);
  aspect-ratio: 1 / 1;
  z-index: 2;
  animation: mapIn 1.1s ease both;
}
@keyframes mapIn {
  from { opacity: 0; transform: translate(-50%, -50%) scale(0.94); }
  to { opacity: 1; transform: translate(-50%, -50%) scale(1); }
}
.map-glow {
  position: absolute;
  inset: -14%;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(72, 200, 255, 0.17), rgba(72, 200, 255, 0.05) 50%, transparent 70%);
  pointer-events: none;
}
.map-disc {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background-color: #062741;
  background-size: cover;
  background-position: center;
  border: 1px solid rgba(96, 216, 255, 0.42);
  box-shadow: 0 0 26px rgba(60, 190, 255, 0.22), inset 0 0 54px rgba(3, 18, 34, 0.55);
  overflow: hidden;
}
.map-sweep {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: conic-gradient(from 0deg, rgba(96, 216, 255, 0.13) 0deg, rgba(96, 216, 255, 0) 90deg, rgba(96, 216, 255, 0) 360deg);
  animation: spin 9s linear infinite;
  pointer-events: none;
}
.map-label {
  position: absolute;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 1px 7px;
  border-radius: 3px;
  background: rgba(4, 24, 44, 0.55);
  font-size: 11px;
  color: #eaf7ff;
  letter-spacing: 1px;
  text-shadow: 0 1px 3px rgba(2, 16, 30, 0.9);
  white-space: nowrap;
  transform: translate(-50%, -50%);
}
.map-label i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #7fe3ff;
  box-shadow: 0 0 5px rgba(127, 227, 255, 0.8);
}
.map-center {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 8px;
  height: 8px;
  margin: -4px 0 0 -4px;
  border-radius: 50%;
  background: #aef0ff;
  box-shadow: 0 0 10px rgba(127, 227, 255, 0.8);
}
.map-center::after {
  content: '';
  position: absolute;
  inset: -6px;
  border-radius: 50%;
  border: 1px solid rgba(127, 227, 255, 0.55);
  animation: centerPulse 2.8s ease-out infinite;
}
@keyframes centerPulse {
  0% { transform: scale(0.4); opacity: 0.9; }
  100% { transform: scale(2.6); opacity: 0; }
}
.map-ring-outer {
  position: absolute;
  inset: -14px;
  border-radius: 50%;
  border: 1px dashed rgba(96, 216, 255, 0.3);
  animation: spin 46s linear infinite;
  pointer-events: none;
}
.map-ring-tick {
  position: absolute;
  inset: -28px;
  border-radius: 50%;
  border: 1px solid rgba(96, 216, 255, 0.13);
  pointer-events: none;
}
.map-ring-tick::before {
  content: '';
  position: absolute;
  inset: -12px;
  border-radius: 50%;
  border: 1px dashed rgba(96, 216, 255, 0.18);
  animation: spin 38s linear infinite reverse;
}

/* === 悬浮子系统图标（沿轨道环绕地图，2~8 个自适应） === */
.node-layer {
  position: absolute;
  inset: 0;
  z-index: 3;
}
.map-node {
  position: absolute;
  translate: -50% -50%;
  display: flex;
  flex-direction: column;
  align-items: center;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  color: inherit;
  font-family: inherit;
  opacity: 0;
  animation: nodeIn 0.7s cubic-bezier(0.2, 0.7, 0.3, 1) both;
  animation-delay: var(--delay);
}
@keyframes nodeIn {
  from { opacity: 0; transform: translateY(26px) scale(0.88); }
  to { opacity: 1; transform: none; }
}
.map-node:focus-visible {
  outline: 2px solid #9fe3ff;
  outline-offset: 6px;
  border-radius: 14px;
}
.node-aura {
  position: absolute;
  top: 6px;
  left: 50%;
  translate: -50% 0;
  width: 128px;
  height: 128px;
  border-radius: 50%;
  background: radial-gradient(circle, color-mix(in srgb, var(--accent) 18%, transparent), transparent 64%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.3s ease;
}
/* 悬浮投影：随浮动反相缩放，强化 3D 悬空感 */
.float-shadow {
  position: absolute;
  top: 44px;
  left: 50%;
  translate: -50% 0;
  width: 92px;
  height: 24px;
  border-radius: 50%;
  background: radial-gradient(ellipse, rgba(2, 12, 24, 0.5), transparent 70%);
  animation: shadowBob 5s ease-in-out infinite;
  animation-delay: calc(var(--i) * -0.65s);
  pointer-events: none;
}
@keyframes shadowBob {
  0%, 100% { transform: scale(1); opacity: 0.5; }
  50% { transform: scale(0.82); opacity: 0.28; }
}
/* 悬浮体：上下浮动 */
.floaty {
  display: flex;
  flex-direction: column;
  align-items: center;
  animation: bob 5s ease-in-out infinite;
  animation-delay: calc(var(--i) * -0.65s);
  will-change: transform;
}
@keyframes bob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-8px); }
}
.map-node:hover .floaty,
.map-node:focus-visible .floaty {
  animation-play-state: paused;
}
.node-hex {
  position: relative;
  width: 76px;
  height: 76px;
  display: grid;
  place-items: center;
  transition: transform 0.35s cubic-bezier(0.2, 0.7, 0.3, 1);
}
.hex-side {
  position: absolute;
  inset: 0;
  clip-path: polygon(50% 3%, 92% 26%, 92% 74%, 50% 97%, 8% 74%, 8% 26%);
  background: linear-gradient(180deg, rgba(9, 44, 76, 0.92), rgba(3, 16, 30, 0.96));
  transform: translateY(9px);
}
.hex-face {
  position: absolute;
  inset: 0;
}
.hex-face polygon:first-child {
  fill: rgba(7, 32, 56, 0.9);
  stroke: var(--accent);
  stroke-width: 1.4;
}
.hex-face polygon:last-child {
  fill: none;
  stroke: rgba(140, 225, 255, 0.18);
  stroke-width: 1;
}
.node-ring {
  position: absolute;
  inset: -9px;
  border-radius: 50%;
  border: 1px dashed rgba(120, 220, 255, 0.24);
  animation: spin 26s linear infinite;
  pointer-events: none;
  transition: border-color 0.3s ease;
}
.node-icon {
  position: relative;
  display: grid;
  place-items: center;
  width: 54px;
  height: 54px;
  border-radius: 50%;
  color: var(--accent);
  background: radial-gradient(circle, color-mix(in srgb, var(--accent) 12%, transparent) 0%, transparent 66%);
}
.node-icon svg {
  width: 44px;
  height: 44px;
  filter: drop-shadow(0 10px 9px rgba(2, 10, 20, 0.55));
  transition: filter 0.3s ease;
}
.map-node:hover .node-hex,
.map-node:focus-visible .node-hex {
  transform: translateY(-8px) scale(1.04);
}
.map-node:hover .node-aura,
.map-node:focus-visible .node-aura {
  opacity: 1;
}
.map-node:hover .node-ring,
.map-node:focus-visible .node-ring {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
}
.map-node:hover .node-icon svg,
.map-node:focus-visible .node-icon svg {
  filter: drop-shadow(0 0 6px color-mix(in srgb, var(--accent) 55%, transparent)) drop-shadow(0 12px 10px rgba(2, 10, 20, 0.55));
}
.map-node:hover .hex-face polygon:first-child,
.map-node:focus-visible .hex-face polygon:first-child {
  stroke-width: 2.2;
}
.node-caption {
  margin-top: 11px;
  text-align: center;
  max-width: 150px;
}
.node-name {
  display: block;
  font-size: 14px;
  font-weight: 600;
  color: #f2faff;
  letter-spacing: 1px;
  line-height: 1.3;
  text-shadow: 0 1px 5px rgba(2, 14, 26, 0.8);
}
.node-desc {
  display: block;
  margin-top: 4px;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--ink-dim);
  max-height: 0;
  opacity: 0;
  overflow: hidden;
  transition: max-height 0.3s ease, opacity 0.3s ease;
}
.map-node:hover .node-desc,
.map-node:focus-visible .node-desc {
  max-height: 32px;
  opacity: 1;
}

/* === 底部状态栏 === */
.bottom-bar {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 42px;
  padding: 6px 26px;
  background: rgba(2, 14, 26, 0.68);
  border-top: 1px solid rgba(96, 216, 255, 0.12);
  backdrop-filter: blur(8px);
  font-family: 'Bahnschrift', 'Consolas', monospace;
  font-size: 11px;
  letter-spacing: 2px;
  color: rgba(160, 215, 245, 0.74);
}
.footer-left {
  display: flex;
  align-items: center;
  gap: 14px;
}
.footer-indicator { display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
.footer-divider { width: 1px; height: 12px; background: rgba(96, 216, 255, 0.22); }
.sys-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #3df58f;
  box-shadow: 0 0 6px rgba(61, 245, 143, 0.8);
  animation: blink 2s ease-in-out infinite;
}
.footer-ver { white-space: nowrap; letter-spacing: 1px; }

/* === 响应式 === */
@media (max-width: 1560px) {
  .deck { grid-template-columns: 276px minmax(0, 1fr) 296px; gap: 14px; padding: 8px 20px 12px; }
  .title-wing { gap: 5px; }
}
@media (max-width: 1320px) {
  .title-wing { display: none; }
}
@media (max-width: 1200px) {
  .cockpit { overflow-x: hidden; overflow-y: auto; }
  .top-bar { grid-template-columns: 1fr auto; }
  .title-center { display: none; }
  .brand-name { font-size: 17px; }
  .deck {
    grid-template-columns: minmax(0, 1fr);
    padding: 6px 16px 12px;
  }
  .viz { min-height: 520px; order: -1; }
  .rail {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 14px;
  }
  .panel { flex: none; }
  .panel .panel-body { max-height: 320px; }
  .rail-left .panel, .rail-right .panel { animation-delay: 0s; }
}
@media (max-width: 960px) {
  .top-bar { padding: 12px 14px 8px; gap: 10px; }
  .brand-mark { width: 40px; height: 40px; }
  .mark-signal { width: 18px; height: 28px; }
  .brand-code { display: none; }
  .top-actions { gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
  .pill { height: 32px; padding: 0 10px; font-size: 12px; }
  .clock-pill { display: none; }
  .viz { min-height: auto; padding: 0 6px 8px; }
  .stage-caption, .stage-lines, .grid-floor, .gauge { display: none; }
  .map-core {
    position: static;
    transform: none;
    width: min(76vw, 340px);
    margin: 4px auto 26px;
    animation: none;
    opacity: 1;
  }
  .node-layer {
    position: static;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 22px 10px;
    padding: 0 4px;
  }
  .map-node {
    position: static;
    translate: none;
    animation: none;
    opacity: 1;
  }
  .floaty { animation: none; }
  .float-shadow { display: none; }
  .node-caption { max-width: none; }
  .node-desc { max-height: 32px; opacity: 1; }
  .rail { grid-template-columns: minmax(0, 1fr); }
  .panel .panel-body { max-height: none; }
  .bottom-bar { flex-wrap: wrap; justify-content: center; padding: 8px 12px; font-size: 10px; row-gap: 4px; }
}
@media (max-width: 520px) {
  .node-hex { width: 62px; height: 62px; }
  .node-icon { width: 44px; height: 44px; }
  .node-icon svg { width: 36px; height: 36px; }
  .node-name { font-size: 12.5px; }
  .node-layer { gap: 16px 6px; }
  .stat-grid { gap: 8px; }
  .stat-num { font-size: 19px; }
  .map-core { width: min(88vw, 300px); }
}

/* 动效弱化 */
@media (prefers-reduced-motion: reduce) {
  .map-sweep,
  .map-ring-outer,
  .map-ring-tick::before,
  .node-ring,
  .mark-orbit,
  .gauge-a path,
  .gauge-b path,
  .connector,
  .map-core,
  .map-node,
  .floaty,
  .float-shadow,
  .map-center::after,
  .online-dot,
  .sys-dot,
  .ok-dot,
  .panel,
  .viz,
  .top-bar {
    animation: none;
  }
  .map-node { opacity: 1; }
  .panel, .viz, .top-bar { opacity: 1; transform: none; }
}
</style>
