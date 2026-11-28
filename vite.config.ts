import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 纯本地应用：构建为静态资源即可，后台服务不是运行前提
export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
  },
});
