<template>
  <div>
    <h1 class="setting-page-title">数据管理</h1>
    <p class="setting-page-description">管理应用数据，包括备份、恢复和清除</p>

    <div class="setting-group">
      <h3 class="setting-group-title">数据操作</h3>
      <div class="setting-item">
        <div class="setting-item-info">
          <div class="setting-item-label">数据备份与恢复</div>
          <div class="setting-item-description">导出或导入任务与工具数据，清除所有数据</div>
        </div>
        <div class="setting-item-control">
          <div class="setting-button-group">
            <Button variant="default" class="setting-btn setting-btn-primary" @click="exportData">导出数据</Button>
            <Button ref="importBtn" variant="default" class="setting-btn setting-btn-primary" @click="importData">导入数据</Button>
            <Button ref="clearBtn" variant="destructive" class="setting-btn setting-btn-danger" @click="requestClear">
              清除所有数据
            </Button>
          </div>
          <p v-if="importError" class="mt-2 text-sm text-destructive" role="alert">{{ importError }}</p>
        </div>
      </div>
    </div>

    <div v-if="databaseStats" class="setting-stats-container">
      <h3 class="setting-stats-title">数据库信息</h3>
      <div class="setting-stats-item">
        <span class="setting-stats-label">任务数量:</span>
        <span class="setting-stats-value">{{ databaseStats.taskCount }}</span>
      </div>
      <div class="setting-stats-item">
        <span class="setting-stats-label">数据库大小:</span>
        <span class="setting-stats-value">{{ formatFileSize(databaseStats.fileSize) }}</span>
      </div>
      <div class="setting-stats-item">
        <span class="setting-stats-label">数据库路径:</span>
        <span class="setting-stats-value">{{ databaseStats.path }}</span>
      </div>
    </div>

    <!-- 备份恢复预览：先只读展示范围与影响，确认后才写入 -->
    <AlertDialog :open="previewOpen" :title="t('data.restorePreviewTitle')"
      :cancel-label="t('common.cancel')" :confirm-label="t('data.restorePreviewConfirm')"
      confirm-variant="destructive" :loading="previewLoading" :error="previewError"
      @update:open="handlePreviewOpenChange" @confirm="confirmPreviewApply" @cancel="cancelPreview">
      <template v-if="preview">
        <div class="space-y-3 text-sm">
          <div class="space-y-1 rounded-md border border-border bg-muted/40 p-3">
            <div class="flex flex-wrap gap-x-1.5">
              <span class="text-muted-foreground">{{ t('data.restorePreviewFile') }}：</span>
              <span class="break-all font-medium text-foreground">{{ preview.fileName || '—' }}</span>
            </div>
            <div class="flex flex-wrap gap-x-1.5">
              <span class="text-muted-foreground">{{ t('data.restorePreviewVersion') }}：</span>
              <span class="text-foreground">
                {{ preview.legacy || !preview.version ? t('data.restorePreviewLegacyVersion') : `v${preview.version}` }}
              </span>
            </div>
            <div v-if="preview.exportDate" class="flex flex-wrap gap-x-1.5">
              <span class="text-muted-foreground">{{ t('data.restorePreviewExportDate') }}：</span>
              <span class="text-foreground">{{ formatExportDate(preview.exportDate) }}</span>
            </div>
          </div>

          <div>
            <div class="mb-1 font-medium text-foreground">{{ t('data.restorePreviewScope') }}</div>
            <ul class="ml-4 list-disc space-y-1 text-muted-foreground">
              <li>{{ t('data.restorePreviewTasks', { count: preview.counts.incoming.tasks }) }}</li>
              <li v-if="preview.counts.incoming.lists !== null">
                {{ t('data.restorePreviewLists', { count: preview.counts.incoming.lists }) }}
              </li>
              <li v-else>
                {{ t('data.restorePreviewListsMissing', { count: preview.counts.current.lists }) }}
              </li>
              <li v-if="preview.counts.incoming.configKeys !== null">
                {{ t('data.restorePreviewConfig', { count: preview.counts.incoming.configKeys }) }}
              </li>
              <li v-else>{{ t('data.restorePreviewConfigMissing') }}</li>
              <li v-if="preview.counts.incoming.tools.present">
                {{ t('data.restorePreviewTools', {
                  total: preview.counts.incoming.tools.total,
                  rules: preview.counts.incoming.tools.reminderRules,
                  occurrences: preview.counts.incoming.tools.reminderOccurrences,
                  focus: preview.counts.incoming.tools.focusSessions,
                  garden: preview.counts.incoming.tools.gardenRows
                }) }}
              </li>
              <li v-else>
                {{ t('data.restorePreviewToolsMissing', { count: preview.counts.current.toolsTotal }) }}
              </li>
            </ul>
          </div>

          <div>
            <div class="mb-1 font-medium text-foreground">{{ t('data.restorePreviewConsequences') }}</div>
            <ul class="ml-4 list-disc space-y-1 text-muted-foreground">
              <li>{{ t('data.restorePreviewCurrentTasks', { count: preview.counts.current.tasks }) }}</li>
              <li v-if="preview.counts.incoming.lists !== null">
                {{ t('data.restorePreviewCurrentLists', { count: preview.counts.current.lists }) }}
              </li>
              <li v-if="preview.counts.incoming.configKeys !== null">
                {{ t('data.restorePreviewConfigEffect') }}
              </li>
              <li v-if="preview.counts.incoming.tools.present">
                {{ t('data.restorePreviewCurrentTools', { count: preview.counts.current.toolsTotal }) }}
              </li>
              <li v-else>{{ t('data.restorePreviewToolsMissing', { count: preview.counts.current.toolsTotal }) }}</li>
            </ul>
          </div>

          <p class="text-xs leading-relaxed text-muted-foreground">
            {{ t('data.restorePreviewSafety') }}
          </p>
        </div>
      </template>
    </AlertDialog>

    <!-- 恢复完成：不自动重启，由用户决定何时重启 -->
    <Dialog v-model:open="resultDialogOpen" :title="t('data.restoreSuccessTitle')"
      :description="resultSummary" content-class="w-[min(94vw,26rem)]">
      <p v-if="restoreResult && !restoreResult.listsRestored" class="text-sm text-muted-foreground">
        {{ t('data.restoreSuccessListsKept') }}
      </p>
      <p v-if="restoreResult && restoreResult.toolsReset" class="mt-2 text-sm text-muted-foreground">
        {{ t('data.restoreSuccessToolsReset') }}
      </p>
      <template #footer>
        <Button variant="secondary" @click="resultDialogOpen = false">{{ t('data.restoreLater') }}</Button>
        <Button variant="default" @click="restartApp">{{ t('data.restoreRestartNow') }}</Button>
      </template>
    </Dialog>

    <!-- 清除所有数据确认 -->
    <AlertDialog :open="clearDialogOpen" :title="t('settings.dataClearTitle')"
      :description="t('settings.dataClearConfirm')" :cancel-label="t('common.cancel')"
      :confirm-label="t('settings.dataClearAction')" confirm-variant="destructive" :loading="clearLoading"
      :error="clearError"
      @update:open="(value) => { if (!value) clearDialogOpen = false }" @confirm="confirmClear"
      @cancel="cancelClear" />
  </div>
