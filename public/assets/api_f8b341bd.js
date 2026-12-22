export const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000'

const USER_STORAGE_KEY = 'adaptive_mastery_user_id'

export function getStoredUserId() {
  const raw = localStorage.getItem(USER_STORAGE_KEY)
  const parsed = Number(raw)
  return parsed === 1 || parsed === 2 ? parsed : 2
}

export function setStoredUserId(userId) {
  localStorage.setItem(USER_STORAGE_KEY, String(userId))
}

export async function apiFetch(path, options = {}, userId = getStoredUserId()) {
  const headers = {
    'X-User-Id': String(userId),
    ...(options.headers || {}),
  }
  if (options.body && !(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json'
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  })

  const text = await res.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = { detail: text }
    }
  }

  if (!res.ok) {
    const message = (data && data.detail) || `Request failed (${res.status})`
    const err = new Error(message)
    err.status = res.status
    throw err
  }

  return data
}

export function uploadCourseVideo(courseId, file, onProgress, userId = getStoredUserId()) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_BASE}/api/courses/${courseId}/video`)
    xhr.setRequestHeader('X-User-Id', String(userId))

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        const pct = Math.round((event.loaded / event.total) * 100)
        onProgress(pct)
      }
    }

    xhr.onload = () => {
      let data = null
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null
      } catch {
        data = { detail: xhr.responseText }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data)
      } else {
        reject(new Error((data && data.detail) || `Upload failed (${xhr.status})`))
      }
    }

    xhr.onerror = () => {
      reject(new Error('Network error during video upload.'))
    }

    const formData = new FormData()
    formData.append('file', file)
    xhr.send(formData)
  })
}

export function getCourseVideoUrl(courseId) {
  return `${API_BASE}/api/courses/${courseId}/video`
}
