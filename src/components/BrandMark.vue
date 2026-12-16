<script setup>
import { computed } from 'vue'

const props = defineProps({
  size: { type: Number, default: 36 },
})

const radius = computed(() => Math.round(props.size * 0.28))
const boxStyle = computed(() => ({
  width: `${props.size}px`,
  height: `${props.size}px`,
  borderRadius: `${radius.value}px`,
}))
</script>

<template>
  <div class="brand-mark" :style="boxStyle" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none">
      <path
        d="M12 3.1 19 6v5.2c0 4.3-2.7 7.5-7 9.5-4.3-2-7-5.2-7-9.5V6l7-2.9Z"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linejoin="round"
      />
      <path
        d="M8.6 12.2c1.1 0 1.8 2.1 2.8 2.1 1.1 0 1.5-3.8 3-3.8.8 0 1.2 1.3 1.4 2.4"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </div>
</template>

<style scoped>
.brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  background: var(--grad);
  color: var(--on-primary);
  box-shadow: var(--shadow-1);
}
.brand-mark svg {
  width: 68%;
  height: 68%;
}
</style>
