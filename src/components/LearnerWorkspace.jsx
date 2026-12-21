
import { useEffect, useRef, useState } from 'react'
import { apiFetch, getCourseVideoUrl } from '../api'
import { secondsToTimestamp } from '../utils/time'
import AgentMonitorPanel from './AgentMonitorPanel'

/* ---------- Inline Icons (no packages needed) ---------- */
const IconWrap = ({ className = 'h-4 w-4', children }) => (
  <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
    {children}
  </svg>
)
const ArrowLeft = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" /></IconWrap>
const PlayIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" /><path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></IconWrap>
const CheckIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></IconWrap>
const LockIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" /></IconWrap>
const BrainIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M20 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" /></IconWrap>
const FlaskIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></IconWrap>
const TargetIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" /></IconWrap>
const ClockIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></IconWrap>
const SparkleIcon = (p) => <IconWrap {...p}><path strokeLinecap="round" strokeLinejoin="round" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 20l-2.286-6.857L5 12l5.714-2.143L13 4z" /></IconWrap>

export default function LearnerWorkspace({ courseId, userId, onBack, onStatusFlags, onToast }) {
  const [course, setCourse] = useState(null)
  const [enrollment, setEnrollment] = useState(null)
  const [modules, setModules] = useState([])
  const [loading, setLoading] = useState(true)

  // Step 1: Assessment
  const [quiz, setQuiz] = useState(null)
  const [quizAnswers, setQuizAnswers] = useState([null, null, null, null])
  const [quizResult, setQuizResult] = useState(null)
  const [submittingQuiz, setSubmittingQuiz] = useState(false)

  // Step 2: Video + active module
  const [activeModuleId, setActiveModuleId] = useState(null)
  const [moduleFinishedPrompt, setModuleFinishedPrompt] = useState(false)
  const [completingModule, setCompletingModule] = useState(false)
  const videoRef = useRef(null)
  const pendingSeekRef = useRef(null)
  const lastProgressRef = useRef({ moduleId: null, at: 0 })

  // Step 3: Flashcards
  const [cards, setCards] = useState([])
  const [cardIdx, setCardIdx] = useState(0)
  const [learnerRecallInput, setLearnerRecallInput] = useState('')
  const [cardRevealed, setCardRevealed] = useState(false)
  const [lastDueInfo, setLastDueInfo] = useState('')
  const [advanceAllowed, setAdvanceAllowed] = useState(false)
  const [dueRefreshKey, setDueRefreshKey] = useState(0)

  // Step 4: Exercise
  const [exercises, setExercises] = useState([])
  const [activeExIdx, setActiveExIdx] = useState(0)
  const [exerciseAnswer, setExerciseAnswer] = useState('')
  const [generatingEx, setGeneratingEx] = useState(false)
  const [submittingEx, setSubmittingEx] = useState(false)
  const [exFeedback, setExFeedback] = useState(null)

  const activeModule = modules.find((m) => m.id === activeModuleId) || null

  const loadModuleCards = async (modId, modeOverride = null) => {
    try {
      const data = await apiFetch(`/api/modules/${modId}/cards`)
      setCards(data.cards || [])
      setCardIdx(0)
      setCardRevealed(false)
      setLearnerRecallInput('')
      setLastDueInfo('')
      const mode = modeOverride || enrollment?.mode
      setAdvanceAllowed(mode === 'theory' ? true : Boolean(data.advance_allowed))
    } catch {
      // wait for ready status
    }
  }

  const applyPendingSeek = () => {
    const video = videoRef.current
    const next = pendingSeekRef.current
    if (!video || !next) return
    const run = () => {
      if (pendingSeekRef.current !== next) return
      pendingSeekRef.current = null
      video.currentTime = next.time
      if (next.play) video.play().catch(() => {})
    }
    if (video.readyState >= 1) run()
    else video.addEventListener('loadedmetadata', run, { once: true })
  }

  const selectModule = async (mod, enrollObj = enrollment, shouldPlay = true) => {
    // STRICT SECURITY: Don't allow selecting locked future modules
    if (enrollObj && mod.order_index > enrollObj.current_module_index) {
      onToast('Complete your current module first to unlock this module.', 'error')
      return
    }

    setActiveModuleId(mod.id)
    setModuleFinishedPrompt(false)
    setCards([])
    setExercises([])
    setExFeedback(null)
    setExerciseAnswer('')
    setAdvanceAllowed(enrollObj?.mode === 'theory')

    let seekTo = Number(mod.start_time)
    try {
      const rows = await apiFetch(`/api/courses/${courseId}/progress`)
      const savedRow = (rows || []).find((row) => row.module_id === mod.id)
      const saved = Number(savedRow?.last_watched_timestamp)
      const start = Number(mod.start_time)
      const end = Number(mod.end_time)
      if (
        savedRow &&
        savedRow.completion_status !== 'completed' &&
        Number.isFinite(saved) &&
        saved > start + 1 &&
        saved < end - 1
      ) {
        seekTo = saved
      }
    } catch {
      /* start at module start */
    }

    try {
      const openRes = await apiFetch(`/api/modules/${mod.id}/open`, { method: 'POST' })
      setModules((prev) => prev.map((m) => (m.id === mod.id ? { ...m, status: openRes.status } : m)))
      if (openRes.status === 'ready') await loadModuleCards(mod.id, enrollObj?.mode)
    } catch (err) {
      onToast(err.message, 'error')
    }

    pendingSeekRef.current = { time: seekTo, play: shouldPlay }
    applyPendingSeek()
  }

  const loadWorkspace = async () => {
    setLoading(true)
    setQuizResult(null)
    try {
      const [coursesList, enrollData, modsData] = await Promise.all([
        apiFetch('/api/courses'),
        apiFetch(`/api/enrollment/${courseId}`),
        apiFetch(`/api/courses/${courseId}/modules`),
      ])
      const foundCourse = (coursesList || []).find((c) => c.id === courseId) || null
      setCourse(foundCourse)
      setEnrollment(enrollData)
      setModules(modsData || [])

      if (enrollData.baseline_score === null) {
        const qData = await apiFetch(`/api/assessment/${courseId}`)
        setQuiz(qData)
        setQuizResult(null)
        const len = qData?.questions?.length || 4
        setQuizAnswers(Array(len).fill(null))
      } else if (modsData && modsData.length > 0) {
        const targetIdx = Math.min(enrollData.current_module_index, modsData.length - 1)
        const targetMod = modsData[Math.max(0, targetIdx)]
        if (targetMod) await selectModule(targetMod, enrollData, false)
      }
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadWorkspace()
  }, [courseId, userId])

  useEffect(() => {
    if (!activeModule || activeModule.status === 'ready' || enrollment?.baseline_score === null) return
    const timer = setInterval(async () => {
      try {
        const res = await apiFetch(`/api/modules/${activeModule.id}/open`, { method: 'POST' })
        setModules((prev) => prev.map((m) => (m.id === activeModule.id ? { ...m, status: res.status } : m)))
        if (res.status === 'ready') await loadModuleCards(activeModule.id)
      } catch {
        /* keep polling */
      }
    }, 3000)
    return () => clearInterval(timer)
  }, [activeModule?.id, activeModule?.status, enrollment?.baseline_score, userId])

  useEffect(() => {
    if (!loading) applyPendingSeek()
  }, [loading, activeModuleId])

  const persistWatchProgress = (seconds) => {
    if (!activeModule) return
    const now = Date.now()
    const prev = lastProgressRef.current
    if (prev.moduleId === activeModule.id && now - prev.at < 5000) return
    lastProgressRef.current = { moduleId: activeModule.id, at: now }
    apiFetch(`/api/modules/${activeModule.id}/progress`, {
      method: 'POST',
      body: JSON.stringify({ last_watched_timestamp: Number(seconds.toFixed(1)), completion_status: 'in_progress' }),
    }).catch(() => {})
  }

  /* =====================================================================
     STRICT VIDEO PLAYBACK & SCRUBBING ENFORCEMENT
     Prevents user from playing or scrubbing into locked next module videos
  ===================================================================== */
  const handleVideoTimeUpdate = () => {
    if (!videoRef.current || !activeModule) return
    const current = videoRef.current.currentTime
    const start = Number(activeModule.start_time)
    const end = Number(activeModule.end_time)

    // 1. If player drifted earlier than this module's start time, snap to start
    if (current < start) {
      videoRef.current.currentTime = start
      return
    }

    // 2. HARD STOP: Reached or exceeded end of active module
    if (current >= end) {
      videoRef.current.currentTime = end
      videoRef.current.pause()
      setModuleFinishedPrompt(true)
      return
    }

    // 3. Normal progress persistence within module bounds
    persistWatchProgress(current)
  }

  const handleVideoSeeking = () => {
    if (!videoRef.current || !activeModule) return
    const current = videoRef.current.currentTime
    const start = Number(activeModule.start_time)
    const end = Number(activeModule.end_time)

    // Block scrubbing ahead into future locked modules
    if (current > end) {
      videoRef.current.currentTime = end
      videoRef.current.pause()
      setModuleFinishedPrompt(true)
      onToast('Next module video is locked until you finish this module.', 'info')
    } else if (current < start) {
      videoRef.current.currentTime = start
    }
  }

  const handleVideoPlay = () => {
    if (!videoRef.current || !activeModule) return
    const current = videoRef.current.currentTime
    const start = Number(activeModule.start_time)
    const end = Number(activeModule.end_time)

    // If user clicks play when at the end of the module, replay this module
    // rather than spilling into the locked next module
    if (current >= end - 0.25) {
      videoRef.current.currentTime = start
      videoRef.current.play().catch(() => {})
    }
  }

  const handleSubmitQuiz = async () => {
    if (quizAnswers.some((a) => a === null)) {
      onToast('Please answer all diagnostic questions.', 'error')
      return
    }
    setSubmittingQuiz(true)
    try {
      const res = await apiFetch(`/api/assessment/${courseId}/submit`, {
        method: 'POST',
        body: JSON.stringify({ answers: quizAnswers }),
      })
      setQuizResult(res)
      onToast(`Baseline complete! Assigned Level ${res.level}.`, 'success')
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setSubmittingQuiz(false)
    }
  }

  const handleContinueAfterQuiz = async () => {
    setQuizResult(null)
    await loadWorkspace()
  }

  const handleReviewFlashcard = async (rating) => {
    const currentCard = cards[cardIdx]
    if (!currentCard) return
    try {
      const res = await apiFetch(`/api/cards/${currentCard.card_id}/review`, {
        method: 'POST',
        body: JSON.stringify({ rating }),
      })
      setLastDueInfo(`Next due: ${res.next_review_date} (in ${res.interval_days} day${res.interval_days === 1 ? '' : 's'})`)
      setDueRefreshKey((k) => k + 1)
    } catch (err) {
      onToast(err.message, 'error')
    }
  }

  const handleGenerateExercise = async (isRetest = false) => {
    if (!activeModule) return
    setGeneratingEx(true)
    setExFeedback(null)
    setExerciseAnswer('')
    try {
      const res = await apiFetch(`/api/modules/${activeModule.id}/exercise`, {
        method: 'POST',
        body: JSON.stringify({ is_retest: isRetest }),
      })
      setExercises(res.exercises || [])
      setActiveExIdx(0)
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setGeneratingEx(false)
    }
  }

  const handleSubmitExercise = async () => {
    const currentEx = exercises[activeExIdx]
    if (!currentEx) return
    if (!exerciseAnswer.trim()) {
      onToast('Write your answer before submitting.', 'error')
      return
    }
    setSubmittingEx(true)
    try {
      const res = await apiFetch(`/api/exercises/${currentEx.attempt_id}/submit`, {
        method: 'POST',
        body: JSON.stringify({ answer: exerciseAnswer }),
      })
      setExFeedback(res)
      setEnrollment((prev) => (prev ? { ...prev, current_level: res.new_level } : prev))
      if (res.advance_allowed) setAdvanceAllowed(true)
      onToast(`Exercise scored ${Math.round(res.score)}%.`, res.score >= 80 ? 'success' : 'info')
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setSubmittingEx(false)
    }
  }

  const handleCompleteModule = async () => {
    if (!activeModule) return
    setCompletingModule(true)
    try {
      const res = await apiFetch(`/api/modules/${activeModule.id}/complete`, { method: 'POST' })
      onToast('Module completed! Next module unlocked & cards added to review queue.', 'success')
      setDueRefreshKey((k) => k + 1)
      setModuleFinishedPrompt(false)
      const [updatedEnroll, updatedMods] = await Promise.all([
        apiFetch(`/api/enrollment/${courseId}`),
        apiFetch(`/api/courses/${courseId}/modules`),
      ])
      setEnrollment(updatedEnroll)
      setModules(updatedMods || [])

      const nextIdx = Math.min(res.current_module_index, (updatedMods || []).length - 1)
      if (updatedMods && updatedMods[nextIdx] && updatedMods[nextIdx].id !== activeModule.id) {
        await selectModule(updatedMods[nextIdx], updatedEnroll, false)
      }
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setCompletingModule(false)
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[420px] flex-col items-center justify-center gap-3 text-slate-500">
        <div className="h-9 w-9 animate-spin rounded-full border-[3px] border-indigo-600 border-t-transparent" />
        <p className="text-sm font-medium">Loading adaptive workspace, modules & SM-2 queue...</p>
      </div>
    )
  }

  if (!enrollment) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-slate-200 bg-white p-10 text-center shadow-sm">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
          <LockIcon className="h-6 w-6" />
        </div>
        <h3 className="mt-4 text-base font-bold text-slate-900">Not enrolled in this course yet</h3>
        <p className="mt-1 text-sm text-slate-500">Enroll from the catalog to calibrate your baseline and unlock modules.</p>
        <button
          type="button"
          onClick={onBack}
          className="mt-5 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
        >
          Back to Catalog
        </button>
      </div>
    )
  }

  const showBaselineStep = enrollment.baseline_score === null || quizResult !== null
  const isTheoryOnly = enrollment.mode === 'theory'
  const canCompleteModule = isTheoryOnly || advanceAllowed
  const totalModules = modules.length || 1
  const completedCount = Math.min(enrollment.current_module_index, modules.length)
  const progressPct = Math.round((completedCount / totalModules) * 100)
  const currentCard = cards[cardIdx]
  const currentEx = exercises[activeExIdx]
  const scoreColor = !exFeedback
    ? 'bg-indigo-600'
    : exFeedback.score >= 80
      ? 'bg-emerald-600'
      : exFeedback.score >= 60
        ? 'bg-amber-500'
        : 'bg-rose-600'

  const steps = [
    { n: 1, title: 'Baseline', desc: 'Diagnostic 1–5', icon: <TargetIcon />, state: showBaselineStep ? 'active' : 'done' },
    {
      n: 2,
      title: 'Watch',
      desc: 'Timestamped video',
      icon: <PlayIcon />,
      state: showBaselineStep ? 'todo' : activeModule?.status === 'ready' ? 'done' : 'active',
    },
    { n: 3, title: 'Recall', desc: 'SM-2 flashcards', icon: <BrainIcon />, state: showBaselineStep ? 'todo' : cards.length > 0 ? 'active' : 'todo' },
    {
      n: 4,
      title: isTheoryOnly ? 'Complete' : 'Practice',
      desc: isTheoryOnly ? 'Mark complete' : 'Rubric exercise',
      icon: <FlaskIcon />,
      state: advanceAllowed && !showBaselineStep ? 'done' : showBaselineStep ? 'todo' : 'active',
    },
  ]

  return (
    <div className="mx-auto max-w-7xl space-y-6 pb-12 font-sans antialiased">
      {/* Top nav */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50"
        >
          <ArrowLeft /> Back to Catalog
        </button>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center rounded-full bg-indigo-50 px-3 py-1 text-xs font-bold capitalize text-indigo-700 ring-1 ring-inset ring-indigo-600/20">
            {enrollment.mode} mode
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-900 px-3 py-1 text-xs font-bold text-white">
            <SparkleIcon className="h-3.5 w-3.5 text-amber-300" /> Level {enrollment.current_level} / 5
          </span>
        </div>
      </div>

      {/* Course header */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="h-1.5 w-full bg-gradient-to-r from-indigo-600 via-violet-600 to-emerald-500" />
        <div className="p-5 sm:p-6">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0">
              <h1 className="truncate text-xl font-extrabold tracking-tight text-slate-900 sm:text-2xl">
                {course?.title || `Course #${courseId}`}
              </h1>
              <p className="mt-1 line-clamp-2 max-w-3xl text-sm text-slate-600">
                {course?.description || 'Adaptive mastery workspace with calibrated video, active recall, and rubric-graded practice.'}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 font-semibold">
                  <ClockIcon className="h-3.5 w-3.5" /> Module {Math.min(enrollment.current_module_index + 1, totalModules)} of {modules.length}
                </span>
                {enrollment.baseline_score !== null && (
                  <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-800 ring-1 ring-inset ring-emerald-600/20">
                    <CheckIcon className="h-3.5 w-3.5" /> Baseline {Math.round(enrollment.baseline_score)}%
                  </span>
                )}
                {!canCompleteModule && (
                  <span className="inline-flex items-center rounded-lg bg-amber-50 px-2.5 py-1 font-semibold text-amber-800 ring-1 ring-inset ring-amber-600/20">
                    Pass exercise to unlock next module
                  </span>
                )}
                {canCompleteModule && !showBaselineStep && (
                  <span className="inline-flex items-center rounded-lg bg-indigo-50 px-2.5 py-1 font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-600/20">
                    Ready to complete module
                  </span>
                )}
              </div>
            </div>
            <div className="w-full max-w-xs shrink-0 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-600">
                <span>Course progress</span>
                <span className="tabular-nums text-slate-900">{progressPct}%</span>
              </div>
              <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                <div className="h-full rounded-full bg-gradient-to-r from-indigo-600 to-violet-600 transition-all" style={{ width: `${progressPct}%` }} />
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
                {completedCount} / {modules.length} modules completed. Subsequent module videos unlock in sequence.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Stepper */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {steps.map((s) => (
          <div
            key={s.n}
            className={`flex items-center gap-3 rounded-2xl border p-3.5 ${
              s.state === 'active'
                ? 'border-indigo-600 bg-indigo-50/50 ring-1 ring-indigo-600 shadow-sm'
                : s.state === 'done'
                  ? 'border-emerald-200 bg-emerald-50/50'
                  : 'border-slate-200 bg-white'
            }`}
          >
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                s.state === 'active'
                  ? 'bg-indigo-600 text-white'
                  : s.state === 'done'
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 text-slate-500'
              }`}
            >
              {s.state === 'done' ? <CheckIcon /> : s.icon}
            </div>
            <div className="min-w-0">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Step {s.n}</div>
              <div className="truncate text-sm font-bold text-slate-900">{s.title}</div>
              <div className="truncate text-[11px] text-slate-500">{s.desc}</div>
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* LEFT */}
        <div className="space-y-6 lg:col-span-8">
          {showBaselineStep && quiz ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1 text-xs font-bold text-white">
                    <TargetIcon className="h-3.5 w-3.5" /> Step 1 • Baseline Assessment
                  </span>
                  <h2 className="mt-3 text-lg font-extrabold text-slate-900">Calibrate your starting level</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Answer all {quiz.questions?.length || 4} diagnostics. The engine maps your score to Level 1–5 and unlocks your first module.
                  </p>
                </div>
              </div>

              <div className="mt-6 space-y-4">
                {(quiz.questions || []).map((q, qIdx) => (
                  <div key={q.index ?? qIdx} className="rounded-2xl border border-slate-200 bg-slate-50/40 p-4 sm:p-5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="text-sm font-bold text-slate-900">
                        <span className="mr-2 inline-flex h-6 w-6 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">
                          {qIdx + 1}
                        </span>
                        {q.question}
                      </p>
                      <span className="shrink-0 rounded-full bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600 ring-1 ring-slate-200">
                        {q.concept}
                      </span>
                    </div>
                    <div className="mt-3 grid gap-2">
                      {q.options.map((opt, oIdx) => {
                        const selected = quizAnswers[qIdx] === oIdx
                        const judged = quizResult !== null && selected
                        const correctPick = judged && quizResult.correct[qIdx]
                        const wrongPick = judged && !quizResult.correct[qIdx]
                        return (
                          <label
                            key={oIdx}
                            className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-sm transition ${
                              correctPick
                                ? 'border-emerald-500 bg-emerald-50 font-semibold text-emerald-900'
                                : wrongPick
                                  ? 'border-rose-500 bg-rose-50 font-semibold text-rose-900'
                                  : selected
                                    ? 'border-indigo-600 bg-indigo-50/70 font-semibold text-slate-900 ring-1 ring-indigo-600'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                            } ${quizResult ? 'cursor-default opacity-95' : ''}`}
                          >
                            <input
                              type="radio"
                              disabled={quizResult !== null}
                              name={`q_${qIdx}`}
                              checked={selected}
                              onChange={() => {
                                const next = [...quizAnswers]
                                next[qIdx] = oIdx
                                setQuizAnswers(next)
                              }}
                              className="h-4 w-4 accent-indigo-600"
                            />
                            <span>{opt}</span>
                          </label>
                        )
                      })}
                    </div>
                    {quizResult && (
                      <div
                        className={`mt-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${
                          quizResult.correct[qIdx] ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'
                        }`}
                      >
                        {quizResult.correct[qIdx] ? (
                          <>
                            <CheckIcon className="h-3.5 w-3.5" /> Correct
                          </>
                        ) : (
                          'Incorrect'
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {quizResult ? (
                <div className="mt-6 flex flex-col gap-4 rounded-2xl border border-emerald-200 bg-gradient-to-r from-emerald-50 to-teal-50 p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-base font-extrabold text-emerald-950">
                      Baseline {Math.round(quizResult.baseline_score)}% — Level {quizResult.level} / 5 assigned
                    </div>
                    <p className="mt-0.5 text-xs text-emerald-800">Module 1 video is unlocked. Subsequent modules unlock upon module completion.</p>
                  </div>
                  <button
                    type="button"
                    onClick={handleContinueAfterQuiz}
                    className="shrink-0 rounded-xl bg-emerald-700 px-5 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-800 active:scale-95"
                  >
                    Start Learning →
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={submittingQuiz}
                  onClick={handleSubmitQuiz}
                  className="mt-6 w-full rounded-xl bg-indigo-600 px-5 py-3 text-sm font-bold text-white shadow-md shadow-indigo-600/20 transition hover:bg-indigo-700 active:scale-[0.99] disabled:opacity-60 sm:w-auto"
                >
                  {submittingQuiz ? 'Grading diagnostics...' : 'Submit Baseline Assessment'}
                </button>
              )}
            </div>
          ) : (
            <>
              {/* STEP 2: VIDEO PLAYER WITH BOUNDARY GUARDS */}
              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-900 px-3 py-1 text-xs font-bold text-white">
                    <PlayIcon className="h-3.5 w-3.5" /> Step 2 • Watch Module
                  </span>
                  {activeModule && (
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 ring-1 ring-inset ring-amber-600/20">
                        <LockIcon className="h-3 w-3 text-amber-600" /> Locked to {secondsToTimestamp(activeModule.start_time)} – {secondsToTimestamp(activeModule.end_time)}
                      </span>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-5 md:grid-cols-12">
                  <div className="md:col-span-7">
                    <div className="relative overflow-hidden rounded-2xl bg-black shadow ring-1 ring-slate-900/20 aspect-video">
                      <video
                        ref={videoRef}
                        controls
                        playsInline
                        preload="metadata"
                        src={getCourseVideoUrl(courseId)}
                        onTimeUpdate={handleVideoTimeUpdate}
                        onSeeking={handleVideoSeeking}
                        onSeeked={handleVideoSeeking}
                        onPlay={handleVideoPlay}
                        className="h-full w-full"
                      />
                      {activeModule && (
                        <div className="pointer-events-none absolute left-3 top-3 max-w-[80%] truncate rounded-lg bg-black/70 px-2.5 py-1 text-xs font-semibold text-white backdrop-blur">
                          {activeModule.title}
                        </div>
                      )}
                    </div>

                    {activeModule && (
                      <div className="mt-4 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                        <div className="min-w-0">
                          <div className="truncate text-sm font-bold text-slate-900">{activeModule.title}</div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            Playback boundary enforced: video halts at {secondsToTimestamp(activeModule.end_time)}. Next module unlocks once completed.
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={!canCompleteModule || completingModule}
                          onClick={handleCompleteModule}
                          title={
                            canCompleteModule
                              ? 'Mark complete and unlock next module'
                              : 'Complete practical exercise (score ≥80 or 2 retests) before advancing'
                          }
                          className="shrink-0 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-emerald-700 active:scale-95 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500 disabled:shadow-none"
                        >
                          {completingModule ? 'Completing...' : 'Mark module complete'}
                        </button>
                      </div>
                    )}

                    {!canCompleteModule && (
                      <p className="mt-2 text-[11px] leading-relaxed text-amber-700">
                        🔒 Next module video is locked: complete flashcards & practical exercise in Step 3/4 to advance.
                      </p>
                    )}

                    {moduleFinishedPrompt && activeModule && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50/80 px-4 py-3">
                        <span className="text-xs font-semibold text-indigo-900">
                          Module video finished! Complete the steps below to unlock Module #{activeModule.order_index + 2}.
                        </span>
                        <button
                          type="button"
                          disabled={!canCompleteModule || completingModule}
                          onClick={handleCompleteModule}
                          className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:bg-slate-300 disabled:text-slate-600"
                        >
                          Mark complete
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="md:col-span-5">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Course Modules</span>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">
                        {completedCount}/{modules.length}
                      </span>
                    </div>
                    <div className="max-h-[380px] space-y-2 overflow-y-auto pr-1">
                      {modules.map((m) => {
                        const unlocked = m.order_index <= enrollment.current_module_index
                        const isActive = activeModule?.id === m.id
                        const completed = m.order_index < enrollment.current_module_index
                        return (
                          <button
                            key={m.id}
                            type="button"
                            disabled={!unlocked}
                            onClick={() => selectModule(m, enrollment, true)}
                            className={`w-full rounded-xl border p-3 text-left transition ${
                              isActive
                                ? 'border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600 shadow-sm'
                                : unlocked
                                  ? 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50'
                                  : 'cursor-not-allowed border-slate-100 bg-slate-50 opacity-60'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-bold text-slate-900">
                                {m.order_index + 1}. {m.title}
                              </span>
                              {!unlocked ? (
                                <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-bold uppercase text-slate-400">
                                  <LockIcon className="h-3 w-3" /> Locked
                                </span>
                              ) : completed ? (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                                  <CheckIcon className="h-3 w-3" /> Done
                                </span>
                              ) : isActive ? (
                                <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-indigo-600" />
                              ) : null}
                            </div>
                            <div className="mt-1.5 flex items-center justify-between text-[11px]">
                              <span className="font-mono text-slate-500">
                                {secondsToTimestamp(m.start_time)}–{secondsToTimestamp(m.end_time)}
                              </span>
                              <span
                                className={`font-bold capitalize ${
                                  m.status === 'ready'
                                    ? 'text-emerald-700'
                                    : m.status === 'processing'
                                      ? 'text-amber-700'
                                      : 'text-slate-500'
                                }`}
                              >
                                ● {m.status}
                              </span>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>

              {activeModule && activeModule.status !== 'ready' ? (
                <div className="flex items-start gap-4 rounded-2xl border border-amber-200 bg-gradient-to-r from-amber-50 to-orange-50 p-5 shadow-sm">
                  <div className="mt-0.5 h-6 w-6 shrink-0 animate-spin rounded-full border-[3px] border-amber-600 border-t-transparent" />
                  <div>
                    <div className="text-sm font-extrabold text-amber-950">Preparing your module — agents are working…</div>
                    <p className="mt-1 text-xs leading-relaxed text-amber-900">
                      Extracting audio slice → Whisper transcription → Recall Agent synthesis → shared SM-2 flashcards. This usually takes under a minute.
                    </p>
                  </div>
                </div>
              ) : activeModule ? (
                <>
                  {/* STEP 3 */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-600 px-3 py-1 text-xs font-bold text-white">
                        <BrainIcon className="h-3.5 w-3.5" /> Step 3 • Active Recall
                      </span>
                      {cards.length > 0 && (
                        <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold tabular-nums text-slate-700">
                          {cardIdx + 1} / {cards.length}
                        </span>
                      )}
                    </div>
                    {cards.length > 0 && (
                      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                        <div
                          className="h-full rounded-full bg-violet-600 transition-all"
                          style={{ width: `${((cardIdx + 1) / cards.length) * 100}%` }}
                        />
                      </div>
                    )}

                    {cards.length === 0 ? (
                      <p className="mt-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm text-slate-500">
                        No flashcards for this module yet.
                      </p>
                    ) : currentCard ? (
                      <div className="mt-4 space-y-4">
                        <div className="rounded-2xl border border-slate-200 bg-gradient-to-b from-slate-50 to-white p-5">
                          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Prompt — recall from memory</div>
                          <p className="mt-1.5 text-[15px] font-bold leading-snug text-slate-900">{currentCard.question}</p>
                        </div>
                        <div>
                          <label className="mb-1.5 block text-xs font-bold text-slate-700">
                            Your recall attempt <span className="font-normal text-slate-400">(type before revealing)</span>
                          </label>
                          <textarea
                            rows={3}
                            value={learnerRecallInput}
                            onChange={(e) => setLearnerRecallInput(e.target.value)}
                            placeholder="Type key points, definitions, steps..."
                            className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-violet-500 focus:outline-none focus:ring-4 focus:ring-violet-500/10"
                          />
                        </div>
                        {!cardRevealed ? (
                          <button
                            type="button"
                            onClick={() => setCardRevealed(true)}
                            className="rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-bold text-white shadow transition hover:bg-slate-800 active:scale-95"
                          >
                            Reveal Answer
                          </button>
                        ) : (
                          <div className="space-y-3">
                            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4">
                              <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">Answer</div>
                              <p className="mt-1 text-sm leading-relaxed text-emerald-950">{currentCard.answer}</p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 p-3">
                              <span className="mr-1 text-xs font-bold text-slate-600">Rate recall:</span>
                              <button
                                type="button"
                                onClick={() => handleReviewFlashcard('again')}
                                className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-rose-700 active:scale-95"
                              >
                                Again
                              </button>
                              <button
                                type="button"
                                onClick={() => handleReviewFlashcard('good')}
                                className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 active:scale-95"
                              >
                                Good
                              </button>
                              <button
                                type="button"
                                onClick={() => handleReviewFlashcard('easy')}
                                className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 active:scale-95"
                              >
                                Easy
                              </button>
                              {lastDueInfo && (
                                <span className="ml-auto rounded-full bg-indigo-100 px-2.5 py-1 text-[11px] font-bold text-indigo-800">
                                  {lastDueInfo}
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                        <div className="flex items-center justify-between border-t border-slate-100 pt-3">
                          <button
                            type="button"
                            disabled={cardIdx === 0}
                            onClick={() => {
                              setCardIdx((i) => Math.max(0, i - 1))
                              setCardRevealed(false)
                              setLearnerRecallInput('')
                              setLastDueInfo('')
                            }}
                            className="rounded-lg border border-slate-300 px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                          >
                            ← Previous
                          </button>
                          <div className="flex gap-1.5">
                            {cards.map((_, i) => (
                              <span key={i} className={`h-1.5 w-1.5 rounded-full ${i === cardIdx ? 'bg-violet-600' : 'bg-slate-200'}`} />
                            ))}
                          </div>
                          <button
                            type="button"
                            disabled={cardIdx >= cards.length - 1}
                            onClick={() => {
                              setCardIdx((i) => Math.min(cards.length - 1, i + 1))
                              setCardRevealed(false)
                              setLearnerRecallInput('')
                              setLastDueInfo('')
                            }}
                            className="rounded-lg border border-slate-300 px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                          >
                            Next →
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* STEP 4 */}
                  {!isTheoryOnly && (
                    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1 text-xs font-bold text-white">
                          <FlaskIcon className="h-3.5 w-3.5" /> Step 4 • Practical & Adaptation
                        </span>
                        <span className="rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-bold text-indigo-700">
                          Level {enrollment.current_level}
                        </span>
                      </div>

                      {exercises.length === 0 ? (
                        <div className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-slate-50/60 p-6 text-center">
                          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-md shadow-indigo-600/30">
                            <FlaskIcon className="h-5 w-5" />
                          </div>
                          <h3 className="mt-3 text-sm font-bold text-slate-900">Generate Level {enrollment.current_level} exercise</h3>
                          <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
                            Calibrated from this module's Concept Sheet. Score ≥ 80% to unlock the next module.
                          </p>
                          <button
                            type="button"
                            disabled={generatingEx}
                            onClick={() => handleGenerateExercise(false)}
                            className="mt-4 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white shadow-md shadow-indigo-600/20 hover:bg-indigo-700 active:scale-95 disabled:opacity-60"
                          >
                            {generatingEx ? 'Generating calibrated task...' : 'Generate Practical Exercise'}
                          </button>
                        </div>
                      ) : currentEx ? (
                        <div className="mt-4 space-y-4">
                          {exercises.length > 1 && (
                            <div className="flex flex-wrap gap-2">
                              {exercises.map((ex, i) => (
                                <button
                                  key={ex.attempt_id}
                                  type="button"
                                  onClick={() => {
                                    setActiveExIdx(i)
                                    setExFeedback(null)
                                    setExerciseAnswer('')
                                  }}
                                  className={`rounded-lg border px-3.5 py-1.5 text-xs font-bold ${
                                    activeExIdx === i
                                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700 ring-1 ring-indigo-600'
                                      : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                                  }`}
                                >
                                  Exercise {i + 1}
                                </button>
                              ))}
                            </div>
                          )}
                          <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 sm:p-5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="rounded-md bg-slate-900 px-2 py-1 text-[11px] font-bold uppercase tracking-wide text-white">
                                {currentEx.type}
                              </span>
                              <span className="rounded-md bg-indigo-100 px-2 py-1 text-[11px] font-bold text-indigo-800">Level {currentEx.level}</span>
                              {currentEx.is_retest && (
                                <span className="rounded-md bg-amber-100 px-2 py-1 text-[11px] font-bold text-amber-800">Retest</span>
                              )}
                            </div>
                            <p className="mt-3 text-sm font-medium leading-relaxed text-slate-900">{currentEx.task}</p>
                            <div className="mt-3 flex flex-wrap gap-1.5">
                              {(currentEx.rubric || []).map((r, idx) => (
                                <span
                                  key={idx}
                                  className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600"
                                >
                                  {r.item} • {r.points} pts
                                </span>
                              ))}
                            </div>
                          </div>
                          <div>
                            <label className="mb-1.5 block text-xs font-bold text-slate-700">Your Solution</label>
                            <textarea
                              rows={5}
                              value={exerciseAnswer}
                              onChange={(e) => setExerciseAnswer(e.target.value)}
                              placeholder="Write explanation, design, or code here..."
                              className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 font-mono text-[13px] leading-relaxed focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={submittingEx}
                            onClick={handleSubmitExercise}
                            className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white shadow-md shadow-indigo-600/20 hover:bg-indigo-700 active:scale-95 disabled:opacity-60"
                          >
                            {submittingEx ? 'Grading & analyzing...' : 'Submit for Rubric Grading'}
                          </button>

                          {exFeedback && (
                            <div className="space-y-4 rounded-2xl border border-slate-200 bg-slate-50/60 p-4 sm:p-5">
                              <div className="flex flex-wrap items-center justify-between gap-3">
                                <div>
                                  <div className="text-lg font-extrabold text-slate-900">Score: {Math.round(exFeedback.score)}%</div>
                                  <div className="mt-1.5 h-2 w-48 overflow-hidden rounded-full bg-slate-200">
                                    <div
                                      className={`h-full rounded-full ${scoreColor}`}
                                      style={{ width: `${Math.min(100, Math.round(exFeedback.score))}%` }}
                                    />
                                  </div>
                                </div>
                                <div className="rounded-xl border border-indigo-200 bg-white px-3.5 py-2 text-xs font-bold text-indigo-700">
                                  Level {exFeedback.old_level} → {exFeedback.new_level}
                                </div>
                              </div>
                              <div className="space-y-2">
                                {(exFeedback.items || []).map((it, idx) => (
                                  <div key={idx} className="rounded-xl border border-slate-200 bg-white p-3 text-xs">
                                    <div className="flex items-center justify-between font-bold text-slate-900">
                                      <span>{it.item}</span>
                                      <span className="tabular-nums">
                                        {it.points_awarded} / {it.max_points}
                                      </span>
                                    </div>
                                    <p className="mt-1 leading-relaxed text-slate-600">{it.comment}</p>
                                  </div>
                                ))}
                              </div>
                              <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 text-xs leading-relaxed">
                                <div className="text-[11px] font-bold uppercase tracking-wider text-amber-800">What & Why</div>
                                <div className="mt-2 space-y-1.5 text-slate-700">
                                  {(exFeedback.feedback?.what_missed || []).map((wm, idx) => (
                                    <div key={idx}>
                                      <span className="font-bold text-slate-900">{wm.item}: </span>
                                      {wm.why}
                                    </div>
                                  ))}
                                  <div>
                                    <span className="font-bold text-slate-900">Root cause: </span>
                                    {exFeedback.feedback?.root_cause}
                                  </div>
                                  <div>
                                    <span className="font-bold text-slate-900">Next step: </span>
                                    {exFeedback.feedback?.next_step}
                                  </div>
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-3">
                                {exFeedback.trigger_retest && (
                                  <button
                                    type="button"
                                    disabled={generatingEx}
                                    onClick={() => handleGenerateExercise(true)}
                                    className="rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-700 active:scale-95 disabled:opacity-60"
                                  >
                                    {generatingEx ? 'Generating retest...' : 'Take Adaptive Retest'}
                                  </button>
                                )}
                                {exFeedback.advance_allowed && (
                                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700">
                                    <CheckIcon className="h-4 w-4" /> Mastery met — click “Mark module complete” above to unlock the next video!
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>

        {/* RIGHT */}
        <div className="lg:col-span-4">
          <div className="space-y-5 lg:sticky lg:top-6">
            <AgentMonitorPanel
              userId={userId}
              enrollment={enrollment}
              dueRefreshKey={dueRefreshKey}
              onStatusFlags={onStatusFlags}
              onToast={onToast}
            />
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <h4 className="text-sm font-extrabold text-slate-900">How advancement works</h4>
              <ul className="mt-3 space-y-2.5 text-xs leading-relaxed text-slate-600">
                <li className="flex gap-2">
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-indigo-100 text-[11px] font-bold text-indigo-700">
                    1
                  </span>
                  Watch the current module segment. Seeking outside this window is restricted.
                </li>
                <li className="flex gap-2">
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-violet-100 text-[11px] font-bold text-violet-700">
                    2
                  </span>
                  Recall cards build permanent retention. SM-2 reschedules each card by Again / Good / Easy.
                </li>
                <li className="flex gap-2">
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-emerald-100 text-[11px] font-bold text-emerald-700">
                    3
                  </span>
                  {isTheoryOnly
                    ? 'Complete video + recall to unlock the next module video.'
                    : 'Score ≥80% or finish 2 retests to mark complete. The next module video will unlock automatically.'}
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
