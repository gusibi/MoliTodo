const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { open } = require('sqlite');
const sqlite3 = require('sqlite3');
const SqliteTaskRepository = require('../src/infrastructure/persistence/sqlite-task-repository');
const SqliteListRepository = require('../src/infrastructure/persistence/sqlite-list-repository');
const TaskService = require('../src/domain/services/task-service');
const ListService = require('../src/domain/services/list-service');
const NotificationService = require('../src/infrastructure/notification/notification-service');
const ToolsRuntime = require('../src/main/tools-runtime');
const BackupRestoreService = require('../src/application/backup-restore-service');
const { recoverInterruptedRestore, getRecoveryPaths } = require('../src/application/backup-restore-service');

function createClock(nowValue) {
  const fixed = new Date(nowValue);
  return {
    now: () => new Date(fixed),
    localDate: (date) => {
      const d = date instanceof Date ? date : new Date(date);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    },
    tzOffset: () => 0
  };
}

function createWindowManagerStub(configPath, initialConfig) {
  const manager = {
    data: JSON.parse(JSON.stringify(initialConfig)),
    broadcasts: 0,
    getConfig() {
      return JSON.parse(JSON.stringify(this.data));
    },
    getConfigPath() {
      return configPath;
    },
    applyConfigSnapshot(snapshot, { silent = false } = {}) {
      this.data = JSON.parse(JSON.stringify(snapshot));
      if (!silent) this.broadcasts++;
    },
    broadcastToolsUpdated() {},
    playNotificationSound() {},
    notifyFocusCompleted() {},
    showReminderPopup() {},
    closeReminderPopup() {}
  };
  manager.configStore = {
    path: configPath,
    get(key, defaultValue) {
      const parts = key.split('.');
      let current = manager.data;
      for (const part of parts) {
        if (current == null || !(part in current)) return defaultValue;
        current = current[part];
      }
      return current === undefined ? defaultValue : current;
    },
    set(key, value) {
      const parts = key.split('.');
      let current = manager.data;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!current[parts[i]] || typeof current[parts[i]] !== 'object') current[parts[i]] = {};
        current = current[parts[i]];
      }
      current[parts[parts.length - 1]] = value;
    }
  };
  return manager;
}

async function createHarness(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'molitodo-backup-restore-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, 'tasks.db');
  const configPath = path.join(directory, 'config.json');
  const initialConfig = {
    theme: 'dark',
    showNotifications: true,
    customKey: 'keep-me',
    floatingIcon: { x: 100, y: 100, size: 50, opacity: 100, visible: true },
    focusWidget: { visible: false, x: null, y: null },
    background: null,
    notificationSound: { enabled: true, soundFile: 'ding-126626.mp3', volume: 50 }
  };
  await fs.writeFile(configPath, JSON.stringify(initialConfig, null, 2));

  const repository = new SqliteTaskRepository(dbPath);
  await repository.initialize();
  const listRepository = new SqliteListRepository(repository.db);
  const taskService = new TaskService(repository);
  const listService = new ListService(listRepository, repository);
  const notificationService = new NotificationService();
  const clock = createClock('2025-06-01T10:00:00.000Z');
  const windowManager = createWindowManagerStub(configPath, initialConfig);
  const toolsRuntime = new ToolsRuntime({
    db: repository.db,
    windowManager,
    clock,
    tickIntervalMs: 60 * 60 * 1000
  });
  await toolsRuntime.initialize();
  t.after(() => {
    toolsRuntime.dispose();
    notificationService.clearAllSchedules();
    return repository.db.close().catch(() => {});
  });

  const broadcasts = { tasks: 0, lists: 0, configApplied: 0 };
  const service = new BackupRestoreService({
    db: repository.db,
    dbPath,
    taskService,
    listService,
    notificationService,
    toolsRuntime,
    windowManager,
    clock,
    onReminder: () => {},
    broadcastTaskUpdates: () => { broadcasts.tasks++; },
    broadcastListUpdates: () => { broadcasts.lists++; },
    onConfigApplied: () => { broadcasts.configApplied++; }
  });

  return {
    directory,
    dbPath,
    configPath,
    repository,
    taskService,
    listService,
    notificationService,
    toolsRuntime,
    windowManager,
    service,
    broadcasts,
    clock
  };
}

