import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

// One process for development: `pnpm dev` also starts the Flask service (app/server.py) and stops it
// on exit. Set QS_API to use a service that is already running instead.
const PORT = Number(process.env.QS_API_PORT ?? 8770)
const API = process.env.QS_API ?? `http://127.0.0.1:${PORT}`
const ROOT = resolve(import.meta.dirname, '..')

function flask(): Plugin {
  let child: ChildProcess | null = null
  return {
    name: 'quantum-sculpting-service',
    apply: 'serve',
    configureServer(server) {
      if (process.env.QS_API) return
      const py = [resolve(ROOT, '.venv/bin/python'), resolve(ROOT, '.venv/Scripts/python.exe')].find(existsSync) ?? 'python3'
      child = spawn(py, [resolve(ROOT, 'app/server.py'), '--port', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] })
      child.on('exit', (code) => code && server.config.logger.error(`[service] exited with ${code}`))
      const stop = () => { child?.kill(); child = null }
      server.httpServer?.on('close', stop)
      process.on('exit', stop)
      process.on('SIGINT', () => { stop(); process.exit() })
      process.on('SIGTERM', () => { stop(); process.exit() })
    },
  }
}

export default defineConfig(({ command }) => ({
  plugins: [react(), flask()],
  // the website runs the service in the visitor's browser (src/engine/); QS_BROWSER=1 tries that locally
  define: process.env.QS_SITE || process.env.QS_BROWSER ? { 'import.meta.env.VITE_QS_BROWSER': JSON.stringify('1') } : {},
  worker: { format: 'es' },
  // the service serves the build from app/static/studio/ at / (assets under /studio/); a build for the
  // website (QS_SITE=1, `pnpm build:site`) stands alone at the root of its domain, in web/dist
  // (QS_BASE: the site under a path, e.g. /QPE/ on GitHub Pages)
  base: command === 'build' && !process.env.QS_SITE ? '/studio/' : process.env.QS_BASE ?? '/',
  build: process.env.QS_SITE ? { outDir: 'dist', emptyOutDir: true } : { outDir: '../app/static/studio', emptyOutDir: true },
  server: {
    // the engine bundles the service's own files from ../app
    fs: { allow: ['..'] },
    proxy: {
      // the service rejects cross-origin requests, so the proxy rewrites Origin to its own host
      '/api': {
        target: API,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (req) => {
            if (req.getHeader('origin')) req.setHeader('origin', API)
          })
        },
      },
    },
  },
}))
