<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  ArrowDown,
  Close,
  Collection,
  Connection,
  DataBoard,
  Expand,
  Fold,
  Key,
  Refresh,
  Setting,
  SwitchButton,
  Timer,
} from '@element-plus/icons-vue'
import BrandMark from '../components/BrandMark.vue'
import ThemeToggle from '../components/ThemeToggle.vue'
import { useAuth } from '../composables/useAuth.js'

const route = useRoute()
const router = useRouter()
const { state: authState, signOut } = useAuth()

const initialWidth = window.innerWidth
const isMobile = ref(initialWidth < 768)
const isNarrow = ref(initialWidth < 1200)
const collapsed = ref(initialWidth >= 768 && initialWidth < 1200)
const mobileOpen = ref(false)
const refreshing = ref(false)
const refreshKey = ref(0)

let desktopCollapsed = false
let refreshTimer = null

const menuGroups = [
  {
    title: '工作台',
    items: [{ name: 'overview', title: '总览', icon: DataBoard }],
  },
  {
    title: '数据管理',
    items: [
      { name: 'bookmarks', title: '书签管理', icon: Collection },
      { name: 'passwords', title: '密码管理', icon: Key },
      { name: 'totp', title: '2FA 管理', icon: Timer },
      { name: 'clients', title: '客户端管理', icon: Connection },
    ],
  },
  {
    title: '系统',
    items: [{ name: 'settings', title: '系统设置', icon: Setting }],
  },
]

const allItems = menuGroups.flatMap((group) => group.items)
const currentIcon = computed(
  () => allItems.find((item) => item.name === route.name)?.icon || DataBoard,
)
const displayName = computed(
  () => authState.user?.displayName || authState.user?.username || '管理员',
)
const roleLabel = computed(() => authState.user?.roleLabel || '系统管理员')
const avatarText = computed(
  () => Array.from(displayName.value.trim())[0] || '管',
)
const pageTitle = computed(() => route.meta.title || '总览')

function toggleCollapse() {
  if (isMobile.value) {
    mobileOpen.value = !mobileOpen.value
    return
  }
  collapsed.value = !collapsed.value
  desktopCollapsed = collapsed.value
}

function onResize() {
  const width = window.innerWidth
  const wasMobile = isMobile.value
  const wasNarrow = isNarrow.value
  const nowMobile = width < 768
  const nowNarrow = width < 1200

  isMobile.value = nowMobile
  isNarrow.value = nowNarrow

  if (nowMobile) {
    collapsed.value = false
    if (!wasMobile) mobileOpen.value = false
  } else if (nowNarrow && !wasNarrow) {
    collapsed.value = true
  } else if (!nowNarrow && wasNarrow) {
    collapsed.value = desktopCollapsed
  }
}

function refresh() {
  if (refreshing.value) return
  refreshing.value = true
  refreshKey.value += 1
  window.clearTimeout(refreshTimer)
  refreshTimer = window.setTimeout(() => {
    refreshing.value = false
  }, 600)
}

async function handleCommand(command) {
  if (command !== 'logout') return

  try {
    await ElMessageBox.confirm(
      '退出后需要重新输入账号密码才能进入控制台。',
      '退出登录',
      {
        confirmButtonText: '退出登录',
        cancelButtonText: '取消',
        type: 'warning',
      },
    )
  } catch {
    return
  }

  try {
    await signOut()
    ElMessage.success('已安全退出')
  } catch {
    ElMessage.warning('服务未响应，已清除本地登录状态')
  } finally {
    await router.replace({ name: 'login' })
  }
}

onMounted(() => {
  window.addEventListener('resize', onResize)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
  window.clearTimeout(refreshTimer)
})
</script>

