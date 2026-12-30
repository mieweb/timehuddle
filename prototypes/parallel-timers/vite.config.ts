import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

const repo = path.resolve(__dirname, '../..');

// A standalone build of the prototype: relative asset paths so the built
// folder can be hosted anywhere as plain files.
export default defineConfig({
  root: __dirname,
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@ui': path.join(repo, 'src/ui'),
      '@lib': path.join(repo, 'src/lib'),
    },
  },
  server: { port: 3300, strictPort: true },
  build: { outDir: path.join(__dirname, 'dist'), emptyOutDir: true, chunkSizeWarningLimit: 4000 },
});
