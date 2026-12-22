import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

export default defineConfig(({ mode, command }) => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { PORT } = command === 'serve' ? loadEnv(mode, root, 'PORT') : {};
  const target = 'http://localhost:' + (PORT || 3000);
  return {
    plugins: [react(), tailwindcss()],
    server: {
      proxy: {
        '/api': { target, changeOrigin: true },
        '/ws': { target, ws: true, changeOrigin: true },
      },
    },
  };
});