function makeTask(id, overrides = {}) {
  return {
    id,
    content: `Task ${id}`,
    createdAt: '2025-01-01T00:00:00.000Z',
    status: 'todo',
    completed: false,
    listId: 0,
    ...overrides
  };
}

async function writeBackup(directory, name, data) {
  const filePath = path.join(directory, name);
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
  return filePath;
}

test('backup preview is read-only, rejects invalid files and unsupported versions', async (t) => {
  const h = await createHarness(t);
  await h.taskService.createTask('Current task');
  const beforeTasks = await h.repository.db.all('SELECT * FROM tasks');
  const beforeConfig = h.windowManager.getConfig();

  const invalidPath = await writeBackup(h.directory, 'invalid.json', { tasks: [null] });
  await assert.rejects(() => h.service.previewFile(invalidPath), /tasks\[0\]/);

  const badJsonPath = path.join(h.directory, 'bad.json');
  await fs.writeFile(badJsonPath, '{ not json', 'utf8');
  await assert.rejects(() => h.service.previewFile(badJsonPath), /JSON/);

  const futurePath = await writeBackup(h.directory, 'future.json', {
    version: '4.0.0',
    tasks: [makeTask('future')]
  });
  await assert.rejects(() => h.service.previewFile(futurePath), /不支持该备份版本/);

  const legacyPath = await writeBackup(h.directory, 'legacy.json', {
    tasks: [makeTask('legacy-1')]
  });
  const preview = await h.service.previewFile(legacyPath);
  assert.equal(preview.legacy, true);
  assert.equal(preview.effects.lists, 'keep');
  assert.equal(preview.effects.config, 'keep');
  assert.equal(preview.effects.tools, 'reset');
  assert.equal(preview.counts.incoming.tasks, 1);
  assert.equal(preview.counts.incoming.lists, null);

  assert.deepEqual(await h.repository.db.all('SELECT * FROM tasks'), beforeTasks);
  assert.deepEqual(h.windowManager.getConfig(), beforeConfig);
  assert.equal(h.broadcasts.tasks, 0);

  const canceled = h.service.cancelPreview(preview.token);
  assert.equal(canceled.success, true);
  const applyAfterCancel = await h.service.apply(preview.token);
  assert.equal(applyAfterCancel.success, false);
  assert.equal(applyAfterCancel.code, 'invalid_token');
});

