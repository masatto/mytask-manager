import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createBrowserRouter, RouterProvider } from 'react-router'
import { routes } from './routes.tsx'
import { ToastProvider } from './toast/ToastProvider.tsx'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // 開いたままでも、期限切れへの変化や0時に生成された繰り返しタスクが反映されるよう、1分ごとに取り直す
      // （タブが裏にある間は止まり、戻ったときに取り直す）
      refetchInterval: 60_000,
    },
  },
})
// iPad 版は GitHub Pages のサブパス（/mytask-manager/）に置くので、その下で画面を切り替える
const router = createBrowserRouter(routes, { basename: import.meta.env.BASE_URL.replace(/\/$/, '') || '/' })

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>
  )
}
