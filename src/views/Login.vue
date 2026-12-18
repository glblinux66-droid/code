<script setup>
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import loginMotion from '../assets/yunshu-login-motion.webm'
import loginFirstFrame from '../assets/yunshu-login-first-frame.png'
import { getCaptcha, login as loginApi, loadUserPermissions } from '../utils/request'
import { readSavedStyleContent } from '../utils/mapStyles'
import { useUserStore } from '../store/user'
import { saveWsCredential } from '../store/wsCred'
import { startInterStatusWs, resetOnlineStore } from '../utils/interStatus'

const router = useRouter()
const userStore = useUserStore()

const username = ref('')
const password = ref('')
const showPassword = ref(false)
const captchaCode = ref('')
const captchaText = ref('')
const captchaExpire = ref(0)
const loading = ref(false)
const captchaLoading = ref(false)
const errorMsg = ref('')
const videoReady = ref(false)
const videoFailed = ref(false)

async function fetchCaptcha() {
  captchaLoading.value = true
  captchaText.value = ''
  captchaCode.value = ''
  try {
    const data = await getCaptcha()
    captchaText.value = data.captcha
    captchaExpire.value = data.expire
  } catch (err) {
    console.error('获取验证码失败:', err)
    const reason = err?.message ? `（${err.message}）` : ''
    errorMsg.value = `验证码获取失败${reason}，请确认服务端可访问后重试`
  } finally {
    captchaLoading.value = false
  }
}

async function handleLogin() {
  errorMsg.value = ''
  if (!username.value.trim()) {
    errorMsg.value = '请输入用户名'
    return
  }
  if (!password.value) {
    errorMsg.value = '请输入登录密码'
    return
  }
  if (!captchaCode.value.trim()) {
    errorMsg.value = '请输入验证码'
    return
  }

  loading.value = true
  try {
    const loginResult = await loginApi({
      username: username.value.trim(),
      password: password.value,
      captcha: captchaCode.value.trim(),
    })

    const permissions = await loadUserPermissions(username.value.trim())
    userStore.setLoginInfo({
      username: permissions.user.username,
      realname: permissions.user.realname,
      userId: permissions.user.user_id,
    })
    userStore.setRoleIds(permissions.roleIds)
    userStore.setIsSuper(permissions.isSuper)
    userStore.setToken(loginResult.token)
    userStore.setSubsystems(permissions.subsystems)
    userStore.setAreas(permissions.areas)
    userStore.setMenus(permissions.menus)

    try {
      const savedStyle = await readSavedStyleContent()
      userStore.setMapStyle(savedStyle)
    } catch {}

    saveWsCredential(username.value.trim(), password.value)
    resetOnlineStore()
    startInterStatusWs()
    router.push('/cockpit')
  } catch (err) {
    console.error('登录失败:', err)
    errorMsg.value = err?.message || '登录失败，请检查网络连接'
    fetchCaptcha()
  } finally {
    loading.value = false
  }
}

onMounted(fetchCaptcha)
</script>

<template>
  <div class="login-page">
    <!-- 左侧动效区：v4 运动岛视频，右缘渐隐融入深色底； Reduced-motion / 加载失败时回退首帧静图 -->
    <div class="login-media" :class="{ 'video-failed': videoFailed }" aria-hidden="true">
      <video
        :class="{ 'is-ready': videoReady }"
        class="media-video"
        :src="loginMotion"
        autoplay
        muted
        loop
        playsinline
        preload="auto"
        @canplay="videoReady = true"
        @error="videoFailed = true"
      ></video>
      <img class="media-fallback" :src="loginFirstFrame" alt="" />
    </div>

    <main class="login-main">
      <section class="login-card" aria-label="用户登录">
        <header class="card-heading">
          <h1>云枢统一信号智能平台</h1>
          <span class="heading-rule" aria-hidden="true"></span>
          <p>YUNSHU UNIFIED SIGNAL INTELLIGENT PLATFORM</p>
        </header>

        <form class="auth-form" :aria-busy="loading" @submit.prevent="handleLogin">
          <p v-if="errorMsg" id="login-error" class="auth-error" role="alert"><span class="error-icon">!</span>{{ errorMsg }}</p>

          <label class="field-row">
            <span class="field-name">用户名</span>
            <span class="field-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="7" r="4" /><path d="M5 21v-2a7 7 0 0 1 14 0v2" /></svg></span>
            <input v-model="username" type="text" placeholder="请输入用户名" autocomplete="username" aria-label="用户名" :aria-describedby="errorMsg ? 'login-error' : undefined" />
          </label>

          <label class="field-row">
            <span class="field-name">密码</span>
            <span class="field-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg></span>
            <input v-model="password" :type="showPassword ? 'text' : 'password'" placeholder="请输入登录密码" autocomplete="current-password" aria-label="登录密码" :aria-describedby="errorMsg ? 'login-error' : undefined" />
            <button type="button" class="password-toggle" :aria-label="showPassword ? '隐藏密码' : '显示密码'" :aria-pressed="showPassword" @click="showPassword = !showPassword"><svg v-if="showPassword" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.3A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a17.4 17.4 0 0 1-3 3.8M6.2 6.2C3.4 8.2 2 12 2 12s3.5 7 10 7a10 10 0 0 0 3.1-.5" /></svg><svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" /><circle cx="12" cy="12" r="3" /></svg></button>
          </label>

          <div class="field-row captcha-row">
            <span class="field-name">验证码</span>
            <span class="field-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 3l8 3v5c0 5-3.2 8.4-8 10-4.8-1.6-8-5-8-10V6l8-3z" /><path d="M9 12l2 2 4-5" /></svg></span>
            <input id="login-captcha" v-model="captchaCode" type="text" placeholder="输入验证码" maxlength="4" autocomplete="off" spellcheck="false" aria-label="验证码" :aria-describedby="errorMsg ? 'login-error' : undefined" />
            <button type="button" class="captcha-display" :disabled="captchaLoading" title="点击刷新验证码" :aria-label="captchaLoading ? '正在刷新验证码' : '刷新验证码'" @click="fetchCaptcha"><span :class="{ 'captcha-wait': captchaLoading || !captchaText }">{{ captchaLoading ? '····' : captchaText || '----' }}</span><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M16.3 8A6.5 6.5 0 0 0 5 5.2L3.7 7M3.7 7V3.8M3.7 7h3.2M3.7 12a6.5 6.5 0 0 0 11.3 2.8l1.3-1.8m0 0v3.2m0-3.2h-3.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
          </div>

          <button class="submit-btn" type="submit" :disabled="loading"><span>{{ loading ? '正在验证' : '登录' }}</span><span v-if="loading" class="spinner" aria-hidden="true"></span></button>
        </form>
      </section>
    </main>

    <footer class="login-footer"><span>© 2026 云枢城市智能交通平台</span><span class="footer-separator">/</span><span>仅限授权用户访问</span></footer>
  </div>
