<script setup>
import { computed } from 'vue'
import { Sunny, Moon, Monitor } from '@element-plus/icons-vue'
import { useTheme } from '../composables/useTheme.js'

const { mode, cycle } = useTheme()

const icon = computed(() => {
  if (mode.value === 'light') return Sunny
  if (mode.value === 'dark') return Moon
  return Monitor
})

const ariaLabel = computed(() => {
  if (mode.value === 'light') return '当前为浅色模式'
  if (mode.value === 'dark') return '当前为深色模式'
  return '当前跟随系统主题'
})

const tooltip = computed(() => {
  if (mode.value === 'light') return '浅色模式（点击切深色）'
  if (mode.value === 'dark') return '深色模式（点击切自动）'
  return '跟随系统（点击切浅色）'
})
</script>

<template>
  <el-tooltip :content="tooltip" placement="bottom" :show-after="300">
    <button
      type="button"
      class="icon-button theme-toggle"
      :aria-label="ariaLabel"
      :title="tooltip"
      @click="cycle"
    >
      <el-icon><component :is="icon" /></el-icon>
    </button>
  </el-tooltip>
</template>

<style scoped>
.theme-toggle {
  color: var(--text-2);
}
</style>
