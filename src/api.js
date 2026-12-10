export const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000'

let memoryToken = null
let memoryUser = null
let unauthorizedHandler = null

export function saveAuthSession(token, user) {
  memoryToken = token || null
  memoryUser = user || null
}

export function clearAuthSession() {
  memoryToken = null
  memoryUser = null
}

export function getStoredToken() {
  return memoryToken
}

export function getStoredUser() {
  return memoryUser
}

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === 'function' ? handler : null
}

export async function apiFetch(path, options = {}) {
  const headers = {
    ...(options.headers || {}),
  }
  if (memoryToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${memoryToken}`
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

  if (
    res.status === 401 &&
    unauthorizedHandler &&
    !path.startsWith('/api/auth/login') &&
    !path.startsWith('/api/auth/register')
  ) {
    unauthorizedHandler()
  }

  if (!res.ok) {
    const message = (data && data.detail) || `Request failed (${res.status})`
    const err = new Error(message)
    err.status = res.status
    throw err
  }

  return data
}

export function uploadCourseVideo(courseId, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_BASE}/api/courses/${courseId}/video`)
    if (memoryToken) {
      xhr.setRequestHeader('Authorization', `Bearer ${memoryToken}`)
    }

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
      if (xhr.status === 401 && unauthorizedHandler) {
        unauthorizedHandler()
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
  const base = `${API_BASE}/api/courses/${courseId}/video`
  if (!memoryToken) return base
  return `${base}?token=${encodeURIComponent(memoryToken)}`
}