</template>

<style scoped>
:global(html), :global(body), :global(#app) { min-height: 100%; }
.login-page { position: relative; min-height: 100dvh; overflow: hidden; color: #e8eef5; background: radial-gradient(1100px 760px at 66% 44%, rgba(22, 44, 78, .38), transparent 62%), #04070d; font-family: 'Inter', 'Noto Sans SC', 'Microsoft YaHei', sans-serif; }
.login-page, .login-page * { box-sizing: border-box; }

/* 左侧动效区：裁取视频左半（运动岛），右缘渐隐；宽度上限保证任何比例下都不露出视频内右侧卡片 */
.login-media { position: absolute; top: 0; bottom: 0; left: 0; width: min(58vw, 92dvh); overflow: hidden; mask-image: linear-gradient(90deg, #000 70%, transparent 98%); -webkit-mask-image: linear-gradient(90deg, #000 70%, transparent 98%); }
.media-video, .media-fallback { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 0% 50%; }
.media-video { opacity: 0; transition: opacity .9s ease; }
.media-video.is-ready { opacity: 1; }
.media-fallback { display: none; }
.login-media.video-failed .media-video { display: none; }
.login-media.video-failed .media-fallback { display: block; }
@media (prefers-reduced-motion: reduce) { .media-video { display: none; } .media-fallback { display: block; } }

.login-main { position: relative; z-index: 2; display: flex; align-items: center; justify-content: flex-end; min-height: 100dvh; padding: 40px clamp(28px, 6vw, 110px) 56px 40px; }
.login-card { width: min(520px, 100%); padding: 48px 44px 42px; border: 1px solid rgba(150, 180, 215, .14); border-radius: 22px; background: linear-gradient(165deg, rgba(18, 26, 38, .78), rgba(7, 11, 17, .88)); backdrop-filter: blur(22px); -webkit-backdrop-filter: blur(22px); box-shadow: 0 30px 80px rgba(0, 0, 0, .55), 0 0 44px rgba(30, 80, 160, .14), inset 0 1px 0 rgba(255, 255, 255, .06); }

.card-heading { text-align: center; }
.card-heading h1 { margin: 0; color: #f4f8fc; font-size: 27px; font-weight: 700; letter-spacing: .14em; text-shadow: 0 0 26px rgba(80, 140, 255, .28); }
.heading-rule { display: block; width: 64px; height: 2px; margin: 15px auto 11px; background: linear-gradient(90deg, transparent, #f4c767, transparent); box-shadow: 0 0 10px rgba(244, 199, 103, .55); }
.card-heading p { margin: 0; color: rgba(160, 180, 200, .45); font-size: 9px; letter-spacing: .3em; }

.auth-form { padding-top: 30px; }
.auth-error { display: flex; align-items: center; gap: 8px; margin: -10px 0 16px; padding: 9px 12px; border: 1px solid rgba(255, 120, 107, .43); border-radius: 8px; color: #ffc1b6; background: rgba(88, 25, 31, .52); font-size: 12px; line-height: 1.5; }
.error-icon { display: grid; width: 16px; height: 16px; flex: 0 0 16px; border: 1px solid currentColor; border-radius: 50%; place-items: center; font-size: 10px; font-weight: 700; }

.field-row { display: flex; align-items: center; gap: 10px; height: 58px; margin-bottom: 16px; padding: 0 16px; border: 1px solid rgba(255, 255, 255, .08); border-radius: 10px; background: rgba(255, 255, 255, .035); transition: border-color .2s, box-shadow .2s, background .2s; }
.field-row:hover { border-color: rgba(255, 255, 255, .16); }
.field-row:focus-within { border-color: rgba(80, 150, 255, .55); background: rgba(59, 130, 246, .06); box-shadow: 0 0 0 3px rgba(59, 130, 246, .12); }
.field-name { flex: 0 0 auto; color: #dfe6ee; font-size: 14px; letter-spacing: .1em; }
.field-icon { display: flex; flex: 0 0 auto; color: #8fa3b8; }
.field-icon svg { width: 18px; height: 18px; }
.field-row input { flex: 1; min-width: 0; height: 100%; border: 0; outline: none; color: #eaf2f8; background: transparent; font: inherit; font-size: 14px; letter-spacing: .04em; caret-color: #7db4ff; }
.field-row input::placeholder { color: rgba(150, 170, 190, .4); }
.password-toggle { display: grid; width: 34px; height: 34px; flex: 0 0 auto; padding: 0; border: 0; border-radius: 8px; color: #8fa3b8; background: transparent; cursor: pointer; place-items: center; }
.password-toggle:hover { color: #dfe6ee; }
.password-toggle svg { width: 18px; height: 18px; }

.captcha-display { display: flex; align-items: center; gap: 7px; height: 38px; padding: 0 11px; flex: 0 0 auto; border: 1px solid rgba(255, 255, 255, .1); border-radius: 8px; color: #9ecbff; background: rgba(59, 130, 246, .12); font-family: 'Consolas', monospace; font-size: 18px; letter-spacing: 3px; cursor: pointer; transition: border-color .2s, box-shadow .2s; }
.captcha-display svg { width: 15px; height: 15px; flex: 0 0 auto; color: #6ea8e8; }
.captcha-display:hover:not(:disabled), .captcha-display:focus-visible { border-color: rgba(120, 170, 255, .5); box-shadow: 0 0 12px rgba(59, 130, 246, .2); }
.captcha-display:disabled { cursor: wait; }
.captcha-wait { color: #5b7086; }

.submit-btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; height: 52px; margin-top: 28px; border: 0; border-radius: 10px; color: #fff; background: linear-gradient(90deg, #1668e3, #2f8bff 60%, #4ea1ff); box-shadow: 0 0 26px rgba(47, 139, 255, .5), 0 10px 26px rgba(0, 0, 0, .4); font: inherit; font-size: 16px; font-weight: 600; letter-spacing: .3em; text-indent: .3em; cursor: pointer; transition: transform .2s, box-shadow .2s, filter .2s; }
.submit-btn:hover:not(:disabled) { transform: translateY(-1px); filter: brightness(1.08); box-shadow: 0 0 34px rgba(47, 139, 255, .62), 0 12px 28px rgba(0, 0, 0, .42); }
.submit-btn:disabled { cursor: wait; opacity: .75; }
.spinner { width: 14px; height: 14px; border: 2px solid rgba(255, 255, 255, .3); border-top-color: #fff; border-radius: 50%; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.login-footer { position: absolute; right: 0; bottom: 12px; left: 0; z-index: 2; display: flex; align-items: center; justify-content: center; gap: 9px; color: rgba(150, 170, 190, .35); font-size: 10px; letter-spacing: .12em; }
.footer-separator { color: rgba(120, 150, 180, .4); }

@media (max-width: 900px) {
  .login-page { overflow: auto; }
  /* 带高须 >= ~48dvh：cover 裁取窗口才会窄于视频宽度 54%，不露出视频内烧录的卡片 */
  .login-media { width: 100%; height: 52dvh; bottom: auto; mask-image: linear-gradient(180deg, #000 68%, transparent 99%); -webkit-mask-image: linear-gradient(180deg, #000 68%, transparent 99%); }
  .login-main { justify-content: center; min-height: 100dvh; padding: calc(52dvh - 44px) 20px 64px; }
  .login-card { padding: 36px 28px 32px; }
  .card-heading h1 { font-size: 22px; }
}
@media (max-width: 420px) {
  .login-card { padding: 30px 20px 28px; }
  .card-heading h1 { font-size: 19px; letter-spacing: .1em; }
  .field-row { padding: 0 12px; }
  .captcha-display { padding: 0 8px; font-size: 16px; letter-spacing: 2px; }
}
@media (prefers-reduced-motion: reduce) {
  .media-video, .field-row, .submit-btn, .captcha-display { transition: none; }
  .spinner { animation-duration: 1.6s; }
}
</style>
