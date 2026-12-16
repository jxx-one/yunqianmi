import { createRouter, createWebHistory } from 'vue-router'
import { ensureSession } from '../composables/useAuth.js'

const routes = [
  {
    path: '/login',
    name: 'login',
    component: () => import('../views/LoginView.vue'),
    meta: { public: true, title: '登录' },
  },
  {
    path: '/',
    component: () => import('../layouts/AppShell.vue'),
    meta: { requiresAuth: true },
    children: [
      { path: '', redirect: { name: 'overview' } },
      {
        path: 'overview',
        name: 'overview',
        component: () => import('../views/OverviewView.vue'),
        meta: { title: '总览' },
      },
      {
        path: 'bookmarks',
        name: 'bookmarks',
        component: () => import('../views/BookmarksView.vue'),
        meta: { title: '书签管理' },
      },
      {
        path: 'passwords',
        name: 'passwords',
        component: () => import('../views/PasswordsView.vue'),
        meta: { title: '密码管理' },
      },
      {
        path: 'totp',
        name: 'totp',
        component: () => import('../views/TotpView.vue'),
        meta: { title: '2FA 管理' },
      },
      {
        path: 'clients',
        name: 'clients',
        component: () => import('../views/ClientsView.vue'),
        meta: { title: '客户端管理' },
      },
      {
        path: 'settings',
        name: 'settings',
        component: () => import('../views/SettingsView.vue'),
        meta: { title: '系统设置' },
      },
    ],
  },
  { path: '/:pathMatch(.*)*', redirect: { name: 'overview' } },
]

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
})

function loginTarget(fullPath) {
  const redirect =
    fullPath &&
    fullPath.startsWith('/') &&
    !fullPath.startsWith('//') &&
    fullPath !== '/overview'
      ? fullPath
      : undefined
  return redirect ? { name: 'login', query: { redirect } } : { name: 'login' }
}

router.beforeEach(async (to) => {
  if (to.meta.public) {
    if (to.name === 'login') {
      try {
        if (await ensureSession()) return { name: 'overview' }
      } catch {
        // 会话探测失败时仍可展示登录页
      }
    }
    return true
  }

  try {
    if (!(await ensureSession())) return loginTarget(to.fullPath)
  } catch {
    return loginTarget(to.fullPath)
  }
  return true
})

router.afterEach((to) => {
  document.title = to.meta.title
    ? `${to.meta.title} · 云签密`
    : '云签密 · 控制台'
})

export default router
