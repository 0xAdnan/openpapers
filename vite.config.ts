import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { assetsInlineLimit: 0 },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3001',
      ...(process.env.GOTRUE_INTERNAL_URL
        ? {
            '/auth/v1': {
              target: process.env.GOTRUE_INTERNAL_URL,
              changeOrigin: true,
              rewrite: p => p.replace(/^\/auth\/v1/, ''),
            },
          }
        : {}),
    },
  },
});
