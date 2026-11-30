import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
// La demo (demo.html + respuestas grabadas) es un recorrido para la web: no viaja dentro del APK.
export default defineConfig(({ mode }) => {
  const input: Record<string, string> = { main: 'index.html' }
  if (mode !== 'android') input.demo = 'demo.html'
  return {
    plugins: [react()],
    build: { rollupOptions: { input } },
  }
})
