import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { simulatedScenarios } from './dev/replayScenarios';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Resolve the Node-only factory here. Only plain synthetic inputs reach the browser.
  define: { __REPLAY_SCENARIOS__: JSON.stringify(simulatedScenarios()) },
  server: {
    proxy: {
      '/api/': {
        target: 'http://127.0.0.1:3002',
        changeOrigin: true,
        rewrite: path => path.slice(4),
      },
    },
    host: '127.0.0.1',
    strictPort: true,
    fs: { allow: ['.', fileURLToPath(new URL('../shared', import.meta.url))] },
  },
  preview: { host: '127.0.0.1', strictPort: true },
});
