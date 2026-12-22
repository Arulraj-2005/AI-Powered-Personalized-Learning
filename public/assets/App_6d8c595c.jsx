import { useEffect, useState } from 'react'
import {
  apiFetch,
  clearAuthSession,
  getStoredToken,
  getStoredUser,
  saveAuthSession,
  setUnauthorizedHandler,
} from './api'
import AdminDashboard from './components/AdminDashboard'
import LearnerWorkspace from './components/LearnerWorkspace'
import LoginPage from './components/LoginPage'
import StudentDashboard from './components/StudentDashboard'

export default function App() {
  const [user, setUser] = useState(() => (getStoredToken() ? getStoredUser() : null))
  const [booting, setBooting] = useState(() => Boolean(getStoredToken()))
  const [view, setView] = useState('dashboard') // 'dashboard' | 'workspace'
  const [activeCourseId, setActiveCourseId] = useState(null)
  const [toast, setToast] = useState(null)
  const [statusFlags, setStatusFlags] = useState({ mockMode: false, ffmpegOk: true })

  const showToast = (message, type = 'info') => {
    setToast({ message, type, id: Date.now() })
  }

  const endSession = () => {
    clearAuthSession()
    setUser(null)
    setView('dashboard')
    setActiveCourseId(null)
  }

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 4500)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    setUnauthorizedHandler(() => {
      endSession()
      showToast('Your session expired. Please sign in again.', 'error')
    })
    return () => setUnauthorizedHandler(null)
  }, [])

  useEffect(() => {
    if (!getStoredToken()) {
      setBooting(false)
      return
    }
    apiFetch('/api/auth/me')
      .then((me) => {
        saveAuthSession(getStoredToken(), me)
        setUser(me)
      })
      .catch(() => {
        clearAuthSession()
        setUser(null)
      })
      .finally(() => setBooting(false))
  }, [])

  useEffect(() => {
    if (!user) return
    apiFetch('/api/agent-logs?limit=1')
      .then((res) => {
        setStatusFlags({
          mockMode: !!res.mock_mode,
          ffmpegOk: res.ffmpeg_ok !== false,
        })
      })
      .catch(() => {})
  }, [user?.id])

  const handleAuthenticated = (token, nextUser) => {
    saveAuthSession(token, nextUser)
    setUser(nextUser)
    setView('dashboard')
    setActiveCourseId(null)
  }

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' })
    } catch {
      // Token may already be invalid; still clear the local session.
    }
    endSession()
    showToast('Signed out.', 'info')
  }

  const openWorkspace = (courseId) => {
    if (user?.role !== 'student') return
    setActiveCourseId(courseId)
    setView('workspace')
  }

  const isAdmin = user?.role === 'admin'
  const isStudent = user?.role === 'student'
  const showWorkspace = isStudent && view === 'workspace' && activeCourseId

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {user && (
        <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex items-center gap-6">
              <button
                type="button"
                onClick={() => {
                  setView('dashboard')
                  setActiveCourseId(null)
                }}
                className="flex items-center gap-2 text-left"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-sm font-bold text-white">
                  AM
                </span>
                <span className="text-base font-bold tracking-tight text-slate-900">
                  Adaptive Mastery AI
                </span>
              </button>

              <nav className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setView('dashboard')
                    setActiveCourseId(null)
                  }}
                  className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                    !showWorkspace
                      ? 'bg-slate-100 text-slate-900'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {isAdmin ? 'Admin Dashboard' : 'My Learning'}
                </button>
              </nav>
            </div>

            <div className="flex items-center gap-3">
              <div className="text-right">
                <div className="text-sm font-semibold text-slate-900">{user.full_name}</div>
                <div className="text-[11px] uppercase tracking-wide text-slate-500">
                  {user.role}
                </div>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Sign out
              </button>
            </div>
          </div>
        </header>
      )}

      {user && (statusFlags.mockMode || !statusFlags.ffmpegOk) && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 sm:px-2">
            {statusFlags.mockMode && (
              <span>
                <strong>Mock Mode Active:</strong> Running with deterministic canned agent outputs (set{' '}
                <code className="font-mono">LLM_MOCK=0</code> and add Groq/Gemini keys in{' '}
                <code className="font-mono">.env</code> for live AI).
              </span>
            )}
            {!statusFlags.ffmpegOk && (
              <span className="font-semibold text-rose-700">
                Warning: FFmpeg/ffprobe not detected on PATH. Video uploads and module slicing require FFmpeg.
              </span>
            )}
          </div>
        </div>
      )}

      <main className={user ? 'mx-auto max-w-7xl px-4 py-6 sm:px-6' : ''}>
        {booting && (
          <div className="flex min-h-screen items-center justify-center text-slate-500">
            <div className="mr-3 h-6 w-6 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
            Restoring your session...
          </div>
        )}

        {!booting && !user && <LoginPage onAuthenticated={handleAuthenticated} onToast={showToast} />}

        {!booting && isAdmin && (
          <AdminDashboard user={user} onStatusFlags={setStatusFlags} onToast={showToast} />
        )}

        {!booting && isStudent && !showWorkspace && (
          <StudentDashboard user={user} onOpenWorkspace={openWorkspace} onToast={showToast} />
        )}

        {!booting && showWorkspace && (
          <LearnerWorkspace
            courseId={activeCourseId}
            userId={user.id}
            onBack={() => {
              setView('dashboard')
              setActiveCourseId(null)
            }}
            onStatusFlags={setStatusFlags}
            onToast={showToast}
          />
        )}
      </main>

      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm">
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm font-medium shadow-lg ${
              toast.type === 'error'
                ? 'border-rose-700 bg-rose-600 text-white'
                : toast.type === 'success'
                  ? 'border-emerald-800 bg-emerald-700 text-white'
                  : 'border-slate-800 bg-slate-900 text-white'
            }`}
          >
            <span>{toast.message}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="text-xs opacity-80 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
