import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [vue()],
  optimizeDeps: {
    exclude: ['maplibre-gl'],
  },
  build: {
    rolldownOptions: {
      output: {
        /* 在线态/上载 WS 客户端为多子系统共享模块：拆独立 chunk，避免被并入单一
           懒加载路由 chunk 导致另一路由的跨 chunk 引用丢失（rolldown 已知问题） */
        advancedChunks: {
          groups: [
            { name: 'inter-status', test: /[\\/]utils[\\/]interStatus/ },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      '/captcha': {
        target: 'http://192.168.1.100:12345',
        changeOrigin: true,
      },
      '/login': {
        target: 'http://192.168.1.100:12345',
        changeOrigin: true,
      },
      '/logout': {
        target: 'http://192.168.1.100:12345',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://192.168.1.100:12345',
        changeOrigin: true,
      },
      /* 路口在线态推送 WebSocket（协议 9.4，center Web 接入 12345，任意路径可升级） */
      '/wspush': {
        target: 'http://192.168.1.100:12345',
        changeOrigin: true,
        ws: true,
      },
      '/map': {
        target: 'http://192.168.1.100:8080',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/map/, ''),
      },
    },
  },
})
