<template>
  <Transition name="task-undo-feedback">
    <div
      v-if="taskUndoState.visible"
      class="task-undo-feedback fixed inset-x-0 z-[60] mx-auto flex w-fit max-w-[min(92vw,30rem)] items-center gap-1 rounded-lg border border-border bg-card px-3 py-1.5 text-sm text-card-foreground shadow-lg"
      :style="{ bottom }"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-task-undo-feedback
    >
      <RotateCcw class="h-icon-sm w-icon-sm flex-shrink-0 text-muted-foreground" aria-hidden="true" />
      <span
        class="min-w-0 break-words"
        :class="{ 'text-destructive': taskUndoState.errorCode }"
        :role="taskUndoState.errorCode ? 'alert' : undefined"
      >
        {{ message }}
      </span>
      <template v-if="showUndoAction">
        <span class="flex-shrink-0 text-muted-foreground" aria-hidden="true">·</span>
        <Button
          ref="undoBtn"
          variant="ghost"
          size="sm"
          class="flex-shrink-0 font-medium text-primary"
          :loading="taskUndoState.loading"
          :disabled="taskUndoState.loading"
          @click="handleUndo"
        >
          {{ t('tasks.undoAction') }}
        </Button>
      </template>
      <IconButton
        size="icon-sm"
        class="flex-shrink-0"
        :label="t('tasks.undoDismiss')"
        @click="dismissTaskUndo"
      >
        <X class="h-icon-sm w-icon-sm" aria-hidden="true" />
      </IconButton>
    </div>
  </Transition>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RotateCcw, X } from '@lucide/vue'
import Button from './ui/button/Button.vue'
import IconButton from './ui/button/IconButton.vue'
import {
  taskUndoState,
  dismissTaskUndo,
  performTaskUndo
} from '@/composables/useTaskUndo'

const props = defineProps({
  bottom: {
    type: String,
    default: '1rem'
  }
})

const { t } = useI18n()
const undoBtn = ref(null)

const message = computed(() => {
  const code = taskUndoState.errorCode
  if (code) {
    if (code === 'expired') return t('tasks.undoExpired')
    if (code === 'missing') return t('tasks.undoMissing')
    if (code === 'already_used' || code === 'invalid_token') return t('tasks.undoAlreadyUsed')
    return t('tasks.undoFailedRetry')
  }
  if (taskUndoState.count > 1) {
    return t('tasks.undoRemovedBatch', { count: taskUndoState.count })
  }
  return t('tasks.undoRemoved')
})

const showUndoAction = computed(() => {
  if (!taskUndoState.errorCode) return true
  return taskUndoState.retryable
})

const handleUndo = async () => {
  await performTaskUndo()
}
</script>

<style scoped>
.task-undo-feedback-enter-active,
.task-undo-feedback-leave-active {
  transition: opacity var(--motion-fast, 110ms) ease, transform var(--motion-fast, 110ms) ease;
}

.task-undo-feedback-enter-from,
.task-undo-feedback-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

@media (prefers-reduced-motion: reduce) {
  .task-undo-feedback-enter-active,
  .task-undo-feedback-leave-active {
    transition: none;
  }
}
</style>
