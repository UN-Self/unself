// SPDX-License-Identifier: AGPL-3.0-only
import vue from '@vitejs/plugin-vue'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const HERE = dirname(fileURLToPath(import.meta.url))
const MODULE_ORIGIN = process.env.UNSELF_MODULE_ORIGIN ?? 'http://127.0.0.1:8787'

/** dev-shim 只在开发态用，构建产物里删掉（照 chat：假 token 页不该发布）。 */
function excludeDevShimFromBuild(): Plugin {
  return {
    name: 'unself-exclude-dev-shim',
    closeBundle() {
      rmSync(join(HERE, '..', 'assets', 'dev-shim.html'), { force: true })
    },
  }
}

export default defineConfig({
  // 壳把模块挂在 /m/<id>/ 下，资源必须走相对路径，否则根路径下 404
  base: './',
  plugins: [vue(), excludeDevShimFromBuild()],
  server: {
    port: 5175,
    strictPort: true,
    // 联调：页面同源请求 /api 由 vite 转发到本地模块入口（默认 wrangler 的 8787；
    // 自托管 node 入口默认 8793，用 UNSELF_MODULE_ORIGIN 指过去）
    proxy: {
      '/api': { target: MODULE_ORIGIN, changeOrigin: false },
      '/feed/': { target: MODULE_ORIGIN, changeOrigin: false },
    },
  },
  build: {
    // 产物落模块包 assets/ 根（index.html 直下）：装配器只搬 assets/**，wrapper 对
    // 「/」先取 assets/index.html，404 才回落 Hono 占位页（评审 #1；对齐 chat 先例）
    outDir: '../assets',
    emptyOutDir: true,
  },
})
