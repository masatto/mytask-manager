/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** '1' なら iPad 版（サーバーなし）としてビルドする（vite build --mode standalone） */
  readonly VITE_STANDALONE?: string
  /** iPad 版の「このアプリについて」に出すバージョンとビルド日時（vite.config.ts で埋め込む） */
  readonly VITE_APP_VERSION?: string
  readonly VITE_BUILD_TIME?: string
}
