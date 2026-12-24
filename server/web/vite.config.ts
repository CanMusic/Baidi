import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  base: './',
  plugins: [react(), tailwind()],
  build: {
    rollupOptions: {
      input: ['index.html', 'player.html'].map(file => fileURLToPath(new URL(file, import.meta.url))),
    },
  },
  server: {
    proxy: {
      '/api': { target: 'http://localhost:8080' },
    },
  },
})
