import { setTimeout as sleep } from 'node:timers/promises'

// Only the SOC snapshot preparation response authorizes a follow-up. Never replay a device action.
export function preparingAlert(operation: string, raw: any, attempt: number) {
  if (operation !== 'list_detect_alert' || attempt >= 2) return
  const http = raw?._meta?.['io.deepseek.dsh/openapi-response']?.status
  if (http !== undefined && http !== 200) return
  let value = raw?.structuredContent ?? raw
  const parts = raw?.contents ?? raw?.content
  if (!raw?.structuredContent && Array.isArray(parts)) {
    try { value = JSON.parse(parts.filter(row => typeof row.text === 'string').map(row => row.text).join('\n')) }
    catch { return }
  }
  const delay = value?.data?.retryAfterMs
  if (value?.errorCode !== 'ALERT_QUERY_PREPARING' || ![500, '500'].includes(value.code)
    || !Number.isSafeInteger(delay) || delay < 1 || delay > 5000) return
  return { delay, wait: (signal: AbortSignal) => sleep(delay, undefined, { signal }) }
}
