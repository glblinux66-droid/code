<script setup>
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import cityBackground from '../assets/login-bg.png'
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
    <div class="login-background" :style="{ backgroundImage: `url(${cityBackground})` }" aria-hidden="true">
      <div class="background-grid"></div>
      <div class="background-glow background-glow--one"></div>
      <div class="background-glow background-glow--two"></div>
    </div>

    <header class="topbar">
      <div class="brand-lockup">
        <span class="brand-mark" aria-hidden="true"><span></span><span></span><span></span></span>
        <span class="brand-copy"><strong>云枢</strong><small>YUNSHU · TRAFFIC OS</small></span>
      </div>
      <div class="topbar-center" aria-hidden="true"><span class="topbar-rule"></span><span>统一信控平台</span><span class="topbar-rule topbar-rule--reverse"></span></div>
      <div class="system-status"><span class="status-dot"></span><span>系统运行正常</span><small>ONLINE</small></div>
    </header>

    <main class="login-main">
      <section class="login-card" aria-label="用户登录">
        <div class="card-corner card-corner--tl"></div><div class="card-corner card-corner--br"></div>
        <div class="card-heading"><h2>用户登录</h2></div>

        <form class="auth-form" :aria-busy="loading" @submit.prevent="handleLogin">
          <p v-if="errorMsg" id="login-error" class="auth-error" role="alert"><span class="error-icon">!</span>{{ errorMsg }}</p>

          <label class="field-group">
            <span class="field-label">用户名 <small>USERNAME</small></span>
            <span class="field-control"><span class="field-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="7" r="4" /><path d="M5 21v-2a7 7 0 0 1 14 0v2" /></svg></span><input v-model="username" type="text" placeholder="请输入用户名" autocomplete="username" aria-label="用户名" :aria-describedby="errorMsg ? 'login-error' : undefined" /></span>
          </label>

          <label class="field-group">
            <span class="field-label">登录密码 <small>PASSWORD</small></span>
            <span class="field-control"><span class="field-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg></span><input v-model="password" :type="showPassword ? 'text' : 'password'" placeholder="请输入登录密码" autocomplete="current-password" aria-label="登录密码" :aria-describedby="errorMsg ? 'login-error' : undefined" /><button type="button" class="password-toggle" :aria-label="showPassword ? '隐藏密码' : '显示密码'" :aria-pressed="showPassword" @click="showPassword = !showPassword"><svg v-if="showPassword" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.3A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a17.4 17.4 0 0 1-3 3.8M6.2 6.2C3.4 8.2 2 12 2 12s3.5 7 10 7a10 10 0 0 0 3.1-.5" /></svg><svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" /><circle cx="12" cy="12" r="3" /></svg></button></span>
          </label>

          <div class="field-group captcha-group">
            <label class="field-label" for="login-captcha">验证码 <small>VERIFICATION</small></label>
            <div class="captcha-row"><span class="field-control"><span class="field-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 3l8 3v5c0 5-3.2 8.4-8 10-4.8-1.6-8-5-8-10V6l8-3z" /><path d="M9 12l2 2 4-5" /></svg></span><input id="login-captcha" v-model="captchaCode" type="text" placeholder="输入验证码" maxlength="4" autocomplete="off" spellcheck="false" aria-label="验证码" :aria-describedby="errorMsg ? 'login-error' : undefined" /></span><button type="button" class="captcha-display" :disabled="captchaLoading" title="点击刷新验证码" :aria-label="captchaLoading ? '正在刷新验证码' : '刷新验证码'" @click="fetchCaptcha"><span :class="{ 'captcha-wait': captchaLoading || !captchaText }">{{ captchaLoading ? '····' : captchaText || '----' }}</span><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M16.3 8A6.5 6.5 0 0 0 5 5.2L3.7 7M3.7 7V3.8M3.7 7h3.2M3.7 12a6.5 6.5 0 0 0 11.3 2.8l1.3-1.8m0 0v3.2m0-3.2h-3.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg></button></div>
          </div>

          <button class="submit-btn" type="submit" :disabled="loading"><span>{{ loading ? '正在验证' : '进入控制台' }}</span><svg v-if="!loading" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 10h11m-4-4 4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg><span v-else class="spinner" aria-hidden="true"></span></button>
        </form>
      </section>
    </main>

    <footer class="login-footer"><span>© 2026 云枢城市智能交通平台</span><span class="footer-separator">/</span><span>仅限授权用户访问</span><span class="footer-build">BUILD 2.6.0</span></footer>
  </div>
