import { createRouter, createWebHistory } from 'vue-router'
import { useUserStore } from '../store/user'

const routes = [
  {
    path: '/',
    redirect: '/login',
  },
  {
    path: '/login',
    name: 'Login',
    component: () => import('../views/Login.vue'),
  },
  {
    path: '/cockpit',
    name: 'Cockpit',
    component: () => import('../views/Cockpit.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/subsystem/:id',
    name: 'Subsystem',
    component: () => import('../views/SubsystemPage.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/signal-control/:id',
    name: 'SignalControl',
    component: () => import('../views/SignalControlPage.vue'),
    meta: { requiresAuth: true },
  },
  {
    /* 路口渠化图子窗口（window.open 弹出，任何子系统可调用） */
    path: '/intersection-panel',
    name: 'IntersectionPanel',
    component: () => import('../views/IntersectionChildView.vue'),
  },
  {
    /* 方案配置子窗口（window.open 弹出，任何子系统可调用） */
    path: '/plan-config',
    name: 'PlanConfig',
    component: () => import('../views/PlanConfigChildView.vue'),
  },
]

const router = createRouter({
  history: createWebHistory(),
  routes,
})

router.beforeEach((to, from, next) => {
  if (to.meta.requiresAuth) {
    const userStore = useUserStore()
    if (!userStore.isLoggedIn) {
      userStore.restoreSession()
    }
    if (!userStore.isLoggedIn) {
      next('/login')
      return
    }
    if ((to.name === 'Subsystem' || to.name === 'SignalControl') && !userStore.hasSubsystem(to.params.id)) {
      next('/cockpit')
      return
    }
  }
  next()
})

export default router
