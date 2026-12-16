<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import {
  Check,
  CircleCheck,
  Collection,
  Connection,
  CopyDocument,
  Document,
  InfoFilled,
  Lock,
  MagicStick,
  Menu,
  Monitor,
  RefreshRight,
  Setting,
  Warning,
} from '@element-plus/icons-vue'
import { getSettings, updateSettings } from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'
import { copyText, formatDateTime } from '../utils/format.js'

const DISPLAY_MODES = ['both', 'newtab', 'bar']
const DEFAULT_SETTINGS = {
  displayMode: 'both',
  autofillEnabled: true,
  showLocalBookmarks: true,
}

const modeOptions = [
  {
    value: 'both',
    title: '新标签页 + 页面顶部书签栏',
    description: '接管新标签页展示书签，同时在普通网页顶部显示书签栏。',
    icon: Monitor,
  },
  {
    value: 'newtab',
    title: '仅新标签页',
    description: '只在接管的新标签页展示书签，不在普通网页顶部注入书签栏。',
    icon: Document,
  },
  {
    value: 'bar',
    title: '仅页面顶部书签栏',
    description: '只在普通网页顶部显示书签栏，新标签页不再展示云端书签。',
    icon: Menu,
  },
]

const router = useRouter()
const { state: authState, clearSession } = useAuth()

const user = computed(() => authState.user)
const apiBase = computed(() =>
  typeof window !== 'undefined' ? window.location.origin : '',
)

const status = ref('loading')
const errorMessage = ref('')
const saving = ref(false)
const usingDefault = ref(false)
const form = reactive({ ...DEFAULT_SETTINGS })
const initial = reactive({ ...DEFAULT_SETTINGS })

let alive = true
let requestSeq = 0
let copyTimer = null
let copied = ref(false)

const isLoading = computed(() => status.value === 'loading')
const isDirty = computed(
  () =>
    form.displayMode !== initial.displayMode ||
    form.autofillEnabled !== initial.autofillEnabled ||
    form.showLocalBookmarks !== initial.showLocalBookmarks,
)

const loginAtText = computed(() => formatDateTime(user.value?.loginAt))

function handleUnauthorized(error) {
  if (error?.status !== 401) return false
  clearSession()
  router.replace({ name: 'login' }).catch(() => {})
  return true
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const next = {
    displayMode: DISPLAY_MODES.includes(source.displayMode)
      ? source.displayMode
      : DEFAULT_SETTINGS.displayMode,
    autofillEnabled:
      typeof source.autofillEnabled === 'boolean'
        ? source.autofillEnabled
        : DEFAULT_SETTINGS.autofillEnabled,
    showLocalBookmarks:
      typeof source.showLocalBookmarks === 'boolean'
        ? source.showLocalBookmarks
        : DEFAULT_SETTINGS.showLocalBookmarks,
  }
  Object.assign(form, next)
  Object.assign(initial, next)
}

async function loadSettings() {
  const seq = requestSeq + 1
  requestSeq = seq
  status.value = 'loading'
  errorMessage.value = ''
  try {
    const data = await getSettings()
    if (!alive || seq !== requestSeq) return
    const raw = data?.settings
    usingDefault.value = !raw || typeof raw !== 'object' || Array.isArray(raw)
    normalizeSettings(raw)
    status.value = 'success'
  } catch (error) {
    if (!alive || seq !== requestSeq || handleUnauthorized(error)) return
    errorMessage.value = error?.message || '设置加载失败，请稍后重试。'
    status.value = 'error'
  }
}

function retry() {
  if (isLoading.value) return
  loadSettings()
}

function resetChanges() {
  if (saving.value) return
  Object.assign(form, {
    displayMode: initial.displayMode,
    autofillEnabled: initial.autofillEnabled,
    showLocalBookmarks: initial.showLocalBookmarks,
  })
}

