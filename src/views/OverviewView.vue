<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  Clock,
  Collection,
  DataAnalysis,
  FolderOpened,
  Key,
  Lock,
  Monitor,
  Refresh,
  Timer,
  Warning,
} from '@element-plus/icons-vue'
import { ApiError, getOverview } from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'

/* ------------------------------------------------------------------ */
/* 常量与纯函数                                                        */
/* ------------------------------------------------------------------ */

const REQUEST_FALLBACK_ERROR = '总览数据加载失败，请稍后重试。'

// summary 四项：key → 图标 / 色调；未知 key 按顺序回退，避免缺项时空白。
const STAT_ICON_MAP = {
  bookmarks: Collection,
  folders: FolderOpened,
  passwords: Key,
  totp: Timer,
}
const STAT_ICON_FALLBACK = [Collection, FolderOpened, Key, Timer]
const STAT_TONE_MAP = {
  bookmarks: 'primary',
  folders: 'info',
  passwords: 'warning',
  totp: 'success',
}
const STAT_TONE_FALLBACK = ['primary', 'info', 'warning', 'success']

// recent.type → 标签文案 / 色调。
const RECENT_TYPE_MAP = {
  bookmark: { text: '书签', tone: 'primary' },
  password: { text: '密码', tone: 'warning' },
  totp: { text: '2FA', tone: 'success' },
}
const RECENT_TYPE_FALLBACK = { text: '更新', tone: 'muted' }

// system.status → 文案 / 色调。
const SYSTEM_STATUS_MAP = {
  operational: { text: '正常', tone: 'ok' },
  degraded: { text: '降级', tone: 'warn' },
  offline: { text: '离线', tone: 'bad' },
}
const SYSTEM_STATUS_FALLBACK = { text: '未知', tone: 'muted' }

function pad2(value) {
  return String(value).padStart(2, '0')
}

