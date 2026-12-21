
import { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import { secondsToTimestamp } from '../utils/time'

// --- Inline Icons for standalone zero-dependency usage ---
const BookIcon = () => (
  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
  </svg>
)

const CheckCircleIcon = () => (
  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
  </svg>
)

const TargetIcon = () => (
  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M13 10V3L4 14h7v7l9-11h-7z" />
  </svg>
)

const FlashcardIcon = () => (
  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
  </svg>
)

const ClockIcon = () => (
  <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
  </svg>
)

const ArrowRightIcon = () => (
  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
  </svg>
)

const MODES = [
  {
    value: 'theory',
    label: 'Theory Only',
    tag: 'Recall & Videos',
    desc: 'Watch timestamped modules and master concepts via active-recall flashcards and deterministic SM-2 scheduling.',
  },
  {
    value: 'practical',
    label: 'Practical',
    tag: 'Hands-on Rubrics',
    desc: 'Apply concepts directly in adaptive exercises with automated rubric evaluation, feedback, and retest loops.',
  },
  {
    value: 'both',
    label: 'Complete Loop (Recommended)',
    tag: 'Full Mastery',
    desc: 'The optimal mastery loop combining spaced-repetition retention with rubric-graded practical exercises.',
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
      <div className="flex min-h-[400px] flex-col items-center justify-center space-y-3 text-slate-500">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
        <p className="text-sm font-medium tracking-wide">Syncing your learning analytics & review queues...</p>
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
    <div className="mx-auto max-w-7xl space-y-8 pb-12 font-sans antialiased">
      {/* Header & User Welcome */}
      <div className="flex flex-col justify-between gap-4 border-b border-slate-200/80 pb-6 sm:flex-row sm:items-center">
        <div>
          <div className="flex items-center gap-2">
            <span className="inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500 ring-4 ring-emerald-500/20" />
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Student Portal</span>
          </div>
          <h1 className="mt-1 text-2xl font-extrabold tracking-tight text-slate-900 sm:text-3xl">
            Welcome back, {user?.full_name}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span className="font-medium text-slate-700">{user?.email}</span>
            {user?.target_role && (
              <>
                <span>•</span>
                <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-indigo-700 ring-1 ring-inset ring-indigo-700/10">
                  Target Role: {user.target_role}
                </span>
              </>
            )}
          </div>
        </div>

        {dueCards.length > 0 && (
          <div className="inline-flex items-center gap-2.5 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900 shadow-sm">
            <span className="flex h-2 w-2 rounded-full bg-amber-500" />
            <span>
              <strong>{dueCards.length} review cards</strong> are ready for your daily SM-2 retention session.
            </span>
          </div>
        )}
      </div>

      {/* KPI Stats Grid */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {/* Metric 1 */}
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm transition hover:border-slate-300">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Enrolled Courses</span>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
              <BookIcon />
            </div>
          </div>
          <div className="mt-2 text-3xl font-extrabold tabular-nums text-slate-900">{stats.enrolled_count}</div>
          <p className="mt-1 text-xs text-slate-500">Active learning workspaces</p>
        </div>

        {/* Metric 2 */}
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm transition hover:border-slate-300">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Completed Modules</span>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
              <CheckCircleIcon />
            </div>
          </div>
          <div className="mt-2 text-3xl font-extrabold tabular-nums text-slate-900">{stats.completed_modules}</div>
          <p className="mt-1 text-xs text-slate-500">Finished video & rubric milestones</p>
        </div>

        {/* Metric 3 */}
        <div className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-sm transition hover:border-slate-300">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Average Level</span>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-50 text-violet-600">
              <TargetIcon />
            </div>
          </div>
          <div className="mt-2 text-3xl font-extrabold tabular-nums text-slate-900">
            {stats.avg_level !== null ? `${stats.avg_level} ` : '—'}
            {stats.avg_level !== null && <span className="text-sm font-semibold text-slate-400">/ 5</span>}
          </div>
          <p className="mt-1 text-xs text-slate-500">Calibrated diagnostic mastery</p>
        </div>

        {/* Metric 4 */}
        <div className="rounded-2xl border border-indigo-100 bg-gradient-to-br from-white to-indigo-50/40 p-5 shadow-sm transition hover:border-indigo-200">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-indigo-800">Due Flashcards</span>
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm shadow-indigo-200">
              <FlashcardIcon />
            </div>
          </div>
          <div className="mt-2 text-3xl font-extrabold tabular-nums text-indigo-900">{dueCards.length}</div>
          <p className="mt-1 text-xs text-indigo-600">Awaiting recall review today</p>
        </div>
      </div>

      {/* Due Reviews Section */}
      {dueCards.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-indigo-100 bg-gradient-to-b from-indigo-50/50 via-white to-white p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-indigo-100/80 pb-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-bold text-indigo-800">
                  SM-2 Active Recall
                </span>
                <h2 className="text-base font-bold text-slate-900">Due Spaced-Repetition Reviews</h2>
              </div>
              <p className="mt-1 text-xs text-slate-600">
                Regular recall at scheduled intervals prevents memory decay and builds permanent retention.
              </p>
            </div>
            <div className="text-xs font-medium text-slate-500">
              Queue: <span className="font-bold text-indigo-700">{dueCards.length} pending</span>
            </div>
          </div>

          {activeCard ? (
            /* Active Review Card Canvas */
            <div className="mt-5 rounded-2xl border border-indigo-200 bg-white p-6 shadow-lg shadow-indigo-900/5 transition-all">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span className="font-semibold text-indigo-600 uppercase tracking-wider">
                  {activeCard.module_title}
                </span>
                <span className="rounded bg-slate-100 px-2 py-0.5 font-medium">Card #{activeCard.card_id}</span>
              </div>

              <div className="mt-4">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Question</span>
                <p className="mt-1 text-lg font-semibold text-slate-900 leading-snug">{activeCard.question}</p>
              </div>

              {revealed ? (
                <div className="mt-6 border-t border-slate-100 pt-5">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-600">Answer</span>
                  <div className="mt-1.5 rounded-xl border border-slate-200/80 bg-slate-50/80 p-4 text-sm leading-relaxed text-slate-800">
                    {activeCard.answer}
                  </div>

                  <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
                    <span className="text-xs font-semibold text-slate-500">How easily did you recall this?</span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={reviewing}
                        onClick={() => handleReviewCard('again')}
                        className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-rose-700 hover:shadow active:scale-95 disabled:opacity-60"
                      >
                        Again (Hard / Forgot)
                      </button>
                      <button
                        type="button"
                        disabled={reviewing}
                        onClick={() => handleReviewCard('good')}
                        className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-indigo-700 hover:shadow active:scale-95 disabled:opacity-60"
                      >
                        Good (Recalled with effort)
                      </button>
                      <button
                        type="button"
                        disabled={reviewing}
                        onClick={() => handleReviewCard('easy')}
                        className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-emerald-700 hover:shadow active:scale-95 disabled:opacity-60"
                      >
                        Easy (Instant recall)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setActiveCard(null)
                          setRevealed(false)
                        }}
                        className="rounded-xl border border-slate-300 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="mt-6 flex gap-3 border-t border-slate-100 pt-4">
                  <button
                    type="button"
                    onClick={() => setRevealed(true)}
                    className="rounded-xl bg-slate-900 px-5 py-2.5 text-xs font-bold text-white shadow transition hover:bg-slate-800 active:scale-95"
                  >
                    Reveal Answer
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveCard(null)}
                    className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Close
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* Queue Item List */
            <div className="mt-4 divide-y divide-slate-100 rounded-xl border border-slate-200/90 bg-white shadow-sm">
              {dueCards.slice(0, 5).map((card) => (
                <div
                  key={card.card_id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 transition hover:bg-slate-50/80"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-slate-900">{card.question}</div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-500">
                      <span className="font-medium text-indigo-600">{card.module_title}</span>
                      <span>•</span>
                      <span className="tabular-nums">Due: {card.next_review_date}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveCard(card)
                      setRevealed(false)
                    }}
                    className="shrink-0 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-bold text-white shadow-sm transition hover:bg-indigo-700 active:scale-95"
                  >
                    Review Now
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Enrolled Courses */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-xl font-bold tracking-tight text-slate-900">Enrolled Workspaces</h2>
            <p className="text-xs text-slate-500">Your in-progress technical learning tracks</p>
          </div>
          <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600">
            {enrolledCourses.length} Active
          </span>
        </div>

        {enrolledCourses.length === 0 ? (
          <div className="rounded-2xl border-2 border-dashed border-slate-200 bg-white p-12 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
              <BookIcon />
            </div>
            <h3 className="mt-3 text-sm font-bold text-slate-900">No active course enrollments</h3>
            <p className="mt-1 text-xs text-slate-500">
              Browse our catalog below and enroll in a course to calibrate your baseline.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {enrolledCourses.map((c) => {
              const pct =
                c.module_count > 0
                  ? Math.min(100, Math.round((c.completed_modules / c.module_count) * 100))
                  : 0
              return (
                <div
                  key={c.course_id}
                  className="group flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-slate-300 hover:shadow-md"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center rounded-md bg-indigo-50 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-indigo-700">
                        {c.mode} mode
                      </span>
                      <span className="text-xs font-bold text-slate-700">Level {c.current_level} / 5</span>
                    </div>

                    <h3 className="mt-3 text-base font-bold text-slate-900 group-hover:text-indigo-600 transition">
                      {c.title}
                    </h3>
                    <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-slate-600">
                      {c.description || 'Comprehensive modular curriculum with active recall synthesis.'}
                    </p>

                    {c.baseline_score !== null && c.baseline_score !== undefined && (
                      <div className="mt-3 inline-flex items-center gap-1.5 text-xs text-slate-500">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        <span>Baseline: {Math.round(c.baseline_score)}% calibrated</span>
                      </div>
                    )}
                  </div>

                  <div className="mt-6 border-t border-slate-100 pt-4">
                    <div className="mb-2 flex items-center justify-between text-xs text-slate-600">
                      <span className="font-medium">
                        {c.completed_modules} of {c.module_count} Modules Complete
                      </span>
                      <span className="font-bold text-slate-900">{pct}%</span>
                    </div>

                    <div className="mb-4 h-2 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-indigo-600 to-violet-600 transition-all duration-300"
                        style={{ width: `${pct}%` }}
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => onOpenWorkspace(c.course_id)}
                      className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-900 py-2.5 px-4 text-xs font-bold text-white shadow-sm transition-all hover:bg-slate-800 active:scale-[0.99]"
                    >
                      <span>Continue Workspace</span>
                      <ArrowRightIcon />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Available Course Catalog */}
      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900">Explore Course Catalog</h2>
          <p className="text-xs text-slate-500">Enroll in structured courses calibrated to your personal skill ceiling</p>
        </div>

        {availableCourses.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
            {enrolledCourses.length > 0
              ? 'You have enrolled in all available courses in this workspace.'
              : 'No courses published yet. An instructor will publish modules shortly.'}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {availableCourses.map((course) => {
              const readyToEnroll = course.has_video && course.module_count > 0
              return (
                <div
                  key={course.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 shadow-sm transition hover:border-slate-300"
                >
                  <div>
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-500">
                      <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-2 py-0.5">
                        <ClockIcon />
                        {course.has_video && course.duration_seconds
                          ? secondsToTimestamp(course.duration_seconds)
                          : 'Video pending'}
                      </span>
                      <span>•</span>
                      <span>
                        {course.module_count} module{course.module_count === 1 ? '' : 's'}
                      </span>
                    </div>

                    <h3 className="mt-3 text-base font-bold text-slate-900">{course.title}</h3>
                    <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-slate-600">
                      {course.description || 'Curriculum featuring diagnostic tests, active recall cards, and rubric grading.'}
                    </p>
                  </div>

                  <div className="mt-6 border-t border-slate-100 pt-4">
                    <button
                      type="button"
                      disabled={!readyToEnroll}
                      onClick={() => {
                        setSelectedMode('both')
                        setEnrollCourse(course)
                      }}
                      className="w-full rounded-xl bg-indigo-600 py-2.5 px-4 text-xs font-bold text-white shadow-sm transition hover:bg-indigo-700 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400 disabled:shadow-none"
                    >
                      {!course.has_video
                        ? 'Video Pending'
                        : course.module_count === 0
                          ? 'Modules in Synthesis'
                          : 'Enroll & Calibrate'}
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm transition-all">
          <div className="w-full max-w-lg rounded-3xl border border-slate-200 bg-white p-6 sm:p-8 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-start justify-between">
              <div>
                <span className="inline-flex items-center rounded-md bg-indigo-50 px-2.5 py-1 text-xs font-bold text-indigo-700">
                  Adaptive Path Setup
                </span>
                <h3 className="mt-2 text-xl font-extrabold text-slate-900">
                  {enrollCourse.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEnrollCourse(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
              </button>
            </div>

            <p className="mt-2 text-xs text-slate-500">
              Select how you would like the system to guide your active study sessions.
            </p>

            <div className="mt-5 space-y-3">
              {MODES.map((m) => (
                <label
                  key={m.value}
                  className={`flex cursor-pointer items-start gap-3.5 rounded-2xl border p-4 transition-all duration-200 ${
                    selectedMode === m.value
                      ? 'border-indigo-600 bg-indigo-50/40 ring-1 ring-indigo-600 shadow-sm'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <input
                    type="radio"
                    name="enroll_mode"
                    value={m.value}
                    checked={selectedMode === m.value}
                    onChange={() => setSelectedMode(m.value)}
                    className="mt-1 h-4 w-4 text-indigo-600 accent-indigo-600 focus:ring-indigo-500"
                  />
                  <div className="flex-1">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-slate-900">{m.label}</span>
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 uppercase">
                        {m.tag}
                      </span>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600">{m.desc}</p>
                  </div>
                </label>
              ))}
            </div>

            <div className="mt-8 flex justify-end gap-3 border-t border-slate-100 pt-5">
              <button
                type="button"
                disabled={enrolling}
                onClick={() => setEnrollCourse(null)}
                className="rounded-xl border border-slate-300 px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={enrolling}
                onClick={handleConfirmEnroll}
                className="rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-bold text-white shadow-md shadow-indigo-600/20 transition hover:bg-indigo-700 active:scale-95 disabled:opacity-60"
              >
                {enrolling ? 'Enrolling...' : 'Confirm Enrollment & Launch'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
