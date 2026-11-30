/* global process -- this file runs in Node, not the browser */
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

const BACKEND_URL_VARIABLES = [
  'VITE_API_BASE_URL',
  'VITE_WS_BASE_URL',
  'VITE_WATERMARK_API_URL',
  'VITE_CONFIDENTIALITY_CHAIN_API_URL',
]

// The page's content security policy. Scripts and audio worklets load only
// from this site, styles and fonts also from Google Fonts, shared files are
// shown only from blob: URLs, and the page may connect only to this site and
// the backends this build is configured with, so an injected script can
// neither run from elsewhere nor send the token or keys anywhere else.
export const contentSecurityPolicy = (env) => {
  const backends = BACKEND_URL_VARIABLES.flatMap((name) => {
    try {
      return [new URL(env[name]).origin]
    } catch {
      return []
    }
  })
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' blob:",
    "media-src 'self' blob:",
    ["connect-src 'self'", ...new Set(backends)].join(' '),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ')
}

// Added to the built index.html only: the dev server's React refresh needs
// an inline script, which this policy blocks.
const contentSecurityPolicyPlugin = (policy) => ({
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
      injectTo: 'head-prepend',
    },
  ],
})

export default defineConfig(({ mode }) => ({
  plugins: [
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler']],
      },
    }),
    contentSecurityPolicyPlugin(contentSecurityPolicy(loadEnv(mode, process.cwd(), 'VITE_'))),
  ],
}))
