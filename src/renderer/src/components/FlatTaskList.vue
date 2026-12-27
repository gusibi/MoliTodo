<template>
  <div class="flat-task-list-container" @click="handleContainerClick">
    <!-- 添加任务区域 -->
    <!-- <TaskEdit ref="taskEditRef" :task="null" :is-editing="false" @add-task="handleAddTask" /> -->

    <!-- 时间筛选器 - 在计划中、全部任务和清单视图中显示 -->
    <div v-if="shouldShowTimeFilter" class="flat-task-list-time-filter-container">
      <TimeFilter v-model="currentTimeFilter" :tasks="filteredTasksByTime" @filter-change="handleTimeFilterChange"
        @generate-report="handleGenerateReport" ref="timeFilterRef" />
    </div>

    <!-- 任务列表内容区域 -->
    <div class="flat-task-list-content">
      <!-- 加载状态 -->
      <div v-if="loading" class="flat-task-list-loading-state">
        <LoaderCircle class="h-icon-lg w-icon-lg animate-spin" aria-hidden="true" />
        <p>{{ t('tasks.flatList.loading') }}</p>
      </div>

      <!-- 空状态 -->
      <div v-else-if="!tasks || tasks.length === 0" class="flat-task-list-empty-state">
        <div class="flat-task-list-empty-icon">📝</div>
        <div class="flat-task-list-empty-text">{{ t('tasks.flatList.emptyTitle') }}</div>
        <div class="flat-task-list-empty-suggestion">
          <p>{{ t('tasks.flatList.emptyIntro') }}</p>
          <ul>
            <li>• {{ t('tasks.flatList.emptyTipInput') }}</li>
            <li>• {{ t('tasks.flatList.emptyTipShortcut') }}</li>
            <li>• {{ t('tasks.flatList.emptyTipDeadline') }}</li>
            <li>• {{ t('tasks.flatList.emptyTipManage') }}</li>
          </ul>
        </div>
        <div class="flat-task-list-empty-hint">
          {{ t('tasks.flatList.emptyHint', { shortcut: getShortcutText('add') }) }}
        </div>
      </div>

      <!-- 扁平化任务列表 -->
      <div v-else class="flat-task-list-items">
        <!-- 按清单分组展示 -->
        <div v-for="group in groupedTasks" :key="group.id" class="flat-task-group">
          <!-- 清单标题 - 只在非清单视图中显示 -->
          <div v-if="!isInListView" class="flat-task-group-header" @click.stop="toggleGroupCollapse(group.id)">
            <div class="flat-task-group-title">
              <div class="flat-task-group-left">
                <ChevronRight class="flat-task-group-collapse-icon h-icon-sm w-icon-sm"
                  :class="{ 'rotate-90': !collapsedGroups.has(group.id) }"
                  :title="t(collapsedGroups.has(group.id) ? 'common.expand' : 'common.collapse')" aria-hidden="true" />
                <div class="flat-task-group-info">
                  <ListIcon :name="group.icon" :color="group.color" class="h-icon-sm w-icon-sm" />
                  <span>{{ group.name }}</span>
                  <span class="flat-task-group-count">({{ group.tasks.length }})</span>
                </div>
              </div>
              <!-- 多选模式下显示三态选择按钮 - 放在最右边 -->
              <div v-if="isMultiSelectMode" class="flat-task-group-select-actions" @click.stop>
                <!-- 删除按钮和已选数量放在左边 -->
                <IconButton
                  v-if="getGroupSelectedCount(group) > 0"
                  size="icon-sm"
                  class="flat-task-group-delete-btn"
                  :label="t('lists.deleteSelectedTasks')"
                  @click="openBatchDelete(group, $event)"
                >
                  <Trash2 class="h-icon-sm w-icon-sm" />
                </IconButton>
                <span v-if="getGroupSelectedCount(group) > 0" class="flat-task-group-selected-info">
                  {{ t('tasks.flatList.selectedCount', { count: getGroupSelectedCount(group) }) }}
                </span>
                <!-- 全选按钮固定在最右边 -->
                <button class="flat-task-group-select-btn" :class="getGroupSelectState(group)"
                  @click="cycleGroupSelectState(group)" :title="getGroupSelectTooltip(group)">
                  <component :is="getGroupSelectIcon(group)" class="h-icon-sm w-icon-sm" />
                  <span>{{ getGroupSelectLabel(group) }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- 清单标题 - 在清单视图中显示（不可折叠），只在有多个分组时显示 -->
          <div v-else-if="isInListView && groupedTasks.length > 1" class="flat-task-group-header-static">
            <div class="flat-task-group-title">
              <div class="flat-task-group-info">
                <ListIcon :name="group.icon" :color="group.color" class="h-icon-sm w-icon-sm" />
                <span>{{ group.name }}</span>
                <span class="flat-task-group-count">({{ group.tasks.length }})</span>
              </div>
              <!-- 多选模式下显示三态选择按钮 - 放在最右边 -->
              <div v-if="isMultiSelectMode" class="flat-task-group-select-actions" @click.stop>
                <!-- 删除按钮和已选数量放在左边 -->
                <IconButton
                  v-if="getGroupSelectedCount(group) > 0"
                  size="icon-sm"
                  class="flat-task-group-delete-btn"
                  :label="t('lists.deleteSelectedTasks')"
                  @click="openBatchDelete(group, $event)"
                >
                  <Trash2 class="h-icon-sm w-icon-sm" />
                </IconButton>
                <span v-if="getGroupSelectedCount(group) > 0" class="flat-task-group-selected-info">
                  {{ t('tasks.flatList.selectedCount', { count: getGroupSelectedCount(group) }) }}
                </span>
                <!-- 全选按钮固定在最右边 -->
                <button class="flat-task-group-select-btn" :class="getGroupSelectState(group)"
                  @click="cycleGroupSelectState(group)" :title="getGroupSelectTooltip(group)">
                  <component :is="getGroupSelectIcon(group)" class="h-icon-sm w-icon-sm" />
                  <span>{{ getGroupSelectLabel(group) }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- 清单视图中只有一个分组时，仅显示多选控制（已完成分类） -->
          <div v-else-if="isInListView && groupedTasks.length === 1 && isMultiSelectMode"
            class="flat-task-group-header-compact">
            <div class="flat-task-group-select-actions" @click.stop>
              <!-- 删除按钮和已选数量放在左边 -->
              <IconButton v-if="getGroupSelectedCount(group) > 0" size="icon-sm"
                class="flat-task-group-delete-btn" :label="t('tasks.flatList.deleteSelected')"
                @click="requestBatchDelete(group, $event)">
                <Trash2 class="h-icon-sm w-icon-sm" />
              </IconButton>
              <span v-if="getGroupSelectedCount(group) > 0" class="flat-task-group-selected-info">
                {{ t('tasks.flatList.selectedCount', { count: getGroupSelectedCount(group) }) }}
              </span>
              <!-- 全选按钮固定在最右边 -->
              <button class="flat-task-group-select-btn" :class="getGroupSelectState(group)"
                @click="cycleGroupSelectState(group)" :title="getGroupSelectTooltip(group)">
                <component :is="getGroupSelectIcon(group)" class="h-icon-sm w-icon-sm" />
                <span>{{ getGroupSelectLabel(group) }}</span>
              </button>
            </div>
          </div>

          <!-- 该清单下的任务 - 扁平化列表 -->
          <ul class="flat-task-group-items"
            :class="{ 'flat-task-group-collapsed': !isInListView && collapsedGroups.has(group.id) }">
            <div v-for="task in group.tasks" :key="task.id" class="flat-task-item-wrapper">
              <FlatTaskItem :task="task" :search-query="searchQuery" :time-update-trigger="timeUpdateTrigger"
                :data-task-id="task.id" :is-editing="editingTaskId === task.id" :is-hovered="hoveredTaskId === task.id"
                :is-multi-select-mode="isMultiSelectMode" :show-select-checkbox="isGroupInSelectMode(group.id)"
                :is-selected="selectedTaskIds.has(task.id)" @task-click="handleTaskClick"
                @select-change="toggleTaskSelection(task.id)" @mouseenter="hoveredTaskId = task.id"
                @mouseleave="hoveredTaskId = null" @delete-request="requestRowDelete" />
            </div>
          </ul>
        </div>
      </div>

      <!-- 快速添加框 -->
      <div class="flat-task-list-quick-add">
        <!-- 主输入区域 -->
        <div class="flat-task-list-main-input">
          <div class="flat-task-list-input-wrapper">
            <textarea v-model="newTaskContent" class="flat-task-list-textarea" :placeholder="t('tasks.flatList.inputPlaceholder')" rows="1"
              maxlength="200" @keypress.enter.prevent="addTask" ref="quickAddInput"></textarea>

            <!-- 输入框内部控制区域 -->
            <div class="flat-task-list-inline-controls">
              <!-- 左侧选项 -->
              <div class="flat-task-list-inline-options">
                <!-- AI模型选择 -->
                <AIModelPicker
                  v-if="taskStore.availableAIModels.length > 0"
                  :models="taskStore.availableAIModels"
                  :selected-model="taskStore.selectedAIModel"
                  @select="taskStore.selectAIModel"
                  v-slot="{ open, active, label }"
                >
                  <Button size="sm" :variant="active ? 'secondary' : 'ghost'"
                    aria-haspopup="menu" :aria-expanded="open">
                    <WandSparkles class="h-icon-sm w-icon-sm" aria-hidden="true" />
                    <span class="flat-task-list-ai-label">{{ label }}</span>
                  </Button>
                </AIModelPicker>

                <!-- 任务拆分选项 -->
                <button @click="shouldSplitTask = !shouldSplitTask"
                  :class="['flat-task-list-split-btn', { 'active': shouldSplitTask }]"
                  :title="shouldSplitTask ? t('tasks.flatList.splitTitleOn') : t('tasks.flatList.splitTitleOff')">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" stroke="currentColor" stroke-width="2"
                      stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  <span class="flat-task-list-split-text">{{ t('tasks.flatList.split') }}</span>
                </button>
              </div>

              <!-- 右侧发送按钮 -->
              <div class="flat-task-list-input-actions">
                <button class="flat-task-list-send-btn" :disabled="!newTaskContent.trim()" @click="addTask">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M22 2L11 13" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                      stroke-linejoin="round" />
                    <path d="M22 2L15 22L11 13L2 9L22 2Z" stroke="currentColor" stroke-width="2" stroke-linecap="round"
                      stroke-linejoin="round" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- AI 任务预览弹窗 -->
    <TaskPreviewModal :visible="showTaskPreview" :tasks="previewTasks" :original-input="originalTaskInput"
      :stream-content="streamContent" @close="closeTaskPreview" @created="handleTasksCreated" />

    <!-- 任务选择模态框 -->
    <TaskSelectionModal :visible="showTaskSelectionModal" :tasks="pendingReportData?.tasks || []"
      :filter-type="pendingReportData?.filterType || 'all'" @close="closeTaskSelectionModal"
      @confirm="handleTaskSelectionConfirm" />

    <!-- 报告模态框 -->
    <ReportModal :visible="showReportModal" :report-content="reportContent" :report-type="reportType"
      :report-period="reportPeriod" :task-count="reportTaskCount" :is-generating="isGeneratingReport"
      :is-streaming="isStreamingReport" :stream-content="reportStreamContent" :error="reportError"
      @close="closeReportModal" @retry="retryReportGeneration" />

    <!-- 任务删除确认（任务行入口） -->
    <AlertDialog :open="rowDeleteOpen" :title="t('tasks.deleteTask')" :description="t('tasks.confirmDelete')"
      :cancel-label="t('common.cancel')" :confirm-label="t('common.delete')" confirm-variant="destructive"
      :loading="rowDeleteLoading" :error="rowDeleteError"
      @update:open="(value) => { if (!value) rowDeleteOpen = false }" @confirm="confirmRowDelete"
      @cancel="cancelRowDelete" />

    <!-- 批量删除确认（清单分组入口） -->
    <AlertDialog :open="batchDeleteOpen" :title="t('common.delete')"
      :description="t('lists.batchDeleteConfirm', { count: batchDeleteTarget?.ids?.length || 0 })"
      :cancel-label="t('common.cancel')" :confirm-label="t('common.delete')" confirm-variant="destructive"
      :loading="batchDeleteLoading" :error="batchDeleteError"
      @update:open="(value) => { if (!value) batchDeleteOpen = false }" @confirm="confirmBatchDelete"
      @cancel="cancelBatchDelete" />
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { ChevronRight, LoaderCircle, Square, SquareCheck, SquareMinus, Trash2, WandSparkles } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useTaskStore } from '@/store/taskStore'
import FlatTaskItem from './FlatTaskItem.vue'
import TaskPreviewModal from './TaskPreviewModal.vue'
import Button from './ui/button/Button.vue'
import AIModelPicker from './AIModelPicker.vue'
import TimeFilter from './TimeFilter.vue'
import TaskSelectionModal from './TaskSelectionModal.vue'
import ReportModal from './ReportModal.vue'
import AlertDialog from './ui/alert-dialog/AlertDialog.vue'
import IconButton from './ui/button/IconButton.vue'
import ListIcon from './ui/ListIcon.vue'
import { useDeleteConfirm } from '@/composables/useDeleteConfirm.js'
import { isVirtualInstance } from '@/utils/today-agenda.js'

// 定义 props
const props = defineProps({
  tasks: {
    type: Array,
    default: () => []
  },
  loading: {
    type: Boolean,
    default: false
  },
  searchQuery: {
    type: String,
    default: ''
  },
  editingTaskId: {
    type: [Number, String],
    default: null
  }
})

const emit = defineEmits([
  'add-task',
  'update-task',
  'edit-task',
  'show-tooltip',
  'hide-tooltip',
  'show-edit-panel',
  'hide-edit-panel'
])

// 编辑状态管理

const hoveredTaskId = ref(null)

// 多选状态管理
const selectedTaskIds = ref(new Set())

// 快速添加相关
const newTaskContent = ref('')
const shouldSplitTask = ref(false)
const quickAddInput = ref(null)

// TaskPreviewModal 相关状态
const showTaskPreview = ref(false)
const previewTasks = ref([])
const originalTaskInput = ref('')
const streamContent = ref('')

// AI 报告相关状态
const timeFilterRef = ref(null)
const showTaskSelectionModal = ref(false)
const showReportModal = ref(false)
const pendingReportData = ref(null)
const reportContent = ref('')
const reportType = ref('')
const reportPeriod = ref('')
const reportTaskCount = ref(0)
const isGeneratingReport = ref(false)
const isStreamingReport = ref(false)
const reportStreamContent = ref('')
const reportError = ref('')

// 折叠状态管理
const collapsedGroups = ref(new Set())

// 从本地存储加载折叠状态
const loadCollapsedState = () => {
  try {
    const saved = localStorage.getItem('flatTaskList-collapsedGroups')
    if (saved) {
      const collapsedArray = JSON.parse(saved)
      collapsedGroups.value = new Set(collapsedArray)
    }
  } catch (error) {
    console.warn('加载折叠状态失败:', error)
  }
}

// 保存折叠状态到本地存储
const saveCollapsedState = () => {
  try {
    const collapsedArray = Array.from(collapsedGroups.value)
    localStorage.setItem('flatTaskList-collapsedGroups', JSON.stringify(collapsedArray))
  } catch (error) {
    console.warn('保存折叠状态失败:', error)
  }
}

// 时间更新定时器和响应式更新触发器
let timeUpdateTimer = null
const timeUpdateTrigger = ref(0)

// 使用任务存储
const taskStore = useTaskStore()
const { t } = useI18n()

// 获取当前分类
const currentCategory = computed(() => taskStore.currentCategory)

// 计算属性：是否处于多选模式（仅在已完成分类中启用）
const isMultiSelectMode = computed(() => currentCategory.value === 'completed')

// 计算属性：是否应该显示时间过滤器
const shouldShowTimeFilter = computed(() => {
  const category = currentCategory.value
  const isInList = taskStore.currentListId !== null

  // 在以下情况显示时间过滤器：
  // 1. 计划中分类
  // 2. 全部任务分类
  // 3. 在任何清单中
  return category === 'planned' || category === 'all' || isInList
})

// 时间筛选相关
const currentTimeFilter = ref('all')

// 处理时间筛选变化
const handleTimeFilterChange = (filterKey) => {
  currentTimeFilter.value = filterKey
  // 不修改 currentCategory，只更新本地筛选状态
}

// AI 报告生成处理方法
const handleGenerateReport = (data) => {
  // console.log('🚀 [FlatTaskList] 收到生成报告请求:', data)
  // console.log('[FlatTaskList] 任务数量:', data.tasks.length)
  // console.log('[FlatTaskList] 筛选类型:', data.filterType)

  // 保存待处理的报告数据
  pendingReportData.value = data

  // 显示任务选择模态框
  showTaskSelectionModal.value = true

  console.log('[FlatTaskList] 任务选择模态框已显示')
}

const closeTaskSelectionModal = () => {
  console.log('[FlatTaskList] 关闭任务选择模态框')
  showTaskSelectionModal.value = false
  pendingReportData.value = null
}

const handleTaskSelectionConfirm = async (selectionData) => {
  // console.log('[FlatTaskList] 用户确认任务选择:', selectionData)
  // console.log('[FlatTaskList] 选中任务数量:', selectionData.tasks.length)
  // console.log('[FlatTaskList] 报告类型:', selectionData.reportType)

  // 关闭任务选择模态框
  showTaskSelectionModal.value = false

  try {
    // 设置加载状态
    isGeneratingReport.value = true
    isStreamingReport.value = true
    reportError.value = ''
    reportStreamContent.value = ''
    reportContent.value = ''
    showReportModal.value = true

    console.log('[FlatTaskList] 开始生成报告流程...')

    // 通知 TimeFilter 组件进入生成状态
    if (timeFilterRef.value) {
      timeFilterRef.value.setGeneratingState(true)
    }

    // 获取 AI 配置
    console.log('[FlatTaskList] 开始获取 AI 配置...')
    const aiConfig = await window.electronAPI.ai.getConfig()
    console.log('[FlatTaskList] AI 配置获取成功:', aiConfig)

    // 使用报告服务生成提示
    console.log('[FlatTaskList] 开始生成报告数据...')
    const reportData = await taskStore.generateReport(
      selectionData.tasks,
      selectionData.filterType,
      aiConfig.reportTemplates || {}
    )

    // 如果用户手动选择了报告类型，覆盖自动判断的类型
    if (selectionData.reportType) {
      reportData.reportType = selectionData.reportType
    }

    // 添加AI模型信息
    if (selectionData.aiModel) {
      reportData.aiModel = selectionData.aiModel
    }

    console.log('[FlatTaskList] 报告数据生成完成:', {
      reportType: reportData.reportType,
      taskCount: reportData.taskCount,
      promptLength: reportData.prompt.length
    })

    // 设置报告信息
    reportType.value = reportData.reportType
    reportPeriod.value = reportData.reportPeriod
    reportTaskCount.value = selectionData.tasks.length

    // 使用 taskStore 的流式生成方法
    console.log('[FlatTaskList] 开始调用 taskStore 流式生成报告...')

    const result = await taskStore.streamGenerateReport(
      reportData,
      // onChunk 回调
      (chunk) => {
        console.log('[FlatTaskList] 接收到流式数据块，长度:', chunk.length)
        reportStreamContent.value = chunk
      },
      // onComplete 回调
      (result) => {
        console.log('[FlatTaskList] 报告生成完成:', result.success)
        if (result.success) {
          reportContent.value = result.report
          isStreamingReport.value = false
          console.log('[FlatTaskList] 最终报告长度:', result.report.length)
        } else {
          reportError.value = result.error || t('tasks.flatList.reportFailed')
          isStreamingReport.value = false
          console.error('[FlatTaskList] 报告生成失败:', result.error)
        }
      },
      // onError 回调
      (error) => {
        console.error('[FlatTaskList] 报告生成错误:', error)
        reportError.value = error.error || t('tasks.flatList.reportUnknownError')
        isStreamingReport.value = false
      }
    )

    console.log('[FlatTaskList] taskStore 调用完成，结果:', result.success)

  } catch (error) {
    console.error('[FlatTaskList] 生成报告异常:', error)
    reportError.value = error.message || t('tasks.flatList.reportUnknownError')
    isStreamingReport.value = false
  } finally {
    isGeneratingReport.value = false

    // 通知 TimeFilter 组件退出生成状态
    if (timeFilterRef.value) {
      timeFilterRef.value.setGeneratingState(false)
    }

    console.log('[FlatTaskList] 报告生成流程结束')
  }
}

const closeReportModal = () => {
  console.log('[FlatTaskList] 关闭报告模态框')
  showReportModal.value = false
  reportContent.value = ''
  reportError.value = ''
  reportStreamContent.value = ''
}

const retryReportGeneration = () => {
  console.log('[FlatTaskList] 重试报告生成')
  // 重新生成报告，使用上次的数据
  if (pendingReportData.value) {
    handleTaskSelectionConfirm({
      tasks: filteredTasksByTime.value,
      filterType: currentTimeFilter.value,
      reportType: reportType.value || 'weekly',
      taskCount: filteredTasksByTime.value.length
    })
  }
}

// 监听分类变化，当切换到不支持时间筛选的分类时，重置时间筛选器为'all'
watch(() => [currentCategory.value, taskStore.currentListId], ([newCategory, newListId]) => {
  // 如果切换到不支持时间筛选的分类，重置筛选器
  if (!shouldShowTimeFilter.value) {
    currentTimeFilter.value = 'all'
  }
})

// 计算属性：是否在清单视图中
const isInListView = computed(() => taskStore.currentListId !== null)

// 根据时间筛选器过滤任务
const filteredTasksByTime = computed(() => {
  const allTasks = props.tasks || []
  if (currentTimeFilter.value === 'all') {
    return allTasks
  }
  return taskStore.filterTasksByCategory(allTasks, currentTimeFilter.value)
})

// 按 list 分组任务
const groupedTasks = computed(() => {
  const allTasks = filteredTasksByTime.value
  // console.log("allTasks:", JSON.stringify(allTasks)) 
  if (!allTasks || allTasks.length === 0) {
    return []
  }

  // 创建分组对象
  const groups = {}

  allTasks.forEach(task => {
    const listId = task.listId || task.list_id || 0
    const list = taskStore.getListById(listId)
    const listName = list ? list.name : t('tasks.flatList.unknownList')
    const listIcon = list ? list.icon : 'list'
    const listColor = list ? list.color : '#007AFF'

    if (!groups[listId]) {
      groups[listId] = {
        id: listId,
        name: listName,
        icon: listIcon,
        color: listColor,
        tasks: []
      }
    }

    groups[listId].tasks.push(task)
  })

  // 转换为数组并排序
  return Object.values(groups).sort((a, b) => {
    // 默认清单排在最前面
    if (a.id === 0) return -1
    if (b.id === 0) return 1
    return a.name.localeCompare(b.name)
  })
})

// 计算属性：是否有多个分组
const hasMultipleGroups = computed(() => groupedTasks.value.length > 1)




// 快速添加任务
const addTask = async () => {
  const content = newTaskContent.value.trim()
  if (!content) return

  try {
    // 如果选中了AI模型且启用了AI，使用AI流式生成任务列表
    if (taskStore.selectedAIModel && taskStore.isAIEnabled) {
      console.log('[FlatTaskList] 开始AI流式生成任务，输入内容:', content)
      // 保存原始输入内容
      originalTaskInput.value = content
      // 立即显示加载状态的任务预览弹窗
      previewTasks.value = []
      streamContent.value = ''
      showTaskPreview.value = true
      newTaskContent.value = ''
      if (quickAddInput.value) {
        quickAddInput.value.focus()
      }

      try {
        console.log('[FlatTaskList] 调用流式生成方法')
        const result = await taskStore.streamGenerateTaskList(
          content,
          (chunk) => {
            console.log('[FlatTaskList] 接收到流式数据块:', chunk)
            // 实时更新流式内容显示
            streamContent.value = chunk
          },
          (finalResult) => {
            console.log('[FlatTaskList] 流式生成完成:', finalResult)
            if (finalResult.success && finalResult.tasks) {
              console.log(`[FlatTaskList] AI成功生成了 ${finalResult.tasks.length} 个任务`)
              // 更新任务预览弹窗内容
              previewTasks.value = finalResult.tasks.map(task => ({
                ...task,
                listId: task.listId || taskStore.currentListId,
                dueDate: task.dueDate || null,
                dueTime: task.dueTime || null,
                scheduledStartAt: task.scheduledStartAt || null,
                scheduledEndAt: task.scheduledEndAt || null,
                reminderPolicy: task.reminderPolicy || null,
                reminderTime: task.reminderTime || null,
                metadata: task.metadata || { note: '' }
              }))
            } else {
              console.error('[FlatTaskList] AI生成任务失败:', finalResult.error)
              // AI生成失败时，关闭弹窗并回退到普通任务创建
              showTaskPreview.value = false
              newTaskContent.value = content // 恢复输入内容
              createNormalTask(content)
            }
          },
          (error) => {
            console.error('[FlatTaskList] 流式生成错误:', error)
            // 发生错误时关闭弹窗并回退到普通任务创建
            showTaskPreview.value = false
            newTaskContent.value = content // 恢复输入内容
            createNormalTask(content)
          },
          shouldSplitTask.value
        )
      } catch (error) {
        console.error('[FlatTaskList] 流式生成异常:', error)
        showTaskPreview.value = false
        newTaskContent.value = content
        await createNormalTask(content)
      }
    } else {
      // 没有选择AI模型时，创建普通任务
      await createNormalTask(content)
    }
  } catch (error) {
    console.error('添加任务失败:', error)
    // 发生错误时关闭弹窗
    showTaskPreview.value = false
    newTaskContent.value = content // 恢复输入内容
  }
}

// 创建普通任务的辅助方法
const createNormalTask = async (content) => {
  const taskData = { content }

  // 如果当前在清单中，添加 listId
  if (taskStore.currentListId !== null) {
    taskData.listId = taskStore.currentListId
  }

  await taskStore.createTask(taskData)
  newTaskContent.value = ''

  if (quickAddInput.value) {
    quickAddInput.value.focus()
  }
}



// 任务点击处理 - 发射事件给父组件
const handleTaskClick = (task) => {
  if (task.status === 'done') {
    return
  }
  emit('show-edit-panel', task)
}

// 容器点击处理 - 隐藏右侧面板
const handleContainerClick = (event) => {
  // 如果点击的是任务项或其子元素，不隐藏面板
  if (event.target.closest('.flat-task-item')) {
    return
  }
  emit('hide-edit-panel')
}

// 快捷键处理
const handleKeydown = (event) => {
  const isCtrlOrCmd = event.ctrlKey || event.metaKey

  if (isCtrlOrCmd && event.key === 'n') {
    event.preventDefault()
    focusAddTaskInput()
  }

  if (isCtrlOrCmd && event.key === 'e' && hasMultipleGroups.value && !isInListView.value) {
    event.preventDefault()
    expandAllGroups()
  }

  if (isCtrlOrCmd && event.shiftKey && event.key === 'E' && hasMultipleGroups.value && !isInListView.value) {
    event.preventDefault()
    collapseAllGroups()
  }
}

// 聚焦到添加任务输入框
const focusAddTaskInput = () => {
  if (quickAddInput.value) {
    quickAddInput.value.focus()
  }
}

// 获取快捷键文本
const getShortcutText = (type = 'add') => {
  const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0
  const cmdKey = isMac ? 'Cmd' : 'Ctrl'

  switch (type) {
    case 'add':
      return `${cmdKey}+N`
    case 'expand':
      return `${cmdKey}+E`
    case 'collapse':
      return `${cmdKey}+Shift+E`
    default:
      return `${cmdKey}+N`
  }
}

// 切换清单组折叠状态
const toggleGroupCollapse = (groupId) => {
  if (isInListView.value) {
    return
  }

  if (collapsedGroups.value.has(groupId)) {
    collapsedGroups.value.delete(groupId)
  } else {
    collapsedGroups.value.add(groupId)
  }

  collapsedGroups.value = new Set(collapsedGroups.value)
  saveCollapsedState()
}

// 全部展开
const expandAllGroups = () => {
  collapsedGroups.value.clear()
  saveCollapsedState()
}

// 全部折叠
const collapseAllGroups = () => {
  const allGroupIds = groupedTasks.value.map(group => group.id)
  collapsedGroups.value = new Set(allGroupIds)
  saveCollapsedState()
}

// ===== 多选操作方法 =====

// 分组选择模式状态：'none' | 'select' | 'all'
// none: 不显示checkbox，显示完成状态checkbox
// select: 显示多选checkbox，可手动选择
// all: 全选状态
const groupSelectModes = ref(new Map())

// 检查分组是否处于选择模式（显示多选checkbox）
const isGroupInSelectMode = (groupId) => {
  const mode = groupSelectModes.value.get(groupId)
  return mode === 'select' || mode === 'all'
}

// 获取分组的选择状态
const getGroupSelectState = (group) => {
  const mode = groupSelectModes.value.get(group.id) || 'none'
  const selectedCount = getGroupSelectedCount(group)
  const totalCount = group.tasks?.length || 0

  if (mode === 'none') return 'state-none'
  if (mode === 'all' || (selectedCount === totalCount && totalCount > 0)) return 'state-all'
  return 'state-select'
}

// 获取分组选择按钮的图标
const getGroupSelectIcon = (group) => {
  const mode = groupSelectModes.value.get(group.id) || 'none'
  const selectedCount = getGroupSelectedCount(group)
  const totalCount = group.tasks?.length || 0

  if (mode === 'none') return Square
  if (mode === 'all' || (selectedCount === totalCount && totalCount > 0)) return SquareCheck
  return SquareMinus
}

// 获取分组选择按钮的文字
const getGroupSelectLabel = (group) => {
  const mode = groupSelectModes.value.get(group.id) || 'none'
  const selectedCount = getGroupSelectedCount(group)
  const totalCount = group.tasks?.length || 0

  if (mode === 'none') return t('tasks.flatList.multiSelect')
  if (mode === 'all' || (selectedCount === totalCount && totalCount > 0)) return t('tasks.flatList.selectAll')
  return t('tasks.flatList.multiSelect')
}

// 获取分组选择按钮的提示
const getGroupSelectTooltip = (group) => {
  const mode = groupSelectModes.value.get(group.id) || 'none'

  if (mode === 'none') return t('tasks.flatList.tooltipMulti')
  if (mode === 'all') return t('tasks.flatList.tooltipAll')
  return t('tasks.flatList.tooltipSelect')
}

// 循环切换分组选择状态：none -> select -> all -> none
const cycleGroupSelectState = (group) => {
  const currentMode = groupSelectModes.value.get(group.id) || 'none'
  const newMap = new Map(groupSelectModes.value)
  const newSelectedIds = new Set(selectedTaskIds.value)

  if (currentMode === 'none') {
    // none -> select: 进入多选模式，不选中任何任务
    newMap.set(group.id, 'select')
  } else if (currentMode === 'select') {
    // select -> all: 全选该分组的所有任务
    newMap.set(group.id, 'all')
    group.tasks?.forEach(task => newSelectedIds.add(task.id))
  } else {
    // all -> none: 退出多选模式，取消该分组的所有选中
    newMap.set(group.id, 'none')
    group.tasks?.forEach(task => newSelectedIds.delete(task.id))
  }

  groupSelectModes.value = newMap
  selectedTaskIds.value = newSelectedIds
}

// 切换单个任务的选中状态
const toggleTaskSelection = (taskId) => {
  const newSet = new Set(selectedTaskIds.value)
  if (newSet.has(taskId)) {
    newSet.delete(taskId)
  } else {
    newSet.add(taskId)
  }
  selectedTaskIds.value = newSet
}

// 检查某个分组是否全选
const isGroupAllSelected = (group) => {
  if (!group.tasks || group.tasks.length === 0) return false
  return group.tasks.every(task => selectedTaskIds.value.has(task.id))
}

// 获取分组中已选中的任务数量
const getGroupSelectedCount = (group) => {
  if (!group.tasks) return 0
  return group.tasks.filter(task => selectedTaskIds.value.has(task.id)).length
}

// 批量删除：统一确认，确认后使用批量删除 API
const {
  open: batchDeleteOpen,
  target: batchDeleteTarget,
  loading: batchDeleteLoading,
  error: batchDeleteError,
  requestDelete: requestBatchDelete,
  confirmDelete: confirmBatchDelete,
  cancelDelete: cancelBatchDelete
} = useDeleteConfirm({
  performDelete: async ({ group, ids }) => {
    const result = await taskStore.deleteTasksBatch([...ids])
    if (result) {
      const deleted = result.results
        ? new Set(result.results.filter(item => item.success).map(item => item.taskId))
        : (result.success !== false ? new Set(ids) : new Set())
      if (deleted.size > 0) {
        const newSelectedIds = new Set(selectedTaskIds.value)
        deleted.forEach(id => newSelectedIds.delete(id))
        selectedTaskIds.value = newSelectedIds

        // 如果该分组没有选中任务了，退出多选模式
        if (getGroupSelectedCount(group) === 0) {
          const newMap = new Map(groupSelectModes.value)
          newMap.set(group.id, 'none')
          groupSelectModes.value = newMap
        }
      }
    }
    return result
  },
  fallbackFocus: () => quickAddInput.value?.focus()
})

const openBatchDelete = (group, event) => {
  const ids = group.tasks
    ?.filter(task => selectedTaskIds.value.has(task.id))
    .map(task => task.id) || []
  if (ids.length === 0) return
  requestBatchDelete({ task: { group, ids }, trigger: event?.currentTarget || null })
}

// 任务行删除：统一确认，成功/取消后恢复焦点
const {
  open: rowDeleteOpen,
  loading: rowDeleteLoading,
  error: rowDeleteError,
  requestDelete: requestRowDelete,
  confirmDelete: confirmRowDelete,
  cancelDelete: cancelRowDelete
} = useDeleteConfirm({
  performDelete: (task) => isVirtualInstance(task)
    ? taskStore.deleteRecurringInstance(task.seriesId, task.occurrenceDate)
    : taskStore.deleteTask(task.id),
  captureNeighbor: captureNeighborKey,
  resolveNeighbor: (key) => document
    .querySelector(`[data-task-id="${cssEscape(key)}"]`)
    ?.querySelector('input[type="checkbox"], button'),
  fallbackFocus: () => quickAddInput.value?.focus()
})

// 记录相邻任务，成功删除后据此恢复焦点（触发控件随任务移除）
function captureNeighborKey(trigger) {
  const item = trigger?.closest?.('[data-task-id]')
  if (!item) return null
  const items = [...document.querySelectorAll('[data-task-id]')]
  const index = items.indexOf(item)
  if (index === -1) return null
  const neighbor = items[index + 1] || items[index - 1]
  return neighbor?.getAttribute('data-task-id') || null
}

// 清除所有选中和分组选择模式
const clearSelection = () => {
  selectedTaskIds.value = new Set()
  groupSelectModes.value = new Map()
}

// 监听分类变化，切换分类时清除选中状态和分组选择模式
watch(() => currentCategory.value, () => {
  clearSelection()
})

// 启动时间更新定时器
const startTimeUpdateTimer = () => {
  if (timeUpdateTimer) {
    clearInterval(timeUpdateTimer)
  }

  timeUpdateTimer = setInterval(() => {
    const hasDoingTasks = props.tasks.some(task => task.status === 'doing')
    if (hasDoingTasks) {
      timeUpdateTrigger.value++
    }
  }, 1000)
}

// 停止时间更新定时器
const stopTimeUpdateTimer = () => {
  if (timeUpdateTimer) {
    clearInterval(timeUpdateTimer)
    timeUpdateTimer = null
  }
}

// TaskPreviewModal 相关方法
const closeTaskPreview = () => {
  showTaskPreview.value = false
  previewTasks.value = []
  originalTaskInput.value = ''
  streamContent.value = ''
}

const handleTasksCreated = (result) => {
  if (result.success) {
    console.log('任务创建成功:', result.message)
    // 刷新任务列表
    taskStore.getAllTasks()
  } else {
    console.error('任务创建失败:', result.message)
  }
}

// 组件挂载时启动定时器
onMounted(async () => {
  if (taskStore.lists.length === 0) {
    await taskStore.getAllLists()
  }

  loadCollapsedState()
  startTimeUpdateTimer()
  await taskStore.loadAIModels()
  document.addEventListener('keydown', handleKeydown)
})

// 组件卸载时清理定时器
onUnmounted(() => {
  stopTimeUpdateTimer()
  document.removeEventListener('keydown', handleKeydown)
})


</script>

<style>
@import '@/assets/styles/components/flat-task-list.css';
</style>