import { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import { secondsToTimestamp } from '../utils/time'

const MODES = [
  {
    value: 'theory',
    label: 'Theory Only',
    desc: 'Watch timestamped modules and master concepts via active-recall flashcards and SM-2.',
  },
  {
    value: 'practical',
    label: 'Practical',
    desc: 'Apply concepts in adaptive exercises with rubric grading, feedback, and retests.',
  },
  {
    value: 'both',
    label: 'Both',
    desc: 'Complete mastery loop combining active-recall retention and adaptive practical exercises.',
  },
]

export default function StudentDashboard({ user, onOpenWorkspace, onToast }) {
  const [dashboard, setDashboard] = useState(null)
  const [dueCards, setDueCards] = useState([])
  const [loading, setLoading] = useState(true)

  // Enrollment modal
  const [enrollCourse, setEnrollCourse] = useState(null)
  const [selectedMode, setSelectedMode] = useState('both')
  const [enrolling, setEnrolling] = useState(false)

  // Quick SM-2 review state
  const [activeCard, setActiveCard] = useState(null)
  const [revealed, setRevealed] = useState(false)
  const [reviewing, setReviewing] = useState(false)

  const loadDashboard = async () => {
    setLoading(true)
    try {
      const [dashData, dueData] = await Promise.all([
        apiFetch('/api/student/dashboard'),
        apiFetch('/api/reviews/due'),
      ])
      setDashboard(dashData)
      setDueCards(dueData?.cards || [])
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadDashboard()
  }, [user?.id])

  const handleConfirmEnroll = async () => {
    if (!enrollCourse) return
    setEnrolling(true)
    try {
      await apiFetch('/api/enroll', {
        method: 'POST',
        body: JSON.stringify({ course_id: enrollCourse.id, mode: selectedMode }),
      })
      const targetId = enrollCourse.id
      setEnrollCourse(null)
      onToast(`Enrolled in "${enrollCourse.title}" (${selectedMode} mode).`, 'success')
      onOpenWorkspace(targetId)
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setEnrolling(false)
    }
  }

  const handleReviewCard = async (rating) => {
    if (!activeCard) return
    setReviewing(true)
    try {
      const res = await apiFetch(`/api/cards/${activeCard.card_id}/review`, {
        method: 'POST',
        body: JSON.stringify({ rating }),
      })
      onToast(`Scheduled next review for ${res.next_review_date}.`, 'success')
      setActiveCard(null)
      setRevealed(false)
      await loadDashboard()
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setReviewing(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-slate-500">
        <div className="mr-3 h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        Loading your learning dashboard...
      </div>
    )
  }

  const stats = dashboard?.stats || {
    enrolled_count: 0,
    due_reviews_count: 0,
    completed_modules: 0,
    avg_level: null,
  }
  const enrolledCourses = dashboard?.enrolled_courses || []
  const availableCourses = dashboard?.available_courses || []

  return (
    <div className="space-y-8">
      {/* Header & KPI summary */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">
            Welcome back, {user?.full_name}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span>{user?.email}</span>
            {user?.target_role && (
              <>
                <span aria-hidden="true">·</span>
                <span>Target role: {user.target_role}</span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Enrolled courses</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
            {stats.enrolled_count}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Completed modules</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
            {stats.completed_modules}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Average level</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
            {stats.avg_level !== null ? `${stats.avg_level} / 5` : '—'}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Due flashcards</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-indigo-700">
            {dueCards.length}
          </div>
        </div>
      </div>

      {/* Due Reviews Quick Queue */}
      {dueCards.length > 0 && (
        <section className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-slate-900">Due Spaced-Repetition Reviews</h2>
              <p className="text-xs text-slate-500">
                {dueCards.length} card{dueCards.length === 1 ? '' : 's'} ready for active recall today.
              </p>
            </div>
          </div>

          {activeCard ? (
            <div className="mt-4 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4">
              <div className="text-xs font-semibold text-indigo-700">{activeCard.module_title}</div>
              <p className="mt-1 text-sm font-semibold text-slate-900">{activeCard.question}</p>
              {revealed ? (
                <div className="mt-3 space-y-3">
                  <div className="rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-800">
                    {activeCard.answer}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={reviewing}
                      onClick={() => handleReviewCard('again')}
                      className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                    >
                      Again
                    </button>
                    <button
                      type="button"
                      disabled={reviewing}
                      onClick={() => handleReviewCard('good')}
                      className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                    >
                      Good
                    </button>
                    <button
                      type="button"
                      disabled={reviewing}
                      onClick={() => handleReviewCard('easy')}
                      className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                    >
                      Easy
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveCard(null)
                        setRevealed(false)
                      }}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={() => setRevealed(true)}
                    className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    Reveal answer
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveCard(null)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700"
                  >
                    Close
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="mt-4 divide-y divide-slate-100 rounded-lg border border-slate-200">
              {dueCards.slice(0, 5).map((card) => (
                <div
                  key={card.card_id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-900">{card.question}</div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-500">
                      <span>{card.module_title}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">Due {card.next_review_date}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveCard(card)
                      setRevealed(false)
                    }}
                    className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    Review now
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Enrolled Courses */}
      <section>
        <h2 className="text-lg font-bold text-slate-900">My Enrolled Courses</h2>
        {enrolledCourses.length === 0 ? (
          <div className="mt-3 rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
            You are not enrolled in any courses yet. Pick a course from the catalog below to begin.
          </div>
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {enrolledCourses.map((c) => {
              const pct =
                c.module_count > 0
                  ? Math.min(100, Math.round((c.completed_modules / c.module_count) * 100))
                  : 0
              return (
                <div
                  key={c.course_id}
                  className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5"
                >
                  <div>
                    <h3 className="text-base font-bold text-slate-900">{c.title}</h3>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span className="capitalize">{c.mode} mode</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">Level {c.current_level} / 5</span>
                      {c.baseline_score !== null && c.baseline_score !== undefined && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            Baseline {Math.round(c.baseline_score)}%
                          </span>
                        </>
                      )}
                    </div>
                    <p className="mt-2.5 line-clamp-2 text-sm text-slate-600">
                      {c.description || 'No description provided.'}
                    </p>
                  </div>

                  <div className="mt-5 border-t border-slate-100 pt-4">
                    <div className="mb-1.5 flex items-center justify-between text-xs text-slate-600">
                      <span className="tabular-nums">
                        {c.completed_modules} / {c.module_count} modules
                      </span>
                      <span className="font-semibold tabular-nums">{pct}%</span>
                    </div>
                    <div className="mb-4 h-2 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full bg-indigo-600 transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenWorkspace(c.course_id)}
                      className="w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
                    >
                      Continue learning
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Available Course Catalog */}
      <section>
        <h2 className="text-lg font-bold text-slate-900">Available Course Catalog</h2>
        {availableCourses.length === 0 ? (
          <div className="mt-3 rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
            {enrolledCourses.length > 0
              ? 'You are enrolled in all available courses.'
              : 'No courses are published yet. An admin can create courses and upload videos.'}
          </div>
        ) : (
          <div className="mt-4 grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {availableCourses.map((course) => {
              const readyToEnroll = course.has_video && course.module_count > 0
              return (
                <div
                  key={course.id}
                  className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5"
                >
                  <div>
                    <h3 className="text-base font-bold text-slate-900">{course.title}</h3>
                    <div className="mt-1 flex items-center gap-2 text-xs text-slate-500">
                      <span className="tabular-nums">
                        {course.module_count} module{course.module_count === 1 ? '' : 's'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {course.has_video && course.duration_seconds
                          ? secondsToTimestamp(course.duration_seconds)
                          : 'Video pending'}
                      </span>
                    </div>
                    <p className="mt-2.5 line-clamp-3 text-sm text-slate-600">
                      {course.description || 'No description provided.'}
                    </p>
                  </div>

                  <div className="mt-5 border-t border-slate-100 pt-4">
                    <button
                      type="button"
                      disabled={!readyToEnroll}
                      onClick={() => {
                        setSelectedMode('both')
                        setEnrollCourse(course)
                      }}
                      className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
                    >
                      {!course.has_video
                        ? 'Video needed'
                        : course.module_count === 0
                          ? 'Modules needed'
                          : 'Enroll'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Enroll Mode Modal */}
      {enrollCourse && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-lg font-bold text-slate-900">
              Choose Learning Path: {enrollCourse.title}
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              Select how you want the adaptive engine to guide this course.
            </p>

            <div className="mt-4 space-y-3">
              {MODES.map((m) => (
                <label
                  key={m.value}
                  className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition ${
                    selectedMode === m.value
                      ? 'border-indigo-600 bg-indigo-50/50'
                      : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <input
                    type="radio"
                    name="enroll_mode"
                    value={m.value}
                    checked={selectedMode === m.value}
                    onChange={() => setSelectedMode(m.value)}
                    className="mt-1 accent-indigo-600"
                  />
                  <div>
                    <div className="text-sm font-semibold text-slate-900">{m.label}</div>
                    <div className="mt-0.5 text-xs text-slate-600">{m.desc}</div>
                  </div>
                </label>
              ))}
            </div>

            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                disabled={enrolling}
                onClick={() => setEnrollCourse(null)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={enrolling}
                onClick={handleConfirmEnroll}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {enrolling ? 'Enrolling...' : 'Confirm enrollment'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
