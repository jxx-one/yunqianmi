<script setup>
import { computed, onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import {
  CircleCloseFilled,
  DocumentChecked,
  Lock,
  Monitor,
  Right,
  User,
} from '@element-plus/icons-vue'
import BrandMark from '../components/BrandMark.vue'
import ThemeToggle from '../components/ThemeToggle.vue'
import { getConfig } from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'

const REMEMBER_KEY = 'yqm-remember-username'

const route = useRoute()
const router = useRouter()
const { signIn } = useAuth()

const formRef = ref(null)
const form = reactive({ username: '', password: '' })
const remember = ref(true)
const loading = ref(false)
const errorMessage = ref('')
const configLoaded = ref(false)
const config = ref({ demoMode: false, demoUsername: '', demoPassword: '' })

const rules = {
  username: [
    { required: true, message: '请输入账号', trigger: 'blur' },
    { min: 2, max: 32, message: '账号长度应为 2-32 位', trigger: 'blur' },
  ],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' },
    { min: 6, max: 64, message: '密码长度应为 6-64 位', trigger: 'blur' },
  ],
}

const demoAvailable = computed(
  () =>
    config.value.demoMode &&
    Boolean(config.value.demoUsername) &&
    Boolean(config.value.demoPassword),
)

const year = new Date().getFullYear()

const redirectTarget = computed(() => {
  const redirect = route.query.redirect
  return typeof redirect === 'string' &&
    redirect.startsWith('/') &&
    !redirect.startsWith('//')
    ? redirect
    : '/overview'
})

function fillDemo() {
  if (!demoAvailable.value) return
  form.username = config.value.demoUsername
  form.password = config.value.demoPassword
  errorMessage.value = ''
  formRef.value?.clearValidate()
}

async function submit() {
  if (loading.value) return
  errorMessage.value = ''
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return

  loading.value = true
  try {
    await signIn({ username: form.username.trim(), password: form.password })
    try {
      if (remember.value) localStorage.setItem(REMEMBER_KEY, form.username.trim())
      else localStorage.removeItem(REMEMBER_KEY)
    } catch {
      // 忽略本地存储异常
    }
    ElMessage.success('登录成功')
    await router.replace(redirectTarget.value)
  } catch (error) {
    errorMessage.value = error?.message || '登录失败，请稍后再试。'
    if (error?.status === 401) form.password = ''
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  try {
    const saved = localStorage.getItem(REMEMBER_KEY)
    if (saved) {
      form.username = saved
      remember.value = true
    }
  } catch {
    // 忽略本地存储异常
  }

  try {
    config.value = await getConfig()
  } catch {
    config.value = { demoMode: false, demoUsername: '', demoPassword: '' }
  } finally {
    configLoaded.value = true
  }
})
</script>

