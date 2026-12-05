import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  test: {
    root: '.',
    include: ['test/**/*.test.ts'],
  },
} as Parameters<typeof defineConfig>[0]);