test('backup apply coordinates SQLite, config, tools and reminders inside a transaction', async (t) => {
  const h = await createHarness(t);
  const currentTask = await h.taskService.createTask('Current task', new Date(Date.now() + 3600 * 1000));
  await h.taskService.deleteTask(currentTask.id);
  await h.taskService.createTask('Active task');
  const customList = await h.listService.createList('工作', '#FF3B30', 'briefcase');

  const incomingReminder = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const backupData = {
    version: '3.0.0',
    exportDate: '2025-05-01T00:00:00.000Z',
    tasks: [
      makeTask('in-1', { content: 'Imported one', reminderTime: incomingReminder }),
      makeTask('in-2', { content: 'Imported two', listId: 77 })
    ],
    lists: [
      { id: 0, name: '默认清单', color: '#007AFF', icon: 'inbox', createdAt: '2025-01-01T00:00:00.000Z', isDefault: true, sortOrder: 0 },
      { id: 77, name: '恢复清单', color: '#34C759', icon: 'star', createdAt: '2025-01-02T00:00:00.000Z', isDefault: false, sortOrder: 1 }
    ],
    config: {
      theme: 'light',
      showNotifications: false
    },
    tools: {
      version: '1',
      schemaVersion: 8,
      catalogVersion: '1',
      tables: {
        reminder_rules: [
          {
            id: 1,
            type: 'water',
            interval_minutes: 60,
            anchor_mode: 'created',
            anchor_minutes: 600,
            weekdays: '[1,2,3,4,5,6,7]',
            window_start: '08:00',
            window_end: '22:00',
            enabled: 1,
            pause_until: null,
            next_run_at: '2025-06-01T11:00:00.000Z',
            created_at: '2025-06-01T09:00:00.000Z',
            updated_at: '2025-06-01T09:00:00.000Z'
          }
        ]
      }
    }
  };
  const backupPath = await writeBackup(h.directory, 'backup.json', backupData);

  const preview = await h.service.previewFile(backupPath);
  assert.equal(preview.version, '3.0.0');
  assert.equal(preview.counts.incoming.tasks, 2);
  assert.equal(preview.counts.incoming.lists, 2);
  assert.equal(preview.counts.incoming.configKeys, 2);
  assert.equal(preview.counts.incoming.tools.total, 1);
  assert.equal(preview.effects.lists, 'replace');
  assert.equal(preview.effects.config, 'overwrite');
  assert.equal(preview.effects.tools, 'replace');
  assert.ok(preview.counts.current.tasks >= 2);

  const result = await h.service.apply(preview.token);
  assert.equal(result.success, true, result.error);
  assert.equal(result.taskCount, 2);
  assert.equal(result.listCount, 2);

  const tasks = await h.taskService.getAllTasks();
  assert.deepEqual(tasks.map(task => task.id).sort(), ['in-1', 'in-2']);
  const in2 = tasks.find(task => task.id === 'in-2');
  assert.equal(in2.listId, 77);
  assert.deepEqual(await h.taskService.getDeletedTasks(), []);

  const lists = await h.listService.getAllLists();
  assert.deepEqual(lists.map(list => list.id).sort((a, b) => a - b), [0, 77]);
  assert.ok(!lists.some(list => list.id === customList.id));

  const config = h.windowManager.getConfig();
  assert.equal(config.theme, 'light');
  assert.equal(config.showNotifications, false);
  assert.equal(config.customKey, 'keep-me');
  assert.equal(h.windowManager.broadcasts, 1);

  const rules = await h.toolsRuntime.listReminderRules();
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, 1);

  const importedTask = tasks.find(task => task.id === 'in-1');
  assert.ok(h.notificationService.scheduledJobs.has(importedTask.id));

  assert.equal(h.broadcasts.tasks, 1);
  assert.equal(h.broadcasts.lists, 1);
  assert.equal(h.broadcasts.configApplied, 1);

  const duplicate = await h.service.apply(preview.token);
  assert.equal(duplicate.success, false);
  assert.equal(duplicate.code, 'already_applied');
  assert.equal((await h.taskService.getAllTasks()).length, 2);
});

test('concurrent duplicate apply only restores once', async (t) => {
  const h = await createHarness(t);
  await h.taskService.createTask('Current');
  const backupPath = await writeBackup(h.directory, 'duplicate.json', {
    version: '3.0.0',
    tasks: [makeTask('dup-1')],
    lists: null,
    config: null,
    tools: null
  });
  const preview = await h.service.previewFile(backupPath);
  const [first, second] = await Promise.all([
    h.service.apply(preview.token),
    h.service.apply(preview.token)
  ]);
  const successes = [first, second].filter(result => result.success);
  assert.equal(successes.length, 1);
  const rejected = [first, second].find(result => !result.success);
  assert.ok(['busy', 'already_applied'].includes(rejected.code));
  assert.equal(h.broadcasts.tasks, 1);
  assert.deepEqual((await h.taskService.getAllTasks()).map(task => task.id), ['dup-1']);
});

