<script setup>
/* center 连接意外断开（interStatus WS onclose）全局遮罩：锁定页面禁止操作，
 * 动态 5 秒倒计时提示退出系统返回登录界面；倒计时结束后显示「重新登录」按钮，
 * 点击后关闭所有本系统相关前端页面并跳转登录界面（用户名/密码/验证码重登）。
 * 跨窗口协调：经 localStorage 广播重登信号（storage 事件只在其他窗口触发，
 * 与在线态同步同一模式）——各窗口收到信号后：子窗口（驾驶舱 window.open 打开、
 * 存活 opener 存在）自关标签；主窗口（脚本无法关闭）跳登录界面。
 * 手动登出/WS 登录被拒不会触发断连通知（interStatus 仅在非 stopped 状态通知）。 */
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { subscribeConnLost } from '../utils/interStatus'
import { useUserStore } from '../store/user'

const COUNTDOWN_SECONDS = 5
const CLOSE_FALLBACK_MS = 300
const RELOGIN_KEY = 'uscp_relogin_signal'

const router = useRouter()
const userStore = useUserStore()
const visible = ref(false)
const countdown = ref(COUNTDOWN_SECONDS)
const showRelogin = ref(false)
/* 驾驶舱 window.open 打开的子系统子窗口（模板不能直接访问 window 全局） */
const isChildWindow = typeof window !== 'undefined' && !!window.opener
let timer = null
let closeFallback = null
let unsub = null
let relogged = false

function onConnLost() {
  if (visible.value) return /* 只触发一次 */
  visible.value = true
  countdown.value = COUNTDOWN_SECONDS
  timer = setInterval(() => {
    countdown.value -= 1
    if (countdown.value <= 0) {
      clearInterval(timer)
      timer = null
      showRelogin.value = true
    }
  }, 1000)
}

/* 重新登录：broadcast=true 为用户点击按钮的发起窗口（写广播信号），
 * false 为收到其他窗口广播的响应窗口；行为一致——本地清理会话后，
 * 存活主窗口尚在的子窗口自关标签（其余窗口由主窗口承接登录页），
 * 主窗口（或主窗口已关时的发起/响应窗口）跳登录界面。 */
function doRelogin(broadcast) {
  if (relogged) return
  relogged = true
  /* 立即收起遮罩：承接登录页的窗口不能再遮挡用户输入用户名/密码/验证码 */
  visible.value = false
  if (broadcast) {
    try { localStorage.setItem(RELOGIN_KEY, String(Date.now())) } catch { /* 广播失败时其他窗口由用户自行关闭 */ }
  }
  /* center 已断开，登出接口调用无意义，仅本地清理（停 WS、清凭据/会话/在线态） */
  userStore.logout()
  if (isChildWindow && window.opener && !window.opener.closed) {
    window.close()
    closeFallback = setTimeout(() => {
      if (!window.closed) router.push('/login')
    }, CLOSE_FALLBACK_MS)
  } else {
    router.push('/login')
  }
}

function onStorage(e) {
  if (e.key !== RELOGIN_KEY || e.newValue == null) return
  doRelogin(false)
}

onMounted(() => {
  unsub = subscribeConnLost(onConnLost)
  window.addEventListener('storage', onStorage)
})

onBeforeUnmount(() => {
  if (unsub) unsub()
  if (timer) clearInterval(timer)
  if (closeFallback) clearTimeout(closeFallback)
  window.removeEventListener('storage', onStorage)
})
</script>

<template>
  <div v-if="visible" class="conn-lost-mask">
    <div class="conn-lost-box">
      <div class="conn-lost-title">与中心服务连接已断开</div>
      <div v-if="!showRelogin" class="conn-lost-count">{{ countdown }}</div>
      <template v-else>
        <button class="conn-lost-btn" @click="doRelogin(true)">重新登录</button>
        <div class="conn-lost-tip">将关闭所有本系统相关页面，并跳转到登录界面</div>
      </template>
      <div v-if="!showRelogin" class="conn-lost-tip">{{ countdown }} 秒后退出系统，返回登录界面</div>
    </div>
  </div>
</template>

<style scoped>
.conn-lost-mask {
  position: fixed; inset: 0; z-index: 9999;
  display: flex; align-items: center; justify-content: center;
  background: rgba(4, 10, 24, 0.93);
  user-select: none;
}
.conn-lost-box {
  display: flex; flex-direction: column; align-items: center; gap: 18px;
  padding: 46px 70px;
  border: 1px solid rgba(255, 128, 144, 0.35);
  background: rgba(11, 17, 32, 0.85);
  border-radius: 4px;
}
.conn-lost-title {
  font-size: 18px; letter-spacing: 3px;
  color: #ff8090;
}
.conn-lost-count {
  font-size: 64px; font-weight: 700; line-height: 1;
  color: #00f0ff;
  text-shadow: 0 0 24px rgba(0, 240, 255, 0.45);
}
.conn-lost-btn {
  padding: 10px 42px;
  font-size: 15px; letter-spacing: 3px;
  color: #0b1120;
  background: #00c8ff;
  border: none; border-radius: 2px;
  cursor: pointer;
}
.conn-lost-btn:hover { filter: brightness(1.15); }
.conn-lost-tip {
  font-size: 13px; letter-spacing: 1px;
  color: rgba(255, 255, 255, 0.72);
}
</style>
