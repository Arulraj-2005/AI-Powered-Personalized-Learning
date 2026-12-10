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

export default function CourseCatalog({ userId, onOpenWorkspace, onGoAdmin, onToast }) {
  const [courses, setCourses] = useState([])
  const [loading, setLoading] = useState(true)
  const [enrollCourse, setEnrollCourse] = useState(null)
  const [selectedMode, setSelectedMode] = useState('both')
  const [enrolling, setEnrolling] = useState(false)

  const loadCourses = async () => {
    setLoading(true)
    try {
      const data = await apiFetch('/api/courses', {}, userId)
      setCourses(data || [])
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCourses()
  }, [userId])

  const handleConfirmEnroll = async () => {
    if (!enrollCourse) return
    setEnrolling(true)
    try {
      await apiFetch(
        '/api/enroll',
        {
          method: 'POST',
          body: JSON.stringify({ course_id: enrollCourse.id, mode: selectedMode }),
        },
        userId
      )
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

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-slate-500">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent mr-3" />
        Loading courses...
      </div>
    )
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Course Catalog</h1>
          <p className="text-sm text-slate-600 mt-1">
            Enroll in a course to unlock baseline diagnostics, adaptive recall, and just-in-time module processing.
          </p>
        </div>
        {userId === 1 && (
          <button
            type="button"
            onClick={onGoAdmin}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 transition"
          >
            + Manage Courses in Admin
          </button>
        )}
      </div>

      {courses.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center">
          <p className="text-base font-medium text-slate-800">No courses created yet.</p>
          <p className="mt-1 text-sm text-slate-500">
            Switch to Admin in the top bar to create a course, upload an MP4 video, and define module timestamps.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
          {courses.map((course) => (
            <div
              key={course.id}
              className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-sm hover:shadow-md transition"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <h2 className="text-lg font-bold text-slate-900">{course.title}</h2>
                  {course.enrolled && (
                    <span className="shrink-0 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 border border-emerald-200">
                      {course.enrollment_mode}
                    </span>
                  )}
                </div>
                <p className="mt-2 text-sm text-slate-600 line-clamp-3">
                  {course.description || 'No description provided.'}
                </p>
              </div>

              <div className="mt-5 pt-4 border-t border-slate-100">
                <div className="flex items-center justify-between text-xs text-slate-500 mb-4">
                  <span>{course.module_count} module{course.module_count === 1 ? '' : 's'}</span>
                  <span>
                    {course.has_video && course.duration_seconds
                      ? `Duration: ${secondsToTimestamp(course.duration_seconds)}`
                      : 'Video pending upload'}
                  </span>
                </div>

                {course.enrolled ? (
                  <button
                    type="button"
                    onClick={() => onOpenWorkspace(course.id)}
                    className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 transition"
                  >
                    Continue
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!course.has_video || course.module_count === 0}
                    onClick={() => {
                      setSelectedMode('both')
                      setEnrollCourse(course)
                    }}
                    className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed transition"
                  >
                    {!course.has_video
                      ? 'Video Needed'
                      : course.module_count === 0
                      ? 'Modules Needed'
                      : 'Enroll'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {enrollCourse && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-lg font-bold text-slate-900">
              Choose Learning Path: {enrollCourse.title}
            </h3>
            <p className="mt-1 text-sm text-slate-600">
              Select how you want the multi-agent system to adapt this course for you.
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
                    <div className="text-xs text-slate-600 mt-0.5">{m.desc}</div>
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
                {enrolling ? 'Enrolling...' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
