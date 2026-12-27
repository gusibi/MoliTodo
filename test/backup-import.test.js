const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { open } = require('sqlite');
const sqlite3 = require('sqlite3');
const SqliteTaskRepository = require('../src/infrastructure/persistence/sqlite-task-repository');
const TaskService = require('../src/domain/services/task-service');
const NotificationService = require('../src/infrastructure/notification/notification-service');

test('backup validation preserves existing tasks and scheduled reminders on rejection', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'molitodo-backup-import-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const backupPath = path.join(directory, 'backup.json');
  const handlers = new Map();
  const electron = {
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    dialog: { showOpenDialog: async () => ({ filePaths: [backupPath] }) }
  };
  const originalRequire = Module.prototype.require;
  const requireMock = t.mock.method(Module.prototype, 'require', function (id) {
    return id === 'electron' ? electron : originalRequire.call(this, id);
  });
  let IpcHandlers;
  try {
    IpcHandlers = require('../src/main/ipc-handlers');
  } finally {
    requireMock.mock.restore();
  }

  const repository = new SqliteTaskRepository(path.join(directory, 'unused.db'));
  repository.db = await open({ filename: ':memory:', driver: sqlite3.Database });
  t.after(() => repository.db.close());
  await repository.createTables();
  const taskService = new TaskService(repository);
  const notificationService = new NotificationService();
  t.after(() => notificationService.clearAllSchedules());
  const broadcast = t.mock.fn();
  IpcHandlers.prototype.setupDataHandlers.call({
    taskService,
    notificationService,
    broadcastTaskUpdates: broadcast
  });

  const createdAt = '2024-01-01T00:00:00.000Z';
  const original = await taskService.importTask({
    id: 'original',
    content: 'Existing task',
    createdAt,
    reminderTime: new Date(Date.now() + 3600000).toISOString()
  });
  notificationService.scheduleTaskReminder(original, () => {});
  const originalJob = notificationService.scheduledJobs.get(original.id);
  assert.ok(originalJob);
  const originalRows = await repository.db.all('SELECT * FROM tasks');
  const incoming = { id: 'incoming', content: 'Legacy task', createdAt, completed: true };
  const importBackup = async (data) => {
    await fs.writeFile(backupPath, JSON.stringify(data));
    return handlers.get('import-data')();
  };

  t.mock.method(console, 'error', () => {});
  for (const [data, field] of [
    [{ tasks: [incoming, null] }, 'tasks[1]'],
    [{ tasks: [incoming, { ...incoming, createdAt: 'invalid' }] }, 'tasks[1].createdAt'],
    [{ tasks: [incoming], lists: [null] }, 'lists[0]'],
    [{ tasks: [incoming], config: [] }, 'config'],
    [{ tasks: [incoming], tools: { tables: { focus_sessions: [null] } } }, 'tools.tables.focus_sessions[0]']
  ]) {
    const result = await importBackup(data);
    assert.equal(result.success, false);
    assert.ok(result.error.includes(field), result.error);
    assert.deepEqual(await repository.db.all('SELECT * FROM tasks'), originalRows);
    assert.equal(notificationService.scheduledJobs.get(original.id), originalJob);
    assert.ok(originalJob.nextInvocation());
    assert.equal(broadcast.mock.callCount(), 0);
  }

  const legacyResult = await importBackup({ tasks: [incoming] });
  assert.equal(legacyResult.success, true);
  assert.deepEqual(await repository.db.all('SELECT id, status FROM tasks'), [
    { id: 'incoming', status: 'done' }
  ]);
});
