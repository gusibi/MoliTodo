const fs = require('fs');
const path = require('path');
const { test, expect, seedTasks } = require('./fixtures');

/**
 * issue #20：备份恢复预览、显式确认、失败回滚与手动重启。
 * 所有备份文件都写入测试夹具的临时用户目录，不接触真实用户数据。
 */

async function openSettings(app, window) {
  await window.getByRole('button', { name: '设置' }).click();
  let page = null;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    page = app.electronApp.windows().find((w) => w.url().includes('settings'));
    if (page) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!page) throw new Error('未找到设置窗口');
  await page.waitForSelector('.setting-main-container', { timeout: 30000 });
  await page.locator('.setting-nav-item', { hasText: '数据管理' }).click();
  return page;
}

async function stubOpenDialog(electronApp, filePath, { canceled = false } = {}) {
  await electronApp.evaluate(({ dialog }, payload) => {
    dialog.showOpenDialog = async () => payload.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [payload.filePath] };
  }, { filePath, canceled });
}

function makeBackup(filePath, overrides = {}) {
  const data = {
    version: '3.0.0',
    exportDate: '2025-05-01T00:00:00.000Z',
    tasks: [
      {
        id: 'backup-task-1',
        content: '恢复任务一',
        createdAt: '2025-01-01T00:00:00.000Z',
        status: 'todo',
        completed: false,
        listId: 77,
        reminderTime: new Date(Date.now() + 3600 * 1000).toISOString()
      }
    ],
    lists: [
      { id: 0, name: '默认清单', color: '#007AFF', icon: 'inbox', createdAt: '2025-01-01T00:00:00.000Z', isDefault: true, sortOrder: 0 },
      { id: 77, name: '恢复清单', color: '#34C759', icon: 'star', createdAt: '2025-01-02T00:00:00.000Z', isDefault: false, sortOrder: 1 }
    ],
    config: { selectedLogo: 'c3' },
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
    },
    ...overrides
  };
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  return data;
}

async function mainState(electronApp, userDataDir) {
  return electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    const tasks = await moli.taskService.getAllTasks();
    const deleted = await moli.taskService.getDeletedTasks();
    const lists = await moli.listService.getAllLists();
    const config = moli.windowManager.getConfig();
    return {
      activeTaskIds: tasks.map((task) => task.id).sort(),
      deletedTaskIds: deleted.map((task) => task.id).sort(),
      listIds: lists.map((list) => list.id).sort((a, b) => a - b),
      selectedLogo: config.selectedLogo,
      customKey: config.customKey,
      scheduledTaskIds: [...moli.notificationService.scheduledJobs.keys()].sort()
    };
  }).then((state) => ({
    ...state,
    hasRecoveryManifest: fs.existsSync(path.join(userDataDir, 'tasks.db.restore-recovery.json'))
  }));
}

