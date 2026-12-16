import { useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { ApiRequestError } from '../api/client.ts'
import { importPlan, type PlanImportResult, type PlanImportRow, type PlanImportRuleRow } from '../api/planImport.ts'
import { useAreas } from '../areas/useAreas.ts'
import { PageTitle } from '../components/PageTitle.tsx'
import { formatDate, todayKey } from '../lib/date.ts'
import { estimateOverrun, formatEstimate, sumEstimates } from '../lib/estimate.ts'
import { buildPlanPrompt } from '../lib/planPrompt.ts'
import { describePattern } from '../lib/recurrence.ts'
import { readPlanText, type ParsedPlan } from '../lib/planText.ts'
import { useToast } from '../toast/useToast.ts'
import { PAGE_TITLES } from '../views.ts'
import styles from './PlanImportPage.module.css'

/** 確認（dryRun）が済んだ計画。preview は登録する内容と飛ばす内容 */
type Checked = { plan: ParsedPlan; preview: PlanImportResult }

/** 件数の表示。繰り返しが無ければ「2件」、あれば「タスク2件・繰り返し1件」 */
function countLabel(tasks: number, rules: number): string {
  if (rules === 0) {
    return `${tasks}件`
  }
  return tasks === 0 ? `繰り返し${rules}件` : `タスク${tasks}件・繰り返し${rules}件`
}

/** ボタンとトーストの文言。「2件を登録」「1件を登録・3件を更新」「3件を更新」 */
function actionLabel(result: PlanImportResult): string {
  const register = `${countLabel(result.created, result.rulesCreated)}を登録`
  if (result.updated === 0) {
    return register
  }
  const update = `${result.updated}件を更新`
  return result.created + result.rulesCreated === 0 ? update : `${register}・${update}`
}

/** 登録・更新する親タスクの目安の合計（親に無ければサブタスクの合計）と、最後の期限 */
function planTotals(rows: PlanImportRow[]): { minutes: number | null; lastDue: string | null } {
  let minutes: number | null = null
  let lastDue: string | null = null
  for (const row of rows) {
    if (row.action === 'SKIP_DUPLICATE') {
      continue
    }
    const estimate = row.estimateMinutes ?? sumEstimates(row.subtasks)
    if (estimate !== null) {
      minutes = (minutes ?? 0) + estimate
    }
    if (row.dueDate !== null && (lastDue === null || row.dueDate > lastDue)) {
      lastDue = row.dueDate
    }
  }
  return { minutes, lastDue }
}

function serverErrors(error: unknown): string[] {
  if (error instanceof ApiRequestError && error.fieldErrors.length > 0) {
    return error.fieldErrors.map((e) => `${e.field}：${e.message}`)
  }
  return [error instanceof ApiRequestError ? error.message : '確認できませんでした。Orbit が動いているか確かめてください']
}

/**
 * S6 計画の取り込み（screen-design 8.2）。
 * プロンプトをコピーしてチャットAIで作業分割し、出てきた JSON を貼り付けて、確認してから登録する。
 */
export function PlanImportPage() {
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const { areas, areaId: currentAreaId } = useAreas()
  const textId = useId()
  const areaSelectId = useId()
  const [text, setText] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [checked, setChecked] = useState<Checked | null>(null)
  const [areaId, setAreaId] = useState<number | null>(null)
  const [areaNotice, setAreaNotice] = useState<string | null>(null)
  // サブタスクに期限が無いと、遅れても親の期限まで気づけないので、既定で割り振る
  const [scheduleSubtasks, setScheduleSubtasks] = useState(true)
  // 再計画のとき：同じタイトルの未完了の親タスクを、飛ばさずに更新する（既定は飛ばす）
  const [updateExisting, setUpdateExisting] = useState(false)
  const [busy, setBusy] = useState(false)

  const prompt = buildPlanPrompt({ areaNames: areas.map((a) => a.name), today: todayKey() })

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(prompt)
      showToast({ message: 'プロンプトをコピーしました。チャットAIに貼り付けてください' })
    } catch {
      showToast({ message: 'コピーできませんでした。「プロンプトを見る」から選択してコピーしてください' })
    }
  }

  /** JSON の area（名前）を、今あるエリアに当てはめる。見つからなければ選んでいるエリアにして知らせる */
  const resolveArea = (name: string | null): number | null => {
    if (name === null) {
      setAreaNotice(null)
      return null
    }
    const match = areas.find((a) => a.name.toLowerCase() === name.toLowerCase())
    if (match) {
      setAreaNotice(null)
      return match.id
    }
    setAreaNotice(`「${name}」というエリアはありません。登録先を選んでください`)
    return currentAreaId
  }

  const check = async () => {
    setChecked(null)
    const result = readPlanText(text)
    if (!result.ok) {
      setErrors(result.errors)
      return
    }
    const resolved = resolveArea(result.plan.areaName)
    setBusy(true)
    try {
      const preview = await importPlan(
        { areaId: resolved, scheduleSubtasks, updateExisting, tasks: result.plan.tasks, rules: result.plan.rules },
        true,
      )
      setErrors([])
      setAreaId(resolved)
      setChecked({ plan: result.plan, preview })
    } catch (error) {
      setErrors(serverErrors(error))
    } finally {
      setBusy(false)
    }
  }

  const register = async (target: Checked) => {
    setBusy(true)
    try {
      const result = await importPlan(
        { areaId, scheduleSubtasks, updateExisting, tasks: target.plan.tasks, rules: target.plan.rules },
        false,
      )
      await queryClient.invalidateQueries()
      const skipped = result.skipped + result.rulesSkipped
      showToast({
        message:
          skipped > 0
            ? `${actionLabel(result)}しました（同じタイトルの${skipped}件は飛ばしました）`
            : `${actionLabel(result)}しました`,
      })
      setText('')
      setChecked(null)
      setAreaNotice(null)
    } catch (error) {
      setErrors(serverErrors(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <PageTitle {...PAGE_TITLES.plan} showArea={false} />
      <p className={styles.lead}>
        チャットAI（ChatGPT など）と相談して計画を作り、その結果をまとめてタスクに登録します。
      </p>

      <section className={styles.card} aria-labelledby="plan-prompt-heading">
        <h2 id="plan-prompt-heading" className={styles.heading}>
          1. プロンプトをAIに渡す
        </h2>
        <p className={styles.description}>
          コピーしてチャットAIに貼り付けると、目標・今のレベル・使える時間・教材などを少しずつ聞いてきます。
          AI が計画を表で見せるので、よければ「OK」と返すと JSON が出てきます。
          見直すときは、Progress の「AI に渡す用にコピー」も一緒に貼ります。
        </p>
        <div className={styles.row}>
          <button type="button" className={styles.button} onClick={copyPrompt}>
            プロンプトをコピー
          </button>
        </div>
        <details className={styles.details}>
          <summary>プロンプトを見る</summary>
          <pre className={styles.prompt}>{prompt}</pre>
        </details>
      </section>

      <section className={styles.card} aria-labelledby="plan-json-heading">
        <h2 id="plan-json-heading" className={styles.heading}>
          2. AIが出したJSONを貼り付ける
        </h2>
        <label htmlFor={textId} className={styles.description}>
          コードブロックの前後の説明文ごと貼り付けても読めます。
        </label>
        <textarea
          id={textId}
          className={styles.textarea}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            // 書き換えたら、前の確認結果は使えない
            setChecked(null)
          }}
          rows={10}
          spellCheck={false}
          placeholder='{ "area": "…", "tasks": [ … ], "rules": [ … ] }'
        />
        <label className={styles.checkRow}>
          <input
            type="checkbox"
            checked={scheduleSubtasks}
            onChange={(e) => {
              setScheduleSubtasks(e.target.checked)
              setChecked(null)
            }}
          />
          期限のないサブタスクにも期限を割り振る
          <span className={styles.hint}>（前のステップの期限の翌日〜親の期限に、目安時間の割合で並べます）</span>
        </label>
        <label className={styles.checkRow}>
          <input
            type="checkbox"
            checked={updateExisting}
            onChange={(e) => {
              setUpdateExisting(e.target.checked)
              setChecked(null)
            }}
          />
          同じタイトルの未完了タスクは更新する（再計画のとき）
          <span className={styles.hint}>
            （JSON に書かれた期限・目安などに変え、足りないサブタスクを足します。完了済みのタスクと、JSON
            に無いサブタスクはそのままです）
          </span>
        </label>
        <div className={styles.row}>
          <button type="button" className={styles.button} onClick={check} disabled={busy || text.trim() === ''}>
            内容を確認
          </button>
        </div>
        {errors.length > 0 && (
          <div className={styles.error} role="alert">
            <p className={styles.errorTitle}>取り込めません</p>
            <ul className={styles.errorList}>
              {errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {checked && (
        <section className={styles.card} aria-labelledby="plan-preview-heading">
          <h2 id="plan-preview-heading" className={styles.heading}>
            3. 確認して登録する
          </h2>
          <div className={styles.areaRow}>
            <label htmlFor={areaSelectId}>登録先のエリア</label>
            <select
              id={areaSelectId}
              className={styles.select}
              value={areaId === null ? '' : String(areaId)}
              onChange={(e) => setAreaId(e.target.value === '' ? null : Number(e.target.value))}
            >
              {areas.map((a) => (
                <option key={a.id} value={String(a.id)}>
                  {a.name}
                </option>
              ))}
              <option value="">未分類</option>
            </select>
          </div>
          {areaNotice && <p className={styles.notice}>{areaNotice}</p>}

          {checked.preview.tasks.length > 0 && (
            <>
              <PlanTotals rows={checked.preview.tasks} />
              <ul className={styles.rows} aria-label="登録する内容">
                {checked.preview.tasks.map((row, i) => (
                  <PlanPreviewItem key={`${i}-${row.title}`} row={row} updateExisting={updateExisting} />
                ))}
              </ul>
            </>
          )}
          {checked.preview.rules.length > 0 && (
            <>
              <h3 className={styles.subheading}>繰り返し</h3>
              <ul className={styles.rows} aria-label="登録する繰り返し">
                {checked.preview.rules.map((row, i) => (
                  <RulePreviewItem key={`${i}-${row.title}`} row={row} />
                ))}
              </ul>
            </>
          )}

          <div className={styles.row}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => register(checked)}
              disabled={
                busy || checked.preview.created + checked.preview.rulesCreated + checked.preview.updated === 0
              }
            >
              {actionLabel(checked.preview)}
            </button>
            {checked.preview.skipped + checked.preview.rulesSkipped > 0 && (
              <span className={styles.meta}>
                同じタイトルの{checked.preview.skipped + checked.preview.rulesSkipped}件は登録しません
              </span>
            )}
          </div>
        </section>
      )}
    </section>
  )
}

/** 確認画面の先頭に出す合計。AI が出した見積もりと期限が、思っていたものと合っているかを確かめる */
function PlanTotals({ rows }: { rows: PlanImportRow[] }) {
  const { minutes, lastDue } = planTotals(rows)
  if (minutes === null && lastDue === null) {
    return null
  }
  return (
    <p className={styles.totals}>
      {minutes !== null && `目安の合計 ${formatEstimate(minutes)}`}
      {minutes !== null && lastDue !== null && ' ・ '}
      {lastDue !== null && `最後の期限 ${formatDate(lastDue)}`}
      <span className={styles.hint}>（登録・更新するタスク）</span>
    </p>
  )
}

const BADGES: Record<PlanImportRow['action'], { label: string; className: string }> = {
  CREATE: { label: '登録', className: styles.badge },
  UPDATE: { label: '更新', className: `${styles.badge} ${styles.badgeUpdate}` },
  SKIP_DUPLICATE: { label: '飛ばす', className: `${styles.badge} ${styles.badgeSkip}` },
}

/** 更新する親のサブタスクに付ける印 */
const SUB_NOTES: Record<PlanImportRow['subtasks'][number]['action'], string> = {
  CREATE: '（追加）',
  UPDATE: '',
  KEEP: '（完了済み・そのまま）',
}

/** 確認画面の親タスク1件：登録・更新・飛ばすのどれか、期限・目安・優先度、サブタスク（開くと一覧） */
function PlanPreviewItem({ row, updateExisting }: { row: PlanImportRow; updateExisting: boolean }) {
  const skip = row.action === 'SKIP_DUPLICATE'
  const update = row.action === 'UPDATE'
  const badge = BADGES[row.action]
  const doneCount = row.subtasks.filter((s) => s.done).length
  const subtaskEstimate = sumEstimates(row.subtasks)
  const estimateOver = estimateOverrun(row.estimateMinutes, subtaskEstimate)

  return (
    <li className={skip ? `${styles.item} ${styles.skip}` : styles.item}>
      <div className={styles.itemHead}>
        <span className={badge.className}>{badge.label}</span>
        <span className={styles.title}>{row.title}</span>
      </div>
      <p className={styles.meta}>
        {row.dueDate ? `期限 ${formatDate(row.dueDate)}${row.dueTime ? ` ${row.dueTime}` : ''}` : '期限なし'}
        {row.estimateMinutes != null && ` ・ 目安 ${formatEstimate(row.estimateMinutes)}`}
        {row.priority === 'HIGH' && ' ・ 優先度 高'}
        {row.done && ' ・ 完了'}
        {update && ' ・ 登録済みのタスクを更新します'}
        {skip &&
          (updateExisting ? ' ・ 同じタイトルのタスクが完了済みです' : ' ・ 同じタイトルのタスクがあります')}
      </p>
      {estimateOver !== null && (
        <p className={styles.notice}>
          サブタスクの目安の合計（{formatEstimate(subtaskEstimate)}）が、親の目安（
          {formatEstimate(row.estimateMinutes)}）を {formatEstimate(estimateOver)} 超えています
        </p>
      )}
      {row.subtasks.length > 0 && (
        <details className={styles.subtasks}>
          <summary>
            サブタスク {row.subtasks.length}件{doneCount > 0 && `（完了 ${doneCount}）`}
            {subtaskEstimate !== null && ` ・ 合計 ${formatEstimate(subtaskEstimate)}`}
          </summary>
          <ul>
            {row.subtasks.map((s, j) => (
              <li key={`${j}-${s.title}`} className={s.done || row.done ? styles.subDone : undefined}>
                {s.title}
                {update && SUB_NOTES[s.action] && <span className={styles.subEstimate}>{SUB_NOTES[s.action]}</span>}
                {s.estimateMinutes != null && <span className={styles.subEstimate}>{formatEstimate(s.estimateMinutes)}</span>}
                {s.dueDate && (
                  <span className={styles.subEstimate}>
                    {formatDate(s.dueDate)}
                    {s.scheduled && '（自動）'}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  )
}

/** 確認画面の繰り返しルール1件：登録か飛ばすか、繰り返しの決まり・期間・次の発生日、サブタスクのひな形 */
function RulePreviewItem({ row }: { row: PlanImportRuleRow }) {
  const skip = row.action === 'SKIP_DUPLICATE'
  const manual = row.pattern.type === 'MANUAL'
  const period = row.endDate
    ? `${formatDate(row.startDate)}〜${formatDate(row.endDate)}`
    : `${formatDate(row.startDate)}から`

  return (
    <li className={skip ? `${styles.item} ${styles.skip}` : styles.item}>
      <div className={styles.itemHead}>
        <span className={skip ? `${styles.badge} ${styles.badgeSkip}` : styles.badge}>{skip ? '飛ばす' : '登録'}</span>
        <span className={styles.title}>{row.title}</span>
      </div>
      <p className={styles.meta}>
        {describePattern(row.pattern)}
        {row.dueTime && ` ${row.dueTime}`}
        {!manual && ` ・ ${period}`}
        {row.estimateMinutes != null && ` ・ 目安 ${formatEstimate(row.estimateMinutes)}`}
        {row.priority === 'HIGH' && ' ・ 優先度 高'}
        {skip && ' ・ 同じタイトルの繰り返しがあります'}
      </p>
      {!manual && (
        <p className={styles.meta}>
          {row.nextDates.length > 0
            ? `次の予定：${row.nextDates.map((d) => formatDate(d)).join('、')}`
            : '期間内に予定がありません'}
        </p>
      )}
      {row.subtasks.length > 0 && (
        <details className={styles.subtasks}>
          <summary>サブタスクのひな形 {row.subtasks.length}件</summary>
          <ul>
            {row.subtasks.map((s, j) => (
              <li key={`${j}-${s.title}`}>
                {s.title}
                {s.estimateMinutes != null && <span className={styles.subEstimate}>{formatEstimate(s.estimateMinutes)}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  )
}
