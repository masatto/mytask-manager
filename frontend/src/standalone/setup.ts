import { installLocalApi, requestPersistentStorage } from './install.ts'
import { indexedDbPersistence } from './store.ts'

/**
 * iPad 版（サーバーなし）の起動処理。画面を描く前に呼ぶ。
 * - /api へのリクエストを端末の中で処理するようにする（データは IndexedDB）
 * - ブラウザにデータを消さないよう頼む
 * - オフラインでも開けるよう、Service Worker を登録する
 */
export function setupStandalone() {
  installLocalApi(indexedDbPersistence(), {
    version: import.meta.env.VITE_APP_VERSION ?? 'iPad',
    buildTime: import.meta.env.VITE_BUILD_TIME ?? null,
  })
  void requestPersistentStorage()
  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((e) => {
        console.warn('Service Worker を登録できませんでした', e)
      })
    })
  }
}
