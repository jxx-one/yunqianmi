import { computed, ref } from 'vue'

const STORAGE_KEY = 'ui-theme'
const MODES = ['light', 'dark', 'auto']

function readInitialMode() {
  const fromQuery = new URLSearchParams(window.location.search).get('theme')
  if (MODES.includes(fromQuery)) return fromQuery
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (MODES.includes(stored)) return stored
  } catch {
    // localStorage 不可用时退回浅色
  }
  return 'light'
}

const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
const mode = ref(readInitialMode())
const systemDark = ref(mediaQuery.matches)
const isDark = computed(
  () => mode.value === 'dark' || (mode.value === 'auto' && systemDark.value),
)

function applyTheme() {
  const root = document.documentElement
  const dark = isDark.value
  root.dataset.theme = dark ? 'dark' : 'light'
  root.dataset.themeMode = mode.value
  root.classList.toggle('dark', dark)
}

export function setThemeMode(next) {
  if (!MODES.includes(next)) return
  mode.value = next
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch {
    // 忽略存储异常，仅本次会话生效
  }
  applyTheme()
}

function cycleTheme() {
  const next =
    mode.value === 'light' ? 'dark' : mode.value === 'dark' ? 'auto' : 'light'
  setThemeMode(next)
}

mediaQuery.addEventListener('change', (event) => {
  systemDark.value = event.matches
  if (mode.value === 'auto') applyTheme()
})

window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY && MODES.includes(event.newValue)) {
    mode.value = event.newValue
    applyTheme()
  }
})

applyTheme()

export function useTheme() {
  return { mode, isDark, systemDark, setMode: setThemeMode, cycle: cycleTheme }
}