</template>

<script setup>
import { ref, nextTick, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTaskStore } from '@/store/taskStore'
import Button from '../ui/button/Button.vue'
import AlertDialog from '../ui/alert-dialog/AlertDialog.vue'
import Dialog from '../ui/dialog/Dialog.vue'

const { t } = useI18n()
const taskStore = useTaskStore()
const databaseStats = ref(null)

const emit = defineEmits(['show-message'])

const clearBtn = ref(null)
const importBtn = ref(null)
const clearDialogOpen = ref(false)
const clearLoading = ref(false)
const clearError = ref('')

const requestClear = () => {
  clearError.value = ''
  clearLoading.value = false
  clearDialogOpen.value = true
}

// 方法
const exportData = async () => {
  try {
    const result = await taskStore.exportData()
    if (result.success) {
      emit('show-message', `数据已导出到: ${result.path}`, 'success')
    } else if (result.canceled) {
      emit('show-message', '导出已取消', 'info')
    } else {
      emit('show-message', '导出失败: ' + result.error, 'error')
    }
  } catch (error) {
    console.error('导出数据失败:', error)
    emit('show-message', '导出数据失败', 'error')
  }
}

const importError = ref('')
const previewOpen = ref(false)
const previewLoading = ref(false)
const previewError = ref('')
const preview = ref(null)
const resultDialogOpen = ref(false)
const restoreResult = ref(null)