test('backup apply rejects a source file changed after preview', async (t) => {
  const h = await createHarness(t);
  await h.taskService.createTask('Keep current');
  const beforeTasks = await h.repository.db.all('SELECT * FROM tasks');
  const beforeConfig = h.windowManager.getConfig();

  const backupPath = await writeBackup(h.directory, 'source.json', {
    version: '3.0.0',
    tasks: [makeTask('previewed')],
    config: { theme: 'light' }
  });
  const preview = await h.service.previewFile(backupPath);

  await fs.writeFile(backupPath, JSON.stringify({
    version: '3.0.0',
    tasks: [makeTask('changed-after-preview')],
    config: { theme: 'solarized' }
  }), 'utf8');

  const result = await h.service.apply(preview.token);
  assert.equal(result.success, false);
  assert.equal(result.code, 'source_changed');
  assert.deepEqual(await h.repository.db.all('SELECT * FROM tasks'), beforeTasks);
  assert.deepEqual(h.windowManager.getConfig(), beforeConfig);
  assert.equal(h.broadcasts.tasks, 0);
});

test('backup apply rollback restores data, config, schedules and allows retry', async (t) => {
  const h = await createHarness(t);
  const original = await h.taskService.createTask('Original task', new Date(Date.now() + 3600 * 1000));
  h.notificationService.scheduleTaskReminder(original, () => {});
  await h.toolsRuntime.createReminderRule({ type: 'water', intervalMinutes: 90, windowStart: '08:00', windowEnd: '22:00' });
  const originalJob = h.notificationService.scheduledJobs.get(original.id);
  assert.ok(originalJob);
  const originalTasks = await h.repository.db.all('SELECT * FROM tasks');
  const originalLists = await h.repository.db.all('SELECT * FROM lists');
  const originalRules = await h.repository.db.all('SELECT * FROM reminder_rules');
  const originalConfig = h.windowManager.getConfig();

  const backupPath = await writeBackup(h.directory, 'rollback.json', {
    version: '3.0.0',
    tasks: [makeTask('new-1'), makeTask('new-2')],
    lists: [
      { id: 0, name: '默认清单', color: '#007AFF', icon: 'inbox', createdAt: '2025-01-01T00:00:00.000Z', isDefault: true, sortOrder: 0 }
    ],
    config: { theme: 'light' },
    tools: { version: '1', tables: { reminder_rules: [] } }
  });
  const preview = await h.service.previewFile(backupPath);

  const originalImport = h.taskService.importTask.bind(h.taskService);
  let calls = 0;
  t.mock.method(h.taskService, 'importTask', async (taskData) => {
    calls++;
    if (calls === 2) throw new Error('injected import failure');
    return originalImport(taskData);
  });

  const failed = await h.service.apply(preview.token);
  assert.equal(failed.success, false);
  assert.equal(failed.code, 'apply_failed');
  assert.match(failed.error, /injected import failure/);

  assert.deepEqual(await h.repository.db.all('SELECT * FROM tasks'), originalTasks);
  assert.deepEqual(await h.repository.db.all('SELECT * FROM lists'), originalLists);
  assert.deepEqual(await h.repository.db.all('SELECT * FROM reminder_rules'), originalRules);
  assert.deepEqual(h.windowManager.getConfig(), originalConfig);
  assert.equal(h.notificationService.scheduledJobs.get(original.id), originalJob);
  assert.equal(h.broadcasts.tasks, 0);
  assert.equal(h.broadcasts.lists, 0);
  assert.equal(h.broadcasts.configApplied, 0);
  const paths = getRecoveryPaths(h.dbPath);
  assert.equal(fsSync.existsSync(paths.manifestPath), false);
  assert.equal(fsSync.existsSync(paths.dbBackupPath), false);

  // 失败后令牌仍可重试，并成功应用预览过的内容
  h.taskService.importTask.mock.restore();
  const retried = await h.service.apply(preview.token);
  assert.equal(retried.success, true, retried.error);
  const tasks = await h.taskService.getAllTasks();
  assert.deepEqual(tasks.map(task => task.id).sort(), ['new-1', 'new-2']);
  assert.equal(h.windowManager.getConfig().theme, 'light');
  assert.equal(h.windowManager.getConfig().customKey, 'keep-me');
  assert.equal(h.broadcasts.tasks, 1);
});

