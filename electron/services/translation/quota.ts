import { getDb, saveNow } from '../db'
import { TranslationUnavailableError, type TranslationQuotaOverview, type TranslationUsage } from './types'

const chinaOffset = 8 * 60 * 60 * 1000
const freeLimit = 1_000_000

function sqliteUtc(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

function billingMonth(now: Date) {
  const chinaTime = new Date(now.getTime() + chinaOffset)
  const year = chinaTime.getUTCFullYear()
  const month = chinaTime.getUTCMonth()
  const next = new Date(Date.UTC(year, month + 1, 1) - chinaOffset)
  return {
    key: chinaTime.toISOString().slice(0, 7),
    label: `${year}年${month + 1}月`,
    start: sqliteUtc(new Date(Date.UTC(year, month, 1) - chinaOffset)),
    end: sqliteUtc(next),
    nextResetAt: next.toISOString(),
  }
}

export function readTranslationSetting(key: string, fallback: string): string {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? fallback
}

function readUsage(month: ReturnType<typeof billingMonth>): TranslationUsage {
  const rows = getDb().prepare(`
    SELECT provider, SUM(char_count) AS chars
    FROM translation_usage
    WHERE success = 1 AND created_at >= ? AND created_at < ?
    GROUP BY provider
  `).all(month.start, month.end) as Array<{ provider: string; chars: number }>

  const aliyunChars = rows.find(row => row.provider === 'aliyun')?.chars ?? 0
  const ollamaChars = rows.find(row => row.provider === 'ollama')?.chars ?? 0
  return { aliyunChars, ollamaChars, totalChars: aliyunChars + ollamaChars }
}

export function getTranslationUsage(now = new Date()): TranslationUsage & { ok: boolean; error?: string } {
  try {
    return { ...readUsage(billingMonth(now)), ok: true }
  } catch (err) {
    console.error('[Translation] 用量读取失败:', err)
    return { ok: false, error: '用量读取失败，已拦截云翻译', aliyunChars: 0, ollamaChars: 0, totalChars: 0 }
  }
}

function isManualDisabled(): boolean {
  return readTranslationSetting('aliyun_manual_disabled', 'false') === 'true'
}

function readQuota(month: ReturnType<typeof billingMonth>) {
  const limitWan = Number(readTranslationSetting('aliyun_char_limit', '100'))
  const externalWan = readTranslationSetting('aliyun_initial_used_month', '') === month.key
    ? Number(readTranslationSetting('aliyun_initial_used_chars', '0'))
    : 0
  const warnRatio = Number(readTranslationSetting('aliyun_warn_ratio', '0.8'))
  const stopRatio = Number(readTranslationSetting('aliyun_stop_ratio', '0.9'))
  const localChars = readUsage(month).aliyunChars
  const externalChars = externalWan * 10000
  if (!Number.isSafeInteger(limitWan) || limitWan <= 0 || !Number.isSafeInteger(externalChars) || externalChars < 0
      || !Number.isSafeInteger(localChars) || localChars < 0
      || !(warnRatio >= 0 && warnRatio <= stopRatio && stopRatio > 0 && stopRatio <= 1)) {
    throw new Error('阿里云额度设置或用量记录无效')
  }

  const limitChars = Math.min(limitWan * 10000, freeLimit)
  const warnAt = Math.floor(limitChars * warnRatio)
  const stopAt = Math.max(1, Math.floor(limitChars * stopRatio))
  const usedChars = localChars + externalChars
  const manualDisabled = isManualDisabled()
  const paused = !!getDb().prepare(`
    SELECT 1 FROM translation_control
    WHERE provider = 'aliyun' AND status = 'quota_paused' AND updated_at >= ? AND updated_at < ?
  `).get(month.start, month.end)
  const status = manualDisabled ? 'manual'
    : paused || usedChars >= stopAt ? 'paused'
    : usedChars >= warnAt ? 'warning' : 'normal'
  return { status, manualDisabled, paused, localChars, externalWan, usedChars, limitChars, warnAt, stopAt } as const
}

export function getTranslationQuotaOverview(now = new Date()): TranslationQuotaOverview {
  try {
    const month = billingMonth(now)
    return {
      ok: true,
      monthLabel: month.label,
      nextResetAt: month.nextResetAt,
      provider: readTranslationSetting('translation_provider', 'aliyun') === 'ollama' ? 'ollama' : 'aliyun',
      allowFallback: readTranslationSetting('allow_translation_fallback', 'false') === 'true',
      quota: readQuota(month),
    }
  } catch (err) {
    console.error('[Translation] 配额读取失败:', err)
    return { ok: false, error: '阿里云额度或用量读取失败，已拦截云翻译' }
  }
}

export function setAliyunManualDisabled(disabled: boolean): void {
  if (typeof disabled !== 'boolean') throw new Error('停用状态无效')
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('aliyun_manual_disabled', ?)").run(String(disabled))
  saveNow()
}

export function setAliyunExternalUsage(wan: number, now = new Date()): void {
  if (!Number.isSafeInteger(wan) || wan < 0 || !Number.isSafeInteger(wan * 10000)) throw new Error('请输入有效的非负整数')
  getDb().prepare(`
    INSERT OR REPLACE INTO settings (key, value)
    VALUES ('aliyun_initial_used_chars', ?), ('aliyun_initial_used_month', ?)
  `).run(String(wan), billingMonth(now).key)
  saveNow()
}

function reserveAliyunUsage(articleId: number, chars: number, now: Date, month: ReturnType<typeof billingMonth>): void {
  const quota = readQuota(month)
  if (quota.paused) throw new TranslationUnavailableError('阿里云翻译已暂停至下月')
  if (quota.usedChars + chars >= quota.stopAt) {
    getDb().prepare(`
      INSERT OR REPLACE INTO translation_control (provider, status, reason, updated_at)
      VALUES ('aliyun', 'quota_paused', '本次翻译会触及本月停止线', ?)
    `).run(sqliteUtc(now))
    saveNow()
    throw new TranslationUnavailableError('本次翻译会触及阿里云停止线，已暂停至下月')
  }

  // These rows reserve capacity before sending, including requests that later time out.
  getDb().prepare(`
    INSERT INTO translation_usage (provider, article_id, char_count, success, created_at)
    VALUES ('aliyun', ?, ?, 1, ?)
  `).run(articleId, chars, sqliteUtc(now))
  saveNow()
}

export function guardAliyunRequests(articleId: number): (remainingChars: number) => void {
  let reservedMonth = ''
  return remainingChars => {
    try {
      if (isManualDisabled() || readTranslationSetting('translation_provider', 'aliyun') !== 'aliyun') {
        throw new TranslationUnavailableError('阿里云翻译已停用')
      }
      let now = new Date()
      let month = billingMonth(now)
      // If a two-part translation spans midnight, reserve the unsent text in the new month too.
      while (month.key !== reservedMonth) {
        reserveAliyunUsage(articleId, remainingChars, now, month)
        reservedMonth = month.key
        now = new Date()
        month = billingMonth(now)
      }
    } catch (err) {
      if (err instanceof TranslationUnavailableError) throw err
      console.error('[Translation] 阿里云用量检查或保存失败:', err)
      throw new TranslationUnavailableError('额度检查或保存失败，已拦截阿里云翻译')
    }
  }
}