const resultSummary = computed(() => {
  if (!restoreResult.value) return ''
  return t('data.restoreSuccessSummary', {
    tasks: restoreResult.value.taskCount ?? 0,
    lists: restoreResult.value.listCount ?? 0
  })
})

const formatExportDate = (value) => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString()
}

const restoreImportFocus = () => {
  nextTick(() => {
    importBtn.value?.focus?.()
  })
}

const importData = async () => {
  importError.value = ''
  try {
    const result = await taskStore.previewImport()
    if (result.canceled) {
      return
    }
    if (!result.success) {
      importError.value = t('data.restorePreviewFailed', { error: result.error || '' })
      return
    }
    preview.value = result.preview || result
    previewError.value = ''
    previewLoading.value = false
    previewOpen.value = true
  } catch (error) {
    console.error('预览备份失败:', error)
    importError.value = t('data.restorePreviewFailed', { error: error.message })
  }
}

const clearPreviewState = async () => {
  const token = preview.value?.token
  preview.value = null
  previewOpen.value = false
  previewError.value = ''
  previewLoading.value = false
  if (token) {
    await taskStore.cancelImportPreview(token)
  }
}

const handlePreviewOpenChange = async (value) => {
  if (previewLoading.value) return
  if (!value) {
    await clearPreviewState()
    restoreImportFocus()
  }
}

const cancelPreview = async () => {
  if (previewLoading.value) return
  if (previewOpen.value || preview.value) {
    await clearPreviewState()
  }
  restoreImportFocus()
}

const confirmPreviewApply = async () => {
  if (previewLoading.value || !preview.value) return
  previewLoading.value = true
  previewError.value = ''
  try {
    const token = preview.value.token
    const result = await taskStore.applyImport(token)
    if (!result || !result.success) {
      previewError.value = result?.error || t('data.restoreFailed', { error: '' })
      previewLoading.value = false
      return
    }
    preview.value = null
    previewOpen.value = false
    previewLoading.value = false
    restoreResult.value = result
    resultDialogOpen.value = true
    emit('show-message', t('data.restoreSuccessSummary', {
      tasks: result.taskCount ?? 0,
      lists: result.listCount ?? 0
    }), 'success')
    loadDatabaseStats()
  } catch (error) {
    console.error('恢复备份失败:', error)
    previewError.value = t('data.restoreFailed', { error: error.message })
    previewLoading.value = false
  }
}

const restartApp = () => {
  resultDialogOpen.value = false
  if (window.electronAPI && window.electronAPI.app) {
    window.electronAPI.app.restart()
  }
}

const confirmClear = async () => {
  if (clearLoading.value) return
  clearLoading.value = true
  clearError.value = ''
  try {
    const result = await taskStore.clearAllData()
    if (!result || result.success === false) {
      clearError.value = '清除失败: ' + (result?.error || '')
      return
    }
    clearDialogOpen.value = false
    emit('show-message', '所有数据已清除，应用将重启', 'success')
    // 重启应用
    setTimeout(() => {
      if (window.electronAPI && window.electronAPI.app) {
        window.electronAPI.app.restart()
      }
    }, 2000)
  } catch (error) {
    console.error('清除数据失败:', error)
    clearError.value = '清除数据失败'
  } finally {
    clearLoading.value = false
  }
}

const cancelClear = () => {
  clearError.value = ''
  nextTick(() => {
    clearBtn.value?.focus?.()
  })
}

const loadDatabaseStats = async () => {
  try {
    databaseStats.value = await taskStore.getDatabaseStats()
  } catch (error) {
    console.error('加载数据库统计信息失败:', error)
  }
}

const formatFileSize = (bytes) => {
  if (bytes === 0) return '0 Bytes'
  const k = 1024
  const sizes = ['Bytes', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}

// 初始化
loadDatabaseStats()
</script>
<style scoped>
@import '@/assets/styles/components/settings.css';
</style>