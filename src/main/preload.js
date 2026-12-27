const { contextBridge, ipcRenderer } = require('electron');

// 暴露安全的 IPC 接口给渲染进程
const electronAPI = {
  // 任务相关 API
  tasks: {
    getAll: () => ipcRenderer.invoke('get-all-tasks'),
    getIncomplete: () => ipcRenderer.invoke('get-tasks'),
    getCompleted: () => ipcRenderer.invoke('get-completed-tasks'),
    create: (taskData) => ipcRenderer.invoke('create-task', taskData),
    createRecurring: (taskData) => ipcRenderer.invoke('task:createRecurring', taskData),
    generateTaskList: (content, aiModel, listId) => ipcRenderer.invoke('generate-task-list', content, aiModel, listId),
    streamGenerateTaskList: (content, aiModel, listId, shouldSplitTask) => ipcRenderer.invoke('stream-generate-task-list', content, aiModel, listId, shouldSplitTask),
    update: (taskId, updates) => ipcRenderer.invoke('update-task', taskId, updates),
    complete: (taskId) => ipcRenderer.invoke('complete-task', taskId),
    delete: (taskId) => ipcRenderer.invoke('delete-task', taskId),
    deleteBatch: (taskIds) => ipcRenderer.invoke('delete-tasks-batch', taskIds),
    undoDelete: (token) => ipcRenderer.invoke('undo-task-delete', token),
    getDeletedTasks: () => ipcRenderer.invoke('get-deleted-tasks'),
    restore: (taskId) => ipcRenderer.invoke('restore-task', taskId),
    purge: (taskId) => ipcRenderer.invoke('purge-task', taskId),
    start: (taskId) => ipcRenderer.invoke('start-task', taskId),
    pause: (taskId) => ipcRenderer.invoke('pause-task', taskId),
    completeWithTracking: (taskId) => ipcRenderer.invoke('complete-task-with-tracking', taskId),
    getStats: () => ipcRenderer.invoke('get-task-stats'),
    getCount: () => ipcRenderer.invoke('get-task-count'),
    setReminder: (taskId, reminderTime) => ipcRenderer.invoke('set-task-reminder', taskId, reminderTime),
    clearReminder: (taskId) => ipcRenderer.invoke('clear-task-reminder', taskId),
    getLastUpdatedTime: () => ipcRenderer.invoke('task:getLastUpdatedTime'),
    // 重复任务相关 API
    getRecurring: () => ipcRenderer.invoke('task:getRecurring'),
    expandRecurring: (params) => ipcRenderer.invoke('task:expandRecurring', params),
    updateRecurring: (params) => ipcRenderer.invoke('task:updateRecurring', params),
    completeRecurringInstance: (params) => ipcRenderer.invoke('task:completeRecurringInstance', params),
    deleteRecurringInstance: (params) => ipcRenderer.invoke('task:deleteRecurringInstance', params),
    updateRecurringInstance: (params) => ipcRenderer.invoke('task:updateRecurringInstance', params),
    deleteRecurringSeries: (params) => ipcRenderer.invoke('task:deleteRecurringSeries', params),
    getNextOccurrences: (params) => ipcRenderer.invoke('task:getNextOccurrences', params)
  },

  // 配置相关 API
  config: {
    get: () => ipcRenderer.invoke('get-config'),
    getAll: () => ipcRenderer.invoke('get-config'),
    set: (key, value) => ipcRenderer.invoke('update-config', key, value),
    update: (key, value) => ipcRenderer.invoke('update-config', key, value),
    save: () => ipcRenderer.invoke('save-config'),
    reset: () => ipcRenderer.invoke('reset-config')
  },

  // AI 相关 API
  ai: {
    testConnection: (config) => ipcRenderer.invoke('test-ai-connection', config),
    testConnectionByModel: (aiModel) => ipcRenderer.invoke('test-ai-connection-by-model', aiModel),
    generateReport: (params) => ipcRenderer.invoke('ai:generate-report', params),
    streamGenerateReport: (params) => ipcRenderer.invoke('ai:stream-generate-report', params),
    getConfig: () => ipcRenderer.invoke('ai:get-config'),
    getSelectedModel: () => ipcRenderer.invoke('ai:get-selected-model'),
    // 监听流式数据
    onReportStreamChunk: (callback) => {
      ipcRenderer.on('ai:report-stream-chunk', (event, content) => callback(content));
    },
    removeReportStreamListener: () => {
      ipcRenderer.removeAllListeners('ai:report-stream-chunk');
    }
  },

  localApi: {
    getState: () => ipcRenderer.invoke('local-api:get-state'),
    sync: () => ipcRenderer.invoke('local-api:sync')
  },

  // 窗口相关 API
  windows: {
    showTaskManager: () => ipcRenderer.invoke('show-task-manager'),
    showSettings: () => ipcRenderer.invoke('show-settings'),
    toggleTaskPanel: () => ipcRenderer.invoke('toggle-task-panel'),
    showTaskPanel: () => ipcRenderer.invoke('show-task-panel'),
    hideTaskPanel: () => ipcRenderer.invoke('hide-task-panel'),
    hideMenuBarPanel: () => ipcRenderer.invoke('hide-menubar-panel'),
    resizeMenuBarPanel: (height) => ipcRenderer.invoke('resize-menubar-panel', height),
    setFloatingIconIgnoreMouse: (ignore) => ipcRenderer.invoke('set-floating-icon-ignore-mouse', ignore),
    panelMouseEnter: () => ipcRenderer.invoke('panel-mouse-enter'),
    panelMouseLeave: () => ipcRenderer.invoke('panel-mouse-leave'),
    setPanelPinned: (pinned) => ipcRenderer.invoke('set-panel-pinned', pinned),
    createFloatingTask: (taskId) => ipcRenderer.invoke('create-floating-task', taskId),
    closeFloatingTask: (taskId) => ipcRenderer.invoke('close-floating-task', taskId),
    resizeFloatingTaskWindow: (taskId, height) => ipcRenderer.invoke('resize-floating-task-window', taskId, height),
    // 窗口控制 API
    minimize: (windowType) => ipcRenderer.invoke('window-minimize', windowType),
    maximize: (windowType) => ipcRenderer.invoke('window-maximize', windowType),
    close: (windowType) => ipcRenderer.invoke('window-close', windowType),
    isMaximized: (windowType) => ipcRenderer.invoke('window-is-maximized', windowType)
  },

  // 数据管理 API
  data: {
    export: () => ipcRenderer.invoke('export-data'),
    import: () => ipcRenderer.invoke('import-data'),
    previewImport: () => ipcRenderer.invoke('preview-import-data'),
    applyImport: (token) => ipcRenderer.invoke('apply-import-data', token),
    cancelImportPreview: (token) => ipcRenderer.invoke('cancel-import-preview', token),
    clear: () => ipcRenderer.invoke('clear-all-data'),
    getStats: () => ipcRenderer.invoke('get-database-stats')
  },

  // 任务状态日志 API
  taskStatusLog: {
    getTaskStatusHistory: (taskId) => ipcRenderer.invoke('get-task-status-history', taskId),
    getStatusChangeStatistics: (dateRange = null) => ipcRenderer.invoke('get-status-change-statistics', dateRange),
    getCompletionStatistics: (dateRange = null) => ipcRenderer.invoke('get-completion-statistics', dateRange),
    getTaskEfficiencyStats: (dateRange = null) => ipcRenderer.invoke('get-task-efficiency-stats', dateRange),
    cleanupOldLogs: (daysToKeep = 90) => ipcRenderer.invoke('cleanup-old-task-logs', daysToKeep),
    initializeExistingTasksLogs: (force = false) => ipcRenderer.invoke('initialize-existing-task-logs', force),
    getLogStatistics: () => ipcRenderer.invoke('get-log-statistics'),
    getDailyActivityData: (days = 365) => ipcRenderer.invoke('get-daily-activity-data', { days })
  },

  // 健康提醒 / 成长 / 小院 API
  tools: {
    getShellSnapshot: () => ipcRenderer.invoke('tools:get-shell-snapshot'),
    getGardenView: () => ipcRenderer.invoke('tools:get-garden-view'),
    getHealthView: () => ipcRenderer.invoke('tools:get-health-view'),
    listReminderRules: () => ipcRenderer.invoke('tools:list-reminder-rules'),
    createReminderRule: (input) => ipcRenderer.invoke('tools:create-reminder-rule', input),
    updateReminderRule: (ruleId, updates) => ipcRenderer.invoke('tools:update-reminder-rule', ruleId, updates),
    deleteReminderRule: (ruleId) => ipcRenderer.invoke('tools:delete-reminder-rule', ruleId),
    respondReminder: (occurrenceId, action) => ipcRenderer.invoke('tools:respond-reminder', occurrenceId, action),
    getPopupIntents: () => ipcRenderer.invoke('tools:get-popup-intents'),
    getClaimOptions: (claimId) => ipcRenderer.invoke('tools:get-claim-options', claimId),
    claimReward: (claimId, selectedItemId) => ipcRenderer.invoke('tools:claim-reward', claimId, selectedItemId),
    plantSeed: (speciesId) => ipcRenderer.invoke('tools:plant-seed', speciesId),
    claimBasicSeed: () => ipcRenderer.invoke('tools:claim-basic-seed'),
    mergeTrees: (speciesId, fromTier) => ipcRenderer.invoke('tools:merge-trees', speciesId, fromTier),
    getFocusState: () => ipcRenderer.invoke('tools:get-focus-state'),
    startFocus: (input) => ipcRenderer.invoke('tools:start-focus', input),
    pauseFocus: () => ipcRenderer.invoke('tools:pause-focus'),
    resumeFocus: () => ipcRenderer.invoke('tools:resume-focus'),
    cancelFocus: () => ipcRenderer.invoke('tools:cancel-focus'),
    skipFocusBreak: () => ipcRenderer.invoke('tools:skip-focus-break'),
    dismissFocusNotice: () => ipcRenderer.invoke('tools:dismiss-focus-notice'),
    placeItem: (inventoryId, position) => ipcRenderer.invoke('tools:place-item', inventoryId, position),
    moveItem: (inventoryId, position) => ipcRenderer.invoke('tools:move-item', inventoryId, position),
    removePlacement: (inventoryId) => ipcRenderer.invoke('tools:remove-placement', inventoryId),
    setAutoPlace: (enabled) => ipcRenderer.invoke('tools:set-auto-place', enabled),
    openGarden: () => ipcRenderer.invoke('tools:open-garden'),
    openHealth: () => ipcRenderer.invoke('tools:open-health'),
    openFocus: () => ipcRenderer.invoke('tools:open-focus')
  },

  // 应用相关 API
  app: {
    // 渲染进程需要它来区分毛玻璃（仅 macOS）和不透明背景
    platform: process.platform,
    updateAppIcon: (iconPath) => ipcRenderer.invoke('update-app-icon', iconPath),
    quit: () => ipcRenderer.invoke('app-quit'),
    restart: () => ipcRenderer.invoke('app-restart'),
    getVersion: () => ipcRenderer.invoke('app-get-version'),
    getChangelog: () => ipcRenderer.invoke('app-get-changelog'),
    getInfo: () => ipcRenderer.invoke('app-get-info'),
    openExternal: (url) => ipcRenderer.invoke('app-open-external', url),
    setAutoStart: (enabled) => ipcRenderer.invoke('app-set-auto-start', enabled)
  },

  // 应用更新 API
  updates: {
    getState: () => ipcRenderer.invoke('app-update-state'),
    check: () => ipcRenderer.invoke('app-update-check'),
    download: () => ipcRenderer.invoke('app-update-download'),
    install: () => ipcRenderer.invoke('app-update-install'),
    onStateChange: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('app-update-state', listener);
      return () => ipcRenderer.removeListener('app-update-state', listener);
    }
  },

  // 事件监听 API
  events: {
    on: (channel, callback) => {
      const validChannels = [
        'tasks-updated',
        'task-updated',
        'lists-updated',
        'config-updated',
        'config-reloaded',
        'background-updated',
        'task-reminder',
        'panel-mouse-enter',
        'panel-mouse-leave',
        'panel-pinned-changed',
        'panel-unpinned',
        'play-notification-sound',
        'menubar-panel-shown',
        'tools-updated',
        'tools-open-view',
        'reminder-popup-intents',
        'focus-widget-visibility',
        'focus-completed'
      ];

      if (validChannels.includes(channel)) {
        ipcRenderer.on(channel, callback);
      }
    },

    off: (channel, callback) => {
      ipcRenderer.removeListener(channel, callback);
    },

    removeAllListeners: (channel) => {
      ipcRenderer.removeAllListeners(channel);
    }
  },

  // 通知音效 API
  onPlayNotificationSound: (callback) => {
    ipcRenderer.on('play-notification-sound', callback);
  },

  // 流式任务生成事件监听 API
  onStreamTaskGenerationChunk: (callback) => {
    ipcRenderer.on('stream-task-generation-chunk', callback);
  },
  onStreamTaskGenerationComplete: (callback) => {
    ipcRenderer.on('stream-task-generation-complete', callback);
  },
  onStreamTaskGenerationError: (callback) => {
    ipcRenderer.on('stream-task-generation-error', callback);
  },
  removeStreamTaskGenerationListeners: () => {
    ipcRenderer.removeAllListeners('stream-task-generation-chunk');
    ipcRenderer.removeAllListeners('stream-task-generation-complete');
    ipcRenderer.removeAllListeners('stream-task-generation-error');
  },

  // 拖拽相关 API
  drag: {
    getWindowPosition: () => ipcRenderer.invoke('get-window-position'),
    startDrag: (position) => ipcRenderer.invoke('start-drag', position),
    dragWindow: (position) => ipcRenderer.invoke('drag-window', position),
    endDrag: () => ipcRenderer.invoke('end-drag')
  },

  // 工具 API
  utils: {
    log: (message, ...args) => ipcRenderer.invoke('log-message', message, ...args),
    getResourcePath: (resourcePath) => ipcRenderer.invoke('get-resource-path', resourcePath)
  },

  // 通用 IPC 调用 API（用于清单等新功能）
  invoke: (channel, ...args) => {
    // 定义允许的 IPC 通道
    const allowedChannels = [
      // 清单相关
      'list:getAll',
      'list:getById',
      'list:create',
      'list:update',
      'list:delete',
      'list:getTasks',
      'list:getTaskStats',
      'list:getAllTaskCounts',
      'list:reorder',
      'list:search',
      // 任务清单相关
      'task:moveToList',
      'task:batchMoveToList',
      'task:updateMetadata',
      'task:setComment',
      'task:getByCategory',
      'task:search',
      'task:getTimeInfo',
      // 任务状态日志统计相关
      'get-status-change-statistics',
      'get-completion-statistics',
      'get-task-efficiency-stats',
      'get-log-statistics',
      'cleanup-old-task-logs'
    ];

    if (allowedChannels.includes(channel)) {
      return ipcRenderer.invoke(channel, ...args);
    } else {
      throw new Error(`IPC channel "${channel}" is not allowed`);
    }
  }
};

// 使用 contextBridge 安全地暴露 API
contextBridge.exposeInMainWorld('electronAPI', electronAPI);
