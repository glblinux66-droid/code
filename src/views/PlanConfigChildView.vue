<script setup>
/* 方案配置子窗口入口：接收 ?iid=&tk=，回读静态渠化并装配方案配置面板。
 * 任何子系统均可通过 ws-adapter 的 openPlanConfigPanel 打开本路由。 */
import { ref, onMounted } from 'vue'
import PlanConfigPanel from '../components/PlanConfigPanel.vue'
import { initPlanConfigChild } from '../utils/ws-adapter'

const iid = ref('')
const name = ref('')
const staticData = ref(null)

onMounted(() => {
  const init = initPlanConfigChild()
  iid.value = init.iid
  name.value = init.name || (init.iid ? '路口 ' + init.iid : '')
  staticData.value = init.staticData
  if (name.value) document.title = name.value + ' - 方案配置'
})
</script>

<template>
  <PlanConfigPanel v-if="iid" :iid="iid" :panel-name="name" :static-data="staticData" />
  <div v-else class="miss">缺少路口参数（iid）</div>
</template>

<style>
html, body { margin: 0; padding: 0; overflow: hidden; background: #041624; }
</style>

<style scoped>
.miss {
  height: 100vh; display: flex; align-items: center; justify-content: center;
  color: #8eacbf; font-size: 14px;
  background: linear-gradient(180deg, #072238, #041624 55%, #031018);
}
</style>