test('backup apply without tools section clears tool data and resets the garden', async (t) => {
  const h = await createHarness(t);
  await h.toolsRuntime.createReminderRule({ type: 'water', intervalMinutes: 45, windowStart: '08:00', windowEnd: '22:00' });
  assert.equal((await h.toolsRuntime.listReminderRules()).length, 1);

  const backupPath = await writeBackup(h.directory, 'no-tools.json', {
    version: '3.0.0',
    tasks: [makeTask('only-task')],
    lists: null,
    config: null,
    tools: null
  });
  const preview = await h.service.previewFile(backupPath);
  assert.equal(preview.effects.tools, 'reset');
  assert.equal(preview.counts.incoming.tools.present, false);

  const result = await h.service.apply(preview.token);
  assert.equal(result.success, true, result.error);
  assert.equal(result.toolsReset, true);
  assert.equal((await h.toolsRuntime.listReminderRules()).length, 0);
  const garden = await h.toolsRuntime.getGardenView();
  assert.ok(garden);
  const lists = await h.listService.getAllLists();
  assert.ok(lists.length >= 1);
  assert.equal(h.windowManager.getConfig().theme, 'dark');
});

test('interrupted restore recovery restores pending recovery point and preserves committed cleanup', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'molitodo-backup-recovery-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, 'tasks.db');
  const configPath = path.join(directory, 'config.json');
  const paths = getRecoveryPaths(dbPath);

  const originalDb = Buffer.from('original-sqlite-bytes');
  const originalConfig = JSON.stringify({ theme: 'dark' });
  await fs.writeFile(dbPath, originalDb);
  await fs.writeFile(configPath, originalConfig);
  await fs.writeFile(paths.dbBackupPath, originalDb);
  await fs.writeFile(paths.configBackupPath, originalConfig);
  const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const manifest = {
    version: 1,
    status: 'pending',
    dbPath,
    configPath,
    dbBackupPath: paths.dbBackupPath,
    configBackupPath: paths.configBackupPath,
    dbHash: hash(originalDb),
    configHash: hash(originalConfig)
  };
  await fs.writeFile(paths.manifestPath, JSON.stringify(manifest));
  // 模拟恢复中断时的半写入状态
  await fs.writeFile(dbPath, 'half-restored-db');
  await fs.writeFile(`${dbPath}-wal`, 'wal');
  await fs.writeFile(configPath, JSON.stringify({ theme: 'light' }));

  const recovered = await recoverInterruptedRestore({ dbPath });
  assert.equal(recovered.recovered, true);
  assert.deepEqual(await fs.readFile(dbPath), originalDb);
  assert.equal(await fs.readFile(configPath, 'utf8'), originalConfig);
  assert.equal(fsSync.existsSync(`${dbPath}-wal`), false);
  assert.equal(fsSync.existsSync(paths.manifestPath), false);
  assert.equal(fsSync.existsSync(paths.dbBackupPath), false);

  // 已提交的标记只清理文件，不回滚数据
  await fs.writeFile(paths.dbBackupPath, 'stale-backup');
  await fs.writeFile(paths.manifestPath, JSON.stringify({ ...manifest, status: 'committed' }));
  const cleaned = await recoverInterruptedRestore({ dbPath });
  assert.equal(cleaned.recovered, false);
  assert.equal(cleaned.cleaned, true);
  assert.deepEqual(await fs.readFile(dbPath), originalDb);
  assert.equal(fsSync.existsSync(paths.manifestPath), false);
});

test('recovery point includes committed WAL content before restore starts', async (t) => {
  const h = await createHarness(t);
  await h.repository.db.exec('PRAGMA wal_autocheckpoint = 0');
  for (let i = 0; i < 5; i++) {
    await h.taskService.createTask(`WAL task ${i}`);
  }
  const walPath = `${h.dbPath}-wal`;
  assert.equal(fsSync.existsSync(walPath), true, 'expected committed writes in WAL before checkpoint');

  const recovery = await h.service.createRecoveryPoint({ token: 'wal-test' }, h.windowManager.getConfig());
  assert.equal(recovery.verified, true);
  assert.ok(recovery.manifest.dbBackupPath);

  const backupDb = await open({ filename: recovery.manifest.dbBackupPath, driver: sqlite3.Database });
  try {
    const rows = await backupDb.all('SELECT content FROM tasks ORDER BY content');
    assert.equal(rows.length, 5);
    assert.ok(rows.some(row => row.content === 'WAL task 4'));
  } finally {
    await backupDb.close();
    await h.service.cleanupRecoveryPoint(recovery.manifest, recovery.manifestPath);
  }
});

