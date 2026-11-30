import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `vite build` builds the browser UI served by the Folio server (dist/).
// `vite build --mode ios` builds the iOS app bundle with the on-device core (dist-ios/).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:4300', changeOrigin: false } },
  },
  build: {
    outDir: mode === 'ios' ? 'dist-ios' : 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
    target: mode === 'ios' ? 'safari16' : 'es2022',
  },
  optimizeDeps: { exclude: ['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync'] },
  worker: { format: 'es' },
}));
