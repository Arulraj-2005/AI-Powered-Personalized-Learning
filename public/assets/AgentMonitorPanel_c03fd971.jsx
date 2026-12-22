import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '../api'

function ProviderBadge({ provider }) {
  const styles = {
    groq: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    gemini: 'bg-sky-50 text-sky-700 border-sky-200',
    system: 'bg-slate-100 text-slate-700 border-slate-200',
  }
  const labels = { groq: 'Groq', gemini: 'Gemini', system: 'System' }
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold border ${
        styles[provider] || styles.system
      }`}
    >
      {labels[provider] || provider}
    </span>
  )
}

function StatusChip({ status }) {
  if (status === 'success') {
    return (
      <span className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 border border-emerald-200">
        success
      </span>
    )
  }
  if (status === 'retry') {
    return (
      <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 border border-amber-200">
        retry
      </span>
    )
  }
  if (status === 'failover') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-orange-50 px-2 py-0.5 text-[11px] font-semibold text-orange-800 border border-orange-200">
        <svg className="h-3 w-3 shrink-0" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z"
            clipRule="evenodd"
          />
        </svg>
        failover
      </span>
    )
  }
  return (
    <span className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700 border border-rose-200">
      error
    </span>
  )
}

export default function AgentMonitorPanel({
  userId,
  user,
  enrollment,
  dueRefreshKey,
  onStatusFlags,
  onToast,
}) {
  const [logs, setLogs] = useState([])
  const [dueData, setDueData] = useState({ count: 0, cards: [] })
  const [activeReviewCard, setActiveReviewCard] = useState(null)
  const [revealed, setRevealed] = useState(false)
  const [reviewing, setReviewing] = useState(false)

  const latestIdRef = useRef(0)
  const actorId = user?.id ?? userId
  const isStudent = (user?.role || 'student') === 'student'

  const fetchDue = async () => {
    if (!isStudent) return
    try {
      const data = await apiFetch('/api/reviews/due')
      setDueData({ count: data.count || 0, cards: data.cards || [] })
    } catch {
      // Ignore transient load error in panel
    }
  }

  const fetchLogs = async (reset = false) => {
    if (document.hidden) return
    try {
      const params = new URLSearchParams({ limit: '50' })
      if (!reset && latestIdRef.current > 0) {
        params.set('since_id', String(latestIdRef.current))
      }
      const res = await apiFetch(`/api/agent-logs?${params.toString()}`)
      if (onStatusFlags) {
        onStatusFlags({ mockMode: !!res.mock_mode, ffmpegOk: res.ffmpeg_ok !== false })
      }
      const incoming = res.logs || []
      if (reset) {
        setLogs(incoming.slice(0, 50))
        latestIdRef.current = incoming.length > 0 ? incoming[0].id : 0
      } else if (incoming.length > 0) {
        latestIdRef.current = Math.max(latestIdRef.current, incoming[0].id)
        setLogs((prev) => {
          const seen = new Set(prev.map((p) => p.id))
          const fresh = incoming.filter((item) => !seen.has(item.id))
          return [...fresh, ...prev].slice(0, 50)
        })
      }
    } catch {
      // Keep polling quietly
    }
  }

  useEffect(() => {
    fetchDue()
  }, [actorId, isStudent, dueRefreshKey])

  useEffect(() => {
    latestIdRef.current = 0
    fetchLogs(true)

    const interval = setInterval(() => {
      if (!document.hidden) {
        fetchLogs(false)
      }
    }, 3000)

    const onVisibility = () => {
      if (!document.hidden) {
        fetchLogs(false)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [actorId])

  const handleQuickReview = async (rating) => {
    if (!activeReviewCard) return
    setReviewing(true)
    try {
      const res = await apiFetch(`/api/cards/${activeReviewCard.card_id}/review`, {
        method: 'POST',
        body: JSON.stringify({ rating }),
      })
      onToast(`Reviewed! Next review scheduled for ${res.next_review_date}.`, 'success')
      setActiveReviewCard(null)
      setRevealed(false)
      await fetchDue()
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setReviewing(false)
    }
  }

  const level = enrollment?.current_level || 1

  return (
    <div className="space-y-5">
      {isStudent && (
      <>
      {/* Level, Mode, Baseline Summary */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Mastery Profile
          </span>
          {enrollment?.mode && (
            <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold capitalize text-indigo-700 border border-indigo-200">
              Mode: {enrollment.mode}
            </span>
          )}
        </div>

        <div className="mt-3 flex items-baseline justify-between">
          <div>
            <div className="text-2xl font-bold text-slate-900">Level {level} / 5</div>
            <div className="text-xs text-slate-500 mt-0.5">
              Baseline Score:{' '}
              {enrollment?.baseline_score !== null && enrollment?.baseline_score !== undefined
                ? `${Math.round(enrollment.baseline_score)}%`
                : 'Pending'}
            </div>
          </div>
        </div>

        {/* 5-step visual bar */}
        <div className="mt-3 grid grid-cols-5 gap-1.5">
          {[1, 2, 3, 4, 5].map((step) => (
            <div
              key={step}
              className={`h-2 rounded-full transition ${
                step <= level ? 'bg-indigo-600' : 'bg-slate-200'
              }`}
              title={`Level ${step}`}
            />
          ))}
        </div>
      </div>

      {/* Due Reviews */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900">Due Reviews</h3>
          <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
            {dueData.count} due
          </span>
        </div>

        {activeReviewCard ? (
          <div className="mt-3 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3">
            <div className="text-[11px] font-semibold text-indigo-700">
              {activeReviewCard.module_title}
            </div>
            <p className="mt-1 text-sm font-medium text-slate-900">{activeReviewCard.question}</p>
            {revealed ? (
              <div className="mt-2 space-y-2">
                <p className="rounded bg-white p-2 text-xs text-slate-700 border border-slate-200">
                  {activeReviewCard.answer}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    disabled={reviewing}
                    onClick={() => handleQuickReview('again')}
                    className="rounded bg-rose-600 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                  >
                    Again
                  </button>
                  <button
                    type="button"
                    disabled={reviewing}
                    onClick={() => handleQuickReview('good')}
                    className="rounded bg-indigo-600 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    Good
                  </button>
                  <button
                    type="button"
                    disabled={reviewing}
                    onClick={() => handleQuickReview('easy')}
                    className="rounded bg-emerald-600 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                  >
                    Easy
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => setRevealed(true)}
                  className="rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  Reveal
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveReviewCard(null)
                    setRevealed(false)
                  }}
                  className="rounded border border-slate-300 px-2.5 py-1.5 text-xs text-slate-600"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        ) : dueData.cards.length === 0 ? (
          <p className="mt-3 text-xs text-slate-500">
            No flashcards due right now. Complete a module to schedule your personal SM-2 reviews.
          </p>
        ) : (
          <div className="mt-3 space-y-2">
            {dueData.cards.slice(0, 5).map((card) => (
              <div
                key={card.card_id}
                className="flex items-start justify-between gap-2 rounded-lg border border-slate-100 bg-slate-50 p-2.5"
              >
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-slate-800">{card.question}</div>
                  <div className="text-[11px] text-slate-500">Due: {card.next_review_date}</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setActiveReviewCard(card)
                    setRevealed(false)
                  }}
                  className="shrink-0 rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                >
                  Review now
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      </>
      )}

      {/* Live Agent Monitor */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            <h3 className="text-sm font-bold text-slate-900">Live Agent Monitor</h3>
          </div>
          <span className="text-[11px] text-slate-400">3s live feed</span>
        </div>

        <div className="mt-3 max-h-[420px] space-y-2 overflow-y-auto pr-1">
          {logs.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">
              No agent activity logged yet.
            </p>
          ) : (
            logs.map((log) => (
              <div
                key={log.id}
                className="rounded-lg border border-slate-100 bg-slate-50 p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-semibold text-slate-900">{log.agent_name}</span>
                  <div className="flex items-center gap-1.5">
                    <ProviderBadge provider={log.provider} />
                    <StatusChip status={log.status} />
                  </div>
                </div>
                {log.message && (
                  <p className="mt-1 text-[11px] text-slate-600 break-words">{log.message}</p>
                )}
                <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span>{log.latency_ms ?? 0} ms</span>
                  <span>{log.created_at}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