<template>
  <div class="login-page">
    <main class="login-shell">
      <section class="brand-panel" aria-label="云签密产品介绍">
        <div class="brand-head">
          <BrandMark :size="38" />
          <div class="brand-wordmark">
            <strong>云签密</strong>
            <span>YUNQIANMI</span>
          </div>
        </div>
        <div class="brand-copy">
          <p class="brand-eyebrow">
            <span class="eyebrow-dot" aria-hidden="true"></span>
            书签 · 密码 · 2FA 云端同步
          </p>
          <h1>书签、密码与 2FA，<br />一处加密管理。</h1>
          <p class="brand-lead">
            跨设备同步云端书签、登录凭据与两步验证码；密码、备注与 2FA
            密钥加密后保存，本地 Chrome 书签只读保护。
          </p>
          <ul class="brand-points">
            <li>
              <span class="point-icon" aria-hidden="true">
                <el-icon><Lock /></el-icon>
              </span>
              <div>
                <strong>加密存储</strong>
                <span>密码、备注与 2FA 密钥经 AES-256-GCM 加密后写入云端，列表接口不返回明文。</span>
              </div>
            </li>
            <li>
              <span class="point-icon" aria-hidden="true">
                <el-icon><DocumentChecked /></el-icon>
              </span>
              <div>
                <strong>本地书签只读</strong>
                <span>扩展只展示与搜索这台 Chrome 的书签，不会新建、修改、移动或删除它们。</span>
              </div>
            </li>
            <li>
              <span class="point-icon" aria-hidden="true">
                <el-icon><Monitor /></el-icon>
              </span>
              <div>
                <strong>跨设备使用</strong>
                <span>顶部书签栏、密码自动填充与 2FA 验证码，在新标签页和常用网页随时可用。</span>
              </div>
            </li>
          </ul>
        </div>
        <div class="brand-foot">
          <span>© {{ year }} 云签密</span>
          <span>单账号 · 无注册入口</span>
        </div>
        <div class="brand-watermark" aria-hidden="true">
          <svg viewBox="0 0 240 240" fill="none">
            <path
              d="M120 28 196 60v54c0 46-29 80-76 98-47-18-76-52-76-98V60l76-32Z"
              stroke="currentColor"
              stroke-width="2"
              stroke-linejoin="round"
            />
            <path
              d="M80 126c13 0 20 25 33 25 13 0 18-45 35-45 10 0 15 16 17 30"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </div>
      </section>

      <section class="form-panel" aria-label="登录表单">
        <div class="form-top">
          <ThemeToggle />
        </div>
        <div class="form-wrap">
          <div class="mobile-brand">
            <BrandMark :size="32" />
            <div class="brand-wordmark">
              <strong>云签密</strong>
              <span>控制台</span>
            </div>
          </div>
          <p class="form-eyebrow">控制台登录</p>
          <h2>登录云签密控制台</h2>
          <p class="form-desc">
            使用管理员账号登录，管理云端书签、密码与 2FA。系统不开放注册，账号与密码由部署者在
            Worker 中配置。
          </p>

          <div v-if="errorMessage" class="form-error" role="alert">
            <el-icon aria-hidden="true"><CircleCloseFilled /></el-icon>
            <span>{{ errorMessage }}</span>
          </div>

          <el-form
            ref="formRef"
            class="login-form"
            :model="form"
            :rules="rules"
            label-position="top"
            hide-required-asterisk
            @keyup.enter="submit"
          >
            <el-form-item label="账号" prop="username">
              <el-input
                v-model="form.username"
                name="username"
                size="large"
                placeholder="请输入账号"
                :prefix-icon="User"
                autocomplete="username"
                maxlength="32"
                :disabled="loading"
              />
            </el-form-item>
            <el-form-item label="密码" prop="password">
              <el-input
                v-model="form.password"
                name="password"
                type="password"
                size="large"
                placeholder="请输入密码"
                :prefix-icon="Lock"
                autocomplete="current-password"
                maxlength="64"
                show-password
                :disabled="loading"
              />
            </el-form-item>
            <div class="form-options">
              <el-checkbox v-model="remember" :disabled="loading">记住账号</el-checkbox>
              <span class="session-hint">登录状态保留 8 小时</span>
            </div>
            <el-button
              class="submit-button"
              type="primary"
              size="large"
              :loading="loading"
              :disabled="loading"
              @click="submit"
            >
              <span>登录控制台</span>
              <el-icon v-if="!loading" class="submit-icon" aria-hidden="true">
                <Right />
              </el-icon>
            </el-button>
          </el-form>

          <div v-if="configLoaded && demoAvailable" class="demo-card">
            <div class="demo-copy">
              <div class="demo-title">
                <span class="demo-dot" aria-hidden="true"></span>
                开发演示账号
              </div>
              <div class="demo-credentials">
                <code>{{ config.demoUsername }}</code>
                <span aria-hidden="true">/</span>
                <code>{{ config.demoPassword }}</code>
              </div>
            </div>
            <el-button link type="primary" :disabled="loading" @click="fillDemo">
              一键填入
            </el-button>
          </div>
          <p v-else-if="configLoaded" class="demo-note">
            账号由部署者通过 Worker 环境变量配置，当前页面不展示任何登录凭据。
          </p>

          <p class="form-foot">密码与 2FA 密钥加密保存；请妥善保管账号密码与部署密钥。</p>
        </div>
        <div class="form-bottom">
          <span>v0.1.0 · 本地开发版</span>
          <span>Cloudflare Workers</span>
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped src="../styles/views/login.css"></style>
