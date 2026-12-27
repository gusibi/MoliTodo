import { reactive } from 'vue'

/**
 * 任务删除撤回反馈状态（每个渲染窗口独立）。
 * 反馈只在发起删除的窗口显示，非模态、不抢占焦点。
 */
export const taskUndoState = reactive({
  visible: false,
  token: null,
  count: 0,
  expiresAt: 0,
  loading: false,
  errorCode: '',
  errorDetail: '',
  retryable: true
})

let hideTimer = null
let lastFocusedOutside = null

function isFocusInsideFeedback(element) {
  return Boolean(element?.closest?.('[data-task-undo-feedback]'))
}

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (event) => {
    if (event.target && !isFocusInsideFeedback(event.target)) {
      lastFocusedOutside = event.target
    }
  }, true)
}

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

function restoreFocusAfterFeedback() {
  if (typeof document === 'undefined') return
  const active = document.activeElement
  if (!isFocusInsideFeedback(active)) return
  if (lastFocusedOutside && lastFocusedOutside.isConnected && typeof lastFocusedOutside.focus === 'function') {
    lastFocusedOutside.focus({ preventScroll: true })
  } else {
    active.blur?.()
  }
}

export function presentTaskUndo(undo) {
  if (!undo || !undo.token) return
  clearHideTimer()
  if (typeof document !== 'undefined' && document.activeElement && !isFocusInsideFeedback(document.activeElement)) {
    lastFocusedOutside = document.activeElement
  }
  const expiresAt = undo.expiresAt ? new Date(undo.expiresAt).getTime() : Date.now() + 10000
  taskUndoState.visible = true
  taskUndoState.token = undo.token
  taskUndoState.count = undo.count || (Array.isArray(undo.taskIds) ? undo.taskIds.length : 1)
  taskUndoState.expiresAt = Number.isNaN(expiresAt) ? Date.now() + 10000 : expiresAt
  taskUndoState.loading = false
  taskUndoState.errorCode = ''
  taskUndoState.errorDetail = ''
  taskUndoState.retryable = true

  const delay = Math.max(0, taskUndoState.expiresAt - Date.now())
  hideTimer = setTimeout(() => {
    dismissTaskUndo()
  }, delay)
}

export function dismissTaskUndo() {
  clearHideTimer()
  taskUndoState.visible = false
  taskUndoState.token = null
  taskUndoState.loading = false
  taskUndoState.errorCode = ''
  taskUndoState.errorDetail = ''
  taskUndoState.retryable = true
  restoreFocusAfterFeedback()
}

export async function performTaskUndo() {
  if (!taskUndoState.visible || !taskUndoState.token || taskUndoState.loading) return null
  taskUndoState.loading = true
  taskUndoState.errorCode = ''
  taskUndoState.errorDetail = ''
  try {
    const { useTaskStore } = await import('@/store/taskStore')
    const taskStore = useTaskStore()
    const result = await taskStore.undoTaskDelete(taskUndoState.token)
    if (result && result.success) {
      dismissTaskUndo()
      return result
    }
    taskUndoState.loading = false
    taskUndoState.errorCode = result?.code || 'failed'
    taskUndoState.errorDetail = result?.error || ''
    taskUndoState.retryable = result?.retryable !== false && !['expired', 'missing', 'already_used', 'invalid_token'].includes(taskUndoState.errorCode)
    return result
  } catch (error) {
    taskUndoState.loading = false
    taskUndoState.errorCode = 'failed'
    taskUndoState.errorDetail = error?.message || ''
    taskUndoState.retryable = true
    return { success: false, code: 'failed', error: taskUndoState.errorDetail, retryable: true }
  }
}
