/**
 * iPad 版（サーバーなし）で使う日付・時刻の計算。バックエンドの java.time（LocalDate・LocalTime・Instant）に合わせる。
 *
 * - 日付は 'YYYY-MM-DD'、時刻は 'HH:mm' の文字列で持つ（文字列の大小比較がそのまま前後関係になる）
 * - 日時（作成日時・完了日時など）は、この端末のタイムゾーンのオフセット付き ISO 文字列で持つ
 *
 * テストで日時を固定できるよう、現在時刻は {@link setClock} で差し替えられる。
 */

let clock: () => number = () => Date.now()

/** テスト用：現在時刻（ミリ秒）を返す関数を差し替える。null で元に戻す */
export function setClock(next: (() => number) | null) {
  clock = next ?? (() => Date.now())
}

export function nowMillis(): number {
  return clock()
}

function pad(n: number, width = 2) {
  return String(n).padStart(width, '0')
}

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 今日（この端末の日付） */
export function today(): string {
  return localDateKey(new Date(clock()))
}

/** 現在のローカル日時 'YYYY-MM-DDTHH:mm:ss'（期限切れの判定に使う） */
export function nowLocalDateTime(): string {
  const d = new Date(clock())
  return `${localDateKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** ミリ秒 → この端末のオフセット付き ISO 文字列（例：2026-10-14T09:00:00.123+09:00） */
export function toOffsetIso(millis: number): string {
  const d = new Date(millis)
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return (
    `${localDateKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

/** 現在の日時（オフセット付き ISO） */
export function nowIso(): string {
  return toOffsetIso(clock())
}

/** ISO 日時 → その時点のローカル日付 */
export function isoToLocalDate(iso: string): string {
  return localDateKey(new Date(iso))
}

/** ISO 日時の前後比較用（ミリ秒） */
export function isoMillis(iso: string): number {
  return Date.parse(iso)
}

/** ローカル日付の 0 時（ミリ秒） */
export function startOfDayMillis(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).getTime()
}

// ---- LocalDate 相当（タイムゾーンの影響を受けないよう UTC で計算する） ----------------

function toUtc(date: string): Date {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

function fromUtc(date: Date): string {
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

export function plusDays(date: string, days: number): string {
  const d = toUtc(date)
  d.setUTCDate(d.getUTCDate() + days)
  return fromUtc(d)
}

/** from から to までの日数（ChronoUnit.DAYS.between） */
export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / 86_400_000)
}

/** 月曜=1 … 日曜=7（java.time.DayOfWeek#getValue） */
export function dayOfWeek(date: string): number {
  const day = toUtc(date).getUTCDay()
  return day === 0 ? 7 : day
}

export function lengthOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 年月の指定日（month は 1〜12。範囲外の月は前後の年に繰り上げる） */
export function dateOf(year: number, month: number, day: number): string {
  return fromUtc(new Date(Date.UTC(year, month - 1, day)))
}

export function yearMonth(date: string): { year: number; month: number } {
  const [y, m] = date.split('-').map(Number)
  return { year: y, month: m }
}

export function plusMonths(ym: { year: number; month: number }, months: number): { year: number; month: number } {
  const index = ym.year * 12 + (ym.month - 1) + months
  return { year: Math.floor(index / 12), month: (index % 12) + 1 }
}

// ---- 入力の解釈 ----------------------------------------------------------------

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_PATTERN = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/

/** 'YYYY-MM-DD' として正しい日付なら返す（LocalDate.parse 相当）。不正なら null */
export function parseDate(value: string): string | null {
  const m = DATE_PATTERN.exec(value)
  if (!m) {
    return null
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (mo < 1 || mo > 12 || d < 1 || d > lengthOfMonth(y, mo)) {
    return null
  }
  return value
}

/** 'HH:mm'（秒付きも可）として正しい時刻なら 'HH:mm' にして返す（LocalTime.parse 相当）。不正なら null */
export function parseTime(value: string): string | null {
  const m = TIME_PATTERN.exec(value)
  if (!m) {
    return null
  }
  const [h, mi, s] = [Number(m[1]), Number(m[2]), m[3] === undefined ? 0 : Number(m[3])]
  if (h > 23 || mi > 59 || s > 59) {
    return null
  }
  return `${m[1]}:${m[2]}`
}
