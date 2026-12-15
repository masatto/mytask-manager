import { useState } from 'react'
import { Outlet, useLocation } from 'react-router'
import { AreaProvider } from '../areas/AreaContext.tsx'
import { useDayChange } from '../hooks/useDayChange.ts'
import { useGlobalShortcuts } from '../hooks/useGlobalShortcuts.ts'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { Sidebar } from './Sidebar.tsx'
import styles from './Layout.module.css'

export function Layout() {
  useGlobalShortcuts()
  // 日付が変わったら、各画面を「今日」で作り直させる（key に入れる）
  const day = useDayChange()
  const { pathname } = useLocation()
  // 狭い画面（iPad の Split View など）では、サイドバーを隠して「メニュー」から開く。
  // 開いたときのページを覚えておき、別のページに移ったら閉じた扱いにする
  const [menuOpenedAt, setMenuOpenedAt] = useState<string | null>(null)
  const menuOpen = menuOpenedAt === pathname
  const setMenuOpen = (open: boolean) => setMenuOpenedAt(open ? pathname : null)

  return (
    <AreaProvider>
      <div className={menuOpen ? `${styles.layout} ${styles.menuOpen}` : styles.layout}>
        <div className={styles.topBar}>
          <button
            type="button"
            className={styles.menuButton}
            aria-expanded={menuOpen}
            aria-controls="main-menu"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            ☰ メニュー
          </button>
        </div>
        <div id="main-menu" className={styles.sidebarSlot}>
          <Sidebar />
        </div>
        {menuOpen && <div className={styles.backdrop} onClick={() => setMenuOpen(false)} aria-hidden="true" />}
        <main className={styles.main}>
          {/* ページを移ればエラー表示を解除する */}
          <ErrorBoundary key={pathname}>
            <div key={day} className={styles.page}>
              <Outlet />
            </div>
          </ErrorBoundary>
        </main>
      </div>
    </AreaProvider>
  )
}
