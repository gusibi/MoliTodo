const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SqliteTaskRepository = require('../src/infrastructure/persistence/sqlite-task-repository');
const TaskService = require('../src/domain/services/task-service');
const NotificationService = require('../src/infrastructure/notification/notification-service');
const TaskUndoService = require('../src/application/task-undo-service');

const originalConsole = { log: console.log, warn: console.warn, error: console.error };
test.before(() => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
});
test.after(() => {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
});

async function setup(t, { now, ttlMs = 10000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molitodo-task-undo-'));
  const repo = new SqliteTaskRepository(path.join(dir, 'tasks.db'));
  await repo.initialize();
  const taskService = new TaskService(repo);
  const notificationService = new NotificationService();
  const service = new TaskUndoService({
    taskService,
    notificationService,
    now: now || (() => new Date()),
    ttlMs
  });
  t.after(async () => {
    notificationService.clearAllSchedules();
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { repo, taskService, notificationService, service };
}

test('soft delete undo restores only the task bound to the token and is one-shot', async (t) => {
  const { taskService, service } = await setup(t);
  const first = await taskService.createTask('First');
  const second = await taskService.createTask('Second');

  const firstDelete = await service.deleteTask(first.id);
  assert.equal(firstDelete.success, true);
  assert.equal(firstDelete.undo.count, 1);
  assert.deepEqual(firstDelete.undo.taskIds, [first.id]);

  const secondDelete = await service.deleteTask(second.id);
  const secondToken = secondDelete.undo.token;
  assert.notEqual(secondToken, firstDelete.undo.token);

  // 第二次删除后撤回第二次删除，只恢复第二个任务
  const undone = await service.undo(secondToken);
  assert.equal(undone.success, true);
  assert.deepEqual(undone.restoredTaskIds, [second.id]);
  assert.deepEqual((await taskService.getAllTasks()).map(task => task.id), [second.id]);
  assert.deepEqual((await taskService.getDeletedTasks()).map(task => task.id), [first.id]);

  const repeated = await service.undo(secondToken);
  assert.equal(repeated.success, false);
  assert.equal(repeated.code, 'already_used');
  assert.equal(repeated.retryable, false);

  // 第一次删除仍可单独撤回
  const undoneFirst = await service.undo(firstDelete.undo.token);
  assert.equal(undoneFirst.success, true);
  assert.deepEqual(undoneFirst.restoredTaskIds, [first.id]);
  assert.equal((await taskService.getAllTasks()).length, 2);
  assert.equal((await taskService.getDeletedTasks()).length, 0);
});

test('batch undo covers only successfully soft-deleted normal tasks', async (t) => {
  const { taskService, service } = await setup(t);
  const a = await taskService.createTask('A');
  const b = await taskService.createTask('B');
  const c = await taskService.createTask('C');

  const originalDelete = taskService.deleteTask.bind(taskService);
  t.mock.method(taskService, 'deleteTask', async (taskId) => {
    if (taskId === b.id) throw new Error('injected batch failure');
    return originalDelete(taskId);
  });

  const result = await service.deleteTasksBatch([a.id, b.id, c.id]);
  assert.equal(result.success, false);
  assert.equal(result.failedCount, 1);
  assert.match(result.error, /已删除 2 个任务/);
  assert.equal(result.deletedCount, 2);
  assert.deepEqual(result.results.map(item => [item.taskId, item.success]), [
    [a.id, true],
    [b.id, false],
    [c.id, true]
  ]);
  assert.deepEqual(result.undo.taskIds.sort(), [a.id, c.id].sort());
  assert.equal(result.undo.count, 2);

  const undone = await service.undo(result.undo.token);
  assert.equal(undone.success, true);
  assert.deepEqual(undone.restoredTaskIds.sort(), [a.id, c.id].sort());
  assert.ok(await taskService.getTaskById(b.id));
  assert.equal((await taskService.getAllTasks()).length, 3);
});

test('undo handles missing purged tasks, cross-window restores and failures with retry', async (t) => {
  const { taskService, service } = await setup(t);
  const purged = await taskService.createTask('Purged');
  const purgeDelete = await service.deleteTask(purged.id);
  await taskService.purgeTask(purged.id);
  const missingResult = await service.undo(purgeDelete.undo.token);
  assert.equal(missingResult.success, false);
  assert.equal(missingResult.code, 'missing');
  assert.deepEqual(missingResult.missingTaskIds, [purged.id]);

  // 跨窗口已经先从垃圾桶恢复：撤回不再重复恢复或影响其他任务
  const restoredElsewhere = await taskService.createTask('Restored elsewhere');
  const other = await taskService.createTask('Other');
  const deleteResult = await service.deleteTask(restoredElsewhere.id);
  await taskService.restoreTask(restoredElsewhere.id);
  const already = await service.undo(deleteResult.undo.token);
  assert.equal(already.success, true);
  assert.deepEqual(already.alreadyRestoredTaskIds, [restoredElsewhere.id]);
  assert.deepEqual(already.restoredTaskIds, []);
  assert.ok(await taskService.getTaskById(other.id));

  // 恢复失败：保留令牌与错误，可重试；不会恢复错目标
  const flaky = await taskService.createTask('Flaky');
  const flakyDelete = await service.deleteTask(flaky.id);
  const originalRestore = taskService.restoreTask.bind(taskService);
  let failOnce = true;
  t.mock.method(taskService, 'restoreTask', async (taskId) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('injected restore failure');
    }
    return originalRestore(taskId);
  });
  const failed = await service.undo(flakyDelete.undo.token);
  assert.equal(failed.success, false);
  assert.equal(failed.code, 'failed');
  assert.equal(failed.retryable, true);
  assert.deepEqual(failed.failedTaskIds, [flaky.id]);
  assert.equal((await taskService.getDeletedTasks()).length, 1);

  const retried = await service.undo(flakyDelete.undo.token);
  assert.equal(retried.success, true, retried.error);
  assert.deepEqual(retried.restoredTaskIds, [flaky.id]);
  assert.equal((await taskService.getDeletedTasks()).length, 0);
});

test('undo expires understandably and reschedules valid reminders on restore', async (t) => {
  let nowMs = Date.parse('2025-06-01T10:00:00.000Z');
  const { taskService, notificationService, service } = await setup(t, {
    now: () => new Date(nowMs),
    ttlMs: 5000
  });
  const task = await taskService.createTask(
    'Reminder task',
    new Date(Date.now() + 3600 * 1000)
  );
  const deleteResult = await service.deleteTask(task.id);
  nowMs += 6000;
  const expired = await service.undo(deleteResult.undo.token);
  assert.equal(expired.success, false);
  assert.equal(expired.code, 'expired');
  assert.equal(expired.retryable, false);
  assert.match(expired.error, /过期/);

  const reminderTask = await taskService.createTask(
    'Future reminder',
    new Date(Date.now() + 3600 * 1000)
  );
  const deleteReminder = await service.deleteTask(reminderTask.id);
  const undone = await service.undo(deleteReminder.undo.token);
  assert.equal(undone.success, true);
  assert.ok(undone.restoredTasks[0].reminderTime);
  assert.ok(notificationService.scheduledJobs.has(reminderTask.id));
});
