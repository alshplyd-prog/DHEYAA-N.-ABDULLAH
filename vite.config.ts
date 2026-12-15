import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(() => {
  const rawSeq = process.env.GITHUB_RUN_NUMBER || process.env.APP_BUILD_SEQUENCE || '0';
  const parsedSeq = Number.parseInt(String(rawSeq).trim(), 10);
  const appBuildSequence = Number.isFinite(parsedSeq) && parsedSeq > 0 ? parsedSeq : 0;
  const appVersion =
    (process.env.APP_VERSION || '').trim() ||
    (appBuildSequence > 0 ? `${appBuildSequence}.0` : '1.0.0');

  return {
    base: './',
    define: {
      __APP_BUILD_SEQUENCE__: JSON.stringify(appBuildSequence),
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      hmr: false,
      watch: null,
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
    },
  };
});


