const { ipcMain, dialog, app, shell } = require('electron');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { DEFAULT_CONFIG } = require('./default-config');
const { validateBackup } = require('./backup-schema');
const BackupRestoreService = require('../application/backup-restore-service');
const TaskUndoService = require('../application/task-undo-service');
const { waitForRestore } = require('../application/restore-lock');

class IpcHandlers {
  constructor({ taskService, listService, notificationService, windowManager, taskStatusLogService, localApiServer, toolsRuntime = null, updateService = null, backupRestoreService = null, taskUndoService = null }) {
    this.taskService = taskService;
    this.listService = listService;
    this.notificationService = notificationService;
    this.windowManager = windowManager;
    this.taskStatusLogService = taskStatusLogService;
    this.localApiServer = localApiServer;
    this.toolsRuntime = toolsRuntime;
    this.updateService = updateService;
    this.backupRestoreService = backupRestoreService;
    this.taskUndoService = taskUndoService;

    // 服务内部生成重复实例后，通过该钩子注册提醒
    if (typeof this.taskService.setNotificationScheduler === 'function') {
      this.taskService.setNotificationScheduler((task) => {
        this.notificationService.cancelTaskReminder(task.id);
        this.notificationService.scheduleTaskReminder(
          task,
          (remindedTask) => this.handleTaskReminder(remindedTask),
          { skipPast: true }
        );
      });
    }
  }

  /**
   * 应用启动后恢复已持久化任务的提醒调度。
   * 旧绝对提醒保持既有恢复行为；相对提醒过期时只跳过。
   */
  async restoreReminderSchedules() {
    try {
      const tasks = await this.taskService.getAllTasks();
      this.notificationService.restoreReminders(tasks, (task) => this.handleTaskReminder(task));
    } catch (error) {
      console.error('恢复任务提醒调度失败:', error);
    }
  }

  // 根据 IPC 事件获取发送请求的窗口
  getWindowFromEvent(event) {
    const webContentsId = event.sender.id;
    
    // 检查是否是 floatingWindow
    if (this.windowManager.floatingWindow && 
        !this.windowManager.floatingWindow.isDestroyed() &&
        this.windowManager.floatingWindow.webContents.id === webContentsId) {
      return this.windowManager.floatingWindow;
    }
    
    // 检查是否是 taskPanelWindow
    if (this.windowManager.taskPanelWindow && 
        !this.windowManager.taskPanelWindow.isDestroyed() &&
        this.windowManager.taskPanelWindow.webContents.id === webContentsId) {
      return this.windowManager.taskPanelWindow;
    }
    
    // 检查是否是 taskManagerWindow
    if (this.windowManager.taskManagerWindow && 
        !this.windowManager.taskManagerWindow.isDestroyed() &&
        this.windowManager.taskManagerWindow.webContents.id === webContentsId) {
      return this.windowManager.taskManagerWindow;
    }
    
    // 检查是否是 settingsWindow
    if (this.windowManager.settingsWindow && 
        !this.windowManager.settingsWindow.isDestroyed() &&
        this.windowManager.settingsWindow.webContents.id === webContentsId) {
      return this.windowManager.settingsWindow;
    }
    
    // 检查悬浮任务窗口
    for (const [taskId, window] of this.windowManager.floatingTaskWindows) {
      if (!window.isDestroyed() && window.webContents.id === webContentsId) {
        return window;
      }
    }
    
    return null;
  }

