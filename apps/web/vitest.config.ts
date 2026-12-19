import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    /*
      默认 5s 在整机满载（全量测试并发 + 其它进程）时不够：设置弹窗要挂三组区块并
      等 MSW 回包，实测在 CPU 被占满时可超过 5s（单独跑/低并发均通过）。把上限
      抬到 15s，只放宽「多久算超时」，不让本来快的用例变慢。
    */
    testTimeout: 15_000,
  },
})
