import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// 前端构建配置：产物输出到 dist/，由 Flask 同源托管
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': resolve(__dirname, './src') },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    // 开发时把 API 转发到 Flask，避免跨域
    proxy: {
      '/api': 'http://127.0.0.1:5566',
    },
  },
});
