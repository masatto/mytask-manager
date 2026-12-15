import { defineConfig } from '@playwright/test'

/**
 * iPad 版（サーバーなし）の E2E テスト（npm run e2e:ipad）。
 * PC 版と同じテスト（e2e/）を、/api を画面の中で処理する iPad 版に対して実行し、同じ動きになることを確かめる。
 * データはテストごとのブラウザ（IndexedDB）に入るので、バックエンドは起動しない。
 */
const WEB_PORT = 15174

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  timeout: 30_000,
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    // Windows では Edge を使う（ダウンロード不要）。それ以外は Playwright の Chromium
    channel: process.platform === 'win32' ? 'msedge' : undefined,
    // 入っているブラウザを使うとき（Playwright の版と合わないときなど）は、場所を環境変数で指定する
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npx vite --mode standalone --port ${WEB_PORT} --strictPort`,
    url: `http://localhost:${WEB_PORT}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
