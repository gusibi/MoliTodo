const { test, expect, seedTasks } = require('./fixtures');
const { _electron } = require('@playwright/test');
const path = require('path');

/**
 * issue #20：通知投递开关（持久化、主进程投递前检查、取消排队、音效独立）。
 * 所有窗口与任务数据均使用隔离 Electron 用户目录。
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
  return page;
}

async function findWindow(app, matcher, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = app.electronApp.windows().find(matcher);
    if (page) return page;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

async function stubAudio(page) {
  await page.evaluate(() => {
    window.__audioPlayCalls = 0;
    window.Audio = class {
      constructor() {
        this.volume = 1;
      }
      play() {
        window.__audioPlayCalls = (window.__audioPlayCalls || 0) + 1;
        return Promise.resolve('ok');
      }
      pause() {}
    };
  });
}

async function stubAllWindowAudio(electronApp) {
  for (const page of electronApp.windows()) {
    try {
      await stubAudio(page);
    } catch (_) {
      // 窗口可能正在关闭
    }
  }
}

async function waitConfig(electronApp, key, expected) {
  await expect.poll(() => electronApp.evaluate(({}, payload) => {
    return global.__moliTodoApp.windowManager.configStore.get(payload.key);
  }, { key }), { timeout: 10000 }).toBe(expected);
}

test('关闭通知后抑制任务提醒与健康弹窗，规则继续推进，重新打开不补发且只投递未来提醒', async ({ app, window }) => {
  const { electronApp } = app;
  const settings = await openSettings(app, window);
  await stubAudio(window);
  await stubAudio(settings);

  await expect(settings.getByText('控制任务提醒、健康提醒弹窗、专注结束提示和系统通知；关闭后提醒规则与历史仍保留')).toBeVisible();
  await settings.waitForTimeout(250);
  await settings.screenshot({ path: 'screenshots/issue20/notification-settings.png' });
  const showSwitch = settings.getByRole('switch', { name: '显示通知' });
  await expect(showSwitch).toHaveAttribute('aria-checked', 'true');
  await showSwitch.click();
  await expect(showSwitch).toHaveAttribute('aria-checked', 'false');
  await waitConfig(electronApp, 'showNotifications', false);

  // 任务提醒：关闭后不投递声音也不创建悬浮任务窗口
  const [taskId] = await seedTasks(electronApp, [{ content: '被抑制的任务提醒' }]);
  const suppressedTask = await electronApp.evaluate(async ({}, id) => {
    const moli = global.__moliTodoApp;
    const task = await moli.taskService.getTaskById(id);
    const beforeWindows = moli.windowManager.floatingTaskWindows.size;
    moli.ipcHandlers.handleTaskReminder(task);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return {
      beforeWindows,
      afterWindows: moli.windowManager.floatingTaskWindows.size,
      hasWindow: moli.windowManager.floatingTaskWindows.has(id)
    };
  }, taskId);
  expect(suppressedTask.afterWindows).toBe(suppressedTask.beforeWindows);
  expect(suppressedTask.hasWindow).toBe(false);
  await window.waitForTimeout(250);
  expect(await window.evaluate(() => window.__audioPlayCalls)).toBe(0);

  // 渲染层兜底：即使直接收到播放音效事件，通知关闭时也不播放
  await electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('play-notification-sound');
    }
  });
  await window.waitForTimeout(300);
  expect(await window.evaluate(() => window.__audioPlayCalls)).toBe(0);

  // 健康提醒：产生到期意图但不展示弹窗、不记录用户响应或成长；规则继续推进
  const ruleId = await electronApp.evaluate(async () => {
    const rule = await global.__moliTodoApp.toolsRuntime.createReminderRule({
      type: 'water',
      intervalMinutes: 60,
      anchorMode: 'created',
      windowStart: '00:00',
      windowEnd: '23:59',
      weekdays: []
    });
    return rule.id;
  });
  const dueIso = new Date(Date.now() - 1000).toISOString();
  const suppressedTick = await electronApp.evaluate(async ({}, iso) => {
    const moli = global.__moliTodoApp;
    await moli.taskRepository.db.run(
      'UPDATE reminder_rules SET next_run_at = ? WHERE id = (SELECT MAX(id) FROM reminder_rules)',
      [iso]
    );
    const result = await moli.toolsRuntime.tick(new Date());
    const shell = await moli.toolsRuntime.getShellSnapshot();
    const ruleRow = await moli.taskRepository.db.get('SELECT next_run_at FROM reminder_rules WHERE id = ?', [moli.__lastRuleId || 1]);
    const occurrences = await moli.taskRepository.db.all('SELECT status FROM reminder_occurrences ORDER BY id DESC');
    const maxRule = await moli.taskRepository.db.get('SELECT id, next_run_at FROM reminder_rules ORDER BY id DESC LIMIT 1');
    return {
      intentCount: result.intents.length,
      queueLength: moli.toolsRuntime.getReminderPopupIntents().length,
      popupExists: Boolean(moli.windowManager.reminderPopupWindow && !moli.windowManager.reminderPopupWindow.isDestroyed()),
      waterCount: shell.today.waterCount,
      growth: shell.today.totalGrowth,
      occurrences: occurrences.map((item) => item.status),
      nextRunAt: maxRule.next_run_at,
      ruleId: maxRule.id
    };
  }, dueIso);
  expect(suppressedTick.intentCount).toBeGreaterThanOrEqual(1);
  expect(suppressedTick.queueLength).toBe(0);
  expect(suppressedTick.popupExists).toBe(false);
  expect(suppressedTick.waterCount).toBe(0);
  expect(suppressedTick.growth).toBe(0);
  expect(suppressedTick.occurrences).toContain('expired');
  expect(new Date(suppressedTick.nextRunAt).getTime()).toBeGreaterThan(Date.now() - 5000);
  expect(suppressedTick.ruleId).toBe(ruleId);

  // 重新打开：不补发被抑制的提醒
  await showSwitch.click();
  await expect(showSwitch).toHaveAttribute('aria-checked', 'true');
  await waitConfig(electronApp, 'showNotifications', true);
  const afterEnable = await electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    await moli.toolsRuntime.tick(new Date());
    const occurrences = await moli.taskRepository.db.all('SELECT status FROM reminder_occurrences ORDER BY id DESC');
    return {
      queueLength: moli.toolsRuntime.getReminderPopupIntents().length,
      popupExists: Boolean(moli.windowManager.reminderPopupWindow && !moli.windowManager.reminderPopupWindow.isDestroyed()),
      expiredCount: occurrences.filter((item) => item.status === 'expired').length,
      pendingCount: occurrences.filter((item) => item.status === 'pending').length
    };
  });
  expect(afterEnable.queueLength).toBe(0);
  expect(afterEnable.popupExists).toBe(false);
  expect(afterEnable.expiredCount).toBeGreaterThanOrEqual(1);
  expect(afterEnable.pendingCount).toBe(0);

  // 未来到期提醒正常投递弹窗，并能被用户确认
  await electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    await moli.taskRepository.db.run(
      'UPDATE reminder_rules SET next_run_at = ? WHERE id = (SELECT MAX(id) FROM reminder_rules)',
      [new Date(Date.now() + 1000).toISOString()]
    );
    await moli.toolsRuntime.tick(new Date(Date.now() + 2000));
  });
  const popup = await findWindow(app, (w) => w.url().includes('reminder-popup'), 15000);
  expect(popup).not.toBeNull();
  await popup.waitForLoadState('domcontentloaded');
  await expect(popup.getByText('健康提醒')).toBeVisible();
  await expect.poll(() => window.evaluate(() => window.__audioPlayCalls), { timeout: 10000 }).toBeGreaterThan(0);
  await popup.getByRole('button', { name: '已喝水' }).click();
  await expect.poll(() => electronApp.evaluate(async () => {
    const shell = await global.__moliTodoApp.toolsRuntime.getShellSnapshot();
    return shell.today.waterCount;
  })).toBe(1);
});

test('关闭通知会清除排队弹窗并关闭弹窗窗口；声音开关独立且手动试听仍可用', async ({ app, window }) => {
  const { electronApp } = app;
  const settings = await openSettings(app, window);
  await stubAudio(window);
  await stubAudio(settings);

  // 先让健康提醒进入排队与弹窗
  await electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    await moli.toolsRuntime.createReminderRule({
      type: 'water',
      intervalMinutes: 60,
      anchorMode: 'created',
      windowStart: '00:00',
      windowEnd: '23:59',
      weekdays: []
    });
    await moli.taskRepository.db.run(
      'UPDATE reminder_rules SET next_run_at = ? WHERE id = (SELECT MAX(id) FROM reminder_rules)',
      [new Date(Date.now() - 1000).toISOString()]
    );
    await moli.toolsRuntime.tick(new Date());
  });
  const popup = await findWindow(app, (w) => w.url().includes('reminder-popup'), 15000);
  expect(popup).not.toBeNull();
  expect(await electronApp.evaluate(() => global.__moliTodoApp.toolsRuntime.getReminderPopupIntents().length)).toBeGreaterThan(0);

  // 关闭开关：排队被清空、弹窗关闭、记录标记过期
  const showSwitch = settings.getByRole('switch', { name: '显示通知' });
  await showSwitch.click();
  await waitConfig(electronApp, 'showNotifications', false);
  await expect.poll(() => electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    const occurrences = await moli.taskRepository.db.all('SELECT status FROM reminder_occurrences ORDER BY id DESC');
    return {
      queueLength: moli.toolsRuntime.getReminderPopupIntents().length,
      popupOpen: Boolean(moli.windowManager.reminderPopupWindow && !moli.windowManager.reminderPopupWindow.isDestroyed()),
      expired: occurrences.length > 0 && occurrences.every((item) => item.status === 'expired')
    };
  })).toEqual({ queueLength: 0, popupOpen: false, expired: true });

  // 手动试听是主动操作：通知关闭时仍可播放（音效开关开启）
  await settings.getByRole('button', { name: '试听' }).click();
  await expect.poll(() => settings.evaluate(() => window.__audioPlayCalls)).toBeGreaterThan(0);

  // 打开通知、关闭音效：提醒仍显示但主窗口不播放提示音
  await showSwitch.click();
  await waitConfig(electronApp, 'showNotifications', true);
  const soundSwitch = settings.getByRole('switch', { name: '通知音效' });
  await soundSwitch.click();
  await expect(soundSwitch).toHaveAttribute('aria-checked', 'false');
  await waitConfig(electronApp, 'notificationSound.enabled', false);
  await stubAudio(window);
  await stubAudio(settings);

  const [taskId] = await seedTasks(electronApp, [{ content: '静音仍显示的提醒' }]);
  const delivered = await electronApp.evaluate(async ({}, id) => {
    const moli = global.__moliTodoApp;
    const task = await moli.taskService.getTaskById(id);
    moli.ipcHandlers.handleTaskReminder(task);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return {
      hasWindow: moli.windowManager.floatingTaskWindows.has(id)
    };
  }, taskId);
  expect(delivered.hasWindow).toBe(true);
  await window.waitForTimeout(500);
  expect(await window.evaluate(() => window.__audioPlayCalls)).toBe(0);
  const floating = await findWindow(app, (w) => w.url().includes('floating-task'), 15000);
  expect(floating).not.toBeNull();

  // 打开音效后同样路径会产生提示音播放
  await soundSwitch.click();
  await waitConfig(electronApp, 'notificationSound.enabled', true);
  await stubAudio(window);
  await stubAudio(settings);
  const secondTaskId = await seedTasks(electronApp, [{ content: '有声提醒任务' }]);
  await electronApp.evaluate(async ({}, id) => {
    const moli = global.__moliTodoApp;
    const task = await moli.taskService.getTaskById(id);
    moli.ipcHandlers.handleTaskReminder(task);
  }, secondTaskId[0]);
  await expect.poll(() => window.evaluate(() => window.__audioPlayCalls), { timeout: 10000 }).toBeGreaterThan(0);
});

test('通知偏好跨重启持久化并在新页面反映', async ({ app, window }) => {
  const { electronApp, userDataDir } = app;
  const settings = await openSettings(app, window);
  const showSwitch = settings.getByRole('switch', { name: '显示通知' });
  const soundSwitch = settings.getByRole('switch', { name: '通知音效' });
  await showSwitch.click();
  await waitConfig(electronApp, 'showNotifications', false);
  await soundSwitch.click();
  await waitConfig(electronApp, 'notificationSound.enabled', false);

  await electronApp.close().catch(() => {});
  const relaunched = await _electron.launch({
    args: ['.'],
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_ENV: 'test', MOLI_E2E_USER_DATA: userDataDir }
  });
  try {
    let page = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      page = relaunched.windows().find((w) => w.url().includes('task-manager'));
      if (page) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!page) throw new Error('重启后未找到任务管理窗口');
    await page.waitForSelector('.task-manager, .today-overview', { timeout: 30000 });
    await page.getByRole('button', { name: '设置' }).click();
    let reopened = null;
    const settingsDeadline = Date.now() + 30000;
    while (Date.now() < settingsDeadline) {
      reopened = relaunched.windows().find((w) => w.url().includes('settings'));
      if (reopened) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!reopened) throw new Error('重启后未找到设置窗口');
    await reopened.waitForSelector('.setting-main-container', { timeout: 30000 });
    await expect(reopened.getByRole('switch', { name: '显示通知' })).toHaveAttribute('aria-checked', 'false');
    await expect(reopened.getByRole('switch', { name: '通知音效' })).toHaveAttribute('aria-checked', 'false');
    expect(await relaunched.evaluate(() => {
      const store = global.__moliTodoApp.windowManager.configStore;
      return {
        showNotifications: store.get('showNotifications'),
        soundEnabled: store.get('notificationSound.enabled')
      };
    })).toEqual({ showNotifications: false, soundEnabled: false });
  } finally {
    await relaunched.close().catch(() => {});
  }
});
