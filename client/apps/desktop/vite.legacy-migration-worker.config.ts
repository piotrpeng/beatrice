import { defineConfig } from 'vite';

// Resolve the desktop SQLite worker's dependencies for Node.
export default defineConfig({
  resolve: {
    conditions: ['node'],
    mainFields: ['module', 'jsnext:main', 'jsnext'],
  },
  build: {
    rollupOptions: { external: ['better-sqlite3'] },
  },
});
