import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { App } from './App.tsx'
import { IS_STANDALONE } from './standalone/mode.ts'
import { setupStandalone } from './standalone/setup.ts'

// iPad 版は、画面が /api に問い合わせる前に、端末の中で受け答えする仕組みを用意する
// （PC 版のビルドでは IS_STANDALONE が false に置き換わり、この処理は含まれない）
if (IS_STANDALONE) {
  setupStandalone()
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