<template>
  <div
    class="app-shell"
    :class="{
      'is-collapsed': collapsed,
      'is-mobile': isMobile,
      'mobile-open': mobileOpen,
    }"
  >
    <a class="skip-link" href="#main-content">跳到主要内容</a>

    <aside class="sidebar" :class="{ 'is-open': mobileOpen }" aria-label="主导航">
      <div class="logo-row">
        <BrandMark :size="32" />
        <div v-if="!collapsed" class="brand-text">
          <span class="brand-name">云签密</span>
          <span class="brand-sub">控制台</span>
        </div>
        <button
          type="button"
          class="icon-button sidebar-close"
          aria-label="关闭导航"
          title="关闭导航"
          @click="mobileOpen = false"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <nav class="side-nav" aria-label="功能菜单">
        <template v-for="group in menuGroups" :key="group.title">
          <div class="menu-group" :class="{ 'is-hidden': collapsed }">
            {{ group.title }}
          </div>
          <router-link
            v-for="item in group.items"
            :key="item.name"
            :to="{ name: item.name }"
            class="menu-item"
            active-class="is-active"
            :title="collapsed ? item.title : undefined"
            :aria-label="collapsed ? item.title : undefined"
          >
            <el-icon><component :is="item.icon" /></el-icon>
            <span v-if="!collapsed">{{ item.title }}</span>
          </router-link>
        </template>
      </nav>

      <div class="side-foot">
        <div v-if="!collapsed" class="side-version">
          <span class="version-dot" aria-hidden="true"></span>
          <span>v0.1.0 · 本地开发版</span>
        </div>
        <button
          type="button"
          class="collapse-btn"
          :aria-label="collapsed ? '展开侧栏' : '收起侧栏'"
          :title="collapsed ? '展开侧栏' : '收起侧栏'"
          @click="toggleCollapse"
        >
          <el-icon>
            <Expand v-if="collapsed" />
            <Fold v-else />
          </el-icon>
          <span v-if="!collapsed">收起侧栏</span>
        </button>
      </div>
    </aside>

    <transition name="fade">
      <div
        v-if="mobileOpen"
        class="sidebar-mask"
        aria-hidden="true"
        @click="mobileOpen = false"
      ></div>
    </transition>

    <div class="main">
      <header class="topbar">
        <button
          v-if="isMobile"
          type="button"
          class="icon-button"
          aria-label="打开导航"
          title="打开导航"
          @click="mobileOpen = true"
        >
          <el-icon><Expand /></el-icon>
        </button>
        <button
          v-else
          type="button"
          class="icon-button"
          :aria-label="collapsed ? '展开侧栏' : '收起侧栏'"
          :title="collapsed ? '展开侧栏' : '收起侧栏'"
          @click="toggleCollapse"
        >
          <el-icon>
            <Expand v-if="collapsed" />
            <Fold v-else />
          </el-icon>
        </button>

        <el-tooltip content="刷新数据" placement="bottom" :show-after="300">
          <button
            type="button"
            class="icon-button refresh-button"
            :class="{ 'is-spinning': refreshing }"
            aria-label="刷新当前页面数据"
            @click="refresh"
          >
            <el-icon><Refresh /></el-icon>
          </button>
        </el-tooltip>

        <nav class="breadcrumb" aria-label="面包屑">
          <span>控制台</span>
          <i aria-hidden="true">/</i>
          <strong>{{ pageTitle }}</strong>
        </nav>

        <div class="topbar-spacer"></div>

        <span class="topbar-status">
          <span class="status-dot" aria-hidden="true"></span>
          服务运行正常
        </span>

        <ThemeToggle />

        <span class="topbar-divider" aria-hidden="true"></span>

        <el-dropdown
          trigger="click"
          placement="bottom-end"
          @command="handleCommand"
        >
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item disabled>
                {{ authState.user?.username || 'admin' }} ·
                {{ roleLabel }}
              </el-dropdown-item>
              <el-dropdown-item divided command="logout" :icon="SwitchButton">
                退出登录
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
          <button type="button" class="user-trigger" aria-label="打开账户菜单">
            <span class="avatar" aria-hidden="true">{{ avatarText }}</span>
            <span class="user-meta">
              <strong>{{ displayName }}</strong>
              <small>{{ roleLabel }}</small>
            </span>
            <el-icon class="user-caret"><ArrowDown /></el-icon>
          </button>
        </el-dropdown>
      </header>

      <div class="tabbar" aria-label="页面页签">
        <span class="tabbar-tab is-active" aria-current="page">
          <el-icon><component :is="currentIcon" /></el-icon>
          <span>{{ pageTitle }}</span>
        </span>
        <span class="tabbar-spacer"></span>
        <span class="tabbar-meta">本地书签只读 · 云端数据同步</span>
      </div>

      <main id="main-content" class="content" tabindex="-1">
        <router-view :key="`${route.fullPath}:${refreshKey}`" />
      </main>
    </div>
  </div>
</template>

<style scoped src="../styles/views/app-shell.css"></style>
