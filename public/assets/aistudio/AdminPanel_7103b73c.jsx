import { useEffect, useState } from 'react'
import { apiFetch, uploadCourseVideo } from '../api'
import { secondsToTimestamp, timestampToSeconds } from '../utils/time'

const MAX_MODULE_SEC = 30 * 60

function StatusBadge({ status }) {
  if (status === 'ready') {
    return (
      <span className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 border border-emerald-200">
        Ready
      </span>
    )
  }
  if (status === 'processing') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800 border border-amber-200 animate-pulse">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
        Processing
      </span>
    )
  }
  return (
    <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700 border border-slate-200">
      Pending
    </span>
  )
}

export default function AdminPanel({ onToast }) {
  const [courses, setCourses] = useState([])
  const [selectedCourseId, setSelectedCourseId] = useState(null)
  const [modules, setModules] = useState([])
  const [loadingCourses, setLoadingCourses] = useState(true)

  // New course fields
  const [newTitle, setNewTitle] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [creatingCourse, setCreatingCourse] = useState(false)

  // Video upload state
  const [videoFile, setVideoFile] = useState(null)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploading, setUploading] = useState(false)

  // New module fields
  const [modTitle, setModTitle] = useState('')
  const [modStart, setModStart] = useState('00:00')
  const [modEnd, setModEnd] = useState('00:30')
  const [modError, setModError] = useState('')
  const [overlapWarning, setOverlapWarning] = useState('')
  const [savingModule, setSavingModule] = useState(false)

  // Inline editing
  const [editingId, setEditingId] = useState(null)
  const [editTitle, setEditTitle] = useState('')
  const [editStart, setEditStart] = useState('')
  const [editEnd, setEditEnd] = useState('')
  const [editError, setEditError] = useState('')

  // Concept sheet preview modal/drawer
  const [previewSheet, setPreviewSheet] = useState(null)

  const selectedCourse = courses.find((c) => c.id === selectedCourseId) || null

  const loadCourses = async (selectId = null) => {
    setLoadingCourses(true)
    try {
      const data = await apiFetch('/api/courses')
      setCourses(data || [])
      if (selectId) {
        setSelectedCourseId(selectId)
      } else if (!selectedCourseId && data && data.length > 0) {
        setSelectedCourseId(data[0].id)
      }
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setLoadingCourses(false)
    }
  }

  const loadModules = async (courseId) => {
    if (!courseId) {
      setModules([])
      return
    }
    try {
      const data = await apiFetch(`/api/courses/${courseId}/modules`)
      setModules(data || [])
    } catch (err) {
      onToast(err.message, 'error')
    }
  }

  useEffect(() => {
    loadCourses()
  }, [])

  useEffect(() => {
    loadModules(selectedCourseId)
    if (!selectedCourseId) return
    const timer = setInterval(() => {
      loadModules(selectedCourseId)
    }, 5000)
    return () => clearInterval(timer)
  }, [selectedCourseId])

  const validateTimestamps = (title, startStr, endStr, duration) => {
    if (!title.trim()) return { error: 'Module title is required.' }
    if (!duration) return { error: 'Upload a course MP4 video before adding modules.' }
    const s = timestampToSeconds(startStr)
    const e = timestampToSeconds(endStr)
    if (s === null || e === null) {
      return { error: 'Use MM:SS or H:MM:SS format (e.g. 01:30).' }
    }
    if (e <= s) {
      return { error: 'End time must be after start time.' }
    }
    if (e > Number(duration) + 0.5) {
      return { error: `End time exceeds video duration (${secondsToTimestamp(duration)}).` }
    }
    if (e - s > MAX_MODULE_SEC) {
      return { error: 'Module length cannot exceed 30 minutes.' }
    }
    return { error: '', start: s, end: e }
  }

  const handleCreateCourse = async () => {
    if (!newTitle.trim()) {
      onToast('Please enter a course title.', 'error')
      return
    }
    setCreatingCourse(true)
    try {
      const created = await apiFetch(
        '/api/courses',
        {
          method: 'POST',
          body: JSON.stringify({ title: newTitle.trim(), description: newDesc.trim() }),
        },
      )
      setNewTitle('')
      setNewDesc('')
      onToast(`Course "${created.title}" created.`, 'success')
      await loadCourses(created.id)
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setCreatingCourse(false)
    }
  }

  const handleUploadVideo = async () => {
    if (!selectedCourseId || !videoFile) {
      onToast('Choose an .mp4 file first.', 'error')
      return
    }
    setUploading(true)
    setUploadProgress(0)
    try {
      const res = await uploadCourseVideo(
        selectedCourseId,
        videoFile,
        (pct) => setUploadProgress(pct),
      )
      setVideoFile(null)
      onToast(`Video uploaded (${secondsToTimestamp(res.duration_seconds)}).`, 'success')
      await loadCourses(selectedCourseId)
      await loadModules(selectedCourseId)
    } catch (err) {
      onToast(err.message, 'error')
    } finally {
      setUploading(false)
    }
  }

  const handleAddModule = async () => {
    setModError('')
    setOverlapWarning('')
    const check = validateTimestamps(modTitle, modStart, modEnd, selectedCourse?.duration_seconds)
    if (check.error) {
      setModError(check.error)
      return
    }
    setSavingModule(true)
    try {
      const created = await apiFetch(
        `/api/courses/${selectedCourseId}/modules`,
        {
          method: 'POST',
          body: JSON.stringify({ title: modTitle.trim(), start: check.start, end: check.end }),
        },
      )
      setModTitle('')
      setModStart(secondsToTimestamp(check.end))
      setModEnd(secondsToTimestamp(Math.min(selectedCourse.duration_seconds, check.end + 30)))
      if (created.warning) setOverlapWarning(created.warning)
      onToast(`Module "${created.title}" added.`, 'success')
      await loadModules(selectedCourseId)
      await loadCourses(selectedCourseId)
    } catch (err) {
      setModError(err.message)
    } finally {
      setSavingModule(false)
    }
  }

  const startEdit = (mod) => {
    setEditingId(mod.id)
    setEditTitle(mod.title)
    setEditStart(secondsToTimestamp(mod.start_time))
    setEditEnd(secondsToTimestamp(mod.end_time))
    setEditError('')
  }

  const handleSaveEdit = async (moduleId) => {
    const check = validateTimestamps(editTitle, editStart, editEnd, selectedCourse?.duration_seconds)
    if (check.error) {
      setEditError(check.error)
      return
    }
    try {
      const updated = await apiFetch(
        `/api/modules/${moduleId}`,
        {
          method: 'PUT',
          body: JSON.stringify({ title: editTitle.trim(), start: check.start, end: check.end }),
        },
      )
      setEditingId(null)
      if (updated.warning) setOverlapWarning(updated.warning)
      onToast('Module updated.', 'success')
      await loadModules(selectedCourseId)
    } catch (err) {
      setEditError(err.message)
    }
  }

  const handleDeleteModule = async (moduleId) => {
    try {
      await apiFetch(`/api/modules/${moduleId}`, { method: 'DELETE' })
      onToast('Module deleted.', 'success')
      await loadModules(selectedCourseId)
      await loadCourses(selectedCourseId)
    } catch (err) {
      onToast(err.message, 'error')
    }
  }

  const handleReprocess = async (moduleId) => {
    try {
      await apiFetch(`/api/modules/${moduleId}/reprocess`, { method: 'POST' })
      onToast('Module queued for reprocessing.', 'success')
      await loadModules(selectedCourseId)
    } catch (err) {
      onToast(err.message, 'error')
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Create Course */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-bold text-slate-900">1. Create Course</h2>
          <div className="mt-4 space-y-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Course Title</label>
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="e.g. Distributed Systems Fundamentals"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Description</label>
              <textarea
                rows={3}
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Brief summary used to generate the baseline assessment..."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <button
              type="button"
              disabled={creatingCourse}
              onClick={handleCreateCourse}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {creatingCourse ? 'Creating...' : 'Create Course'}
            </button>
          </div>
        </div>

        {/* Select Course & Upload Video */}
        <div className="lg:col-span-2 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-bold text-slate-900">2. Select Course & Upload MP4</h2>
            {loadingCourses && <span className="text-xs text-slate-500">Refreshing...</span>}
          </div>

          {courses.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">Create a course on the left to upload a video.</p>
          ) : (
            <div className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Active Course</label>
                <select
                  value={selectedCourseId || ''}
                  onChange={(e) => setSelectedCourseId(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white focus:border-indigo-500 focus:outline-none"
                >
                  {courses.map((c) => (
                    <option key={c.id} value={c.id}>
                      #{c.id} — {c.title}{' '}
                      {c.duration_seconds ? `(${secondsToTimestamp(c.duration_seconds)})` : '(No video)'}
                    </option>
                  ))}
                </select>
              </div>

              {selectedCourse && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span className="font-medium text-slate-800">
                      Video Status:{' '}
                      {selectedCourse.has_video ? (
                        <span className="text-emerald-700 font-semibold">
                          Uploaded ({secondsToTimestamp(selectedCourse.duration_seconds)})
                        </span>
                      ) : (
                        <span className="text-amber-700 font-semibold">Not uploaded</span>
                      )}
                    </span>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <input
                      type="file"
                      accept=".mp4,video/mp4"
                      onChange={(e) => setVideoFile(e.target.files?.[0] || null)}
                      className="text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-50 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-indigo-700 hover:file:bg-indigo-100"
                    />
                    <button
                      type="button"
                      disabled={uploading || !videoFile}
                      onClick={handleUploadVideo}
                      className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:bg-slate-300 disabled:cursor-not-allowed"
                    >
                      {uploading ? `Uploading ${uploadProgress}%` : 'Upload MP4'}
                    </button>
                  </div>

                  {uploading && (
                    <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                      <div
                        className="h-full bg-indigo-600 transition-all duration-150"
                        style={{ width: `${uploadProgress}%` }}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Module Timestamp Editor */}
      {selectedCourse && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                3. Module Timestamps — {selectedCourse.title}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Only the learner's current and next 2-3 modules are processed. Status auto-refreshes every 5 s.
              </p>
            </div>
          </div>

          {/* Add Module Controls */}
          <div className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-4 md:grid-cols-12 md:items-end">
            <div className="md:col-span-5">
              <label className="block text-xs font-semibold text-slate-700 mb-1">Module Title</label>
              <input
                type="text"
                value={modTitle}
                onChange={(e) => setModTitle(e.target.value)}
                placeholder="e.g. Module 1: Core Architecture"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">Start (MM:SS)</label>
              <input
                type="text"
                value={modStart}
                onChange={(e) => setModStart(e.target.value)}
                placeholder="00:00"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">End (MM:SS)</label>
              <input
                type="text"
                value={modEnd}
                onChange={(e) => setModEnd(e.target.value)}
                placeholder="02:00"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono"
              />
            </div>
            <div className="md:col-span-3">
              <button
                type="button"
                disabled={savingModule}
                onClick={handleAddModule}
                className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {savingModule ? 'Adding...' : '+ Add Module'}
              </button>
            </div>
          </div>

          {modError && (
            <p className="mt-2 text-xs font-medium text-rose-600">{modError}</p>
          )}
          {overlapWarning && (
            <p className="mt-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs font-medium text-amber-800">
              Warning: {overlapWarning}
            </p>
          )}

          {/* Modules Table */}
          <div className="mt-4 overflow-x-auto">
            {modules.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-500">
                No modules added yet. Enter timestamps above to split the video manually.
              </p>
            ) : (
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                    <th className="py-2.5 pr-3">#</th>
                    <th className="py-2.5 pr-3">Title</th>
                    <th className="py-2.5 pr-3">Start</th>
                    <th className="py-2.5 pr-3">End</th>
                    <th className="py-2.5 pr-3">Status</th>
                    <th className="py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {modules.map((m) => (
                    <tr key={m.id}>
                      <td className="py-3 pr-3 font-mono text-xs text-slate-500">{m.order_index + 1}</td>
                      <td className="py-3 pr-3 font-medium text-slate-900">
                        {editingId === m.id ? (
                          <div>
                            <input
                              type="text"
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              className="w-full rounded border border-slate-300 px-2 py-1 text-sm"
                            />
                            {editError && <p className="mt-1 text-xs text-rose-600">{editError}</p>}
                          </div>
                        ) : (
                          m.title
                        )}
                      </td>
                      <td className="py-3 pr-3 font-mono text-xs">
                        {editingId === m.id ? (
                          <input
                            type="text"
                            value={editStart}
                            onChange={(e) => setEditStart(e.target.value)}
                            className="w-20 rounded border border-slate-300 px-2 py-1 text-xs"
                          />
                        ) : (
                          secondsToTimestamp(m.start_time)
                        )}
                      </td>
                      <td className="py-3 pr-3 font-mono text-xs">
                        {editingId === m.id ? (
                          <input
                            type="text"
                            value={editEnd}
                            onChange={(e) => setEditEnd(e.target.value)}
                            className="w-20 rounded border border-slate-300 px-2 py-1 text-xs"
                          />
                        ) : (
                          secondsToTimestamp(m.end_time)
                        )}
                      </td>
                      <td className="py-3 pr-3">
                        <StatusBadge status={m.status} />
                      </td>
                      <td className="py-3 text-right space-x-2 whitespace-nowrap">
                        {editingId === m.id ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handleSaveEdit(m.id)}
                              className="rounded bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-emerald-700"
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            {m.concept_sheet && (
                              <button
                                type="button"
                                onClick={() => setPreviewSheet({ title: m.title, sheet: m.concept_sheet })}
                                className="rounded border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                              >
                                Sheet
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={m.status === 'processing'}
                              onClick={() => handleReprocess(m.id)}
                              className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                            >
                              Reprocess
                            </button>
                            <button
                              type="button"
                              disabled={m.status === 'processing'}
                              onClick={() => startEdit(m)}
                              className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              disabled={m.status === 'processing'}
                              onClick={() => handleDeleteModule(m.id)}
                              className="rounded border border-rose-200 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40"
                            >
                              Delete
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {previewSheet && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="max-h-[80vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">Concept Sheet: {previewSheet.title}</h3>
              <button
                type="button"
                onClick={() => setPreviewSheet(null)}
                className="text-sm font-semibold text-slate-500 hover:text-slate-800"
              >
                Close
              </button>
            </div>
            <p className="mt-3 text-sm text-slate-700">{previewSheet.sheet.summary}</p>
            <div className="mt-4 space-y-2">
              {previewSheet.sheet.concepts?.map((c, idx) => (
                <div key={idx} className="rounded-lg bg-slate-50 p-2.5 text-xs">
                  <span className="font-bold text-slate-900">{c.term}: </span>
                  <span className="text-slate-700">{c.explanation}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
