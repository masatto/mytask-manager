/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { copyFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

// 転送先のバックエンドのポート。E2E テストでは普段使いのアプリと衝突しないよう別のポートを指定する
const apiPort = process.env.MYTASK_API_PORT ?? '8080'

/** public/ の中のファイル（Service Worker でキャッシュする） */
function publicFiles(dir = 'public'): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? publicFiles(path) : [relative('public', path).replaceAll('\\', '/')]
  })
}

/**
 * iPad 版（vite build --mode standalone）だけで使うプラグイン。
 * - ホーム画面に追加できるよう、Web アプリのマニフェストと iPad 用の meta タグを入れる
 * - 一度開けばオフラインでも動くよう、画面のファイルをすべてキャッシュする Service Worker を作る
 * - GitHub Pages で /mytask-manager/today などを直接開いても表示できるよう、404.html を index.html と同じにする
 */
function standalonePwa(base: string): Plugin {
  let outDir = 'dist'
  return {
    name: 'orbit-standalone-pwa',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir
    },
    transformIndexHtml(html) {
      return html
        .replace(
          '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
          // maximum-scale=1：入力欄を選んだときに iOS が勝手に拡大しないようにする（指での拡大はできる）
          '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1, viewport-fit=cover" />',
        )
        .replace(
          '</head>',
          [
            `<link rel="manifest" href="${base}manifest.webmanifest" />`,
            `<link rel="apple-touch-icon" href="${base}ipad/apple-touch-icon.png" />`,
            '<meta name="apple-mobile-web-app-capable" content="yes" />',
            '<meta name="mobile-web-app-capable" content="yes" />',
            '<meta name="apple-mobile-web-app-status-bar-style" content="default" />',
            '<meta name="apple-mobile-web-app-title" content="Orbit" />',
            '<meta name="theme-color" content="#ffffff" />',
            '</head>',
          ].join('\n    '),
        )
    },
    generateBundle(_, bundle) {
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.webmanifest',
        source: JSON.stringify(
          {
            name: 'Orbit',
            short_name: 'Orbit',
            description: '自分専用のタスク管理（データはこの端末の中だけに保存）',
            lang: 'ja',
            start_url: base,
            scope: base,
            display: 'standalone',
            background_color: '#ffffff',
            theme_color: '#ffffff',
            icons: [
              { src: `${base}ipad/icon-192.png`, sizes: '192x192', type: 'image/png' },
              { src: `${base}ipad/icon-512.png`, sizes: '512x512', type: 'image/png' },
            ],
          },
          null,
          2,
        ),
      })
      const files = [...Object.keys(bundle), ...publicFiles(), 'index.html', 'manifest.webmanifest'].filter(
        (f, i, all) => !f.endsWith('.map') && all.indexOf(f) === i,
      )
      const version = createHash('sha256').update(files.sort().join('\n')).digest('hex').slice(0, 12)
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: serviceWorker(base, version, files) })
    },
    closeBundle() {
      copyFileSync(join(outDir, 'index.html'), join(outDir, '404.html'))
    },
  }
}

/**
 * オフライン用の Service Worker。
 * - 画面のファイル（名前にハッシュが付く）は、キャッシュにあればそれを使う
 * - ページ（index.html）はネットにつながればそこから取り、つながらなければキャッシュを使う（更新がすぐ届くように）
 * - 新しい版を入れたら古いキャッシュを消す
 * /api へのリクエストは画面の中で処理する（standalone/install.ts）ので、ここには来ない
 */
function serviceWorker(base: string, version: string, files: string[]): string {
  return `// Orbit iPad 版の Service Worker（vite.config.ts で作る）
const CACHE = 'orbit-${version}'
const BASE = ${JSON.stringify(base)}
const FILES = ${JSON.stringify(files.map((f) => base + f))}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('orbit-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) {
    return
  }
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone()
            caches.open(CACHE).then((cache) => cache.put(BASE + 'index.html', copy))
          }
          return response.ok ? response : caches.match(BASE + 'index.html').then((cached) => cached || response)
        })
        .catch(() => caches.match(BASE + 'index.html')),
    )
    return
  }
  event.respondWith(caches.match(request, { ignoreVary: true }).then((cached) => cached || fetch(request)))
})
`
}

export default defineConfig(({ mode }) => {
  const standalone = mode === 'standalone'
  // iPad 版の置き場所（GitHub Pages なら /<リポジトリ名>/）。ORBIT_BASE で変えられる
  const base = standalone ? (process.env.ORBIT_BASE ?? '/') : '/'
  return {
    base,
    plugins: [react(), ...(standalone ? [standalonePwa(base)] : [])],
    define: standalone
      ? {
          'import.meta.env.VITE_APP_VERSION': JSON.stringify(process.env.ORBIT_VERSION ?? 'iPad 版'),
          'import.meta.env.VITE_BUILD_TIME': JSON.stringify(new Date().toISOString()),
        }
      : {},
    server: {
      port: 5173,
      // /api をバックエンドへ転送する。同一オリジンになるのでCORS設定は不要（iPad 版は画面の中で処理するので使わない）
      proxy: standalone
        ? undefined
        : {
            // バックエンドは 127.0.0.1 だけで待ち受けるので、localhost（IPv6 の ::1 になることがある）ではなく明示する
            '/api': `http://127.0.0.1:${apiPort}`,
          },
      // テストでは、AI 用プロンプトの写し（tools/plan-import/PROMPT.md）がアプリのものと同じか読んで確かめる
      fs: process.env.VITEST ? { allow: ['.', '../tools/plan-import'] } : undefined,
    },
    build: {
      // iPad 版は PC 版（backend に組み込む dist）と混ざらないよう別のフォルダーに出す
      outDir: standalone ? 'dist-ipad' : 'dist',
      // 自分の PC から読み込むアプリなので、ファイルを分割しなくてよい（500KB 超の警告を出さない）
      chunkSizeWarningLimit: 1024,
    },
    test: {
      environment: 'jsdom',
      // Testing Library の自動クリーンアップを有効にするために必要
      globals: true,
      setupFiles: ['./src/setupTests.ts'],
      // e2e/ は Playwright で実行するので含めない
      include: ['src/**/*.test.{ts,tsx}'],
    },
  }
})
