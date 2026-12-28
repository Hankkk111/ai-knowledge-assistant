import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Backend that `npm run dev` proxies API calls to (the Express server from
// `npm run dev` in the repo root). Override with API_PROXY_TARGET. The value
// is trimmed, like VITE_API_BASE in src/api.ts: a trailing space or newline
// from an .env file or shell script would otherwise make every proxied
// request fail with an invalid-URL error, and a value of only whitespace
// counts as unset.
const apiProxyTarget = process.env.API_PROXY_TARGET?.trim() || 'http://localhost:3000'

const apiProxy = {
  '/chat': apiProxyTarget,
  '/health': apiProxyTarget,
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: apiProxy,
  },
  // `vite preview` does not use server.proxy. A build made with an empty
  // VITE_API_BASE calls relative paths, so without this its /chat requests
  // reached the preview server itself and every question failed with a 404.
  preview: {
    proxy: apiProxy,
  },
})