async function saveSettings() {
  if (saving.value || !isDirty.value || status.value !== 'success') return
  saving.value = true
  try {
    const payload = {
      displayMode: form.displayMode,
      autofillEnabled: form.autofillEnabled,
      showLocalBookmarks: form.showLocalBookmarks,
    }
    const data = await updateSettings(payload)
    if (!alive) return
    normalizeSettings(data?.settings || payload)
    usingDefault.value = false
    ElMessage.success('设置已保存，扩展下次同步设置时生效')
  } catch (error) {
    if (handleUnauthorized(error)) return
    ElMessage.error(error?.message || '保存失败，请稍后重试。')
  } finally {
    saving.value = false
  }
}

async function copyApiBase() {
  if (!apiBase.value) {
    ElMessage.warning('当前拿不到 API 地址，请直接复制浏览器地址栏里的域名')
    return
  }
  if (!(await copyText(apiBase.value))) {
    ElMessage.warning('复制失败，请手动选择地址复制')
    return
  }
  ElMessage.success({ message: 'API 地址已复制', duration: 1500 })
  copied.value = true
  window.clearTimeout(copyTimer)
  copyTimer = window.setTimeout(() => {
    copied.value = false
  }, 1600)
}

onMounted(() => {
  loadSettings()
})

onBeforeUnmount(() => {
  alive = false
  requestSeq += 1
  window.clearTimeout(copyTimer)
})
</script>