  // 基于任务数据生成活跃度数据的降级方法
  async generateActivityDataFromTasks(days = 365) {
    try {
      const endDate = new Date();
      const startDate = new Date();
      startDate.setDate(endDate.getDate() - days + 1);
      
      // 获取所有任务
      const allTasks = await this.taskService.getAllTasks();
      
      // 初始化活跃度数据
      const activityData = {};
      
      // 遍历每一天
      for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
        const dateStr = d.toISOString().split('T')[0];
        activityData[dateStr] = 0;
      }
      
      // 统计任务活动 - 简化为纯计数
      allTasks.forEach(task => {
        // 任务创建日期
        if (task.createdAt) {
          const createdDate = new Date(task.createdAt).toISOString().split('T')[0];
          if (activityData.hasOwnProperty(createdDate)) {
            activityData[createdDate] += 1;
          }
        }
        
        // 任务完成日期
        if (task.completedAt) {
          const completedDate = new Date(task.completedAt).toISOString().split('T')[0];
          if (activityData.hasOwnProperty(completedDate)) {
            activityData[completedDate] += 1;
          }
        }
      });
      
      // 转换为数组格式
      return Object.entries(activityData).map(([date, count]) => ({
        date,
        count
      }));
    } catch (error) {
      console.error('生成任务活跃度数据失败:', error);
      throw error;
    }
  }

  initialize() {
    this.setupTaskHandlers();
    this.setupListHandlers();
    this.setupConfigHandlers();
    this.setupWindowHandlers();
    this.setupDataHandlers();
    this.setupUtilityHandlers();
    this.setupAIHandlers();
    this.setupTaskStatusLogHandlers();
    this.setupAppHandlers();
    this.setupLocalApiHandlers();
    this.setupToolsHandlers();
  }

  getTaskUndoService() {
    if (!this.taskUndoService) {
      this.taskUndoService = new TaskUndoService({
        taskService: this.taskService,
        notificationService: this.notificationService,
        onReminder: (task) => {
          if (typeof this.handleTaskReminder === 'function') {
            this.handleTaskReminder(task);
          }
        }
      });
    }
    return this.taskUndoService;
  }

  setupTaskHandlers() {
    // 获取任务列表
    ipcMain.handle('get-tasks', async () => {
      return await this.taskService.getIncompleteTasks();
    });

    ipcMain.handle('get-completed-tasks', async () => {
      return await this.taskService.getCompletedTasks();
    });

    ipcMain.handle('get-all-tasks', async () => {
      return await this.taskService.getAllTasks();
    });

    // 创建任务
    ipcMain.handle('create-task', async (event, taskData) => {
      const {
        content,
        reminderTime,
        listId,
        metadata,
        recurrence,
        dueDate,
        dueTime,
        scheduledStartAt,
        scheduledEndAt,
        reminderPolicy
      } = taskData;

      // 构建完整的任务数据
      const fullTaskData = {
        metadata: metadata || {},
        recurrence: recurrence || null
      };

      if (Object.prototype.hasOwnProperty.call(taskData, 'reminderTime')) {
        fullTaskData.reminderTime = reminderTime ? new Date(reminderTime) : null;
      }
      for (const [key, value] of Object.entries({ dueDate, dueTime, scheduledStartAt, scheduledEndAt, reminderPolicy })) {
        if (Object.prototype.hasOwnProperty.call(taskData, key)) {
          fullTaskData[key] = value;
        }
      }

      const task = await this.taskService.createTaskInList(
        content,
        listId || 0,
        fullTaskData.reminderTime,
        fullTaskData
      );

      if (task.reminderTime) {
        this.notificationService.scheduleTaskReminder(task, (task) => {
          this.handleTaskReminder(task);
        });
      }

      this.broadcastTaskUpdates();
      return { success: true, task };
    });

    // 使用AI生成任务列表
    ipcMain.handle('generate-task-list', async (event, content, aiModel, listId) => {
      try {
        console.log('[IPC] 收到AI生成任务列表请求:', { content, aiModel, listId });
        const result = await this.taskService.generateTaskList(content, aiModel, listId);

        console.log('[IPC] AI生成任务列表结果:', result);
        if (result.success) {
          this.broadcastTaskUpdates();
        }

        return result;
      } catch (error) {
        console.error('[IPC] AI生成任务列表失败:', error);
        return {
          success: false,
          error: error.message,
          tasks: []
        };
      }
    });

    // 流式生成任务列表
    ipcMain.handle('stream-generate-task-list', async (event, content, aiModel, listId, shouldSplitTask = false) => {
      try {
        console.log('[IPC] 收到AI流式生成任务列表请求:', { content, aiModel, listId, shouldSplitTask });

        // 流式数据回调函数
        const onChunk = (text) => {
          // console.log('[IPC] 发送chunk到渲染进程:', text);
          // 发送流式数据到渲染进程
          event.sender.send('stream-task-generation-chunk', text);
        };

        console.log('[IPC] 调用taskService.streamGenerateTaskList');
        const result = await this.taskService.streamGenerateTaskList(content, aiModel, listId, onChunk, shouldSplitTask);

        console.log('[IPC] AI流式生成任务列表结果:', result);

        // 发送完成信号
        console.log('[IPC] 发送complete事件到渲染进程');
        event.sender.send('stream-task-generation-complete', result);

        return result;
      } catch (error) {
        console.error('[IPC] AI流式生成任务列表失败:', error);

        // 发送错误信号
        const errorResult = {
          success: false,
          error: error.message,
          tasks: []
        };
        console.log('[IPC] 发送error事件到渲染进程:', errorResult);
        event.sender.send('stream-task-generation-error', errorResult);

        return errorResult;
      }
    });

    // 更新任务
    ipcMain.handle('update-task', async (event, taskId, updates) => {
      const task = await this.taskService.updateTask(taskId, updates);

      // 处理提醒时间的通知调度（安排 / 策略变化会重新计算相对提醒）
      if (
        updates.reminderTime !== undefined ||
        updates.scheduledStartAt !== undefined ||
        updates.scheduledEndAt !== undefined ||
        updates.reminderPolicy !== undefined ||
        updates.status !== undefined
      ) {
        // 先取消现有的提醒
        this.notificationService.cancelTaskReminder(taskId);

        // 任务完成（或非完成状态且仍有提醒）时重新调度
        const completed = task.status === 'done' || task.completed === true;
        if (task.reminderTime && !completed) {
          this.notificationService.scheduleTaskReminder(task, (task) => {
            this.handleTaskReminder(task);
          });
        }
      }

      this.broadcastTaskUpdates();
      return { success: true, task };
    });

    // 完成任务
    ipcMain.handle('complete-task', async (event, taskId) => {
      const task = await this.taskService.completeTask(taskId);
      this.notificationService.cancelTaskReminder(taskId);
      this.broadcastTaskUpdates();
      return { success: true, task };
    });

    // 删除任务（软删除：移入垃圾桶，可恢复，并返回本次操作的撤回令牌）
    ipcMain.handle('delete-task', async (event, taskId) => {
      try {
        const result = await this.getTaskUndoService().deleteTask(taskId);
        this.broadcastTaskUpdates();
        return result;
      } catch (error) {
        console.error('删除任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 垃圾桶：已删除任务列表
    ipcMain.handle('get-deleted-tasks', async () => {
      return await this.taskService.getDeletedTasks();
    });

    // 垃圾桶：恢复任务
    ipcMain.handle('restore-task', async (event, taskId) => {
      try {
        const task = await this.taskService.restoreTask(taskId);
        if (task.reminderTime && task.status !== 'done') {
          this.notificationService.scheduleTaskReminder(task, (restored) => this.handleTaskReminder(restored));
        }
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('恢复任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 垃圾桶：彻底删除（不可恢复）
    ipcMain.handle('purge-task', async (event, taskId) => {
      this.notificationService.cancelTaskReminder(taskId);
      const success = await this.taskService.purgeTask(taskId);
      this.broadcastTaskUpdates();
      return { success };
    });

    // 批量删除任务（仅成功软删除的正常任务进入本次撤回范围）
    ipcMain.handle('delete-tasks-batch', async (event, taskIds) => {
      try {
        const result = await this.getTaskUndoService().deleteTasksBatch(taskIds);
        this.broadcastTaskUpdates();
        return result;
      } catch (error) {
        console.error('批量删除任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 撤回最近一次软删除（令牌一次性，重复点击与过期有明确结果）
    ipcMain.handle('undo-task-delete', async (event, token) => {
      try {
        const result = await this.getTaskUndoService().undo(token);
        if (result && result.restoredTaskIds && result.restoredTaskIds.length > 0) {
          this.broadcastTaskUpdates();
        }
        return result;
      } catch (error) {
        console.error('撤回删除失败:', error);
        return {
          success: false,
          code: 'failed',
          error: error.message,
          retryable: true
        };
      }
    });

    // 时间追踪相关
    ipcMain.handle('start-task', async (event, taskId) => {
      try {
        const task = await this.taskService.startTask(taskId);
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('开始任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle('pause-task', async (event, taskId) => {
      try {
        const task = await this.taskService.pauseTask(taskId);
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('暂停任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle('complete-task-with-tracking', async (event, taskId) => {
      try {
        const task = await this.taskService.completeTaskWithTracking(taskId);
        this.notificationService.cancelTaskReminder(taskId);
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('完成任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取任务统计
    ipcMain.handle('get-task-stats', async (event, { listId } = {}) => {
      return await this.taskService.getTimeStats(listId);
    });

    // 移动任务到清单
    ipcMain.handle('task:moveToList', async (event, { taskId, targetListId }) => {
      try {
        const task = await this.taskService.moveTaskToList(taskId, targetListId);
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('移动任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 批量移动任务到清单
    ipcMain.handle('task:batchMoveToList', async (event, { taskIds, targetListId }) => {
      try {
        const tasks = await this.taskService.batchMoveTasksToList(taskIds, targetListId);
        this.broadcastTaskUpdates();
        return { success: true, tasks };
      } catch (error) {
        console.error('批量移动任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 更新任务元数据
    ipcMain.handle('task:updateMetadata', async (event, { taskId, metadata }) => {
      try {
        const task = await this.taskService.updateTaskMetadata(taskId, metadata);
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('更新任务元数据失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 设置任务备注
    ipcMain.handle('task:setComment', async (event, { taskId, comment }) => {
      try {
        const task = await this.taskService.setTaskComment(taskId, comment);
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('设置任务备注失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 按分类获取任务
    ipcMain.handle('task:getByCategory', async (event, { category, listId }) => {
      try {
        const tasks = await this.taskService.getTasksByCategory(category, listId);
        return { success: true, tasks };
      } catch (error) {
        console.error('按分类获取任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 搜索任务
    ipcMain.handle('task:search', async (event, { query, listId }) => {
      try {
        const tasks = await this.taskService.searchTasks(query, listId);
        return { success: true, tasks };
      } catch (error) {
        console.error('搜索任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取任务时间信息
    ipcMain.handle('task:getTimeInfo', async (event, { taskId }) => {
      try {
        const timeInfo = await this.taskService.getTaskTimeInfo(taskId);
        return { success: true, timeInfo };
      } catch (error) {
        console.error('获取任务时间信息失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取任务表最新更新时间
    ipcMain.handle('task:getLastUpdatedTime', async (event) => {
      try {
        const lastUpdatedTime = await this.taskService.getLastUpdatedTime();
        
        // 确保跨平台兼容性：将Date对象转换为ISO字符串
        let lastUpdatedTimeString = null;
        if (lastUpdatedTime) {
          // 验证Date对象有效性
          if (lastUpdatedTime instanceof Date && !isNaN(lastUpdatedTime.getTime())) {
            lastUpdatedTimeString = lastUpdatedTime.toISOString();
          } else {
            console.warn('获取到无效的时间对象:', lastUpdatedTime);
          }
        }
        
        return { success: true, lastUpdatedTime: lastUpdatedTimeString };
      } catch (error) {
        console.error('获取任务最新更新时间失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 设置任务提醒
    ipcMain.handle('set-task-reminder', async (event, taskId, reminderTime) => {
      const task = await this.taskService.setTaskReminder(taskId, new Date(reminderTime));
      this.notificationService.scheduleTaskReminder(task, (task) => {
        this.handleTaskReminder(task);
      });
      this.broadcastTaskUpdates();
      return { success: true, task };
    });

    // 清除任务提醒
    ipcMain.handle('clear-task-reminder', async (event, taskId) => {
      const task = await this.taskService.updateTask(taskId, { reminderTime: null });
      this.notificationService.cancelTaskReminder(taskId);
      this.broadcastTaskUpdates();
      return { success: true, task };
    });

    // 创建重复任务
    ipcMain.handle('task:createRecurring', async (event, taskData) => {
      const {
        content,
        reminderTime,
        listId,
        metadata,
        recurrence,
        dueDate,
        dueTime,
        scheduledStartAt,
        scheduledEndAt,
        reminderPolicy
      } = taskData;

      const fullTaskData = {
        metadata: metadata || {},
        recurrence: recurrence || null
      };
      if (Object.prototype.hasOwnProperty.call(taskData, 'reminderTime')) {
        fullTaskData.reminderTime = reminderTime ? new Date(reminderTime) : null;
      }
      for (const [key, value] of Object.entries({ dueDate, dueTime, scheduledStartAt, scheduledEndAt, reminderPolicy })) {
        if (Object.prototype.hasOwnProperty.call(taskData, key)) {
          fullTaskData[key] = value;
        }
      }

      try {
        const task = await this.taskService.createTaskInList(
          content,
          listId || 0,
          fullTaskData.reminderTime,
          fullTaskData
        );

        if (task.reminderTime) {
          this.notificationService.scheduleTaskReminder(task, (task) => {
            this.handleTaskReminder(task);
          });
        }

        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('创建重复任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取所有重复任务
    ipcMain.handle('task:getRecurring', async (event) => {
      try {
        const tasks = await this.taskService.getRecurringTasks();
        return { success: true, tasks };
      } catch (error) {
        console.error('获取重复任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 展开重复任务为实例
    ipcMain.handle('task:expandRecurring', async (event, { startDate, endDate, listId = null }) => {
      try {
        const tasks = await this.taskService.expandRecurringTasks(new Date(startDate), new Date(endDate), listId);
        // 为展开实例注册提醒（虚拟实例的过期提醒一律跳过，不补发）
        for (const instance of tasks) {
          if (instance.reminderTime && instance.status !== 'done' && instance.status !== 'deleted') {
            this.notificationService.scheduleTaskReminder(
              instance,
              (task) => this.handleTaskReminder(task),
              { skipPast: true }
            );
          }
        }
        return { success: true, tasks };
      } catch (error) {
        console.error('展开重复任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 更新重复任务
    ipcMain.handle('task:updateRecurring', async (event, { taskId, updates, recurrence }) => {
      try {
        const task = await this.taskService.updateRecurringTask(taskId, updates, recurrence);
        this.notificationService.cancelTaskReminder(taskId);
        if (task.reminderTime && task.status !== 'done') {
          this.notificationService.scheduleTaskReminder(
            task,
            (remindedTask) => this.handleTaskReminder(remindedTask),
            { skipPast: true }
          );
        }
        this.broadcastTaskUpdates();
        return { success: true, task };
      } catch (error) {
        console.error('更新重复任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 完成重复任务实例
    ipcMain.handle('task:completeRecurringInstance', async (event, { seriesId, occurrenceDate }) => {
      try {
        const result = await this.taskService.completeRecurringInstance(seriesId, occurrenceDate);
        // 同时取消该实例虚拟身份与覆盖记录上的提醒
        const RecurringTaskService = require('../domain/services/recurring-task-service');
        const virtualId = RecurringTaskService.virtualInstanceId(seriesId, occurrenceDate);
        if (virtualId) this.notificationService.cancelTaskReminder(virtualId);
        if (result && result.task && result.task.id) {
          this.notificationService.cancelTaskReminder(result.task.id);
        }
        this.broadcastTaskUpdates();
        return { success: true, ...result };
      } catch (error) {
        console.error('完成重复任务实例失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 删除重复任务实例
    ipcMain.handle('task:deleteRecurringInstance', async (event, { seriesId, occurrenceDate }) => {
      try {
        const success = await this.taskService.deleteRecurringInstance(seriesId, occurrenceDate);
        const RecurringTaskService = require('../domain/services/recurring-task-service');
        const virtualId = RecurringTaskService.virtualInstanceId(seriesId, occurrenceDate);
        if (virtualId) this.notificationService.cancelTaskReminder(virtualId);
        this.broadcastTaskUpdates();
        return { success };
      } catch (error) {
        console.error('删除重复任务实例失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 更新重复任务实例
    ipcMain.handle('task:updateRecurringInstance', async (event, { seriesId, occurrenceDate, updates }) => {
      try {
        const result = await this.taskService.updateRecurringInstance(seriesId, occurrenceDate, updates);
        // 取消虚拟身份上的提醒，物化实例的提醒按新时间注册
        const RecurringTaskService = require('../domain/services/recurring-task-service');
        const virtualId = RecurringTaskService.virtualInstanceId(seriesId, occurrenceDate);
        if (virtualId) this.notificationService.cancelTaskReminder(virtualId);
        if (result && result.task) {
          this.notificationService.cancelTaskReminder(result.task.id);
          if (result.task.reminderTime && result.task.status !== 'done') {
            this.notificationService.scheduleTaskReminder(
              result.task,
              (task) => this.handleTaskReminder(task),
              { skipPast: true }
            );
          }
        }
        this.broadcastTaskUpdates();
        return { success: true, ...result };
      } catch (error) {
        console.error('更新重复任务实例失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 删除整个重复任务系列
    ipcMain.handle('task:deleteRecurringSeries', async (event, { seriesId }) => {
      try {
        const success = await this.taskService.deleteRecurringSeries(seriesId);
        this.broadcastTaskUpdates();
        return { success };
      } catch (error) {
        console.error('删除重复任务系列失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取重复任务的下次实例预览
    ipcMain.handle('task:getNextOccurrences', async (event, { taskId, count }) => {
      try {
        const occurrences = await this.taskService.getNextOccurrences(taskId, count);
        return { success: true, occurrences };
      } catch (error) {
        console.error('获取下次实例失败:', error);
        return { success: false, error: error.message };
      }
    });
  }

  setupListHandlers() {
    // 获取所有清单
    ipcMain.handle('list:getAll', async () => {
      try {
        const lists = await this.listService.getAllLists();
        return { success: true, lists };
      } catch (error) {
        console.error('获取清单列表失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 根据ID获取清单
    ipcMain.handle('list:getById', async (event, listId) => {
      try {
        const list = await this.listService.getListById(listId);
        return { success: true, list };
      } catch (error) {
        console.error('获取清单失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 创建清单
    ipcMain.handle('list:create', async (event, { name, color, icon }) => {
      try {
        const list = await this.listService.createList(name, color, icon);
        this.broadcastListUpdates();
        return { success: true, list };
      } catch (error) {
        console.error('创建清单失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 更新清单
    ipcMain.handle('list:update', async (event, { listId, updates }) => {
      try {
        const list = await this.listService.updateList(listId, updates);
        this.broadcastListUpdates();
        return { success: true, list };
      } catch (error) {
        console.error('更新清单失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 删除清单
    ipcMain.handle('list:delete', async (event, { listId, taskHandling }) => {
      try {
        const success = await this.listService.deleteList(listId, taskHandling);
        this.broadcastListUpdates();
        this.broadcastTaskUpdates(); // 任务可能被移动或删除
        return { success };
      } catch (error) {
        console.error('删除清单失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取清单的任务
    ipcMain.handle('list:getTasks', async (event, { listId }) => {
      try {
        const tasks = await this.taskService.getTasksByListId(listId);
        return { success: true, tasks };
      } catch (error) {
        console.error('获取清单任务失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取清单任务统计
    ipcMain.handle('list:getTaskStats', async (event, { listId }) => {
      try {
        const stats = await this.listService.getListStatistics(listId);
        return { success: true, stats };
      } catch (error) {
        console.error('获取清单统计失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取所有清单的任务统计
    ipcMain.handle('list:getAllTaskCounts', async () => {
      try {
        const counts = await this.listService.getAllListTaskCounts();
        return { success: true, counts };
      } catch (error) {
        console.error('获取清单任务统计失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 重新排序清单
    ipcMain.handle('list:reorder', async (event, { sortOrders }) => {
      try {
        await this.listService.reorderLists(sortOrders);
        this.broadcastListUpdates();
        return { success: true };
      } catch (error) {
        console.error('重新排序清单失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 搜索清单
    ipcMain.handle('list:search', async (event, { query }) => {
      try {
        const lists = await this.listService.searchLists(query);
        return { success: true, lists };
      } catch (error) {
        console.error('搜索清单失败:', error);
        return { success: false, error: error.message };
      }
    });
  }

  setupConfigHandlers() {
    ipcMain.handle('get-config', async () => {
      await waitForRestore();
      return this.windowManager.getConfig();
    });

    ipcMain.handle('update-config', async (event, key, value) => {
      await waitForRestore();
      const result = this.windowManager.updateConfig(key, value);
      if (this.localApiServer && key.startsWith('apiServer.')) {
        this.localApiServer.applyConfig(this.windowManager.getConfig()).catch((error) => {
          console.error('同步本地 API 服务配置失败:', error);
        });
      }
      // 悬浮图标可见性影响托盘右键菜单标签，同步刷新
      if (key === 'floatingIcon.visible' || key === 'focusWidget.visible') {
        this.windowManager.updateTrayMenu().catch((error) => {
          console.error('刷新托盘菜单失败:', error);
        });
      }
      if (key === 'showNotifications') {
        await this.onNotificationPreferenceChanged();
      }
      return result;
    });

    ipcMain.handle('save-config', () => {
      // 配置已经通过 update-config 实时保存，这里只需要返回成功状态
      return { success: true };
    });

    ipcMain.handle('reset-config', async () => {
      await waitForRestore();
      // 重置为默认配置（共享 DEFAULT_CONFIG；首次启动标记不重置）
      Object.entries(DEFAULT_CONFIG).forEach(([key, value]) => {
        if (key === 'isFirstLaunch' || key === 'userGuideCompleted') return;
        this.windowManager.updateConfig(key, value);
      });
      await this.onNotificationPreferenceChanged();

      return { success: true };
    });

    // AI 连接测试
    ipcMain.handle('test-ai-connection', async (event, config) => {
      const { AIService } = require('../infrastructure/ai/ai-service');
      return await AIService.testConnection(config);
    });

    // AI 连接测试 - 使用模型信息
    ipcMain.handle('test-ai-connection-by-model', async (event, aiModel) => {
      const { AIService } = require('../infrastructure/ai/ai-service');
      try {
        const modelConfig = AIService.getModelConfig(aiModel, this.windowManager);
        return await AIService.testConnection(modelConfig);
      } catch (error) {
        const message = (error && error.message) || '连接失败';
        return { success: false, message, error: message };
      }
    });
  }

  setupLocalApiHandlers() {
    ipcMain.handle('local-api:get-state', async () => {
      if (!this.localApiServer) {
        return {
          enabled: false,
          running: false,
          host: '127.0.0.1',
          port: 1234,
          baseUrl: 'http://127.0.0.1:1234',
          docsUrl: 'http://127.0.0.1:1234/api/docs',
          openApiUrl: 'http://127.0.0.1:1234/api/openapi.json',
          lastError: 'Local API server is not available'
        };
      }

      return this.localApiServer.getState();
    });

    ipcMain.handle('local-api:sync', async () => {
      if (!this.localApiServer) {
        throw new Error('Local API server is not available');
      }

      return this.localApiServer.applyConfig(this.windowManager.getConfig());
    });
  }

  setupWindowHandlers() {
    ipcMain.handle('show-task-manager', () => {
      this.windowManager.createTaskManagerWindow();
    });

    ipcMain.handle('show-settings', () => {
      this.windowManager.createSettingsWindow();
    });

    ipcMain.handle('toggle-task-panel', () => {
      this.windowManager.toggleTaskPanel();
    });

    ipcMain.handle('show-task-panel', () => {
      this.windowManager.createTaskPanel();
    });

    ipcMain.handle('hide-task-panel', () => {
      this.windowManager.hideTaskPanel();
    });

    // 菜单栏下拉面板（Escape / 跳转其他窗口前收起）
    ipcMain.handle('hide-menubar-panel', () => {
      this.windowManager.hideMenuBarPanel();
    });

    // 渲染层测量内容高度后回传，窗口按内容收缩，避免底部留白
    ipcMain.handle('resize-menubar-panel', (event, height) => {
      this.windowManager.resizeMenuBarPanel(height);
    });

    // 悬浮图标鼠标穿透（圆形命中区域，见 issue #11）
    ipcMain.handle('set-floating-icon-ignore-mouse', (event, ignore) => {
      this.windowManager.setFloatingIconIgnoreMouse(ignore);
    });

    // 面板鼠标进入事件
    ipcMain.handle('panel-mouse-enter', () => {
      // 通知悬浮图标面板正在被使用
      if (this.windowManager.floatingWindow && !this.windowManager.floatingWindow.isDestroyed()) {
        this.windowManager.floatingWindow.webContents.send('panel-mouse-enter');
      }
    });

    // 面板鼠标离开事件
    ipcMain.handle('panel-mouse-leave', () => {
      // 通知悬浮图标鼠标离开了面板
      if (this.windowManager.floatingWindow && !this.windowManager.floatingWindow.isDestroyed()) {
        this.windowManager.floatingWindow.webContents.send('panel-mouse-leave');
      }
    });

    // 设置面板固定状态
    ipcMain.handle('set-panel-pinned', (event, pinned) => {
      this.windowManager.setPanelPinned(pinned);
    });

    // 悬浮任务相关
    ipcMain.handle('create-floating-task', (event, taskId) => {
      this.windowManager.createFloatingTask(taskId);
    });

    ipcMain.handle('close-floating-task', (event, taskId) => {
      this.windowManager.closeFloatingTask(taskId);
    });

    ipcMain.handle('resize-floating-task-window', (event, taskId, height) => {
      this.windowManager.resizeFloatingTaskWindow(taskId, height);
    });

    // 窗口控制相关
    ipcMain.handle('window-minimize', (event, windowType) => {
      this.windowManager.minimizeWindow(windowType);
    });

    ipcMain.handle('window-maximize', (event, windowType) => {
      this.windowManager.maximizeWindow(windowType);
    });

    ipcMain.handle('window-close', (event, windowType) => {
      this.windowManager.closeWindow(windowType);
    });

    ipcMain.handle('window-is-maximized', (event, windowType) => {
      return this.windowManager.isWindowMaximized(windowType);
    });
  }

  getBackupRestoreService() {
    if (this.backupRestoreService) {
      // 懒创建的实例可能需要补全后续注入的依赖
      this.backupRestoreService.updateDependencies({
        db: this.taskService?.taskRepository?.db || null,
        dbPath: this.taskService?.taskRepository?.dbPath || null,
        taskService: this.taskService,
        listService: this.listService || null,
        notificationService: this.notificationService,
        toolsRuntime: this.toolsRuntime || null,
        windowManager: this.windowManager || null,
        onReminder: (task) => {
          if (typeof this.handleTaskReminder === 'function') this.handleTaskReminder(task);
        },
        broadcastTaskUpdates: () => {
          if (typeof this.broadcastTaskUpdates === 'function') this.broadcastTaskUpdates();
        },
        broadcastListUpdates: () => {
          if (this.listService && typeof this.broadcastListUpdates === 'function') this.broadcastListUpdates();
        },
        onConfigApplied: async (config) => {
          if (this.localApiServer?.applyConfig) {
            await this.localApiServer.applyConfig(config);
          }
        }
      });
      return this.backupRestoreService;
    }

    this.backupRestoreService = new BackupRestoreService({
      db: this.taskService?.taskRepository?.db || null,
      dbPath: this.taskService?.taskRepository?.dbPath || null,
      taskService: this.taskService,
      listService: this.listService || null,
      notificationService: this.notificationService,
      toolsRuntime: this.toolsRuntime || null,
      windowManager: this.windowManager || null,
      onReminder: (task) => {
        if (typeof this.handleTaskReminder === 'function') this.handleTaskReminder(task);
      },
      broadcastTaskUpdates: () => {
        if (typeof this.broadcastTaskUpdates === 'function') this.broadcastTaskUpdates();
      },
      broadcastListUpdates: () => {
        if (this.listService && typeof this.broadcastListUpdates === 'function') this.broadcastListUpdates();
      },
      onConfigApplied: async (config) => {
        if (this.localApiServer?.applyConfig) {
          await this.localApiServer.applyConfig(config);
        }
      }
    });
    return this.backupRestoreService;
  }

  setupDataHandlers() {
    // 导出数据
    ipcMain.handle('export-data', async () => {
      try {
        await waitForRestore();
        const result = await dialog.showSaveDialog({
          title: '导出数据',
          defaultPath: `MoliTodo-backup-${new Date().toISOString().split('T')[0]}.json`,
          filters: [
            { name: 'JSON Files', extensions: ['json'] }
          ]
        });

        if (!result.canceled && result.filePath) {
          const allTasks = await this.taskService.getAllTasks();
          const allLists = this.listService ? await this.listService.getAllLists() : [];
          const exportData = {
            version: '3.0.0',
            exportDate: new Date().toISOString(),
            tasks: allTasks.map(task => task.toJSON()),
            lists: allLists.map(list => list.toJSON()),
            config: this.windowManager.getConfig(),
            tools: this.toolsRuntime ? await this.toolsRuntime.exportToolsData() : null
          };

          await fs.writeFile(result.filePath, JSON.stringify(exportData, null, 2), 'utf8');
          return { success: true, path: result.filePath };
        }

        return { success: false, canceled: true };
      } catch (error) {
        console.error('导出数据失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 备份恢复第一步：选择并校验文件，返回只读预览，不修改任何数据
    ipcMain.handle('preview-import-data', async () => {
      try {
        const result = await dialog.showOpenDialog({
          title: '导入数据',
          filters: [
            { name: 'JSON Files', extensions: ['json'] }
          ],
          properties: ['openFile']
        });

        if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
          return { success: false, canceled: true };
        }

        const service = this.getBackupRestoreService();
        const preview = await service.previewFile(result.filePaths[0]);
        return { success: true, ...preview, preview };
      } catch (error) {
        console.error('预览备份失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 备份恢复第四步：应用已预览的备份，主进程持有快照与令牌
    ipcMain.handle('apply-import-data', async (event, token) => {
      try {
        const service = this.getBackupRestoreService();
        const result = await service.apply(token);
        if (result.success) {
          await this.onNotificationPreferenceChanged();
        }
        return result;
      } catch (error) {
        console.error('恢复备份失败:', error);
        return { success: false, code: 'apply_failed', error: error.message };
      }
    });

    // 取消恢复预览，丢弃主进程持有的待恢复快照
    ipcMain.handle('cancel-import-preview', async (event, token) => {
      try {
        const service = this.getBackupRestoreService();
        return service.cancelPreview(token);
      } catch (error) {
        console.error('取消恢复预览失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 导入数据
    ipcMain.handle('import-data', async () => {
      try {
        await waitForRestore();
        const result = await dialog.showOpenDialog({
          title: '导入数据',
          filters: [
            { name: 'JSON Files', extensions: ['json'] }
          ],
          properties: ['openFile']
        });

        if (!result.canceled && result.filePaths.length > 0) {
          const filePath = result.filePaths[0];
          const fileContent = await fs.readFile(filePath, 'utf8');
          const importData = JSON.parse(fileContent);

          validateBackup(importData);

          // 清除现有数据
          await this.taskService.clearAllTasks();
          this.notificationService.clearAllSchedules();

          // 导入清单（如果存在）
          let importedLists = 0;
          if (this.listService && importData.lists && Array.isArray(importData.lists)) {
            try {
              const result = await this.listService.importListData(importData, {
                overwriteExisting: true,
                handleNameConflicts: 'rename'
              });
              importedLists = result.importedLists;
            } catch (error) {
              console.warn('导入清单失败:', error);
            }
          }

          // 导入任务
          for (const taskData of importData.tasks) {
            await this.taskService.importTask(taskData);
          }

          // 导入配置
          if (importData.config) {
            Object.entries(importData.config).forEach(([key, value]) => {
              this.windowManager.updateConfig(key, value);
            });
          }

          // 导入工具域数据；旧备份没有 tools 时按空处理
          if (this.toolsRuntime) {
            await this.toolsRuntime.importToolsData(importData.tools);
          }

          this.broadcastTaskUpdates();
          if (this.listService) {
            this.broadcastListUpdates();
          }

          return {
            success: true,
            taskCount: importData.tasks.length,
            listCount: importedLists,
            toolsImported: Boolean(this.toolsRuntime)
          };
        }

        return { success: false, canceled: true };
      } catch (error) {
        console.error('导入数据失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 清除所有数据
    ipcMain.handle('clear-all-data', async () => {
      try {
        await waitForRestore();
        await this.taskService.clearAllTasks();
        this.notificationService.clearAllSchedules();
        if (this.toolsRuntime) {
          await this.toolsRuntime.clearToolsData();
        }
        this.broadcastTaskUpdates();
        return { success: true };
      } catch (error) {
        console.error('清除数据失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取数据库统计
    ipcMain.handle('get-database-stats', async () => {
      try {
        if (this.taskService.taskRepository && typeof this.taskService.taskRepository.getStats === 'function') {
          return await this.taskService.taskRepository.getStats();
        }
        return { taskCount: 0, fileSize: 0 };
      } catch (error) {
        console.error('获取数据库统计失败:', error);
        return { taskCount: 0, fileSize: 0 };
      }
    });
  }

  setupUtilityHandlers() {
    // 日志处理
    ipcMain.handle('log-message', (event, message, ...args) => {
      console.log(message, ...args);
    });

    // 获取资源路径
    ipcMain.handle('get-resource-path', (event, resourcePath) => {
      const path = require('path');
      let fullPath;

      if (process.env.NODE_ENV === 'development') {
        // 开发环境：相对于项目根目录
        fullPath = path.join(__dirname, '../../', resourcePath);
      } else {
        // 生产环境：使用 process.resourcesPath
        fullPath = path.join(process.resourcesPath, resourcePath);
      }

      return fullPath;
    });

    // 获取任务数量
    ipcMain.handle('get-task-count', async () => {
      return await this.taskService.getIncompleteTaskCount();
    });

    // 悬浮窗口拖拽相关 - 支持多窗口
    ipcMain.handle('get-window-position', (event) => {
      // 根据发送请求的窗口来确定要获取哪个窗口的位置
      const senderWindow = this.getWindowFromEvent(event);
      if (senderWindow && !senderWindow.isDestroyed()) {
        const [x, y] = senderWindow.getPosition();
        return { x, y };
      }
      return { x: 0, y: 0 };
    });

    // Windows 非 100% 缩放下 setPosition 会逐次撑大窗口（electron#9477），
    // 统一改用 setBounds 并显式附带尺寸；悬浮窗尺寸取配置值，避免使用被撑大后的 getSize()
    const moveWindow = (senderWindow, position) => {
      if (!senderWindow || senderWindow.isDestroyed()) return;
      let width, height;
      if (senderWindow === this.windowManager.floatingWindow) {
        const size = this.windowManager.getConfig().floatingIcon.size;
        width = size;
        height = size;
      } else {
        [width, height] = senderWindow.getSize();
      }
      senderWindow.setBounds({ x: position.x, y: position.y, width, height });
    };

    ipcMain.handle('start-drag', (event, position) => {
      moveWindow(this.getWindowFromEvent(event), position);
    });

    ipcMain.handle('drag-window', (event, position) => {
      moveWindow(this.getWindowFromEvent(event), position);
    });

    ipcMain.handle('end-drag', (event) => {
      const senderWindow = this.getWindowFromEvent(event);
      // 只有 floatingWindow 需要保存位置配置
      if (senderWindow === this.windowManager.floatingWindow && !senderWindow.isDestroyed()) {
        const [x, y] = senderWindow.getPosition();
        this.windowManager.updateConfig('floatingIcon.x', x);
        this.windowManager.updateConfig('floatingIcon.y', y);
      }
    });

    // 应用图标更新
    ipcMain.handle('update-app-icon', async (event, iconPath) => {
      try {
        // 原始 logo 只用于设置页预览，打包时不再带上；这里先定位逻辑路径，
        // 再由 WindowManager 映射到当前平台的运行时图标。
        let fullIconPath;

        if (path.isAbsolute(iconPath)) {
          fullIconPath = iconPath;
        } else {
          const projectRootPath = path.join(__dirname, '../../', iconPath);
          const resourcesPath = path.join(process.resourcesPath, iconPath);
          fullIconPath = fsSync.existsSync(resourcesPath) ? resourcesPath : projectRootPath;
        }

        const runtimeIconPath = this.windowManager.resolveRuntimeAppIconPath(fullIconPath);

        // 检查运行时图标是否存在（原始 logo 可能未随包发布）
        try {
          await fs.access(runtimeIconPath);
        } catch (error) {
          throw new Error(`图标文件不存在: ${runtimeIconPath}`);
        }

        this.windowManager.applyAppIcon(runtimeIconPath);

        console.log(`应用图标已更新: ${runtimeIconPath}`);
        return { success: true, iconPath: runtimeIconPath };
      } catch (error) {
        console.error('更新应用图标失败:', error);
        return { success: false, error: error.message };
      }
    });
  }

  // 广播任务更新到所有窗口
  broadcastTaskUpdates() {
    const windows = [
      this.windowManager.floatingWindow,
      this.windowManager.taskManagerWindow,
      this.windowManager.settingsWindow,
      this.windowManager.taskPanelWindow,
      this.windowManager.menuBarPanelWindow
    ];

    // 向主要窗口广播
    windows.forEach(window => {
      if (window && !window.isDestroyed()) {
        console.log(`主进程: 已向 ${window.id} 窗口广播任务更新`);
        window.webContents.send('tasks-updated');
      }
    });

    // 向所有悬浮任务窗口广播
    this.windowManager.floatingTaskWindows.forEach((window, taskId) => {
      if (window && !window.isDestroyed()) {
        console.log(`主进程: 已向悬浮任务窗口 ${taskId} 广播任务更新`);
        window.webContents.send('tasks-updated');
      }
    });

    // 更新托盘菜单中的任务数量
    if (this.windowManager && this.windowManager.updateTrayMenu) {
      this.windowManager.updateTrayMenu().catch(console.error);
    }
  }

  // 广播清单更新到所有窗口
  broadcastListUpdates() {
    const windows = [
      this.windowManager.floatingWindow,
      this.windowManager.taskManagerWindow,
      this.windowManager.settingsWindow
    ];

    // 向主要窗口广播
    windows.forEach(window => {
      if (window && !window.isDestroyed()) {
        console.log(`主进程: 已向 ${window.id} 窗口广播清单更新`);
        window.webContents.send('lists-updated');
      }
    });

    // 向所有悬浮任务窗口广播
    this.windowManager.floatingTaskWindows.forEach((window, taskId) => {
      if (window && !window.isDestroyed()) {
        console.log(`主进程: 已向悬浮任务窗口 ${taskId} 广播清单更新`);
        window.webContents.send('lists-updated');
      }
    });
  }

  isNotificationsEnabled() {
    const store = this.windowManager?.configStore;
    if (store && typeof store.get === 'function') {
      try {
        return store.get('showNotifications', true) !== false;
      } catch (error) {
        return true;
      }
    }
    try {
      const config = this.windowManager?.getConfig?.();
      if (config && Object.prototype.hasOwnProperty.call(config, 'showNotifications')) {
        return config.showNotifications !== false;
      }
    } catch (error) {
      // 配置不可读时保持既有默认行为
    }
    return true;
  }

  async onNotificationPreferenceChanged() {
    if (this.toolsRuntime?.handleNotificationToggle) {
      try {
        await this.toolsRuntime.handleNotificationToggle(this.isNotificationsEnabled());
      } catch (error) {
        console.error('同步通知开关状态失败:', error);
      }
    }
  }

  // 处理任务提醒
  handleTaskReminder(task) {
    if (!this.isNotificationsEnabled()) {
      console.log('通知已关闭，跳过任务提醒投递:', task?.id);
      return;
    }
    console.log('IPC处理任务提醒:', task);

    // 发送通知音效播放请求到所有窗口
    const windows = [
      this.windowManager.floatingWindow,
      this.windowManager.taskManagerWindow,
      this.windowManager.settingsWindow
    ];

    windows.forEach(window => {
      if (window && !window.isDestroyed()) {
        window.webContents.send('play-notification-sound');
      }
    });

    // 强提醒：自动创建悬浮任务窗口
    if (task && task.id) {
      console.log('任务提醒触发，自动创建悬浮任务窗口，任务ID:', task.id);
      this.windowManager.createFloatingTask(task.id);
    }

    if (this.windowManager.floatingWindow && !this.windowManager.floatingWindow.isDestroyed()) {
      console.log('发送任务提醒事件到悬浮窗口');
      this.windowManager.floatingWindow.webContents.send('task-reminder', task);
    } else {
      console.log('悬浮窗口不存在或已销毁，无法发送提醒事件');
    }
  }

  setupAIHandlers() {
    console.log('[IPC] 正在设置 AI 处理器...');

    // AI 报告生成
    console.log('[IPC] 注册 ai:generate-report 处理器');
    ipcMain.handle('ai:generate-report', async (event, { prompt, aiModel }) => {
      try {
        console.log('[IPC] 收到AI报告生成请求');

        const { AIService } = require('../infrastructure/ai/ai-service');
        const result = await AIService.generateReport(prompt, aiModel, this.windowManager);

        console.log('[IPC] AI报告生成成功');
        return result;
      } catch (error) {
        console.error('[IPC] AI报告生成失败:', error);
        throw error;
      }
    });

    // AI 流式报告生成
    console.log('[IPC] 注册 ai:stream-generate-report 处理器');
    ipcMain.handle('ai:stream-generate-report', async (event, { prompt, aiModel }) => {
      try {
        console.log('[IPC] 收到AI流式报告生成请求');

        const { AIService } = require('../infrastructure/ai/ai-service');

        // 创建流式回调函数
        const onChunk = (content) => {
          // 发送流式数据到渲染进程
          event.sender.send('ai:report-stream-chunk', content);
        };

        const result = await AIService.streamGenerateReport(prompt, aiModel, this.windowManager, onChunk);

        console.log('[IPC] AI流式报告生成完成');
        return result;
      } catch (error) {
        console.error('[IPC] AI流式报告生成失败:', error);
        throw error;
      }
    });

    // 获取 AI 配置（用于报告生成）
    console.log('[IPC] 注册 ai:get-config 处理器');
    ipcMain.handle('ai:get-config', async () => {
      try {
        const config = this.windowManager.getConfig();
        return config.ai || {};
      } catch (error) {
        console.error('[IPC] 获取AI配置失败:', error);
        throw error;
      }
    });

    // 获取当前选中的 AI 模型信息
    console.log('[IPC] 注册 ai:get-selected-model 处理器');
    ipcMain.handle('ai:get-selected-model', async () => {
      try {
        const config = this.windowManager.getConfig();
        const aiConfig = config.ai || {};

        if (!aiConfig.selectedProvider) {
          throw new Error('未选择AI提供商');
        }

        // 构建模型信息
        let aiModel = null;

        if (aiConfig.selectedProvider.startsWith('custom-')) {
          const customProvider = aiConfig.customProviders?.find(p => p.id === aiConfig.selectedProvider);
          if (customProvider) {
            aiModel = {
              id: aiConfig.selectedProvider,
              name: customProvider.name || '自定义配置',
              provider: 'Custom'
            };
          }
        } else {
          const providerNames = {
            'openai': 'OpenAI',
            'google': 'Google',
            'anthropic': 'Anthropic',
            'xai': 'xAI'
          };

          aiModel = {
            id: aiConfig.selectedProvider,
            name: providerNames[aiConfig.selectedProvider] || aiConfig.selectedProvider,
            provider: providerNames[aiConfig.selectedProvider] || aiConfig.selectedProvider
          };
        }

        if (!aiModel) {
          throw new Error('无法获取AI模型信息');
        }

        return aiModel;
      } catch (error) {
        console.error('[IPC] 获取AI模型信息失败:', error);
        throw error;
      }
    });

    console.log('[IPC] AI 处理器设置完成');
  }

  setupTaskStatusLogHandlers() {
    // 获取任务状态历史
    ipcMain.handle('get-task-status-history', async (event, taskId) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        const history = await this.taskStatusLogService.getTaskStatusHistory(taskId);
        return { success: true, history };
      } catch (error) {
        console.error('获取任务状态历史失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取状态变化统计
    ipcMain.handle('get-status-change-statistics', async (event, dateRange = null) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        console.log("ipc handler get-status-change-statistics dateRange", dateRange)
        const statistics = await this.taskStatusLogService.getStatusChangeStatistics(dateRange);
        return { success: true, statistics };
      } catch (error) {
        console.error('获取状态变化统计失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取任务效率统计
    ipcMain.handle('get-task-efficiency-stats', async (event, dateRange = null) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        const stats = await this.taskStatusLogService.getTaskEfficiencyStats(dateRange);
        return { success: true, stats };
      } catch (error) {
        console.error('获取任务效率统计失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 清理过期日志
    ipcMain.handle('cleanup-old-task-logs', async (event, daysToKeep = 90) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        const result = await this.taskStatusLogService.cleanupOldLogs(daysToKeep);
        return { success: true, result };
      } catch (error) {
        console.error('清理过期日志失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取完成统计
    ipcMain.handle('get-completion-statistics', async (event, dateRange = null) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        const statistics = await this.taskStatusLogService.getCompletionStatistics(dateRange);
        return { success: true, statistics };
      } catch (error) {
        console.error('获取完成统计失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取日志统计
    ipcMain.handle('get-log-statistics', async (event) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        const statistics = await this.taskStatusLogService.getLogStatistics();
        return { success: true, statistics };
      } catch (error) {
        console.error('获取日志统计失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 初始化现有任务日志
    ipcMain.handle('initialize-existing-task-logs', async (event, force = false) => {
      try {
        if (!this.taskStatusLogService) {
          return { success: false, error: '任务状态日志服务未初始化' };
        }
        
        const result = await this.taskStatusLogService.initializeExistingTasksLogs(force);
        return { success: true, result };
      } catch (error) {
        console.error('初始化现有任务日志失败:', error);
        return { success: false, error: error.message };
      }
    });

    // 获取每日活跃度数据（用于GitHub风格图表）
    ipcMain.handle('get-daily-activity-data', async (event, { days = 365 } = {}) => {
      try {
        if (!this.taskStatusLogService) {
          // 如果任务状态日志服务未初始化，返回基于任务创建和完成时间的数据
          return await this.generateActivityDataFromTasks(days);
        }
        
        const data = await this.taskStatusLogService.getDailyActivityData(days);
        return { success: true, data };
      } catch (error) {
        console.error('获取每日活跃度数据失败:', error);
        // 降级到基于任务数据生成
        try {
          const fallbackData = await this.generateActivityDataFromTasks(days);
          return { success: true, data: fallbackData };
        } catch (fallbackError) {
          console.error('生成降级活跃度数据失败:', fallbackError);
          return { success: false, error: error.message };
        }
      }
    });
  }

  setupToolsHandlers() {
    const runtime = () => {
      if (!this.toolsRuntime) {
        throw new Error('工具域尚未初始化');
      }
      return this.toolsRuntime;
    };

    ipcMain.handle('tools:get-shell-snapshot', () => runtime().getShellSnapshot());
    ipcMain.handle('tools:get-garden-view', () => runtime().getGardenView());
    ipcMain.handle('tools:get-health-view', () => runtime().getHealthView());
    ipcMain.handle('tools:list-reminder-rules', () => runtime().listReminderRules());
    ipcMain.handle('tools:create-reminder-rule', (event, input) => runtime().createReminderRule(input));
    ipcMain.handle('tools:update-reminder-rule', (event, ruleId, updates) => (
      runtime().updateReminderRule(ruleId, updates)
    ));
    ipcMain.handle('tools:delete-reminder-rule', (event, ruleId) => (
      runtime().deleteReminderRule(ruleId)
    ));
    ipcMain.handle('tools:respond-reminder', (event, occurrenceId, action) => (
      runtime().respondReminder(occurrenceId, action)
    ));
    ipcMain.handle('tools:get-popup-intents', () => runtime().getReminderPopupIntents());
    ipcMain.handle('tools:get-claim-options', (event, claimId) => runtime().getClaimOptions(claimId));
    ipcMain.handle('tools:claim-reward', (event, claimId, selectedItemId) => (
      runtime().claimReward(claimId, selectedItemId)
    ));
    ipcMain.handle('tools:plant-seed', (event, speciesId) => runtime().plantSeed(speciesId));
    ipcMain.handle('tools:claim-basic-seed', () => runtime().claimBasicSeed());
    ipcMain.handle('tools:merge-trees', (event, speciesId, fromTier) => (
      runtime().mergeTrees({ speciesId, fromTier })
    ));
    ipcMain.handle('tools:get-focus-state', () => runtime().getFocusState());
    ipcMain.handle('tools:start-focus', (event, input) => runtime().startFocus(input));
    ipcMain.handle('tools:pause-focus', () => runtime().pauseFocus());
    ipcMain.handle('tools:resume-focus', () => runtime().resumeFocus());
    ipcMain.handle('tools:cancel-focus', () => runtime().cancelFocus());
    ipcMain.handle('tools:skip-focus-break', () => runtime().skipFocusBreak());
    ipcMain.handle('tools:dismiss-focus-notice', () => runtime().dismissFocusNotice());
    ipcMain.handle('tools:place-item', (event, inventoryId, position) => (
      runtime().placeItem(inventoryId, position)
    ));
    ipcMain.handle('tools:move-item', (event, inventoryId, position) => (
      runtime().moveItem(inventoryId, position)
    ));
    ipcMain.handle('tools:remove-placement', (event, inventoryId) => (
      runtime().removePlacement(inventoryId)
    ));
    ipcMain.handle('tools:set-auto-place', (event, enabled) => (
      runtime().setAutoPlace(enabled)
    ));
    ipcMain.handle('tools:open-garden', () => {
      this.windowManager.openToolView('garden');
      return { success: true };
    });
    ipcMain.handle('tools:open-health', () => {
      this.windowManager.openToolView('health');
      return { success: true };
    });
    ipcMain.handle('tools:open-focus', () => {
      this.windowManager.openToolView('focus');
      return { success: true };
    });
  }

  setupAppHandlers() {
    // 退出应用（菜单栏面板等渲染层入口，复用托盘退出的完整清理流程）
    ipcMain.handle('app-quit', () => {
      this.windowManager.quit();
    });

    ipcMain.handle('app-restart', () => {
      app.relaunch();
      this.windowManager.quit();
    });

    // 获取应用版本
    ipcMain.handle('app-get-version', () => {
      return app.getVersion();
    });

    // 应用内更新：状态查询 / 检查 / 下载 / 安装
    ipcMain.handle('app-update-state', () => {
      return this.updateService ? this.updateService.getState() : { status: 'unsupported' };
    });

    ipcMain.handle('app-update-check', async () => {
      if (!this.updateService) return { status: 'unsupported' };
      return this.updateService.check({ manual: true });
    });

    ipcMain.handle('app-update-download', async () => {
      if (!this.updateService) return { status: 'unsupported' };
      return this.updateService.download();
    });

    ipcMain.handle('app-update-install', async () => {
      if (!this.updateService) return { status: 'unsupported' };
      return this.updateService.install();
    });

    // 获取变更日志
    ipcMain.handle('app-get-changelog', async () => {
      try {
        const changelogPath = path.join(__dirname, '../../CHANGELOG.md');
        const changelog = await fs.readFile(changelogPath, 'utf-8');
        return changelog;
      } catch (error) {
        console.error('Failed to read changelog:', error);
        throw new Error('无法读取变更日志文件');
      }
    });

    // 获取应用信息
    ipcMain.handle('app-get-info', () => {
      return {
        name: app.getName(),
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        chromeVersion: process.versions.chrome
      };
    });

    // 在系统默认浏览器中打开链接（只放行 http/https，防止协议滥用）
    ipcMain.handle('app-open-external', async (event, url) => {
      try {
        if (typeof url !== 'string') {
          return { success: false, error: 'URL 必须是字符串' };
        }
        let parsed;
        try {
          parsed = new URL(url);
        } catch (parseError) {
          return { success: false, error: '无效的 URL' };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { success: false, error: '只允许打开 http/https 链接' };
        }
        await shell.openExternal(parsed.href);
        return { success: true };
      } catch (error) {
        console.error('Failed to open external URL:', error);
        return { success: false, error: error.message };
      }
    });

    // 设置应用自动启动
    ipcMain.handle('app-set-auto-start', async (event, enabled) => {
      try {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          openAsHidden: false
        });
        return { success: true };
      } catch (error) {
        console.error('Failed to set auto start:', error);
        return { success: false, error: error.message };
      }
    });
  }
}

module.exports = IpcHandlers;
