import { useEffect, useRef, useState } from 'react'
import { apiFetch, getCourseVideoUrl } from '../api'
import { secondsToTimestamp } from '../utils/time'
import AgentMonitorPanel from './AgentMonitorPanel'

export default function LearnerWorkspace({
  courseId,
  userId,
  onBack,
  onStatusFlags,
  onToast,
}) {
  const [course, setCourse] = useState(null)
  const [enrollment, setEnrollment] = useState(null)
  const [modules, setModules] = useState([])
  const [loading, setLoading] = useState(true)

  // Step 1: Assessment state
  const [quiz, setQuiz] = useState(null)
  const [quizAnswers, setQuizAnswers] = useState([null, null, null, null])
  const [quizResult, setQuizResult] = useState(null)
  const [submittingQuiz, setSubmittingQuiz] = useState(false)

  // Step 2: Video + active module state
  const [activeModuleId, setActiveModuleId] = useState(null)
  const [moduleFinishedPrompt, setModuleFinishedPrompt] = useState(false)
  const [completingModule, setCompletingModule] = useState(false)
  const videoRef = useRef(null)
  const autoPausedModuleRef = useRef(null)
  const pendingSeekRef = useRef(null)
  const lastProgressRef = useRef({ moduleId: null, at: 0 })

  // Step 3: Flashcards state
  const [cards, setCards] = useState([])
  const [cardIdx, setCardIdx] = useState(0)
  const [learnerRecallInput, setLearnerRecallInput] = useState('')
  const [cardRevealed, setCardRevealed] = useState(false)
  const [lastDueInfo, setLastDueInfo] = useState('')
  const [advanceAllowed, setAdvanceAllowed] = useState(false)
  const [dueRefreshKey, setDueRefreshKey] = useState(0)

  // Step 4: Practical Exercise state
  const [exercises, setExercises] = useState([])
  const [activeExIdx, setActiveExIdx] = useState(0)
  const [exerciseAnswer, setExerciseAnswer] = useState('')
  const [generatingEx, setGeneratingEx] = useState(false)
  const [submittingEx, setSubmittingEx] = useState(false)
  const [exFeedback, setExFeedback] = useState(null)

  const activeModule = modules.find((m) => m.id === activeModuleId) || null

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
        setQuizAnswers([null, null, null, null])
      } else if (modsData && modsData.length > 0) {
        const targetIdx = Math.min(enrollData.current_module_index, modsData.length - 1)
        const targetMod = modsData[Math.max(0, targetIdx)]
        if (targetMod) {
          await selectModule(targetMod, enrollData, false)
        }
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
      // Wait for ready status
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
    setActiveModuleId(mod.id)
    setModuleFinishedPrompt(false)
    autoPausedModuleRef.current = null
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
      // Opening at the module start is still valid if progress cannot be loaded.
    }

    try {
      const openRes = await apiFetch(`/api/modules/${mod.id}/open`, { method: 'POST' })
      setModules((prev) =>
        prev.map((m) => (m.id === mod.id ? { ...m, status: openRes.status } : m))
      )
      if (openRes.status === 'ready') {
        await loadModuleCards(mod.id, enrollObj?.mode)
      }
    } catch (err) {
      onToast(err.message, 'error')
    }

    pendingSeekRef.current = { time: seekTo, play: shouldPlay }
    applyPendingSeek()
  }

  // Poll module readiness while active module is pending/processing
  useEffect(() => {
    if (!activeModule || activeModule.status === 'ready' || enrollment?.baseline_score === null) {
      return
    }
    const timer = setInterval(async () => {
      try {
        const res = await apiFetch(`/api/modules/${activeModule.id}/open`, { method: 'POST' })
        setModules((prev) =>
          prev.map((m) => (m.id === activeModule.id ? { ...m, status: res.status } : m))
        )
        if (res.status === 'ready') {
          await loadModuleCards(activeModule.id)
        }
      } catch {
        // Keep polling gently
      }
    }, 3000)
    return () => clearInterval(timer)
  }, [activeModule?.id, activeModule?.status, enrollment?.baseline_score, userId])

  useEffect(() => {
    if (loading) return
    applyPendingSeek()
  }, [loading, activeModuleId])

  const persistWatchProgress = (seconds) => {
    if (!activeModule) return
    const now = Date.now()
    const prev = lastProgressRef.current
    if (prev.moduleId === activeModule.id && now - prev.at < 5000) return
    lastProgressRef.current = { moduleId: activeModule.id, at: now }
    apiFetch(`/api/modules/${activeModule.id}/progress`, {
      method: 'POST',
      body: JSON.stringify({
        last_watched_timestamp: Number(seconds.toFixed(1)),
        completion_status: 'in_progress',
      }),
    }).catch(() => {})
  }

  const handleVideoTimeUpdate = () => {
    if (!videoRef.current || !activeModule) return
    const current = videoRef.current.currentTime
    const start = Number(activeModule.start_time)
    const end = Number(activeModule.end_time)
    if (current >= start && current <= end) {
      persistWatchProgress(current)
    }
    if (
      videoRef.current.currentTime >= Number(activeModule.end_time) &&
      autoPausedModuleRef.current !== activeModule.id
    ) {
      autoPausedModuleRef.current = activeModule.id
      videoRef.current.pause()
      setModuleFinishedPrompt(true)
    }
  }

  const handleSubmitQuiz = async () => {
    if (quizAnswers.some((a) => a === null)) {
      onToast('Please answer all 4 diagnostic questions.', 'error')
      return
    }
    setSubmittingQuiz(true)
    try {
      const res = await apiFetch(
        `/api/assessment/${courseId}/submit`,
        {
          method: 'POST',
          body: JSON.stringify({ answers: quizAnswers }),
        },
      )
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
      const res = await apiFetch(
        `/api/cards/${currentCard.card_id}/review`,
        { method: 'POST', body: JSON.stringify({ rating }) },
      )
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
      const res = await apiFetch(
        `/api/modules/${activeModule.id}/exercise`,
        { method: 'POST', body: JSON.stringify({ is_retest: isRetest }) },
      )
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
      const res = await apiFetch(
        `/api/exercises/${currentEx.attempt_id}/submit`,
        { method: 'POST', body: JSON.stringify({ answer: exerciseAnswer }) },
      )
      setExFeedback(res)
      setEnrollment((prev) => (prev ? { ...prev, current_level: res.new_level } : prev))
      if (res.advance_allowed) {
        setAdvanceAllowed(true)
      }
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
      const res = await apiFetch(
        `/api/modules/${activeModule.id}/complete`,
        { method: 'POST' },
      )
      onToast('Module completed! Cards added to your SM-2 review queue.', 'success')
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
      <div className="flex items-center justify-center py-20 text-slate-500">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent mr-3" />
        Loading workspace...
      </div>
    )
  }

  if (!enrollment) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center">
        <p className="text-base font-semibold text-slate-900">Not enrolled in this course yet.</p>
        <button
          type="button"
          onClick={onBack}
          className="mt-4 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white"
        >
          Back to Catalog
        </button>
      </div>
    )
  }

  const showBaselineStep = enrollment.baseline_score === null || quizResult !== null
  const isTheoryOnly = enrollment.mode === 'theory'
  const canCompleteModule = isTheoryOnly || advanceAllowed

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="text-xs font-semibold text-indigo-600 hover:text-indigo-800"
          >
            ← Back to Catalog
          </button>
          <h1 className="text-xl font-bold text-slate-900 mt-1">
            {course?.title || `Course #${courseId}`}
          </h1>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left ~70%: Learning Flow */}
        <div className="lg:col-span-8 space-y-6">
          {/* STEP 1: Baseline Assessment */}
          {showBaselineStep && quiz ? (
            <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-bold text-slate-900">Step 1: Baseline Assessment</h2>
                <span className="rounded-full bg-indigo-50 px-3 py-0.5 text-xs font-semibold text-indigo-700">
                  4 Diagnostic Questions
                </span>
              </div>
              <p className="mt-1 text-sm text-slate-600">
                Complete this short diagnostic so the adaptive engine sets your starting mastery level (1–5).
              </p>

              <div className="mt-5 space-y-5">
                {quiz.questions.map((q, qIdx) => (
                  <div key={q.index} className="rounded-lg border border-slate-200 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900">
                        Q{qIdx + 1}. {q.question}
                      </span>
                      <span className="shrink-0 rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                        {q.concept}
                      </span>
                    </div>
                    <div className="mt-3 space-y-2">
                      {q.options.map((opt, oIdx) => (
                        <label
                          key={oIdx}
                          className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm transition ${
                            quizAnswers[qIdx] === oIdx
                              ? 'border-indigo-600 bg-indigo-50/50 font-medium text-slate-900'
                              : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <input
                            type="radio"
                            disabled={quizResult !== null}
                            name={`q_${qIdx}`}
                            checked={quizAnswers[qIdx] === oIdx}
                            onChange={() => {
                              const next = [...quizAnswers]
                              next[qIdx] = oIdx
                              setQuizAnswers(next)
                            }}
                            className="accent-indigo-600"
                          />
                          <span>{opt}</span>
                        </label>
                      ))}
                    </div>
                    {quizResult && (
                      <div
                        className={`mt-2 text-xs font-semibold ${
                          quizResult.correct[qIdx] ? 'text-emerald-700' : 'text-rose-600'
                        }`}
                      >
                        {quizResult.correct[qIdx] ? 'Correct' : 'Incorrect'}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {quizResult ? (
                <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                  <div>
                    <div className="text-sm font-bold text-emerald-900">
                      Baseline Score: {Math.round(quizResult.baseline_score)}% — Assigned Level{' '}
                      {quizResult.level} / 5
                    </div>
                    <p className="text-xs text-emerald-800 mt-0.5">
                      Your sliding window is preparing Module 1 and upcoming modules.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleContinueAfterQuiz}
                    className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800"
                  >
                    Start Learning →
                  </button>
                </div>
              ) : (
                <div className="mt-6">
                  <button
                    type="button"
                    disabled={submittingQuiz}
                    onClick={handleSubmitQuiz}
                    className="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                  >
                    {submittingQuiz ? 'Grading...' : 'Submit Baseline Assessment'}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* STEP 2: Video Player + Module Sidebar */}
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="grid grid-cols-1 gap-5 md:grid-cols-12">
                  {/* Video */}
                  <div className="md:col-span-8">
                    <div className="overflow-hidden rounded-xl bg-black aspect-video">
                      <video
                        ref={videoRef}
                        controls
                        src={getCourseVideoUrl(courseId)}
                        onTimeUpdate={handleVideoTimeUpdate}
                        className="h-full w-full"
                      />
                    </div>

                    {activeModule && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="text-sm font-bold text-slate-900">{activeModule.title}</div>
                          <div className="text-xs text-slate-500 font-mono">
                            {secondsToTimestamp(activeModule.start_time)} –{' '}
                            {secondsToTimestamp(activeModule.end_time)}
                          </div>
                        </div>

                        <div className="relative">
                          <button
                            type="button"
                            disabled={!canCompleteModule || completingModule}
                            onClick={handleCompleteModule}
                            title={
                              canCompleteModule
                                ? 'Mark this module complete and unlock the next module'
                                : 'Complete the practical exercise (score >= 80 or 2 retests) before advancing'
                            }
                            className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed transition"
                          >
                            {completingModule ? 'Completing...' : 'Mark module complete'}
                          </button>
                        </div>
                      </div>
                    )}

                    {moduleFinishedPrompt && activeModule && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3">
                        <span className="text-xs font-semibold text-indigo-900">
                          Module finished! Review the flashcards{isTheoryOnly ? '' : ' and complete the exercise'} below, then mark complete.
                        </span>
                        <button
                          type="button"
                          disabled={!canCompleteModule || completingModule}
                          onClick={handleCompleteModule}
                          title={
                            canCompleteModule
                              ? 'Mark module complete'
                              : 'Pass the practical exercise first'
                          }
                          className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:bg-slate-300 disabled:text-slate-600"
                        >
                          Mark module complete
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Module Sidebar */}
                  <div className="md:col-span-4 space-y-2">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">
                      Course Modules
                    </div>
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
                          className={`w-full rounded-lg border p-2.5 text-left transition ${
                            isActive
                              ? 'border-indigo-600 bg-indigo-50'
                              : unlocked
                              ? 'border-slate-200 bg-white hover:bg-slate-50'
                              : 'border-slate-100 bg-slate-50 opacity-50 cursor-not-allowed'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-900 truncate">
                              {m.order_index + 1}. {m.title}
                            </span>
                            {!unlocked ? (
                              <span className="text-[10px] font-semibold text-slate-500">Locked</span>
                            ) : completed ? (
                              <span className="text-[10px] font-semibold text-emerald-700">Done</span>
                            ) : null}
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                            <span className="font-mono">
                              {secondsToTimestamp(m.start_time)}–{secondsToTimestamp(m.end_time)}
                            </span>
                            <span
                              className={
                                m.status === 'ready'
                                  ? 'text-emerald-700 font-medium'
                                  : m.status === 'processing'
                                  ? 'text-amber-700 font-medium'
                                  : 'text-slate-500'
                              }
                            >
                              {m.status}
                            </span>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>

              {/* Module Preparing Banner OR Step 3 & Step 4 */}
              {activeModule && activeModule.status !== 'ready' ? (
                <div className="flex items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 p-5 text-amber-900">
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-amber-700 border-t-transparent" />
                  <div>
                    <div className="text-sm font-bold">Preparing your module…</div>
                    <div className="text-xs text-amber-800">
                      Extracting audio slice, running Whisper + Recall Agent, and building shared flashcards.
                    </div>
                  </div>
                </div>
              ) : activeModule ? (
                <>
                  {/* STEP 3: Active Recall Flashcards */}
                  <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                    <div className="flex items-center justify-between">
                      <h2 className="text-base font-bold text-slate-900">
                        Step 3: Active Recall Flashcards
                      </h2>
                      {cards.length > 0 && (
                        <span className="rounded-full bg-slate-100 px-3 py-0.5 text-xs font-semibold text-slate-700">
                          {cardIdx + 1} / {cards.length}
                        </span>
                      )}
                    </div>

                    {cards.length === 0 ? (
                      <p className="mt-3 text-sm text-slate-500">No flashcards available for this module.</p>
                    ) : (
                      <div className="mt-4 space-y-4">
                        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                          <div className="text-xs font-semibold uppercase text-slate-500">Prompt</div>
                          <p className="mt-1 text-base font-semibold text-slate-900">
                            {cards[cardIdx].question}
                          </p>
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">
                            Recall from memory before revealing:
                          </label>
                          <textarea
                            rows={3}
                            value={learnerRecallInput}
                            onChange={(e) => setLearnerRecallInput(e.target.value)}
                            placeholder="Type your answer or key points..."
                            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                          />
                        </div>

                        {!cardRevealed ? (
                          <button
                            type="button"
                            onClick={() => setCardRevealed(true)}
                            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
                          >
                            Reveal Answer
                          </button>
                        ) : (
                          <div className="space-y-3">
                            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4">
                              <div className="text-xs font-semibold uppercase text-emerald-800">Answer</div>
                              <p className="mt-1 text-sm text-emerald-950">{cards[cardIdx].answer}</p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-semibold text-slate-600 mr-1">Rate recall:</span>
                              <button
                                type="button"
                                onClick={() => handleReviewFlashcard('again')}
                                className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                              >
                                Again
                              </button>
                              <button
                                type="button"
                                onClick={() => handleReviewFlashcard('good')}
                                className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                              >
                                Good
                              </button>
                              <button
                                type="button"
                                onClick={() => handleReviewFlashcard('easy')}
                                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                              >
                                Easy
                              </button>
                            </div>

                            {lastDueInfo && (
                              <p className="text-xs font-semibold text-indigo-700">{lastDueInfo}</p>
                            )}
                          </div>
                        )}

                        <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                          <button
                            type="button"
                            disabled={cardIdx === 0}
                            onClick={() => {
                              setCardIdx((i) => Math.max(0, i - 1))
                              setCardRevealed(false)
                              setLearnerRecallInput('')
                              setLastDueInfo('')
                            }}
                            className="rounded border border-slate-300 px-3 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
                          >
                            Previous Card
                          </button>
                          <button
                            type="button"
                            disabled={cardIdx >= cards.length - 1}
                            onClick={() => {
                              setCardIdx((i) => Math.min(cards.length - 1, i + 1))
                              setCardRevealed(false)
                              setLearnerRecallInput('')
                              setLastDueInfo('')
                            }}
                            className="rounded border border-slate-300 px-3 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
                          >
                            Next Card
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* STEP 4: Practical Exercise & Retest (hidden in theory mode) */}
                  {!isTheoryOnly && (
                    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-base font-bold text-slate-900">
                          Step 4: Practical Exercise & Adaptation
                        </h2>
                        <span className="rounded-full bg-indigo-50 px-3 py-0.5 text-xs font-semibold text-indigo-700 border border-indigo-200">
                          Level {enrollment.current_level}
                        </span>
                      </div>

                      {exercises.length === 0 ? (
                        <div className="mt-4">
                          <p className="text-sm text-slate-600">
                            Generate an exercise calibrated to Level {enrollment.current_level} using this module's Concept Sheet.
                          </p>
                          <button
                            type="button"
                            disabled={generatingEx}
                            onClick={() => handleGenerateExercise(false)}
                            className="mt-3 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                          >
                            {generatingEx ? 'Generating Exercise...' : 'Generate Practical Exercise'}
                          </button>
                        </div>
                      ) : (
                        <div className="mt-4 space-y-4">
                          {exercises.length > 1 && (
                            <div className="flex gap-2">
                              {exercises.map((ex, i) => (
                                <button
                                  key={ex.attempt_id}
                                  type="button"
                                  onClick={() => {
                                    setActiveExIdx(i)
                                    setExFeedback(null)
                                    setExerciseAnswer('')
                                  }}
                                  className={`rounded-lg px-3 py-1 text-xs font-semibold border ${
                                    activeExIdx === i
                                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700'
                                      : 'border-slate-200 text-slate-600'
                                  }`}
                                >
                                  Exercise {i + 1}
                                </button>
                              ))}
                            </div>
                          )}

                          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold uppercase text-indigo-700">
                                {exercises[activeExIdx].type} • Level {exercises[activeExIdx].level}
                                {exercises[activeExIdx].is_retest ? ' (Retest)' : ''}
                              </span>
                            </div>
                            <p className="mt-2 text-sm font-medium text-slate-900">
                              {exercises[activeExIdx].task}
                            </p>
                            <div className="mt-3 flex flex-wrap gap-2">
                              {exercises[activeExIdx].rubric.map((r, idx) => (
                                <span
                                  key={idx}
                                  className="rounded bg-white px-2 py-0.5 text-[11px] text-slate-600 border border-slate-200"
                                >
                                  {r.item} ({r.points} pts)
                                </span>
                              ))}
                            </div>
                          </div>

                          <div>
                            <label className="block text-xs font-semibold text-slate-700 mb-1">
                              Your Solution
                            </label>
                            <textarea
                              rows={5}
                              value={exerciseAnswer}
                              onChange={(e) => setExerciseAnswer(e.target.value)}
                              placeholder="Write your explanation, design, or code here..."
                              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:border-indigo-500 focus:outline-none"
                            />
                          </div>

                          <button
                            type="button"
                            disabled={submittingEx}
                            onClick={handleSubmitExercise}
                            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                          >
                            {submittingEx ? 'Grading & Analyzing...' : 'Submit'}
                          </button>

                          {exFeedback && (
                            <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="text-base font-bold text-slate-900">
                                  Score: {Math.round(exFeedback.score)}%
                                </div>
                                <div className="rounded-full bg-white px-3 py-1 text-xs font-bold text-indigo-700 border border-indigo-200">
                                  Level {exFeedback.old_level} → {exFeedback.new_level}
                                </div>
                              </div>

                              <div className="space-y-2">
                                {exFeedback.items.map((it, idx) => (
                                  <div
                                    key={idx}
                                    className="rounded-lg bg-white p-2.5 text-xs border border-slate-200"
                                  >
                                    <div className="flex justify-between font-semibold text-slate-900">
                                      <span>{it.item}</span>
                                      <span>
                                        {it.points_awarded} / {it.max_points}
                                      </span>
                                    </div>
                                    <p className="mt-1 text-slate-600">{it.comment}</p>
                                  </div>
                                ))}
                              </div>

                              <div className="rounded-lg border border-amber-200 bg-white p-3.5 space-y-2 text-xs">
                                <div className="font-bold text-slate-900">What and Why</div>
                                {exFeedback.feedback.what_missed?.map((wm, idx) => (
                                  <div key={idx} className="text-slate-700">
                                    <span className="font-semibold">{wm.item}: </span>
                                    {wm.why}
                                  </div>
                                ))}
                                <div>
                                  <span className="font-semibold text-slate-900">Root Cause: </span>
                                  <span className="text-slate-700">{exFeedback.feedback.root_cause}</span>
                                </div>
                                <div>
                                  <span className="font-semibold text-slate-900">Next Step: </span>
                                  <span className="text-slate-700">{exFeedback.feedback.next_step}</span>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-3">
                                {exFeedback.trigger_retest && (
                                  <button
                                    type="button"
                                    disabled={generatingEx}
                                    onClick={() => handleGenerateExercise(true)}
                                    className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-700"
                                  >
                                    {generatingEx ? 'Generating Retest...' : 'Take Retest'}
                                  </button>
                                )}
                                {exFeedback.advance_allowed && (
                                  <span className="text-xs font-semibold text-emerald-700">
                                    Module mastery requirement met — you can now click "Mark module complete" above.
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>

        {/* Right ~30%: Live Agent Monitor & Retention Panel */}
        <div className="lg:col-span-4">
          <AgentMonitorPanel
            userId={userId}
            enrollment={enrollment}
            dueRefreshKey={dueRefreshKey}
            onStatusFlags={onStatusFlags}
            onToast={onToast}
          />
        </div>
      </div>
    </div>
  )
}
