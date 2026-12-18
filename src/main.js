import { createApp } from 'vue'
import './style.css'
import App from './App.vue'
import router from './router'
import { useUserStore } from './store/user'
import { getWsCredential } from './store/wsCred'
import { startInterStatusWs } from './utils/interStatus'

/* 刷新恢复会话：已登录且 WS 凭据在（sessionStorage）→ 常驻在线态推送随应用启动 */
if (useUserStore().restoreSession() && getWsCredential()) {
  startInterStatusWs()
}

const app = createApp(App)
app.use(router)
app.mount('#app')