<template>
  <div class="settings-view" :aria-busy="isLoading || saving">
    <header class="page-head">
      <div class="page-heading">
        <h1>系统设置</h1>
        <p>
          全局默认设置：旧版账号密码登录（未绑定客户端）的扩展使用这里的开关；已用「网站地址 +
          客户端密钥」登录的扩展，请到「客户端管理」里分别设置每个客户端。
        </p>
      </div>
      <div v-if="status === 'success'" class="page-actions">
        <span v-if="isDirty" class="dirty-hint" role="status">
          <span class="dirty-dot" aria-hidden="true"></span>
          有未保存的修改
        </span>
        <el-button :disabled="!isDirty || saving" @click="resetChanges">
          撤销修改
        </el-button>
        <el-button
          type="primary"
          :icon="Check"
          :loading="saving"
          :disabled="!isDirty || saving"
          @click="saveSettings"
        >
          保存设置
        </el-button>
      </div>
    </header>

    <div v-if="status === 'error'" class="state-bar state-bar--error" role="alert">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>设置加载失败</strong>
        <span>{{ errorMessage || '服务暂时不可用，请稍后重试。' }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="RefreshRight"
        :loading="isLoading"
        :disabled="isLoading"
        @click="retry"
      >
        重试
      </el-button>
    </div>

    <div
      v-if="status === 'success' && usingDefault"
      class="state-bar state-bar--info"
      role="status"
    >
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><InfoFilled /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>尚未读取到已保存的设置</strong>
        <span>
          当前显示默认值：新标签页 + 页面顶部书签栏、自动填充与本地书签区均开启；保存后会写入云端。
        </span>
      </div>
    </div>

    <div
      v-if="isLoading"
      class="settings-grid"
      role="status"
      aria-live="polite"
    >
      <span class="sr-only">正在加载系统设置</span>
      <div class="settings-main">
        <div class="panel skeleton-panel" aria-hidden="true">
          <div class="sk-head">
            <span class="sk sk-icon"></span>
            <span class="sk-col">
              <span class="sk sk-line sk-line--title"></span>
              <span class="sk sk-line sk-line--short"></span>
            </span>
          </div>
          <div class="sk-modes">
            <span class="sk sk-mode"></span>
            <span class="sk sk-mode"></span>
            <span class="sk sk-mode"></span>
          </div>
        </div>
        <div class="panel skeleton-panel skeleton-panel--row" aria-hidden="true">
          <span class="sk sk-icon"></span>
          <span class="sk-col">
            <span class="sk sk-line sk-line--title"></span>
            <span class="sk sk-line"></span>
          </span>
          <span class="sk sk-switch"></span>
        </div>
        <div class="panel skeleton-panel skeleton-panel--row" aria-hidden="true">
          <span class="sk sk-icon"></span>
          <span class="sk-col">
            <span class="sk sk-line sk-line--title"></span>
            <span class="sk sk-line"></span>
          </span>
          <span class="sk sk-switch"></span>
        </div>
      </div>
      <div class="settings-side">
        <div class="panel skeleton-panel" aria-hidden="true">
          <div class="sk-head">
            <span class="sk sk-icon"></span>
            <span class="sk-col">
              <span class="sk sk-line sk-line--title"></span>
              <span class="sk sk-line"></span>
            </span>
          </div>
          <span class="sk sk-block"></span>
          <span class="sk sk-block sk-block--short"></span>
        </div>
      </div>
    </div>

    <div v-if="status === 'success'" class="settings-grid">
      <div class="settings-main">
        <section class="panel">
          <header class="panel-head">
            <span class="panel-icon" aria-hidden="true">
              <el-icon><Monitor /></el-icon>
            </span>
            <div class="panel-copy">
              <h2>扩展书签显示方式</h2>
              <p>
                全局默认的扩展书签显示方式；新客户端默认使用这里的值，单个客户端的显示方式在「客户端管理」中分别设置。
              </p>
            </div>
          </header>
          <div
            class="mode-grid"
            :class="{ 'is-disabled': saving }"
            role="radiogroup"
            aria-label="扩展书签显示方式"
          >
            <label
              v-for="option in modeOptions"
              :key="option.value"
              class="mode-card"
              :class="{
                'is-selected': form.displayMode === option.value,
                'is-disabled': saving,
              }"
            >
              <input
                class="sr-only mode-input"
                type="radio"
                name="display-mode"
                :value="option.value"
                :checked="form.displayMode === option.value"
                :disabled="saving"
                @change="form.displayMode = option.value"
              />
              <span class="mode-inner">
                <span class="mode-top">
                  <span class="mode-icon" aria-hidden="true">
                    <el-icon><component :is="option.icon" /></el-icon>
                  </span>
                  <span class="mode-check" aria-hidden="true">
                    <el-icon><Check /></el-icon>
                  </span>
                </span>
                <span class="mode-title">
                  {{ option.title }}
                  <span v-if="option.value === 'both'" class="mode-tag">默认</span>
                </span>
                <span class="mode-desc">{{ option.description }}</span>
                <span class="mode-preview" aria-hidden="true">
                  <span class="mini">
                    <span class="mini-chrome">
                      <i class="mini-dot"></i>
                      <i class="mini-dot"></i>
                      <i class="mini-dot"></i>
                      <span class="mini-address"></span>
                    </span>
                    <span v-if="option.value !== 'newtab'" class="mini-bookmarks">
                      <i></i><i></i><i></i><i></i>
                    </span>
                    <span class="mini-page">
                      <span v-if="option.value === 'bar'" class="mini-lines">
                        <i></i><i></i><i></i>
                      </span>
                      <span v-else class="mini-tiles">
                        <i></i><i></i><i></i><i></i>
                      </span>
                    </span>
                  </span>
                </span>
              </span>
            </label>
          </div>
        </section>

        <section
          class="switch-card"
          :class="{ 'is-on': form.autofillEnabled, 'is-disabled': saving }"
        >
          <span class="switch-icon" aria-hidden="true">
            <el-icon><MagicStick /></el-icon>
          </span>
          <div class="switch-copy">
            <h2>自动填充</h2>
            <p>
              全局默认：网页的账号/密码输入框聚焦时，显示匹配的账号与验证码浮窗，并在提交登录时提示保存密码；关闭后不展示浮窗，也不提示保存。单个客户端请在「客户端管理」中设置。
            </p>
          </div>
          <el-switch
            v-model="form.autofillEnabled"
            class="switch-control"
            :disabled="saving"
            aria-label="自动填充"
          />
        </section>

        <section
          class="switch-card"
          :class="{ 'is-on': form.showLocalBookmarks, 'is-disabled': saving }"
        >
          <span class="switch-icon" aria-hidden="true">
            <el-icon><Collection /></el-icon>
          </span>
          <div class="switch-copy">
            <h2>本地书签区</h2>
            <p>
              全局默认：新标签页与页面顶部书签栏面板里是否展示「本地书签（只读）」区；扩展不会修改本机 Chrome
              书签。单个客户端请在「客户端管理」中设置。
            </p>
          </div>
          <el-switch
            v-model="form.showLocalBookmarks"
            class="switch-control"
            :disabled="saving"
            aria-label="本地书签区"
          />
        </section>
      </div>

      <div class="settings-side">
        <section class="info-card">
          <header class="info-head">
            <span class="info-icon" aria-hidden="true">
              <el-icon><Connection /></el-icon>
            </span>
            <div class="info-copy">
              <h2>扩展连接</h2>
              <p>
                在 Chrome 扩展里填入下面的 API 地址与账号，即可同步书签、密码和 2FA。
              </p>
            </div>
          </header>

          <div class="info-block">
            <span class="info-label">API 地址</span>
            <div class="api-row">
              <code class="api-value" :title="apiBase || '未知'">
                {{ apiBase || '—' }}
              </code>
              <el-tooltip content="复制 API 地址" placement="top" :show-after="300">
                <button
                  type="button"
                  class="icon-button api-copy"
                  :aria-label="copied ? 'API 地址已复制' : '复制 API 地址'"
                  :disabled="!apiBase"
                  @click="copyApiBase"
                >
                  <el-icon aria-hidden="true">
                    <Check v-if="copied" />
                    <CopyDocument v-else />
                  </el-icon>
                </button>
              </el-tooltip>
            </div>
            <p class="info-hint">
              在扩展的 options（设置）页面填写这个地址；扩展默认使用
              http://127.0.0.1:8787，部署后请改成当前控制台的地址。
            </p>
          </div>

          <div class="info-block">
            <span class="info-label">当前账号</span>
            <dl class="account-grid">
              <div class="account-item">
                <dt>用户名</dt>
                <dd>{{ user?.username || '—' }}</dd>
              </div>
              <div class="account-item">
                <dt>显示名称</dt>
                <dd>{{ user?.displayName || '—' }}</dd>
              </div>
              <div class="account-item">
                <dt>角色</dt>
                <dd>{{ user?.roleLabel || '—' }}</dd>
              </div>
              <div class="account-item">
                <dt>登录时间</dt>
                <dd class="num">{{ loginAtText }}</dd>
              </div>
            </dl>
          </div>

          <div class="info-block">
            <span class="info-label">安装扩展</span>
            <ol class="install-steps">
              <li>
                <span class="step-no" aria-hidden="true">1</span>
                <span>在 Chrome 地址栏打开 <code>chrome://extensions</code>。</span>
              </li>
              <li>
                <span class="step-no" aria-hidden="true">2</span>
                <span>打开右上角的「开发者模式」。</span>
              </li>
              <li>
                <span class="step-no" aria-hidden="true">3</span>
                <span>点「加载已解压的扩展程序」，选择项目里的 <code>extension/</code> 目录。</span>
              </li>
              <li>
                <span class="step-no" aria-hidden="true">4</span>
                <span>打开扩展的 options 页面，填入上面的 API 地址并登录。</span>
              </li>
            </ol>
          </div>

          <p class="info-foot">
            <el-icon aria-hidden="true"><Lock /></el-icon>
            <span>扩展对本机书签只读，不会修改或删除 Chrome 书签；云端操作只走上面的 API 地址。</span>
          </p>
        </section>

        <section class="about-card">
          <div class="about-head">
            <span class="about-icon" aria-hidden="true">
              <el-icon><Setting /></el-icon>
            </span>
            <div class="about-title">
              <strong>云签密控制台</strong>
              <span>v0.1.0 · 本地开发版</span>
            </div>
          </div>
          <p class="about-desc">
            密码与 2FA 密钥在 Worker 端使用 VAULT_KEY 加密存储；2FA 验证码由服务端计算，密钥不会回传到页面。
          </p>
          <ul class="about-points">
            <li>
              <el-icon aria-hidden="true"><CircleCheck /></el-icon>
              <span>云端书签与本机 Chrome 书签分开管理</span>
            </li>
            <li>
              <el-icon aria-hidden="true"><CircleCheck /></el-icon>
              <span>扩展只读本机书签，不修改 Chrome 数据</span>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/views/settings.css"></style>
