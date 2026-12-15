import type { FieldError } from '../api/client.ts'
import { parseDate, parseTime } from './time.ts'

/**
 * 業務エラー（バックエンドの ApiException と同じ形で返す。api-design 1章）。
 * ハンドラーで throw すると、ルーターがエラーレスポンスにする。
 */
export class LocalApiError extends Error {
  readonly status: number
  readonly code: string
  readonly fieldErrors: FieldError[] | null
  readonly incompleteCount: number | null

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors: FieldError[] | null = null,
    incompleteCount: number | null = null,
  ) {
    super(message)
    this.status = status
    this.code = code
    this.fieldErrors = fieldErrors
    this.incompleteCount = incompleteCount
  }

  toBody(): Record<string, unknown> {
    const body: Record<string, unknown> = { code: this.code, message: this.message }
    if (this.fieldErrors) {
      body.fieldErrors = this.fieldErrors
    }
    if (this.incompleteCount !== null) {
      body.incompleteCount = this.incompleteCount
    }
    return body
  }
}

const VALIDATION_MESSAGE = '入力内容に誤りがあります'

export function notFound(message: string) {
  return new LocalApiError(404, 'NOT_FOUND', message)
}

export function validation(field: string, message: string) {
  return new LocalApiError(400, 'VALIDATION_ERROR', VALIDATION_MESSAGE, [{ field, message }])
}

export function validationErrors(fieldErrors: FieldError[]) {
  return new LocalApiError(400, 'VALIDATION_ERROR', VALIDATION_MESSAGE, fieldErrors)
}

/** 本文が JSON として読めない・型が合わない（HttpMessageNotReadableException 相当） */
export function unreadable() {
  return new LocalApiError(400, 'VALIDATION_ERROR', VALIDATION_MESSAGE)
}

export function subtasksIncomplete(count: number) {
  return new LocalApiError(409, 'SUBTASKS_INCOMPLETE', `未完了のサブタスクが${count}件あります`, null, count)
}

// ---- 本文の読み取り（Jackson の型変換 ＋ Bean Validation 相当） ---------------------------

/**
 * リクエスト本文の項目を読み取りながら、入力チェックの誤りを集める。
 * 型が合わない（文字列のはずが数値、など）ときは Jackson と同じく項目を特定しないエラーにする。
 */
export class BodyReader {
  readonly errors: FieldError[]
  private readonly body: Record<string, unknown>
  private readonly prefix: string

  /** 入れ子の項目は prefix（例：'subtaskTemplates[0].'）を付け、親と同じ errors に集める */
  constructor(body: unknown, prefix = '', errors: FieldError[] = []) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw unreadable()
    }
    this.body = body as Record<string, unknown>
    this.prefix = prefix
    this.errors = errors
  }

  /** 入れ子のオブジェクトを読む（null なら null） */
  nested(field: string, value: unknown = this.body[field]): BodyReader | null {
    if (value === undefined || value === null) {
      return null
    }
    return new BodyReader(value, this.name(field) + '.', this.errors)
  }

  private name(field: string) {
    return this.prefix + field
  }

  raw(field: string): unknown {
    return this.body[field]
  }

  addError(field: string, message: string) {
    this.errors.push({ field: this.name(field), message })
  }

  string(field: string): string | null {
    const value = this.body[field]
    if (value === undefined || value === null) {
      return null
    }
    if (typeof value === 'string') {
      return value
    }
    // Jackson は数値・真偽値を文字列として受け付ける
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value)
    }
    throw unreadable()
  }

  /** @NotBlank ＋ @Size(max) */
  requiredText(field: string, max: number, requiredMessage: string, sizeMessage: string): string {
    const value = this.string(field)
    if (value === null || value.trim() === '') {
      this.addError(field, requiredMessage)
    } else if (value.length > max) {
      this.addError(field, sizeMessage)
    }
    return value ?? ''
  }

  /** @Size(max) */
  optionalText(field: string, max: number, sizeMessage: string): string | null {
    const value = this.string(field)
    if (value !== null && value.length > max) {
      this.addError(field, sizeMessage)
    }
    return value
  }

  integer(field: string): number | null {
    const value = this.body[field]
    if (value === undefined || value === null) {
      return null
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return value
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
      return Number(value.trim())
    }
    throw unreadable()
  }

  /** @Min(1) @Max(9999) の目安時間 */
  estimate(field: string, message: string): number | null {
    const value = this.integer(field)
    if (value !== null && (value < 1 || value > 9999)) {
      this.addError(field, message)
    }
    return value
  }

  boolean(field: string): boolean | null {
    const value = this.body[field]
    if (value === undefined || value === null) {
      return null
    }
    if (typeof value === 'boolean') {
      return value
    }
    if (value === 'true' || value === 'false') {
      return value === 'true'
    }
    throw unreadable()
  }

  date(field: string): string | null {
    const value = this.string(field)
    if (value === null) {
      return null
    }
    const parsed = parseDate(value)
    if (parsed === null) {
      throw unreadable()
    }
    return parsed
  }

  time(field: string): string | null {
    const value = this.string(field)
    if (value === null) {
      return null
    }
    const parsed = parseTime(value)
    if (parsed === null) {
      throw unreadable()
    }
    return parsed
  }

  enumValue<T extends string>(field: string, values: readonly T[]): T | null {
    const value = this.body[field]
    if (value === undefined || value === null) {
      return null
    }
    if (typeof value === 'string' && (values as readonly string[]).includes(value)) {
      return value as T
    }
    throw unreadable()
  }

  /** @NotNull 付きの列挙 */
  requiredEnum<T extends string>(field: string, values: readonly T[], message: string): T {
    const value = this.enumValue(field, values)
    if (value === null) {
      this.addError(field, message)
    }
    return value as T
  }

  array(field: string): unknown[] | null {
    const value = this.body[field]
    if (value === undefined || value === null) {
      return null
    }
    if (!Array.isArray(value)) {
      throw unreadable()
    }
    return value
  }

  /** 集めた誤りがあれば、まとめて VALIDATION_ERROR にする */
  check() {
    if (this.errors.length > 0) {
      throw validationErrors(this.errors)
    }
  }
}

export function blankToNull(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value
}