test('rollback failure retains recovery point and retry does not overwrite it', async (t) => {
  const h = await createHarness(t);
  await h.taskService.createTask('Original protected task');
  await h.toolsRuntime.createReminderRule({ type: 'water', intervalMinutes: 60, windowStart: '08:00', windowEnd: '22:00' });
  const originalTasks = await h.repository.db.all('SELECT * FROM tasks');
  const originalConfig = h.windowManager.getConfig();

  const backupPath = await writeBackup(h.directory, 'rollback-failure.json', {
    version: '3.0.0',
    tasks: [makeTask('new-1'), makeTask('new-2')],
    lists: [
      { id: 0, name: '默认清单', color: '#007AFF', icon: 'inbox', createdAt: '2025-01-01T00:00:00.000Z', isDefault: true, sortOrder: 0 }
    ],
    config: { theme: 'light' },
    tools: { version: '1', tables: { reminder_rules: [] } }
  });
  const preview = await h.service.previewFile(backupPath);

  const originalImport = h.taskService.importTask.bind(h.taskService);
  let calls = 0;
  t.mock.method(h.taskService, 'importTask', async (taskData) => {
    calls++;
    if (calls === 2) throw new Error('injected commit failure');
    return originalImport(taskData);
  });
  const originalExec = h.repository.db.exec.bind(h.repository.db);
  t.mock.method(h.repository.db, 'exec', async (sql) => {
    if (sql === 'ROLLBACK') throw new Error('injected rollback failure');
    return originalExec(sql);
  });

  const failed = await h.service.apply(preview.token);
  assert.equal(failed.success, false);
  assert.equal(failed.code, 'rollback_failed');
  assert.match(failed.error, /已保留恢复点/);
  const paths = getRecoveryPaths(h.dbPath);
  assert.equal(failed.recoveryPoint, paths.manifestPath);
  assert.equal(fsSync.existsSync(paths.manifestPath), true);
  assert.equal(fsSync.existsSync(paths.dbBackupPath), true);
  assert.equal(fsSync.existsSync(paths.configBackupPath), true);
  const manifestBefore = await fs.readFile(paths.manifestPath, 'utf8');
  const dbBackupBefore = await fs.readFile(paths.dbBackupPath);
  assert.deepEqual(h.windowManager.getConfig(), originalConfig);
  assert.equal(h.broadcasts.tasks, 0);

  // 未重启前重试被拒绝，且不会覆盖已保留的恢复点
  const retry = await h.service.apply(preview.token);
  assert.equal(retry.success, false);
  assert.equal(retry.code, 'recovery_pending');
  assert.equal(retry.recoveryPoint, paths.manifestPath);
  assert.equal(await fs.readFile(paths.manifestPath, 'utf8'), manifestBefore);
  assert.deepEqual(await fs.readFile(paths.dbBackupPath), dbBackupBefore);

  // 模拟重启：关闭连接后用恢复点还原原始数据与配置
  t.mock.restoreAll();
  await h.repository.db.close();
  const recovered = await recoverInterruptedRestore({ dbPath: h.dbPath });
  assert.equal(recovered.recovered, true);
  const restoredDb = await open({ filename: h.dbPath, driver: sqlite3.Database });
  try {
    const rows = await restoredDb.all('SELECT * FROM tasks');
    assert.deepEqual(rows.map(row => row.id), originalTasks.map(row => row.id));
  } finally {
    await restoredDb.close();
  }
  assert.equal(await fs.readFile(h.configPath, 'utf8'), JSON.stringify(originalConfig, null, 2));
  assert.equal(fsSync.existsSync(paths.manifestPath), false);
});