test('备份预览只读：取消、无效文件、旧版备份与来源变更都安全处理', async ({ app, window }) => {
  const { electronApp, userDataDir } = app;
  const [keptId, trashedId] = await seedTasks(electronApp, [
    { content: '现有任务一' },
    { content: '现有任务二' }
  ]);
  await electronApp.evaluate(async ({}, id) => {
    await global.__moliTodoApp.taskService.deleteTask(id);
  }, trashedId);
  const settings = await openSettings(app, window);
  const importBtn = settings.getByRole('button', { name: '导入数据' });
  const backupPath = path.join(userDataDir, 'e2e-backup.json');
  makeBackup(backupPath);
  const before = await mainState(electronApp, userDataDir);

  // 取消文件选择：不弹预览、不写数据
  await stubOpenDialog(electronApp, null, { canceled: true });
  await importBtn.click();
  await expect(settings.getByRole('alertdialog')).toHaveCount(0);
  await expect(settings.getByRole('alert')).toHaveCount(0);
  expect(await mainState(electronApp, userDataDir)).toEqual(before);

  // 无效备份：明确错误，不进入确认，不修改数据
  const invalidPath = path.join(userDataDir, 'invalid-backup.json');
  fs.writeFileSync(invalidPath, JSON.stringify({ version: '3.0.0', tasks: [null] }), 'utf8');
  await stubOpenDialog(electronApp, invalidPath);
  await importBtn.click();
  await expect(settings.getByRole('alert')).toContainText('备份字段');
  await expect(settings.getByRole('alertdialog')).toHaveCount(0);
  expect(await mainState(electronApp, userDataDir)).toEqual(before);

  // 有效备份：只读展示版本、范围、影响；取消后无副作用且焦点返回导入按钮
  await stubOpenDialog(electronApp, backupPath);
  await importBtn.click();
  const dialog = settings.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('恢复备份预览');
  await expect(dialog).toContainText('e2e-backup.json');
  await expect(dialog).toContainText('v3.0.0');
  await expect(dialog).toContainText('任务：恢复 1 个');
  await expect(dialog).toContainText('清单：恢复 2 个');
  await expect(dialog).toContainText('设置：覆盖 1 项');
  await expect(dialog).toContainText('健康提醒规则 1');
  await expect(dialog).toContainText('替换当前 2 个任务（包括垃圾桶中的任务）');
  await expect(dialog).toContainText('替换当前 1 个清单');
  await expect(dialog).toContainText('覆盖备份中包含的设置，其余设置保留');
  await expect(dialog).toContainText('恢复前会自动建立可验证的恢复点');
  await settings.waitForTimeout(350);
  await settings.screenshot({ path: 'screenshots/issue20/backup-preview.png' });
  expect(await mainState(electronApp, userDataDir)).toEqual(before);

  const cancelBtn = dialog.getByRole('button', { name: '取消' });
  await cancelBtn.click();
  await expect(settings.getByRole('alertdialog')).toHaveCount(0);
  await expect(importBtn).toBeFocused();
  expect(await mainState(electronApp, userDataDir)).toEqual(before);
  expect(await electronApp.evaluate(() => global.__moliTodoApp.ipcHandlers.getBackupRestoreService().pendingSessions.size)).toBe(0);

  // 旧版备份：说明缺失段落的影响；Escape 取消并恢复焦点
  const legacyPath = path.join(userDataDir, 'legacy-backup.json');
  fs.writeFileSync(legacyPath, JSON.stringify({
    tasks: [{ id: 'legacy-1', content: '旧版任务', createdAt: '2024-01-01T00:00:00.000Z' }]
  }), 'utf8');
  await stubOpenDialog(electronApp, legacyPath);
  await importBtn.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('旧版备份（无版本号）');
  await expect(dialog).toContainText('备份不含清单，保留当前 1 个清单');
  await expect(dialog).toContainText('备份不含设置，保留当前设置');
  await expect(dialog).toContainText(/将清空当前 \d+ 条工具数据并重置小院/);
  await settings.keyboard.press('Escape');
  await expect(settings.getByRole('alertdialog')).toHaveCount(0);
  await expect(importBtn).toBeFocused();
  expect(await mainState(electronApp, userDataDir)).toEqual(before);

  // 预览后源文件变化：拒绝应用，数据不变，错误留在预览中
  await stubOpenDialog(electronApp, backupPath);
  await importBtn.click();
  await expect(dialog).toBeVisible();
  makeBackup(backupPath, { tasks: [{ id: 'changed-after-preview', content: '被悄悄替换的任务', createdAt: '2025-01-01T00:00:00.000Z' }] });
  await dialog.getByRole('button', { name: '恢复备份' }).click();
  await expect(dialog.getByRole('alert')).toContainText('备份文件在预览后发生了变化');
  await expect(dialog).toBeVisible();
  expect(await mainState(electronApp, userDataDir)).toEqual(before);
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(settings.getByRole('alertdialog')).toHaveCount(0);
  await expect(importBtn).toBeFocused();
  expect((await mainState(electronApp, userDataDir)).activeTaskIds).toEqual([keptId]);
});