</template>

<style scoped>
:global(html), :global(body), :global(#app) { min-height: 100%; }
.login-page { --cyan: #63e7eb; --ink: #04131d; position: relative; min-height: 100dvh; overflow: hidden; color: #e9fbff; background: var(--ink); font-family: 'Inter', 'Noto Sans SC', 'Microsoft YaHei', sans-serif; }
.login-background, .login-background::after { position: absolute; inset: 0; }
.login-background { z-index: 0; background-position: center; background-size: cover; filter: saturate(1.08) contrast(1.04); }
.login-background::after { content: ''; background: linear-gradient(90deg, rgba(2,14,23,.92) 0%, rgba(2,17,27,.74) 45%, rgba(1,12,20,.9) 100%), radial-gradient(circle at 48% 50%, rgba(16,196,210,.15), transparent 38%), linear-gradient(180deg, rgba(2,11,19,.44), rgba(1,9,15,.76)); }
.background-grid { position: absolute; inset: 0; z-index: 1; opacity: .24; background-image: linear-gradient(rgba(113,224,230,.18) 1px, transparent 1px), linear-gradient(90deg, rgba(113,224,230,.18) 1px, transparent 1px); background-size: 86px 86px; mask-image: linear-gradient(90deg, #000, transparent 75%); }
.background-glow { position: absolute; z-index: 1; width: 22vw; height: 22vw; border: 1px solid rgba(83,218,226,.16); border-radius: 50%; box-shadow: 0 0 80px rgba(0,199,213,.08), inset 0 0 50px rgba(0,199,213,.08); }.background-glow--one { top: 22%; left: 48%; }.background-glow--two { right: -9vw; bottom: -11vw; width: 34vw; height: 34vw; border-color: rgba(49,159,227,.1); }
.topbar, .login-main, .login-footer { position: relative; z-index: 2; }
.topbar { display: flex; align-items: center; justify-content: space-between; height: 92px; padding: 0 clamp(28px,5vw,78px); border-bottom: 1px solid rgba(110,224,230,.15); background: linear-gradient(180deg, rgba(1,12,20,.48), transparent); }
.brand-lockup { display: flex; align-items: center; gap: 12px; }.brand-mark { display: flex; align-items: end; gap: 3px; width: 34px; height: 34px; padding: 6px; border: 1px solid rgba(144,241,238,.58); border-radius: 9px; background: rgba(69,219,221,.1); box-shadow: 0 0 18px rgba(46,221,220,.18); }.brand-mark span { flex: 1; border-radius: 2px; background: #62e5df; }.brand-mark span:nth-child(1) { height: 40%; }.brand-mark span:nth-child(2) { height: 70%; background: #d2ffff; }.brand-mark span:nth-child(3) { height: 100%; background: #f4c76f; }.brand-copy { display: flex; flex-direction: column; gap: 3px; }.brand-copy strong { color: #e9ffff; font-size: 18px; letter-spacing: .16em; }.brand-copy small { color: rgba(166,225,228,.58); font-size: 8px; letter-spacing: .14em; }
.topbar-center { display: flex; align-items: center; gap: 17px; color: rgba(168,240,241,.63); font-size: 9px; letter-spacing: .3em; }.topbar-rule { width: 72px; height: 1px; background: linear-gradient(90deg, transparent, rgba(92,226,230,.75)); }.topbar-rule--reverse { transform: scaleX(-1); }.system-status { display: flex; align-items: center; gap: 8px; color: #a4e0df; font-size: 11px; }.system-status small { margin-left: 4px; color: rgba(153,218,218,.44); font-size: 8px; letter-spacing: .16em; }.status-dot { width: 6px; height: 6px; border-radius: 50%; background: #73e9a4; box-shadow: 0 0 0 4px rgba(115,233,164,.12), 0 0 11px #73e9a4; }
.login-main { display: grid; grid-template-columns: minmax(360px,1fr) minmax(390px,500px); align-items: center; gap: clamp(70px,12vw,190px); width: min(1280px,calc(100% - 120px)); min-height: calc(100dvh - 152px); margin: 0 auto; padding: 52px 0 60px; }.intro-panel { max-width: 570px; padding-bottom: 18px; }.intro-kicker { display: flex; align-items: center; gap: 10px; margin-bottom: 22px; color: #6de2dc; font-size: 11px; font-weight: 600; letter-spacing: .2em; }.intro-kicker span { width: 7px; height: 7px; border-radius: 50%; background: var(--cyan); box-shadow: 0 0 0 5px rgba(99,231,235,.12), 0 0 13px var(--cyan); }.intro-panel h1 { margin: 0; color: #edfaff; font-size: clamp(45px,5.3vw,78px); font-weight: 500; line-height: 1.14; letter-spacing: .05em; text-shadow: 0 3px 28px rgba(0,0,0,.32); }.intro-panel h1 em { color: var(--cyan); font-style: normal; text-shadow: 0 0 18px rgba(99,231,235,.35); }.intro-description { max-width: 460px; margin-top: 25px; color: rgba(190,226,230,.67); font-size: 14px; line-height: 1.9; letter-spacing: .06em; }.intro-stats { display: flex; gap: 45px; margin-top: 53px; padding-top: 20px; border-top: 1px solid rgba(105,219,225,.22); }.stat-item { display: flex; flex-direction: column; gap: 7px; }.stat-item strong { color: #e5ffff; font-family: 'Bahnschrift','Inter',sans-serif; font-size: 26px; font-weight: 400; letter-spacing: .06em; }.stat-item strong span { color: #55d8d8; font-size: 14px; }.stat-item small { color: rgba(155,207,211,.53); font-size: 10px; letter-spacing: .08em; }.signal-line { display: flex; align-items: center; gap: 6px; margin-top: 29px; }.signal-line span { width: 24px; height: 2px; background: rgba(87,218,224,.26); }.signal-line span:nth-child(1), .signal-line span:nth-child(4) { width: 54px; background: #42dadd; box-shadow: 0 0 9px rgba(66,218,221,.7); }.signal-line span:nth-child(2), .signal-line span:nth-child(5) { background: #3fabb4; }
.login-card { position: relative; width: 100%; padding: 40px 48px 38px; border: 1px solid rgba(86,218,225,.48); background: linear-gradient(145deg, rgba(4,35,47,.9), rgba(2,19,29,.94)); box-shadow: 0 22px 60px rgba(0,0,0,.28), 0 0 28px rgba(0,201,214,.14), inset 0 0 35px rgba(16,171,188,.08); clip-path: polygon(0 20px,20px 0,calc(50% - 35px) 0,calc(50% - 27px) 6px,calc(50% + 27px) 6px,calc(50% + 35px) 0,calc(100% - 20px) 0,100% 20px,100% calc(100% - 20px),calc(100% - 20px) 100%,calc(50% + 35px) 100%,calc(50% + 27px) calc(100% - 6px),calc(50% - 27px) calc(100% - 6px),calc(50% - 35px) 100%,20px 100%,0 calc(100% - 20px)); }.login-card::before { content: ''; position: absolute; inset: 6px; border: 1px solid rgba(57,168,190,.2); pointer-events: none; clip-path: inherit; }.login-card::after { content: ''; position: absolute; top: 0; left: 50%; width: 54px; height: 3px; transform: translateX(-50%); background: #f4c767; box-shadow: 0 0 15px rgba(244,199,103,.72); }.card-corner { position: absolute; width: 18px; height: 18px; border-color: rgba(107,231,234,.86); border-style: solid; }.card-corner--tl { top: 22px; left: 22px; border-width: 1px 0 0 1px; }.card-corner--br { right: 22px; bottom: 22px; border-width: 0 1px 1px 0; }.card-heading { position: relative; z-index: 1; padding-bottom: 23px; border-bottom: 1px solid rgba(81,201,211,.2); text-align: center; }.card-index { margin-bottom: 10px; color: #4edce1; font-size: 9px; letter-spacing: .24em; }.card-index span { color: rgba(155,225,226,.42); }.card-heading h2 { margin: 0; color: #ddfbff; font-size: 27px; font-weight: 600; letter-spacing: .2em; text-shadow: 0 0 13px rgba(99,231,235,.3); }.card-heading p { margin-top: 9px; color: rgba(170,218,222,.58); font-size: 11px; letter-spacing: .1em; }
.auth-form { position: relative; z-index: 1; padding-top: 24px; }.auth-error { display: flex; align-items: center; gap: 8px; margin: -8px 0 17px; padding: 9px 11px; border: 1px solid rgba(255,120,107,.43); color: #ffc1b6; background: rgba(88,25,31,.52); font-size: 11px; line-height: 1.45; }.error-icon { display: grid; width: 16px; height: 16px; flex: 0 0 16px; border: 1px solid currentColor; border-radius: 50%; place-items: center; font-size: 10px; font-weight: 700; }.field-group { display: block; margin: 0 0 18px; }.field-label { display: flex; align-items: baseline; gap: 8px; margin: 0 0 8px 2px; color: #98d4d9; font-size: 11px; letter-spacing: .08em; }.field-label small { color: rgba(124,193,198,.43); font-size: 8px; letter-spacing: .14em; }.field-control { display: flex; align-items: center; height: 49px; border: 1px solid rgba(48,170,189,.42); border-radius: 4px; background: rgba(0,25,37,.7); box-shadow: inset 0 0 15px rgba(0,139,169,.08); transition: border-color .2s,box-shadow .2s,background .2s; }.field-control:hover { border-color: rgba(91,222,227,.72); }.field-control:focus-within { border-color: #45dfe5; background: rgba(0,39,52,.82); box-shadow: 0 0 0 2px rgba(69,223,229,.08),0 0 15px rgba(0,207,225,.14),inset 0 0 15px rgba(0,139,169,.12); }.field-icon { display: flex; flex: 0 0 auto; margin: 0 12px 0 15px; color: #38c9d5; }.field-icon svg { width: 18px; height: 18px; }.field-control input { width: 100%; height: 100%; min-width: 0; padding: 0; border: 0; outline: none; color: #e1fdff; background: transparent; font: inherit; font-size: 13px; letter-spacing: .04em; caret-color: #73edf0; }.field-control input::placeholder { color: rgba(111,195,202,.57); }.password-toggle { display: grid; width: 44px; height: 100%; flex: 0 0 auto; padding: 0; border: 0; color: #42c7d2; background: transparent; cursor: pointer; place-items: center; }.password-toggle:hover { color: #b4ffff; }.password-toggle svg { width: 18px; height: 18px; }
.captcha-group { margin-bottom: 21px; }.captcha-row { display: grid; grid-template-columns: minmax(0,1fr) 123px; gap: 10px; }.captcha-display { display: flex; align-items: center; justify-content: center; gap: 8px; height: 49px; padding: 0 8px; border: 1px solid rgba(48,170,189,.42); border-radius: 4px; color: #6eeef0; background: rgba(0,30,42,.8); font-family: 'Bahnschrift','Consolas',monospace; font-size: 21px; letter-spacing: 4px; cursor: pointer; }.captcha-display svg { width: 16px; height: 16px; flex: 0 0 auto; color: #32beca; }.captcha-display:hover:not(:disabled),.captcha-display:focus-visible { border-color: #45dfe5; box-shadow: 0 0 13px rgba(0,207,225,.13); }.captcha-display:disabled { cursor: wait; }.captcha-wait { color: #4c8991; }
.submit-btn { display: flex; align-items: center; justify-content: center; gap: 12px; width: 100%; height: 50px; margin-top: 3px; border: 1px solid #27d2dc; border-radius: 4px; color: #d9ffff; background: linear-gradient(180deg,rgba(0,165,183,.75),rgba(0,75,101,.92)); box-shadow: 0 0 18px rgba(0,207,225,.2),inset 0 0 13px rgba(113,240,244,.18); font: inherit; font-size: 13px; font-weight: 600; letter-spacing: .22em; cursor: pointer; transition: transform .2s,box-shadow .2s,background .2s; }.submit-btn:hover:not(:disabled) { transform: translateY(-1px); background: linear-gradient(180deg,rgba(0,192,205,.88),rgba(0,99,123,.96)); box-shadow: 0 0 25px rgba(0,218,232,.4),inset 0 0 16px rgba(113,240,244,.25); }.submit-btn:disabled { cursor: wait; opacity: .76; }.submit-btn svg { width: 18px; height: 18px; }.spinner { width: 14px; height: 14px; border: 2px solid rgba(227,255,255,.28); border-top-color: #e8ffff; border-radius: 50%; animation: spin .8s linear infinite; }.secure-note { display: flex; align-items: center; justify-content: center; gap: 7px; margin: 18px 0 0; color: rgba(122,191,198,.55); font-size: 10px; letter-spacing: .04em; }.secure-note svg { width: 15px; height: 15px; color: #32bdc8; }
@keyframes spin { to { transform: rotate(360deg); } }
.login-footer { display: flex; align-items: center; justify-content: center; gap: 9px; min-height: 60px; color: rgba(127,187,193,.47); font-size: 9px; letter-spacing: .1em; }.footer-separator { color: rgba(87,211,215,.5); }.footer-build { margin-left: 18px; color: rgba(113,217,217,.32); font-family: monospace; font-size: 8px; letter-spacing: .12em; }
@media (max-width: 1000px) { .login-main { gap: 45px; width: min(900px,calc(100% - 72px)); }.intro-panel h1 { font-size: clamp(40px,5vw,62px); }.intro-stats { gap: 25px; }.login-card { padding-right: 34px; padding-left: 34px; } }
@media (max-width: 760px) { .login-page { overflow: auto; }.topbar { height: 74px; padding: 0 22px; }.topbar-center { display: none; }.system-status { font-size: 0; }.system-status small { display: none; }.system-status .status-dot { width: 7px; height: 7px; }.login-main { display: block; width: min(calc(100% - 32px),500px); min-height: auto; padding: 48px 0 28px; }.intro-panel { padding: 0 10px; }.intro-kicker { margin-bottom: 17px; font-size: 9px; }.intro-panel h1 { font-size: clamp(37px,11vw,54px); }.intro-description { margin-top: 18px; font-size: 12px; line-height: 1.8; }.intro-stats { gap: 20px; margin-top: 28px; padding-top: 15px; }.stat-item strong { font-size: 20px; }.stat-item small { font-size: 8px; }.signal-line { margin-top: 20px; }.signal-line span { width: 17px; }.signal-line span:nth-child(1),.signal-line span:nth-child(4) { width: 37px; }.login-card { margin-top: 36px; padding: 31px 25px 29px; }.card-heading h2 { font-size: 23px; }.login-footer { flex-wrap: wrap; min-height: 54px; padding: 0 20px 18px; font-size: 8px; }.footer-build { width: 100%; margin: 0; text-align: center; } }
@media (max-width: 380px) { .brand-copy small { display: none; }.login-main { width: min(calc(100% - 24px),500px); padding-top: 34px; }.intro-panel h1 { font-size: 35px; }.login-card { padding-right: 19px; padding-left: 19px; }.captcha-row { grid-template-columns: minmax(0,1fr) 105px; }.captcha-display { font-size: 18px; letter-spacing: 2px; } }
@media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 1.6s; }.field-control,.submit-btn { transition: none; } }

/* Minimal, high-impact command-center login inspired by the supplied reference. */
.login-page { min-height: 100dvh; height: 100dvh; overflow: hidden; background: #03131c; }
.login-background { background-position: center 58%; }
.login-background::after { background: linear-gradient(180deg, rgba(2,13,19,.79), rgba(2,18,27,.79) 50%, rgba(1,10,17,.9)), radial-gradient(ellipse at 50% 52%, rgba(0,190,218,.17), transparent 53%); }
.background-grid, .background-glow { display: none; }
.topbar { position: absolute; top: 0; left: 0; width: 100%; height: 120px; justify-content: center; padding: 0; border: 0; background: transparent; }
.brand-lockup, .system-status { display: none; }
.topbar-center { gap: 22px; color: #d8fbff; font-size: clamp(20px, 2vw, 30px); font-weight: 800; letter-spacing: .3em; text-shadow: 0 0 9px rgba(171,250,255,.95), 0 0 28px rgba(0,209,240,.72); }
.topbar-rule { width: clamp(40px, 9vw, 130px); background: linear-gradient(90deg, transparent, #21c9e5); box-shadow: 0 0 9px rgba(0,209,240,.65); }
.login-main { display: flex; align-items: center; justify-content: center; width: 100%; min-height: 100dvh; margin: 0; padding: 120px 24px 72px; }
.login-card { width: min(100%, 550px); padding: 37px 58px 40px; border: 1px solid rgba(18,202,239,.78); background: linear-gradient(145deg, rgba(2,31,43,.88), rgba(2,18,29,.92)); box-shadow: 0 0 0 1px rgba(0,94,127,.38), 0 0 24px rgba(0,192,232,.26), inset 0 0 34px rgba(0,166,211,.1); clip-path: polygon(0 16px, 16px 0, 21% 0, 24% 10px, 76% 10px, 79% 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 79% 100%, 76% calc(100% - 10px), 24% calc(100% - 10px), 21% 100%, 16px 100%, 0 calc(100% - 16px)); }
.login-card::before { inset: 7px; border-color: rgba(25,161,194,.3); }
.login-card::after { width: 42px; background: #ffc928; box-shadow: 0 0 12px rgba(255,201,40,.8); }
.card-corner { width: 13px; height: 13px; border-color: #19d8f5; }
.card-corner--tl { top: 18px; left: 18px; }.card-corner--br { right: 18px; bottom: 18px; }
.card-heading { padding: 0 0 21px; border-bottom-color: rgba(25,183,213,.2); }
.card-heading h2 { color: #d8faff; font-size: 22px; letter-spacing: .3em; text-shadow: 0 0 13px rgba(66,223,255,.7); }
.auth-form { padding-top: 25px; }
.field-group { margin-bottom: 17px; }
.field-label { display: none; }
.field-control { height: 48px; border-color: rgba(16,164,199,.46); border-radius: 4px; background: rgba(0,25,37,.66); }
.field-icon { margin-left: 14px; color: #25bdd5; }
.field-control input { font-size: 14px; }
.field-control input::placeholder { color: #50bed0; }
.captcha-group { margin-bottom: 21px; }
.captcha-row { grid-template-columns: minmax(0,1fr) 126px; }
.captcha-display { height: 48px; border-color: rgba(16,164,199,.46); border-radius: 4px; background: rgba(0,25,37,.7); }
.submit-btn { width: min(100%, 205px); height: 46px; margin: 27px auto 0; border-radius: 5px; font-size: 14px; letter-spacing: .24em; }
.login-footer { position: absolute; right: 0; bottom: 14px; left: 0; min-height: 0; color: rgba(126,200,210,.42); font-size: 9px; }
.footer-build { display: none; }
@media (max-width: 760px) {
  .topbar { height: 94px; }
  .topbar-center { font-size: clamp(18px, 5vw, 24px); letter-spacing: .2em; }
  .topbar-rule { width: 26px; }
  .login-page { overflow: auto; }
  .login-main { min-height: 100dvh; padding: 110px 18px 64px; }
  .login-card { width: min(100%, 470px); padding: 31px 28px 34px; }
  .card-heading h2 { font-size: 20px; }
  .login-footer { bottom: 12px; }
}
@media (max-width: 380px) {
  .login-card { padding-right: 20px; padding-left: 20px; }
  .captcha-row { grid-template-columns: minmax(0,1fr) 104px; }
}
</style>
