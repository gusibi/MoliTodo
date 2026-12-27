const crypto = require('crypto');

const DEFAULT_UNDO_TTL_MS = 10 * 1000;
const TOKEN_RETENTION_MS = 10 * 60 * 1000;

/**
 * 任务软删除与撤回用例。
 * 每个撤回令牌只绑定本次操作实际成功软删除的正常任务；
 * 恢复时只按任务 ID 与仓储当前状态执行，不覆盖跨窗口的其他修改。
 */
class TaskUndoService {
  constructor({
    taskService,
    notificationService,
    onReminder = null,
    now = () => new Date(),
    ttlMs = DEFAULT_UNDO_TTL_MS
  }) {
    this.taskService = taskService;
    this.notificationService = notificationService;
    this.onReminder = onReminder;
    this.now = typeof now === 'function' ? now : () => new Date(now);
    this.ttlMs = ttlMs;
    this.tokens = new Map();
    this.usedTokens = new Map();
  }

  nowDate() {
    const value = this.now();
    return value instanceof Date ? value : new Date(value);
  }

  prune(nowMs) {
    for (const [token, record] of this.tokens) {
      if (nowMs > record.expiresAt + TOKEN_RETENTION_MS) {
        this.tokens.delete(token);
      }
    }
    for (const [token, usedAt] of this.usedTokens) {
      if (nowMs > usedAt + TOKEN_RETENTION_MS) {
        this.usedTokens.delete(token);
      }
    }
  }

  async findTask(taskId) {
    if (typeof this.taskService.getTaskById === 'function') {
      return await this.taskService.getTaskById(taskId);
    }
    if (this.taskService.taskRepository?.findById) {
      return await this.taskService.taskRepository.findById(taskId);
    }
    return null;
  }

  isActiveNormalTask(task) {
    if (!task) return false;
    if (task.deletedAt) return false;
    if (task.status === 'deleted') return false;
    return true;
  }

  createToken(taskIds) {
    const token = crypto.randomUUID();
    const nowMs = this.nowDate().getTime();
    const record = {
      token,
      taskIds: new Set(taskIds),
      createdAt: nowMs,
      expiresAt: nowMs + this.ttlMs,
      inFlight: false
    };
    this.tokens.set(token, record);
    return record;
  }

  serializeUndo(record) {
    if (!record) return null;
    return {
      token: record.token,
      taskIds: [...record.taskIds],
      count: record.taskIds.size,
      expiresAt: new Date(record.expiresAt).toISOString()
    };
  }

  async deleteTask(taskId) {
    const nowMs = this.nowDate().getTime();
    this.prune(nowMs);

    const task = await this.findTask(taskId);
    if (task && !this.isActiveNormalTask(task)) {
      return { success: true, undo: null };
    }
    if (!task) {
      const success = await this.taskService.deleteTask(taskId);
      if (success === false) {
        return { success: false, error: '删除失败' };
      }
      this.notificationService?.cancelTaskReminder?.(taskId);
      return { success: true, undo: null };
    }

    const success = await this.taskService.deleteTask(taskId);
    if (success === false) {
      return { success: false, error: '删除失败' };
    }
    this.notificationService?.cancelTaskReminder?.(taskId);
    const record = this.createToken([taskId]);
    return { success: true, undo: this.serializeUndo(record) };
  }

  async deleteTasksBatch(taskIds) {
    const nowMs = this.nowDate().getTime();
    this.prune(nowMs);
    const uniqueIds = Array.isArray(taskIds) ? [...new Set(taskIds)] : [];
    const results = [];
    const undoTaskIds = [];

    for (const taskId of uniqueIds) {
      try {
        const task = await this.findTask(taskId);
        if (task && !this.isActiveNormalTask(task)) {
          results.push({ taskId, success: true });
          continue;
        }
        if (!task) {
          const success = await this.taskService.deleteTask(taskId);
          results.push({ taskId, success: success !== false });
          if (success !== false) {
            this.notificationService?.cancelTaskReminder?.(taskId);
          }
          continue;
        }

        const success = await this.taskService.deleteTask(taskId);
        if (success === false) {
          results.push({ taskId, success: false, error: '删除失败' });
          continue;
        }
        this.notificationService?.cancelTaskReminder?.(taskId);
        results.push({ taskId, success: true });
        undoTaskIds.push(taskId);
      } catch (error) {
        results.push({ taskId, success: false, error: error.message });
      }
    }

    const deletedCount = results.filter(item => item.success).length;
    const failedResults = results.filter(item => !item.success);
    const record = undoTaskIds.length > 0 ? this.createToken(undoTaskIds) : null;
    if (failedResults.length > 0) {
      const detail = failedResults[0]?.error || '请重试';
      return {
        success: false,
        error: deletedCount > 0
          ? `已删除 ${undoTaskIds.length} 个任务，${failedResults.length} 个任务删除失败：${detail}`
          : `删除失败：${detail}`,
        results,
        deletedCount,
        failedCount: failedResults.length,
        undo: this.serializeUndo(record),
        retryable: true
      };
    }
    return {
      success: true,
      results,
      deletedCount,
      undo: this.serializeUndo(record)
    };
  }

