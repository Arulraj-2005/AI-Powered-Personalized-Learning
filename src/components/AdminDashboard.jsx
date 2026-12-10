import { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import AdminPanel from './AdminPanel'
import AgentMonitorPanel from './AgentMonitorPanel'

export default function AdminDashboard({ user, onStatusFlags, onToast }) {
  const [tab, setTab] = useState('courses') // 'courses' | 'students' | 'analytics'

  // Students management state
  const [students, setStudents] = useState([])
  const [loadingStudents, setLoadingStudents] = useState(false)
  const [studentQuery, setStudentQuery] = useState('')
  const [showStudentModal, setShowStudentModal] = useState(false)
  const [editingStudent, setEditingStudent] = useState(null)
  const [formName, setFormName] = useState('')
  const [formEmail, setFormEmail] = useState('')
  const [formPassword, setFormPassword] = useState('')
  const [formTargetRole, setFormTargetRole] = useState('')
  const [savingStudent, setSavingStudent] = useState(false)

  // Analytics state
  const [analytics, setAnalytics] = useState(null)
  const [loadingAnalytics, setLoadingAnalytics] = useState(false)

  const loadStudents = async () => {
    setLoadingStudents(true)
    try {
      const data = await apiFetch('/api/admin/students')
      setStudents(data || [])
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setLoadingStudents(false)
    }
  }

  const loadAnalytics = async () => {
    setLoadingAnalytics(true)
    try {
      const data = await apiFetch('/api/admin/analytics')
      setAnalytics(data)
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setLoadingAnalytics(false)
    }
  }

  useEffect(() => {
    if (tab === 'students') loadStudents()
    if (tab === 'analytics') loadAnalytics()
  }, [tab])

  const openCreateStudent = () => {
    setEditingStudent(null)
    setFormName('')
    setFormEmail('')
    setFormPassword('')
    setFormTargetRole('')
    setShowStudentModal(true)
  }

  const openEditStudent = (student) => {
    setEditingStudent(student)
    setFormName(student.full_name || '')
    setFormEmail(student.email || '')
    setFormPassword('')
    setFormTargetRole(student.target_role || '')
    setShowStudentModal(true)
  }

  const handleSaveStudent = async (e) => {
    e.preventDefault()
    if (!formName.trim() || !formEmail.trim()) {
      onToast('Full name and email are required.', 'error')
      return
    }
    if (!editingStudent && formPassword.length < 8) {
      onToast('Password must be at least 8 characters.', 'error')
      return
    }
    if (editingStudent && formPassword && formPassword.length < 8) {
      onToast('New password must be at least 8 characters.', 'error')
      return
    }

    setSavingStudent(true)
    try {
      if (editingStudent) {
        const payload = {
          full_name: formName.trim(),
          email: formEmail.trim(),
          target_role: formTargetRole.trim() || null,
        }
        if (formPassword) payload.password = formPassword
        await apiFetch(`/api/admin/students/${editingStudent.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        })
        onToast('Student updated.', 'success')
      } else {
        await apiFetch('/api/admin/students', {
          method: 'POST',
          body: JSON.stringify({
            full_name: formName.trim(),
            email: formEmail.trim(),
            password: formPassword,
            target_role: formTargetRole.trim() || null,
            is_active: true,
          }),
        })
        onToast('Student account created.', 'success')
      }
      setShowStudentModal(false)
      await loadStudents()
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setSavingStudent(false)
    }
  }

  const handleToggleStatus = async (student) => {
    try {
      await apiFetch(`/api/admin/students/${student.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ is_active: !student.is_active }),
      })
      onToast(
        `${student.full_name} ${student.is_active ? 'deactivated' : 'activated'}.`,
        'success'
      )
      await loadStudents()
    } catch (err) {
      onToast(err.message, 'error')
    }
  }

  const handleDeleteStudent = async (student) => {
    try {
      await apiFetch(`/api/admin/students/${student.id}`, { method: 'DELETE' })
      onToast(`Removed student ${student.full_name}.`, 'success')
      await loadStudents()
    } catch (err) {
      onToast(err.message, 'error')
    }
  }

  const filteredStudents = students.filter((s) => {
    const q = studentQuery.trim().toLowerCase()
    if (!q) return true
    return (
      (s.full_name || '').toLowerCase().includes(q) ||
      (s.email || '').toLowerCase().includes(q) ||
      (s.target_role || '').toLowerCase().includes(q)
    )
  })

  const kpis = analytics?.kpis || {}

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Admin Console</h1>
          <p className="mt-0.5 text-sm text-slate-600">
            Manage courses, timestamped modules, student accounts, and agent telemetry.
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-slate-200/70 p-1">
          {[
            { id: 'courses', label: 'Courses & Modules' },
            { id: 'students', label: 'Students' },
            { id: 'analytics', label: 'Analytics & Monitor' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`whitespace-nowrap rounded-md px-3.5 py-1.5 text-xs font-semibold transition ${
                tab === item.id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'courses' && <AdminPanel onToast={onToast} />}

      {tab === 'students' && (
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-slate-900">Student Accounts</h2>
              <input
                type="search"
                value={studentQuery}
                onChange={(e) => setStudentQuery(e.target.value)}
                placeholder="Search name, email, or role..."
                className="w-64 rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={openCreateStudent}
              className="rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              + Add Student
            </button>
          </div>

          <div className="mt-4 overflow-x-auto">
            {loadingStudents ? (
              <p className="py-8 text-center text-sm text-slate-500">Loading students...</p>
            ) : filteredStudents.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-500">No matching students found.</p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                    <th className="py-2.5 pr-3">Name</th>
                    <th className="py-2.5 pr-3">Email</th>
                    <th className="py-2.5 pr-3">Target Role</th>
                    <th className="py-2.5 pr-3 text-right">Courses</th>
                    <th className="py-2.5 pr-3 text-right">Avg Level</th>
                    <th className="py-2.5 pr-3">Status</th>
                    <th className="py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredStudents.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/60">
                      <td className="py-3 pr-3 font-semibold text-slate-900">{s.full_name}</td>
                      <td className="py-3 pr-3 text-xs text-slate-600">{s.email}</td>
                      <td className="py-3 pr-3 text-xs text-slate-600">{s.target_role || '—'}</td>
                      <td className="py-3 pr-3 text-right font-mono text-xs tabular-nums">
                        {s.enrolled_count ?? 0}
                      </td>
                      <td className="py-3 pr-3 text-right font-mono text-xs tabular-nums">
                        {s.avg_level !== null && s.avg_level !== undefined ? s.avg_level : '—'}
                      </td>
                      <td className="py-3 pr-3 text-xs font-semibold">
                        <span className={s.is_active ? 'text-emerald-700' : 'text-rose-700'}>
                          {s.is_active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="py-3 text-right whitespace-nowrap space-x-2">
                        <button
                          type="button"
                          onClick={() => openEditStudent(s)}
                          className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleStatus(s)}
                          className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          {s.is_active ? 'Deactivate' : 'Activate'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteStudent(s)}
                          className="rounded border border-rose-200 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50"
                        >
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === 'analytics' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-6 lg:col-span-8">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-xs text-slate-500">Total courses</div>
                <div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                  {kpis.total_courses ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-xs text-slate-500">Students</div>
                <div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                  {kpis.active_students ?? 0} / {kpis.total_students ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-xs text-slate-500">Enrollments</div>
                <div className="mt-1 text-2xl font-bold tabular-nums text-slate-900">
                  {kpis.total_enrollments ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-xs text-slate-500">Ready modules</div>
                <div className="mt-1 text-2xl font-bold tabular-nums text-indigo-700">
                  {kpis.ready_modules ?? 0} / {kpis.total_modules ?? 0}
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-bold text-slate-900">Course Breakdown</h2>
                {loadingAnalytics && (
                  <span className="text-xs text-slate-500">Refreshing...</span>
                )}
              </div>
              <div className="mt-3 overflow-x-auto">
                {(analytics?.courses || []).length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">No courses created yet.</p>
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                        <th className="py-2 pr-3">Course</th>
                        <th className="py-2 pr-3 text-right">Ready / Modules</th>
                        <th className="py-2 pr-3 text-right">Enrolled</th>
                        <th className="py-2 text-right">Avg Level</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {analytics.courses.map((c) => (
                        <tr key={c.id}>
                          <td className="py-2.5 pr-3 font-medium text-slate-900">{c.title}</td>
                          <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums">
                            {c.ready_modules} / {c.module_count}
                          </td>
                          <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums">
                            {c.enrolled_count}
                          </td>
                          <td className="py-2.5 text-right font-mono text-xs tabular-nums">
                            {c.avg_level ?? '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <h2 className="text-base font-bold text-slate-900">Recent Exercise Attempts</h2>
              <div className="mt-3 overflow-x-auto">
                {(analytics?.recent_attempts || []).length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">
                    No graded exercise attempts yet.
                  </p>
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                        <th className="py-2 pr-3">Student</th>
                        <th className="py-2 pr-3">Module</th>
                        <th className="py-2 pr-3 text-right">Level</th>
                        <th className="py-2 text-right">Score</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {analytics.recent_attempts.map((a) => (
                        <tr key={a.id}>
                          <td className="py-2.5 pr-3 font-medium text-slate-900">
                            {a.student_name}
                          </td>
                          <td className="py-2.5 pr-3 text-xs text-slate-600">{a.module_title}</td>
                          <td className="py-2.5 pr-3 text-right font-mono text-xs tabular-nums">
                            {a.level}
                          </td>
                          <td className="py-2.5 text-right font-mono text-xs font-semibold tabular-nums">
                            {Math.round(a.score)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>

          <div className="lg:col-span-4">
            <AgentMonitorPanel user={user} onStatusFlags={onStatusFlags} onToast={onToast} />
          </div>
        </div>
      )}

      {/* Create / Edit Student Modal */}
      {showStudentModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleSaveStudent}
            className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"
          >
            <h3 className="text-lg font-bold text-slate-900">
              {editingStudent ? 'Edit Student' : 'Create Student Account'}
            </h3>

            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">Full name</label>
                <input
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">Email</label>
                <input
                  type="email"
                  value={formEmail}
                  onChange={(e) => setFormEmail(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  {editingStudent ? 'New password (leave blank to keep current)' : 'Password'}
                </label>
                <input
                  type="password"
                  value={formPassword}
                  onChange={(e) => setFormPassword(e.target.value)}
                  placeholder="Minimum 8 characters"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Target role (optional)
                </label>
                <input
                  type="text"
                  value={formTargetRole}
                  onChange={(e) => setFormTargetRole(e.target.value)}
                  placeholder="e.g. QA Engineer"
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                disabled={savingStudent}
                onClick={() => setShowStudentModal(false)}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingStudent}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {savingStudent ? 'Saving...' : editingStudent ? 'Save changes' : 'Create student'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
