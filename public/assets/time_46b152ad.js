export function secondsToTimestamp(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined || Number.isNaN(Number(totalSeconds))) {
    return '00:00'
  }
  const sec = Math.max(0, Math.floor(Number(totalSeconds)))
  const hours = Math.floor(sec / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  const rem = sec % 60
  const mm = String(mins).padStart(2, '0')
  const ss = String(rem).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

export function timestampToSeconds(input) {
  const raw = String(input || '').trim()
  if (!raw) return null
  const parts = raw.split(':')
  if (parts.length !== 2 && parts.length !== 3) return null
  if (!parts.every((p) => /^\d+$/.test(p))) return null

  const nums = parts.map((p) => Number(p))
  if (parts.length === 2) {
    const [m, s] = nums
    if (s >= 60) return null
    return m * 60 + s
  }
  const [h, m, s] = nums
  if (m >= 60 || s >= 60) return null
  return h * 3600 + m * 60 + s
}