function parseDate(value) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 完整时间：YYYY-MM-DD HH:mm；无效或缺失时显示 --（与构建产物文案一致）。 */
function formatFullDateTime(value) {
  const date = parseDate(value)
  if (!date) return '--'
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toFiniteNumber(value) {
  if (value == null || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : null
}

function formatCount(value) {
  return value == null ? '--' : value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
}

function formatStatValue(value) {
  if (value == null || value === '') return '--'
  const number = typeof value === 'number' ? value : Number(value)
  if (Number.isFinite(number)) {
    return number.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
  }
  return typeof value === 'string' ? value : '--'
}

function formatLatency(value) {
  if (value == null || value === '') return { text: '--', hasUnit: false }
  const number = Number(value)
  if (!Number.isFinite(number)) return { text: '--', hasUnit: false }
  return {
    text: `${number.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ms`,
    hasUnit: true,
  }
}

/* ------------------------------------------------------------------ */
/* 路由、登录态与请求状态                                              */
/* ------------------------------------------------------------------ */

const route = useRoute()
const router = useRouter()
const { state: authState, clearSession } = useAuth()

const status = ref('loading') // loading | error | success
const overview = ref(null)
const errorMessage = ref('')
const refreshError = ref('')
const refreshing = ref(false)

// 防止组件卸载后过期请求回写；requestSeq 防止并发/晚到响应覆盖新请求。
let alive = true
let requestSeq = 0

const isLoading = computed(() => status.value === 'loading')
const isError = computed(() => status.value === 'error')
const isSuccess = computed(() => status.value === 'success')
const isBusy = computed(() => isLoading.value || refreshing.value)

/* ------------------------------------------------------------------ */
/* 欢迎区                                                              */
/* ------------------------------------------------------------------ */

const greeting = computed(() => {
  const hour = new Date().getHours()
  if (hour >= 5 && hour < 12) return '早上好'
  if (hour >= 12 && hour < 18) return '下午好'
  return '晚上好'
})
const displayName = computed(
  () => authState.user?.displayName || authState.user?.username || '当前用户',
)
const roleText = computed(() => authState.user?.roleLabel || '--')
const userLoginAt = computed(() => authState.user?.loginAt || '')
const loginAtText = computed(() => formatFullDateTime(userLoginAt.value))
const hasSession = computed(() => !!(authState.user?.displayName || authState.user?.username))

/* ------------------------------------------------------------------ */
/* 数据适配：summary / coverage / recent / system（契约 3.6）          */
/* ------------------------------------------------------------------ */

const stats = computed(() => {
  const list = overview.value?.summary
  return Array.isArray(list) ? list.filter(isRecord) : []
})

const coverageRaw = computed(() => (isRecord(overview.value?.coverage) ? overview.value.coverage : null))

const coverageData = computed(() => {
  const raw = coverageRaw.value
  const bound = toFiniteNumber(raw?.bound)
  const total = toFiniteNumber(raw?.total)
  const hasData = total !== null && total > 0

  let ratio = null
  if (hasData) {
    const given = toFiniteNumber(raw?.ratio)
    ratio = given !== null ? given : bound === null ? null : bound / total
  }

  const tone = ratio === null ? 'primary' : ratio > 1 ? 'danger' : ratio > 0.8 ? 'warning' : 'primary'
  const percentText = ratio === null ? '--' : `${Math.round(ratio * 100)}%`

  let gap = ''
  if (hasData && bound !== null) {
    const diff = total - bound
    if (diff > 0) gap = `未绑定 ${formatCount(diff)} 条`
    else if (diff < 0) gap = `超出 ${formatCount(Math.abs(diff))} 条`
    else gap = '已全部绑定'
  }

  return {
    label: raw?.label || '密码 2FA 覆盖率',
    note: raw?.note || '',
    hasData,
    boundText: formatCount(bound),
    totalText: formatCount(total),
    tone,
    width: ratio === null ? '0%' : `${(Math.min(Math.max(ratio, 0), 1) * 100).toFixed(2)}%`,
    percentText,
    ariaValueNow: ratio === null ? 0 : Math.min(100, Math.max(0, Math.round(ratio * 100))),
    ariaValueText: ratio === null ? '暂无覆盖率数据' : `已覆盖 ${percentText}`,
    gap,
    over: bound !== null && total !== null && bound > total,
  }
})

const coverageLoading = computed(() => isLoading.value && !coverageRaw.value)
const coverageEmpty = computed(() => !coverageLoading.value && !coverageData.value.hasData)

const statCards = computed(() => {
  if (isLoading.value) {
    return [0, 1, 2, 3].map((index) => ({
      key: `stat-slot-${index}`,
      icon: null,
      tone: 'primary',
      label: '',
      hint: '',
      numberText: '',
      unit: '',
      hasUnit: false,
    }))
  }
  return stats.value.map((stat, index) => {
    const icon = STAT_ICON_MAP[stat?.key] || STAT_ICON_FALLBACK[index % STAT_ICON_FALLBACK.length]
    const tone = STAT_TONE_MAP[stat?.key] || STAT_TONE_FALLBACK[index % STAT_TONE_FALLBACK.length]
    const unit = stat?.unit || ''
    return {
      key: stat?.key || `stat-slot-${index}`,
      icon,
      tone,
      label: stat?.label || '统计项',
      hint: typeof stat?.hint === 'string' ? stat.hint.trim() : '',
      numberText: formatStatValue(stat?.value),
      unit,
      hasUnit: !!unit && unit !== '--',
    }
  })
})

const recentItems = computed(() => {
  const list = overview.value?.recent
  const source = Array.isArray(list) ? list : []
  return source
    .filter((item) => item && typeof item === 'object')
    .map((item, index) => {
      const meta = RECENT_TYPE_MAP[item?.type] || RECENT_TYPE_FALLBACK
      const title = typeof item?.title === 'string' ? item.title.trim() : ''
      const detail = typeof item?.detail === 'string' ? item.detail.trim() : ''
      const date = parseDate(item?.at)
      return {
        key: `${item?.id || 'recent'}-${index}`,
        typeText: meta.text,
        tone: meta.tone,
        title: title || '未命名更新',
        detail: detail || '--',
        timeText: date
          ? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
          : '--',
        timeIso: date ? date.toISOString() : '',
        timeTitle: date ? formatFullDateTime(date) : '',
      }
    })
})

const recentLoading = computed(() => isLoading.value && recentItems.value.length === 0)
const recentEmpty = computed(() => !recentLoading.value && recentItems.value.length === 0)
const recentSubtitle = computed(() =>
  recentItems.value.length > 0
    ? `最近 ${recentItems.value.length} 条更新，按时间倒序`
    : '书签、密码与 2FA 的最近更新',
)

const systemItems = computed(() => {
  const list = overview.value?.system
  const source = Array.isArray(list) ? list : []
  return source.map((item, index) => {
    const key = item?.key || item?.name || `service-${index}`
    const statusMeta = SYSTEM_STATUS_MAP[item?.status] || SYSTEM_STATUS_FALLBACK
    const latency = formatLatency(item?.latencyMs)
    return {
      id: `${key}-${index}`,
      name: item?.name || '未命名服务',
      meta: item?.meta || '--',
      statusText: statusMeta.text,
      tone: statusMeta.tone,
      latencyText: latency.text,
      latencyEmpty: !latency.hasUnit,
      latencyTitle: latency.hasUnit ? `延迟 ${latency.text}` : '延迟暂不可用',
    }
  })
})

const systemLoading = computed(() => isLoading.value && systemItems.value.length === 0)
const systemEmpty = computed(() => !systemLoading.value && systemItems.value.length === 0)

const systemOverall = computed(() => {
  const items = systemItems.value
  if (!items.length) return null
  const bad = items.filter((item) => item.tone === 'bad').length
  const warn = items.filter((item) => item.tone === 'warn').length
  const muted = items.filter((item) => item.tone === 'muted').length
  if (bad > 0) return { tone: 'bad', text: `${bad} 项离线` }
  if (warn > 0) return { tone: 'warn', text: `${warn} 项降级` }
  if (muted > 0) return { tone: 'muted', text: `${muted} 项待确认` }
  return { tone: 'ok', text: '全部正常' }
})

const generatedAt = computed(() => overview.value?.generatedAt || '')
const generatedAtText = computed(() => formatFullDateTime(generatedAt.value))

const hasAnyData = computed(
  () =>
    stats.value.length > 0 ||
    !!coverageRaw.value ||
    recentItems.value.length > 0 ||
    systemItems.value.length > 0,
)
const pageEmpty = computed(() => isSuccess.value && !hasAnyData.value)

/* ------------------------------------------------------------------ */
/* 加载 / 刷新 / 重试                                                  */
/* ------------------------------------------------------------------ */

async function load({ background = false } = {}) {
  if (refreshing.value) return
  const seq = requestSeq + 1
  requestSeq = seq

  // 已有数据时的刷新走背景模式：保留旧数据，失败只在顶部叠加降级提示条。
  const keepData = background && status.value === 'success' && hasAnyData.value
  if (keepData) {
    refreshing.value = true
  } else {
    status.value = 'loading'
    errorMessage.value = ''
  }

  try {
    const data = await getOverview()
    if (!alive || seq !== requestSeq) return
    overview.value = data
    status.value = 'success'
    errorMessage.value = ''
    refreshError.value = ''
  } catch (error) {
    if (!alive || seq !== requestSeq) return
    if (error?.status === 401) {
      clearSession()
      router
        .replace({ name: 'login', query: { redirect: route.fullPath } })
        .catch(() => {})
      return
    }
    const message =
      (error instanceof ApiError ? error.message : error?.message) || REQUEST_FALLBACK_ERROR
    if (keepData) {
      refreshError.value = message
    } else {
      errorMessage.value = message
      status.value = 'error'
    }
  } finally {
    if (alive && seq === requestSeq) refreshing.value = false
  }
}

function onRefresh() {
  if (isLoading.value || refreshing.value) return
  load({ background: true })
}

function onRetry() {
  if (isLoading.value || refreshing.value) return
  load()
}

onMounted(() => {
  load()
})

onBeforeUnmount(() => {
  alive = false
})
</script>

<template>
  <div class="overview" :aria-busy="isBusy">
    <div v-if="isError" class="col-12 state-bar state-bar--error" role="alert">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>总览数据加载失败</strong>
        <span>{{ errorMessage || '服务暂时不可用，请稍后重试。' }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="refreshing"
        :disabled="refreshing"
        @click="onRetry"
      >
        重试
      </el-button>
    </div>

    <div v-if="isSuccess && refreshError" class="col-12 state-bar state-bar--warn" role="status">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>刷新失败，当前显示的是上次加载的数据</strong>
        <span>{{ refreshError }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="refreshing"
        :disabled="refreshing"
        @click="onRefresh"
      >
        重试
      </el-button>
    </div>

    <section
      class="welcome"
      :class="pageEmpty ? 'col-12' : 'col-8'"
      aria-labelledby="welcome-title"
    >
      <div class="welcome-main">
        <div class="welcome-head">
          <h2 id="welcome-title" class="welcome-title">{{ greeting }}，{{ displayName }}</h2>
          <span class="role-tag">{{ roleText }}</span>
        </div>
        <p class="welcome-sub">云端书签、保存的密码与 2FA 验证器，都已汇总在这里。</p>
        <ul class="welcome-meta">
          <li class="meta-item">
            <el-icon class="meta-icon" aria-hidden="true"><Clock /></el-icon>
            <span>登录时间</span>
            <time class="meta-value" :datetime="userLoginAt || undefined">{{ loginAtText }}</time>
          </li>
          <li class="meta-item">
            <span class="session-dot" :class="{ 'is-muted': !hasSession }" aria-hidden="true"></span>
            <span>本次会话</span>
            <strong class="meta-value" :class="hasSession ? 'is-ok' : 'is-muted'">
              {{ hasSession ? '有效' : '不可用' }}
            </strong>
          </li>
        </ul>
        <div class="welcome-actions">
          <el-button
            type="primary"
            :icon="Refresh"
            :loading="isBusy"
            :disabled="isBusy"
            @click="onRefresh"
          >
            刷新数据
          </el-button>
        </div>
      </div>
      <div class="welcome-deco" aria-hidden="true">
        <div class="deco-sheet deco-sheet--back">
          <span class="deco-line"></span>
          <span class="deco-line deco-line--mid"></span>
        </div>
        <div class="deco-sheet deco-sheet--front">
          <span class="deco-line"></span>
          <span class="deco-line deco-line--mid"></span>
          <span class="deco-line deco-line--short"></span>
          <svg class="deco-bookmark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M6 3.5h12a1 1 0 0 1 1 1v16l-7-4.2-7 4.2v-16a1 1 0 0 1 1-1Z"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linejoin="round"
            />
          </svg>
        </div>
        <span class="deco-seal">
          <el-icon><Lock /></el-icon>
        </span>
      </div>
    </section>

    <div v-if="pageEmpty" class="col-12 page-empty">
      <span class="page-empty-icon" aria-hidden="true">
        <el-icon><DataAnalysis /></el-icon>
      </span>
      <h3>暂无总览数据</h3>
      <p>接口已成功返回，但还没有云端书签、密码或 2FA 数据。先添加第一条记录，再回来刷新看看。</p>
      <el-button
        type="primary"
        :icon="Refresh"
        :loading="refreshing"
        :disabled="refreshing"
        @click="onRefresh"
      >
        刷新数据
      </el-button>
    </div>
    <template v-else>
      <article class="coverage-card col-4" :aria-busy="coverageLoading">
        <header class="card-head">
          <div class="head-main">
            <h3 class="card-title">安全覆盖</h3>
            <p class="card-sub">密码与 2FA 的绑定进度</p>
          </div>
        </header>

        <div v-if="coverageLoading" class="coverage-skeleton">
          <span class="sk sk-label" aria-hidden="true"></span>
          <span class="sk sk-value" aria-hidden="true"></span>
          <span class="sk sk-bar" aria-hidden="true"></span>
          <div class="sk-foot" aria-hidden="true">
            <span class="sk sk-foot-a"></span>
            <span class="sk sk-foot-b"></span>
          </div>
          <span class="sk sk-note" aria-hidden="true"></span>
          <span class="sr-only">正在加载安全覆盖数据</span>
        </div>
        <div v-else-if="coverageEmpty" class="coverage-empty">
          <span class="empty-icon" aria-hidden="true">
            <el-icon><Lock /></el-icon>
          </span>
          <strong>暂无覆盖率数据</strong>
          <p>还没有可统计的密码条目。保存密码并绑定 2FA 后，这里会显示覆盖率。</p>
        </div>
        <div v-else class="coverage-body">
          <div class="coverage-label">{{ coverageData.label }}</div>
          <div class="coverage-value">
            <span class="coverage-bound">{{ coverageData.boundText }}</span>
            <span class="coverage-sep" aria-hidden="true">/</span>
            <span class="coverage-total">{{ coverageData.totalText }}</span>
            <span class="coverage-unit">条</span>
          </div>
          <div
            class="coverage-bar"
            role="progressbar"
            aria-label="密码 2FA 覆盖率"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="coverageData.ariaValueNow"
            :aria-valuetext="coverageData.ariaValueText"
          >
            <span
              class="coverage-bar-fill"
              :class="`is-${coverageData.tone}`"
              :style="{ width: coverageData.width }"
            ></span>
          </div>
          <div class="coverage-foot">
            <span class="coverage-percent" :class="`is-${coverageData.tone}`">
              已覆盖 {{ coverageData.percentText }}
            </span>
            <span v-if="coverageData.gap" class="coverage-gap" :class="{ 'is-over': coverageData.over }">
              {{ coverageData.gap }}
            </span>
          </div>
          <p v-if="coverageData.note" class="coverage-note">{{ coverageData.note }}</p>
        </div>
      </article>

      <template v-if="isLoading || stats.length">
        <article
          v-for="card in statCards"
          :key="card.key"
          class="stat-card col-3 stat-col"
          :aria-busy="isLoading"
        >
          <div v-if="isLoading" class="stat-skeleton">
            <div class="sk-top" aria-hidden="true">
              <span class="sk sk-label"></span>
              <span class="sk sk-icon"></span>
            </div>
            <span class="sk sk-value" aria-hidden="true"></span>
            <span class="sk sk-hint" aria-hidden="true"></span>
            <span class="sr-only">正在加载统计指标</span>
          </div>
          <template v-else>
            <div class="stat-top">
              <span class="stat-label" :title="card.label">{{ card.label }}</span>
              <span class="stat-icon" :class="`is-${card.tone}`" aria-hidden="true">
                <el-icon><component :is="card.icon" /></el-icon>
              </span>
            </div>
            <div class="stat-value">
              <span class="stat-number">{{ card.numberText }}</span>
              <span v-if="card.hasUnit" class="stat-unit" :class="{ 'is-tight': card.unit === '%' }">
                {{ card.unit }}
              </span>
            </div>
            <p v-if="card.hint" class="stat-hint" :title="card.hint">{{ card.hint }}</p>
          </template>
        </article>
      </template>

      <section
        class="recent-card col-8"
        aria-labelledby="recent-title"
        :aria-busy="recentLoading"
      >
        <header class="card-head">
          <div class="head-main">
            <h3 id="recent-title" class="card-title">最近更新</h3>
            <p class="card-sub">{{ recentSubtitle }}</p>
          </div>
        </header>

        <div v-if="recentLoading" class="rows-skeleton">
          <div v-for="row in 5" :key="row" class="sk-row" aria-hidden="true">
            <span class="sk sk-tag"></span>
            <div class="sk-row-main">
              <span class="sk sk-title"></span>
              <span class="sk sk-detail"></span>
            </div>
            <span class="sk sk-time"></span>
          </div>
          <span class="sr-only">正在加载最近更新</span>
        </div>
        <div v-else-if="recentEmpty" class="empty">
          <span class="empty-icon" aria-hidden="true">
            <el-icon><Clock /></el-icon>
          </span>
          <strong class="empty-title">暂无更新记录</strong>
          <p class="empty-desc">新增或修改云端书签、密码、2FA 后，这里会显示最近动态。</p>
        </div>
        <ul v-else class="recent-list">
          <li v-for="item in recentItems" :key="item.key" class="recent-row">
            <span class="type-tag" :class="`is-${item.tone}`">{{ item.typeText }}</span>
            <div class="row-main">
              <span class="row-title" :title="item.title">{{ item.title }}</span>
              <span class="row-detail" :title="item.detail">{{ item.detail }}</span>
            </div>
            <time
              class="row-time"
              :datetime="item.timeIso || undefined"
              :title="item.timeTitle || '时间未知'"
            >
              {{ item.timeText }}
            </time>
          </li>
        </ul>
      </section>

      <section class="system-card col-4" :aria-busy="systemLoading">
        <header class="card-head">
          <div class="head-main">
            <h3 class="card-title">系统状态</h3>
            <p class="card-sub">核心服务运行情况</p>
          </div>
          <span v-if="systemLoading" class="sk sk-overall" aria-hidden="true"></span>
          <span v-else-if="systemOverall" class="overall" :class="`is-${systemOverall.tone}`">
            {{ systemOverall.text }}
          </span>
        </header>

        <div v-if="systemLoading" class="rows-skeleton">
          <div v-for="row in 3" :key="row" class="sk-row" aria-hidden="true">
            <span class="sk sk-dot"></span>
            <div class="sk-row-main">
              <span class="sk sk-name"></span>
              <span class="sk sk-meta"></span>
            </div>
            <div class="sk-row-side">
              <span class="sk sk-state"></span>
              <span class="sk sk-latency"></span>
            </div>
          </div>
          <span class="sr-only">正在加载系统状态</span>
        </div>
        <div v-else-if="systemEmpty" class="empty">
          <span class="empty-icon" aria-hidden="true">
            <el-icon><Monitor /></el-icon>
          </span>
          <strong class="empty-title">暂无系统状态数据</strong>
          <p class="empty-desc">等待接口返回核心服务的运行情况。</p>
        </div>
        <ul v-else class="status-list">
          <li v-for="service in systemItems" :key="service.id" class="status-row">
            <span class="status-dot" :class="`is-${service.tone}`" aria-hidden="true"></span>
            <div class="row-main">
              <span class="row-name" :title="service.name">{{ service.name }}</span>
              <span class="row-meta" :title="service.meta">{{ service.meta }}</span>
            </div>
            <div class="row-side">
              <span class="row-state" :class="`is-${service.tone}`">{{ service.statusText }}</span>
              <span
                class="row-latency"
                :class="{ 'is-empty': service.latencyEmpty }"
                :title="service.latencyTitle"
              >
                {{ service.latencyText }}
              </span>
            </div>
          </li>
        </ul>

        <footer class="system-foot">
          <span class="foot-label">最后检查</span>
          <span v-if="systemLoading" class="sk sk-foot" aria-hidden="true"></span>
          <time v-else class="foot-value" :datetime="generatedAt || undefined">
            {{ generatedAtText }}
          </time>
        </footer>
      </section>
    </template>
  </div>
</template>

<style scoped src="../styles/views/overview.css"></style>