test('恢复确认：重复点击只执行一次，成功刷新窗口但不自动重启', async ({ app, window }) => {
  const { electronApp, userDataDir } = app;
  await seedTasks(electronApp, [{ content: '将被替换的现有任务' }]);
  await electronApp.evaluate(async () => {
    const configStore = global.__moliTodoApp.windowManager.configStore;
    configStore.set('customKey', 'keep-me');
  });
  const settings = await openSettings(app, window);
  const importBtn = settings.getByRole('button', { name: '导入数据' });
  const backupPath = path.join(userDataDir, 'restore-success.json');
  makeBackup(backupPath);
  await stubOpenDialog(electronApp, backupPath);

  await importBtn.click();
  const dialog = settings.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const pidBefore = await electronApp.evaluate(() => process.pid);
  await electronApp.evaluate(() => {
    const moli = global.__moliTodoApp;
    const service = moli.ipcHandlers.getBackupRestoreService();
    const original = service.apply.bind(service);
    global.__applyCalls = 0;
    service.apply = (token) => {
      global.__applyCalls += 1;
      return original(token);
    };
  });

  // 快速重复点击确认只触发一次恢复
  const confirmBtn = dialog.getByRole('button', { name: '恢复备份' });
  await confirmBtn.click();
  await confirmBtn.click({ force: true }).catch(() => {});
  await expect(settings.getByRole('dialog').getByRole('heading', { name: '恢复完成' })).toBeVisible();
  expect(await electronApp.evaluate(() => global.__applyCalls)).toBe(1);

  const resultDialog = settings.getByRole('dialog');
  await expect(resultDialog).toContainText('已恢复 1 个任务、2 个清单。');
  expect(await electronApp.evaluate(() => process.pid)).toBe(pidBefore);
  expect(await settings.evaluate(() => !!document.querySelector('.setting-main-container'))).toBe(true);

  const restored = await electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    const tasks = await moli.taskService.getAllTasks();
    const lists = await moli.listService.getAllLists();
    const config = moli.windowManager.getConfig();
    const rules = await moli.toolsRuntime.listReminderRules();
    return {
      taskIds: tasks.map((task) => task.id),
      taskListId: tasks[0]?.listId,
      listNames: lists.map((list) => list.name).sort(),
      selectedLogo: config.selectedLogo,
      customKey: config.customKey,
      ruleIds: rules.map((rule) => rule.id),
      scheduled: moli.notificationService.scheduledJobs.has('backup-task-1')
    };
  });
  expect(restored.taskIds).toEqual(['backup-task-1']);
  expect(restored.taskListId).toBe(77);
  expect(restored.listNames).toEqual(['恢复清单', '默认清单'].sort());
  expect(restored.selectedLogo).toBe('c3');
  expect(restored.customKey).toBe('keep-me');
  expect(restored.ruleIds).toEqual([1]);
  expect(restored.scheduled).toBe(true);

  // 用户选择稍后：不触发重启
  await resultDialog.getByRole('button', { name: '稍后' }).click();
  await expect(settings.getByRole('dialog')).toHaveCount(0);
  expect(await electronApp.evaluate(() => process.pid)).toBe(pidBefore);

  // 主窗口刷新后展示恢复后的任务与清单，数据库统计同步更新
  await window.reload();
  await window.waitForSelector('.task-manager, .today-overview', { timeout: 45000 });
  await window.getByRole('navigation').getByRole('button', { name: /全部/ }).click();
  await expect(window.locator('.flat-task-item', { hasText: '恢复任务一' })).toBeVisible();
  await expect(window.locator('.nav-item', { hasText: '恢复清单' })).toBeVisible();
  await expect(window.locator('.flat-task-item', { hasText: '将被替换的现有任务' })).toHaveCount(0);
});

test('恢复失败回滚保留上下文，可修正后重试成功', async ({ app, window }) => {
  const { electronApp, userDataDir } = app;
  const [keptId] = await seedTasks(electronApp, [{ content: '失败时必须保留的现有任务' }]);
  const before = await mainState(electronApp, userDataDir);
  const backupPath = path.join(userDataDir, 'restore-retry.json');
  makeBackup(backupPath, {
    tasks: [
      { id: 'retry-1', content: '重试任务一', createdAt: '2025-01-01T00:00:00.000Z', status: 'todo' },
      { id: 'retry-2', content: '重试任务二', createdAt: '2025-01-01T00:00:00.000Z', status: 'todo' }
    ],
    lists: [
      { id: 0, name: '默认清单', color: '#007AFF', icon: 'inbox', createdAt: '2025-01-01T00:00:00.000Z', isDefault: true, sortOrder: 0 }
    ]
  });
  const settings = await openSettings(app, window);
  await stubOpenDialog(electronApp, backupPath);
  await settings.getByRole('button', { name: '导入数据' }).click();
  const dialog = settings.getByRole('alertdialog');
  await expect(dialog).toBeVisible();

  await electronApp.evaluate(() => {
    const moli = global.__moliTodoApp;
    const original = moli.taskService.importTask.bind(moli.taskService);
    global.__restoreImport = original;
    let calls = 0;
    moli.taskService.importTask = async (taskData) => {
      calls += 1;
      if (calls === 2) throw new Error('E2E 注入恢复失败');
      return original(taskData);
    };
  });
  await dialog.getByRole('button', { name: '恢复备份' }).click();
  await expect(dialog.getByRole('alert')).toContainText('E2E 注入恢复失败');
  await expect(dialog).toBeVisible();
  const afterFailure = await mainState(electronApp, userDataDir);
  expect(afterFailure).toEqual(before);
  expect(afterFailure.activeTaskIds).toEqual([keptId]);

  // 修正故障后直接重试同一预览令牌
  await electronApp.evaluate(() => {
    global.__moliTodoApp.taskService.importTask = global.__restoreImport;
  });
  await dialog.getByRole('button', { name: '恢复备份' }).click();
  await expect(settings.getByRole('dialog').getByRole('heading', { name: '恢复完成' })).toBeVisible();
  const finalState = await mainState(electronApp, userDataDir);
  expect(finalState.activeTaskIds).toEqual(['retry-1', 'retry-2']);
  expect(finalState.selectedLogo).toBe('c3');
  expect(finalState.hasRecoveryManifest).toBe(false);
  expect(fs.existsSync(path.join(userDataDir, 'tasks.db.restore-recovery.json'))).toBe(false);
});
