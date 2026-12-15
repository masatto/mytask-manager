import type { Page } from '@playwright/test'

/** テスト間でタイトルが重ならないようにする（E2E は1つのDBを共有するため） */
export function unique(title: string): string {
  return `${title}-${Date.now().toString(36)}`
}

/** 現在表示中のビューのクイック追加でタスクを登録する */
export async function quickAdd(page: Page, title: string) {
  const input = page.getByRole('textbox', { name: 'タスクを追加' })
  await input.fill(title)
  await input.press('Enter')
  await page.getByRole('button', { name: title, exact: true }).waitFor()
}

export const taskPanel = (page: Page) => page.getByRole('complementary', { name: 'タスク詳細' })
export const rulePanel = (page: Page) => page.getByRole('complementary', { name: '繰り返しルールの編集' })

/**
 * 画面から API を呼ぶ（テストの準備用）。画面の fetch を使うので、PC 版ではバックエンドに、
 * iPad 版（サーバーなし）では画面の中の処理に届く。呼ぶ前にアプリのページを開いておくこと。
 */
export async function callApi(
  page: Page,
  method: string,
  path: string,
  data?: unknown,
): Promise<{ ok: boolean; body: unknown }> {
  return page.evaluate(
    async ({ method, path, data }) => {
      const response = await fetch(`/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      })
      return { ok: response.ok, body: await response.json().catch(() => null) }
    },
    { method, path, data },
  )
}