  scheduleRestoredReminder(task) {
    if (!task || !task.reminderTime || task.status === 'done' || task.status === 'deleted') {
      return;
    }
    if (typeof this.notificationService?.scheduleTaskReminder !== 'function') return;
    this.notificationService.cancelTaskReminder?.(task.id);
    this.notificationService.scheduleTaskReminder(task, (remindedTask) => {
      if (this.onReminder) this.onReminder(remindedTask);
    });
  }

  async undo(token) {
    if (!token) {
      return {
        success: false,
        code: 'invalid_token',
        error: '撤回已失效，请重新操作',
        retryable: false
      };
    }
    const nowMs = this.nowDate().getTime();
    this.prune(nowMs);

    const record = this.tokens.get(token);
    if (!record) {
      const code = this.usedTokens.has(token) ? 'already_used' : 'invalid_token';
      return {
        success: false,
        code,
        error: code === 'already_used' ? '该撤回已完成或已失效' : '撤回已失效，请重新操作',
        retryable: false
      };
    }

    if (nowMs > record.expiresAt) {
      return {
        success: false,
        code: 'expired',
        error: '撤回已过期，任务仍在垃圾桶中，可从垃圾桶恢复',
        retryable: false
      };
    }

    if (record.inFlight) {
      return {
        success: false,
        code: 'in_progress',
        error: '正在撤回，请稍候',
        retryable: true
      };
    }

    record.inFlight = true;
    const restoredTaskIds = [];
    const restoredTasks = [];
    const missingTaskIds = [];
    const alreadyRestoredTaskIds = [];
    const failedTaskIds = [];
    const failures = [];

    try {
      for (const taskId of [...record.taskIds]) {
        try {
          const task = await this.findTask(taskId);
          if (!task) {
            missingTaskIds.push(taskId);
            record.taskIds.delete(taskId);
            continue;
          }
          if (!task.deletedAt) {
            alreadyRestoredTaskIds.push(taskId);
            record.taskIds.delete(taskId);
            continue;
          }

          const restoredTask = await this.taskService.restoreTask(taskId);
          this.scheduleRestoredReminder(restoredTask);
          restoredTaskIds.push(taskId);
          if (restoredTask) restoredTasks.push(restoredTask);
          record.taskIds.delete(taskId);
        } catch (error) {
          failedTaskIds.push(taskId);
          failures.push({ taskId, error: error.message });
        }
      }

      if (failedTaskIds.length === 0) {
        this.tokens.delete(token);
        this.usedTokens.set(token, nowMs);
      }

      const hasFailures = failedTaskIds.length > 0;
      const hasMissing = missingTaskIds.length > 0;
      let code;
      let error;
      if (hasFailures) {
        code = 'failed';
        error = `撤回失败：${failures[0]?.error || '请重试'}`;
      } else if (hasMissing) {
        code = 'missing';
        error = missingTaskIds.length === 1
          ? '该任务已被永久删除，无法恢复'
          : `${missingTaskIds.length} 个任务已被永久删除，无法恢复`;
      }

      return {
        success: !hasFailures && !hasMissing,
        code,
        error,
        retryable: hasFailures,
        restoredTaskIds,
        restoredTasks,
        missingTaskIds,
        alreadyRestoredTaskIds,
        failedTaskIds,
        failures
      };
    } finally {
      record.inFlight = false;
    }
  }
}

module.exports = TaskUndoService;
module.exports.TaskUndoService = TaskUndoService;
