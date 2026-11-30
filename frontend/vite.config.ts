import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

// El número de versión del APK vive solo en android/app/build.gradle: la web lo lee de ahí al compilar,
// así la cabecera X-App-Version-Code nunca se queda atrás de la versión real.
const versionCode = Number(/versionCode\s+(\d+)/.exec(readFileSync('android/app/build.gradle', 'utf8'))?.[1] ?? 0)

// https://vite.dev/config/
// La demo (demo.html + respuestas grabadas) es un recorrido para la web: no viaja dentro del APK.
export default defineConfig(({ mode }) => {
  const input: Record<string, string> = { main: 'index.html' }
  if (mode !== 'android') input.demo = 'demo.html'
  return {
    plugins: [react()],
    define: { __APP_VERSION_CODE__: JSON.stringify(versionCode) },
    build: { rollupOptions: { input } },
  }
})
