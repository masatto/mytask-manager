import type { AutoBackupStatus } from '../../api/backup.ts'
import type { SystemInfo } from '../../api/system.ts'
import { useAutoBackupStatus, useSystemInfo } from '../../hooks/useBackup.ts'
import { IS_STANDALONE } from '../../standalone/mode.ts'
import { useToast } from '../../toast/useToast.ts'
import styles from './settings.module.css'

type StorageRow = {
  label: string
  path: string | null
  /** path がないときに代わりに出す説明 */
  placeholder?: string
  description: string
}

/** iPad 版：データはすべてこの端末のブラウザの中にある */
const STANDALONE_ROWS: StorageRow[] = [
  {
    label: '① データ本体',
    path: null,
    placeholder: 'この端末のブラウザの中（ホーム画面に追加した Orbit）',
    description:
      'タスクと繰り返しルールの「今のデータ」。Orbit を削除する、Safari の「履歴と Web サイトデータを消去」を行う、などで消えます',
  },
  {
    label: '② 自動バックアップ',
    path: null,
    placeholder: '①と同じ場所',
    description: '毎日1回保存する JSON（直近14日分）。①と一緒に消えるので、端末を失ったときの備えにはなりません',
  },
  {
    label: '③ 手動バックアップ',
    path: null,
    placeholder: '共有メニューで選んだ保存先（「ファイル」アプリ・iCloud Drive・AirDrop など）',
    description: '下の「手動バックアップ」で保存したファイル。端末の外に残せるのはこれだけなので、ときどき保存してください',
  },
]

/** ホーム画面に追加したアプリとして開いているか（Safari のタブではなく） */
function isInstalledApp(): boolean {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia?.('(display-mode: standalone)').matches === true
  )
}

/** Orbit がファイルを置く場所と、それぞれの役割・触ってよいか */
function storageRows(system: SystemInfo, auto: AutoBackupStatus | undefined): StorageRow[] {
  return [
    {
      label: '① データ本体',
      path: system.dataDirectory,
      description:
        'タスクと繰り返しルールの「今のデータ」（mytask.mv.db）と、この画面の設定。アプリが使用中なので触らないでください',
    },
    {
      label: '② 自動バックアップ',
      path: system.backupDirectory,
      description: '毎日1回保存する JSON（直近14日分）。見るのは自由で、消しても①には影響しません',
    },
    {
      label: '③ コピー先',
      path: auto?.mirrorDirectory ?? null,
      placeholder: '未設定（下の「自動バックアップ」で指定できます）',
      description: '②と同じファイルのコピー。この PC が壊れたときの保険です',
    },
    {
      label: '④ ログ',
      path: system.logFile,
      placeholder: '開発用の起動（start-dev.bat）ではファイルに残しません',
      description: 'アプリの動作記録。起動しないときなどに確認します',
    },
    {
      label: '⑤ 手動バックアップ',
      path: null,
      placeholder: 'ブラウザのダウンロード先（ふつうは「ダウンロード」フォルダー）',
      description: '下の「手動バックアップ」で保存したファイル',
    },
  ]
}

/**
 * 保存場所：Orbit がファイルを置く場所と、それぞれの役割・触ってよいかをまとめて示す。
 * 場所ごとの説明を一か所に集め、ほかのカードにはパスを出さない。
 */
export function StorageSection() {
  const system = useSystemInfo()
  const auto = useAutoBackupStatus()
  const { showToast } = useToast()

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      showToast({ message: 'パスをコピーしました' })
    } catch {
      showToast({ message: 'コピーできませんでした' })
    }
  }

  return (
    <section className={styles.card} aria-labelledby="storage-heading">
      <h2 id="storage-heading" className={styles.heading}>
        保存場所
      </h2>
      <p className={styles.description}>Orbit のデータとバックアップは、次の場所に置かれます。</p>
      {IS_STANDALONE && !isInstalledApp() && (
        <p className={`${styles.error} ${styles.installNote}`} role="note">
          ホーム画面に追加して使ってください（共有ボタン →「ホーム画面に追加」）。Safari
          のタブのまま使うと、しばらく開かなかったときにデータが消されることがあります。
        </p>
      )}
      {IS_STANDALONE ? (
        <StorageList rows={STANDALONE_ROWS} onCopy={copyPath} />
      ) : system.isError ? (
        <p className={styles.description}>情報を取得できませんでした</p>
      ) : !system.data ? (
        <p className={styles.description}>読み込み中…</p>
      ) : (
        <StorageList rows={storageRows(system.data, auto.data)} onCopy={copyPath} />
      )}
    </section>
  )
}

function StorageList({ rows, onCopy }: { rows: StorageRow[]; onCopy: (path: string) => void }) {
  return (
    <dl className={styles.storage}>
      {rows.map((row) => (
        <div key={row.label} className={styles.storageRow}>
          <dt>{row.label}</dt>
          <dd>
            <div className={styles.storagePath}>
              {row.path ? (
                <>
                  <code className={styles.path}>{row.path}</code>
                  <button
                    type="button"
                    className={styles.smallButton}
                    onClick={() => onCopy(row.path!)}
                    aria-label={`${row.label}のパスをコピー`}
                  >
                    パスをコピー
                  </button>
                </>
              ) : (
                <span className={styles.meta}>{row.placeholder}</span>
              )}
            </div>
            <p className={styles.storageNote}>{row.description}</p>
          </dd>
        </div>
      ))}
    </dl>
  )
}
