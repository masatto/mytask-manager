import { LocalServer, type SystemInfoSource } from './server.ts'
import type { Persistence } from './store.ts'

/**
 * fetch を差し替え、/api へのリクエストを端末の中の LocalServer で処理する。
 * 画面のコード（api/*.ts）はサーバー版とまったく同じものを使える。/api 以外はそのままネットワークへ送る。
 */
export function installLocalApi(persistence: Persistence, system: SystemInfoSource): LocalServer {
  const server = new LocalServer(persistence, system)
  const originalFetch = globalThis.fetch.bind(globalThis)

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null
    const url = new URL(request ? request.url : String(input), location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return originalFetch(input, init)
    }
    const method = init?.method ?? request?.method ?? 'GET'
    const body = await readBody(init?.body ?? null, request)
    const result = await server.handle(method, url.pathname.slice('/api'.length) + url.search, body)
    const headers = new Headers(result.headers)
    if (result.status === 204 || result.body === null) {
      return new Response(null, { status: result.status, headers })
    }
    headers.set('Content-Type', 'application/json')
    return new Response(JSON.stringify(result.body), { status: result.status, headers })
  }

  return server
}

async function readBody(body: BodyInit | null, request: Request | null): Promise<string | null> {
  if (body === null) {
    return request ? (await request.text()) || null : null
  }
  if (typeof body === 'string') {
    return body
  }
  return new Response(body).text()
}

/**
 * ブラウザにデータを消さないよう頼む（容量が足りなくなったときに自動で消されないように）。
 * ホーム画面に追加した Web アプリでは、Safari は許可しやすい。
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}
