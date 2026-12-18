<script setup>
import { RouterView } from 'vue-router'
import ConnLostOverlay from './components/ConnLostOverlay.vue'
</script>

<template>
  <RouterView />
  <!-- center 连接意外断开：全局锁定遮罩 + 5 秒倒计时退出（见 ConnLostOverlay） -->
  <ConnLostOverlay />
</template>
