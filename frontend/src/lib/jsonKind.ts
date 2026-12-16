/**
 * 貼り付けたり選んだりした JSON が、どちらの取り込み用かを見分ける。
 * - backup：設定の「JSONをインポート」で読む Orbit のバックアップ（format と version を持つ）
 * - plan：Plan（計画の取り込み）に貼り付ける、AI が作った JSON（format を持たず、tasks か rules を持つ）
 * 取り違えると、バックアップのサブタスクが親タスクとして登録されるなど、思わぬ結果になるので、取り込む前に止める。
 */
export type JsonKind = 'backup' | 'plan' | 'other'

export const BACKUP_FORMAT = 'mytask-manager-backup'

export function jsonKind(value: unknown): JsonKind {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return 'other'
  }
  const o = value as Record<string, unknown>
  if (o.format === BACKUP_FORMAT) {
    return 'backup'
  }
  if (!('format' in o) && (Array.isArray(o.tasks) || Array.isArray(o.rules))) {
    return 'plan'
  }
  return 'other'
}

export const PLAN_JSON_IN_BACKUP =
  'これは計画の取り込み用の JSON（AI が作ったもの）です。サイドバーの「Plan」に貼り付けて取り込んでください'

export const BACKUP_JSON_IN_PLAN =
  'これは Orbit のバックアップファイルです。計画の取り込みには使えません。データを戻すときは、設定の「JSONをインポート」から読み込んでください'
