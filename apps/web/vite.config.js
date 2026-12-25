import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Writes dist/sw.js from src/sw.js, with the list of built files and a version that changes
// whenever one of them, or the worker itself, does.
function serviceWorker() {
  let dist;
  return {
    name: 'krikbuzz-service-worker',
    apply: 'build',
    configResolved(config) {
      dist = path.resolve(config.root, config.build.outDir);
    },
    // After the bundle is written and public/ is copied, so that dist is complete.
    closeBundle() {
      const source = fs.readFileSync(new URL('./src/sw.js', import.meta.url), 'utf8');
      const names = fs
        .readdirSync(dist, { recursive: true })
        .map((name) => name.replaceAll('\\', '/'))
        .filter((name) => name !== 'sw.js' && fs.statSync(path.join(dist, name)).isFile())
        .sort();
      const hash = createHash('sha256').update(source);
      for (const name of names) hash.update(name).update(fs.readFileSync(path.join(dist, name)));
      // The browser keeps imported scripts with the worker itself.
      const files = names.filter((name) => name !== 'sw-push.js').map((name) => '/' + name);
      const [first, ...rest] = source.split('\n');
      const added = [
        'const VERSION = ' + JSON.stringify(hash.digest('hex').slice(0, 12)) + ';',
        'const FILES = ' + JSON.stringify(files) + ';',
      ];
      fs.writeFileSync(path.join(dist, 'sw.js'), [first, ...added, ...rest].join('\n'));
    },
  };
}

export default defineConfig(({ mode, command }) => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { PORT } = command === 'serve' ? loadEnv(mode, root, 'PORT') : {};
  const target = 'http://localhost:' + (PORT || 3000);
  return {
    plugins: [react(), tailwindcss(), serviceWorker()],
    server: {
      proxy: {
        '/api': { target, changeOrigin: true },
        '/ws': { target, ws: true, changeOrigin: true },
      },
    },
  };
});
