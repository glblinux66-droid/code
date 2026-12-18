<script setup>
/* 路口渠化图子窗口入口：接收 ?iid=&tk=，回读静态渠化并装配面板。
 * 任何子系统均可通过 ws-adapter 的 openIntersectionPanel 打开本路由。 */
import { ref, onMounted } from 'vue'
import IntersectionPanel from '../components/IntersectionPanel.vue'
import { initChild, onChildDynamic } from '../utils/ws-adapter'

const iid = ref('')
const name = ref('')
const staticData = ref(null)

onMounted(() => {
  const init = initChild()
  iid.value = init.iid
  name.value = init.name || (init.iid ? '路口 ' + init.iid : '')
  staticData.value = init.staticData
  if (name.value) document.title = name.value
  /* 主窗口复用窗口时热更新 */
  onChildDynamic((d) => {
    if (!d || !d.__init) return
    if (d.name) {
      name.value = d.name
      document.title = d.name
    }
    if (d.staticData) staticData.value = d.staticData
  })
})
</script>

<template>
  <IntersectionPanel v-if="iid" :iid="iid" :panel-name="name" :static-data="staticData" />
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
