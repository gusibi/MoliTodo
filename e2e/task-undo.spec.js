const { test, expect, seedTasks } = require('./fixtures');

/**
 * issue #20：任务软删除撤回反馈、边界情况与各删除入口。
 * 全部使用隔离 Electron 用户目录与临时 SQLite。
 */

function localKey(date) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function waitForApp(page) {
  await page.waitForSelector('.task-manager, .today-overview', { timeout: 45000 });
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

const feedback = (page) => page.locator('[data-task-undo-feedback]');

async function deleteFromTodayWithConfirm(window, content) {
  const row = window.locator('.today-task-row', { hasText: content });
  await expect(row).toBeVisible();
  await row.click({ button: 'right' });
  await window.getByRole('menu').getByRole('menuitem', { name: '删除任务' }).click();
  const dialog = window.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(window.getByRole('alertdialog')).toHaveCount(0);
}

async function taskByContent(electronApp, content) {
  return electronApp.evaluate(async ({}, text) => {
    const moli = global.__moliTodoApp;
    const all = await moli.taskService.getAllTasks();
    const deleted = await moli.taskService.getDeletedTasks();
    const found = all.find((task) => task.content === text) || deleted.find((task) => task.content === text);
    return found ? { id: found.id, deletedAt: found.deletedAt || null } : null;
  }, content);
}

test('Today 删除撤回：非模态反馈、键盘撤回、焦点恢复与提醒重新调度', async ({ app, window }) => {
  const { electronApp } = app;
  const reminderAt = new Date(Date.now() + 3600 * 1000);
  const task = await electronApp.evaluate(async ({}, payload) => {
    const moli = global.__moliTodoApp;
    const created = await moli.taskService.createTaskInList(
      '今天撤回任务',
      0,
      payload.reminderAt,
      { dueDate: payload.today }
    );
    moli.notificationService.scheduleTaskReminder(created, (reminded) => {
      moli.ipcHandlers.handleTaskReminder(reminded);
    });
    return { id: created.id, reminderTime: created.reminderTime };
  }, { reminderAt: reminderAt.toISOString(), today: localKey(new Date()) });
  await window.reload();
  await waitForApp(window);
  await expect(window.locator('.today-overview')).toBeVisible();

  await deleteFromTodayWithConfirm(window, '今天撤回任务');
  const toast = feedback(window);
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('已移入垃圾桶');
  await expect(toast.getByRole('button', { name: '撤回', exact: true })).toBeVisible();
  await window.screenshot({ path: 'screenshots/issue20/undo-feedback.png' });

  expect(await electronApp.evaluate(async ({}, id) => {
    const moli = global.__moliTodoApp;
    return {
      deleted: (await moli.taskService.getDeletedTasks()).some((task) => task.id === id),
      scheduled: moli.notificationService.scheduledJobs.has(id)
    };
  }, task.id)).toEqual({ deleted: true, scheduled: false });

  // 键盘聚焦撤回按钮后按 Enter 恢复任务并重新调度有效提醒
  const undoBtn = toast.getByRole('button', { name: '撤回', exact: true });
  await undoBtn.focus();
  await expect(undoBtn).toBeFocused();
  await window.keyboard.press('Enter');
  await expect(toast).toHaveCount(0);
  await expect(window.locator('.today-task-row', { hasText: '今天撤回任务' })).toBeVisible();
  expect(await electronApp.evaluate(async ({}, id) => {
    const moli = global.__moliTodoApp;
    return {
      active: (await moli.taskService.getAllTasks()).some((task) => task.id === id),
      scheduled: moli.notificationService.scheduledJobs.has(id)
    };
  }, task.id)).toEqual({ active: true, scheduled: true });

  // 关闭反馈时若焦点在反馈内，应回到外部有效控件而不是停留在 body
  await deleteFromTodayWithConfirm(window, '今天撤回任务');
  await expect(toast).toBeVisible();
  const undoFocusBefore = await window.evaluate(() => {
    const add = document.querySelector('.agenda-floating-add button');
    if (add) add.focus();
    return document.activeElement === add;
  });
  expect(undoFocusBefore).toBe(true);
  const undoButton = toast.getByRole('button', { name: '撤回', exact: true });
  await undoButton.focus();
  await expect(undoButton).toBeFocused();
  await toast.getByRole('button', { name: '关闭撤回提示' }).click();
  await expect(toast).toHaveCount(0);
  const focusedAfterDismiss = await window.evaluate(() => ({
    isAddButton: document.activeElement === document.querySelector('.agenda-floating-add button'),
    isBody: document.activeElement === document.body,
    inFeedback: Boolean(document.activeElement?.closest?.('[data-task-undo-feedback]'))
  }));
  expect(focusedAfterDismiss.inFeedback).toBe(false);
  expect(focusedAfterDismiss.isBody).toBe(false);
  expect(focusedAfterDismiss.isAddButton).toBe(true);
  expect(await electronApp.evaluate(async ({}, id) => {
    return (await global.__moliTodoApp.taskService.getDeletedTasks()).some((task) => task.id === id);
  }, task.id)).toBe(true);
});

test('编辑器、看板、清单行与月视图删除均可撤回', async ({ app, window }) => {
  const { electronApp } = app;
  const today = localKey(new Date());
  await seedTasks(electronApp, [
    { content: '编辑器撤回任务', status: 'todo' },
    { content: '看板撤回任务', status: 'todo' },
    { content: '清单行撤回任务', status: 'done' },
    { content: '月视图撤回任务', status: 'done', dueDate: today }
  ]);
  await window.reload();
  await waitForApp(window);
  const toast = feedback(window);

  // 编辑器删除入口
  await window.getByRole('navigation').getByRole('button', { name: /全部/ }).click();
  await window.locator('.flat-task-item', { hasText: '编辑器撤回任务' }).click();
  await expect(window.locator('.task-edit-vertical')).toBeVisible();
  await window.getByRole('button', { name: '删除任务' }).last().click();
  await window.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(window.locator('.flat-task-item', { hasText: '编辑器撤回任务' })).toBeVisible();

  // 看板删除入口
  await window.getByRole('button', { name: '看板视图', exact: true }).click();
  const card = window.locator('.kanban-card', { hasText: '看板撤回任务' });
  await expect(card).toBeVisible();
  await card.click({ button: 'right' });
  await window.locator('.context-menu-item-danger').click();
  await window.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(window.locator('.kanban-card', { hasText: '看板撤回任务' })).toBeVisible();

  // 清单已完成行删除入口
  await window.getByRole('button', { name: '列表视图', exact: true }).click();
  await window.getByRole('navigation').getByRole('button', { name: /已完成/ }).click();
  const doneRow = window.locator('.flat-task-item', { hasText: '清单行撤回任务' });
  await expect(doneRow).toBeVisible();
  await doneRow.getByRole('button', { name: '删除任务' }).click();
  await window.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(doneRow).toBeVisible();

  // 月视图已完成任务删除入口（月视图仅在全部/计划中分类提供）
  await window.getByRole('navigation').getByRole('button', { name: /全部/ }).click();
  const showCompleted = window.locator('.task-manager-action-btn[title="显示已完成任务"]');
  if (await showCompleted.count()) {
    await showCompleted.click();
  } else {
    await window.getByRole('button', { name: '显示已完成任务' }).click();
  }
  await window.getByRole('button', { name: '月视图', exact: true }).click();
  const monthRow = window.locator('.flat-task-item', { hasText: '月视图撤回任务' }).first();
  await expect(monthRow).toBeVisible();
  await monthRow.getByRole('button', { name: '删除任务' }).click();
  await window.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(window.locator('.flat-task-item', { hasText: '月视图撤回任务' }).first()).toBeVisible();
});

test('悬浮面板连续删除互不干扰，撤回保持面板可见与置顶，垃圾桶恢复仍可用', async ({ app, window }) => {
  const { electronApp } = app;
  await waitForApp(window);
  await electronApp.evaluate(() => global.__moliTodoApp.windowManager.createTaskPanel());
  const panel = await findWindow(app, (w) => w.url().includes('task-panel'));
  expect(panel).not.toBeNull();
  await panel.waitForSelector('.task-panel-container', { timeout: 30000 });

  await panel.locator('.task-panel-input').fill('面板连续任务一');
  await panel.locator('.task-panel-input').press('Enter');
  await panel.locator('.task-panel-input').fill('面板连续任务二');
  await panel.locator('.task-panel-input').press('Enter');
  await expect(panel.locator('.task-panel-card', { hasText: '面板连续任务一' })).toBeVisible();

  const rowOne = panel.locator('.task-panel-card', { hasText: '面板连续任务一' });
  await rowOne.click({ button: 'right' });
  await panel.locator('.context-menu-item', { hasText: '删除任务' }).click();
  await expect(rowOne).toHaveCount(0);

  const toast = feedback(panel);
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('已移入垃圾桶');
  await panel.waitForTimeout(250);
  await panel.screenshot({ path: 'screenshots/issue20/undo-feedback-panel.png' });

  // 反馈显示期间鼠标离开不应立即隐藏面板
  await panel.locator('.task-panel-container').dispatchEvent('mouseleave');
  await panel.waitForTimeout(500);
  expect(await electronApp.evaluate(() => {
    const w = global.__moliTodoApp.windowManager.taskPanelWindow;
    return w && !w.isDestroyed() ? { visible: w.isVisible(), pinned: w.isAlwaysOnTop() } : null;
  })).toEqual({ visible: true, pinned: true });

  // 连续删除第二个任务：新撤回只绑定第二个任务
  const rowTwo = panel.locator('.task-panel-card', { hasText: '面板连续任务二' });
  await rowTwo.click({ button: 'right' });
  await panel.locator('.context-menu-item', { hasText: '删除任务' }).click();
  await expect(rowTwo).toHaveCount(0);
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('已移入垃圾桶');
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(panel.locator('.task-panel-card', { hasText: '面板连续任务二' })).toBeVisible();
  await expect(panel.locator('.task-panel-card', { hasText: '面板连续任务一' })).toHaveCount(0);

  // 第一个任务仍在垃圾桶，仍可从垃圾桶恢复
  await panel.locator('.task-panel-dropdown-trigger').click();
  await panel.locator('.dropdown-item', { hasText: '垃圾桶' }).click();
  const trashRow = panel.locator('.task-panel-card', { hasText: '面板连续任务一' });
  await expect(trashRow).toBeVisible();
  await trashRow.hover();
  await trashRow.locator('.task-action-btn.restore').click();
  await expect(trashRow).toHaveCount(0);
  const rows = await electronApp.evaluate(async () => {
    const tasks = await global.__moliTodoApp.taskService.getAllTasks();
    return tasks.map((task) => task.content).filter((text) => text.startsWith('面板连续任务')).sort();
  });
  expect(rows).toEqual(['面板连续任务一', '面板连续任务二']);
  expect(await electronApp.evaluate(() => {
    const w = global.__moliTodoApp.windowManager.taskPanelWindow;
    return w && !w.isDestroyed() ? { visible: w.isVisible(), pinned: w.isAlwaysOnTop() } : null;
  })).toEqual({ visible: true, pinned: true });
});

test('永久删除、过期、恢复失败重试与重复撤回给出准确结果', async ({ app, window }) => {
  const { electronApp } = app;
  const today = localKey(new Date());
  await seedTasks(electronApp, [
    { content: '永久删除撤回任务', dueDate: today },
    { content: '过期撤回任务', dueDate: today },
    { content: '失败重试撤回任务', dueDate: today }
  ]);
  await window.reload();
  await waitForApp(window);
  await expect(window.locator('.today-overview')).toBeVisible();
  const toast = feedback(window);

  // 永久删除目标：撤回提示明确，不可重试
  await deleteFromTodayWithConfirm(window, '永久删除撤回任务');
  await expect(toast).toBeVisible();
  const purgeTarget = await taskByContent(electronApp, '永久删除撤回任务');
  expect(purgeTarget).not.toBeNull();
  await electronApp.evaluate(async ({}, id) => {
    await global.__moliTodoApp.taskService.purgeTask(id);
  }, purgeTarget.id);
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toContainText('任务已被永久删除，无法恢复');
  await expect(toast.getByRole('button', { name: '撤回', exact: true })).toHaveCount(0);
  await toast.getByRole('button', { name: '关闭撤回提示' }).click();
  await expect(toast).toHaveCount(0);

  // 过期：说明仍在垃圾桶中，不恢复任务
  await deleteFromTodayWithConfirm(window, '过期撤回任务');
  await expect(toast).toBeVisible();
  const expiredTask = await taskByContent(electronApp, '过期撤回任务');
  expect(expiredTask?.deletedAt).not.toBeNull();
  await electronApp.evaluate(async ({}, taskId) => {
    const service = global.__moliTodoApp.ipcHandlers.getTaskUndoService();
    for (const record of service.tokens.values()) {
      if (record.taskIds.has(taskId)) {
        record.expiresAt = Date.now() - 1000;
      }
    }
  }, expiredTask.id);
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toContainText('撤回已过期，任务仍在垃圾桶中，可从垃圾桶恢复');
  await expect(toast.getByRole('button', { name: '撤回', exact: true })).toHaveCount(0);
  await toast.getByRole('button', { name: '关闭撤回提示' }).click();
  await expect(toast).toHaveCount(0);
  expect(await electronApp.evaluate(async ({}, id) => {
    const moli = global.__moliTodoApp;
    return {
      active: (await moli.taskService.getAllTasks()).some((task) => task.id === id),
      deleted: (await moli.taskService.getDeletedTasks()).some((task) => task.id === id)
    };
  }, expiredTask.id)).toEqual({ active: false, deleted: true });

  // 恢复失败：保留可重试按钮，重试成功；重复撤回同一令牌不再恢复
  await deleteFromTodayWithConfirm(window, '失败重试撤回任务');
  await expect(toast).toBeVisible();
  const retryTask = await taskByContent(electronApp, '失败重试撤回任务');
  const token = await electronApp.evaluate(({}) => {
    const service = global.__moliTodoApp.ipcHandlers.getTaskUndoService();
    return [...service.tokens.keys()].at(-1);
  });
  await electronApp.evaluate(() => {
    const moli = global.__moliTodoApp;
    const original = moli.taskService.restoreTask.bind(moli.taskService);
    global.__restoreOriginal = original;
    let failed = false;
    moli.taskService.restoreTask = async (taskId) => {
      if (!failed) {
        failed = true;
        throw new Error('E2E 注入撤回失败');
      }
      return original(taskId);
    };
  });
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toContainText('撤回失败，请重试');
  await expect(toast.getByRole('button', { name: '撤回', exact: true })).toBeVisible();
  await electronApp.evaluate(() => {
    global.__moliTodoApp.taskService.restoreTask = global.__restoreOriginal;
  });
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(window.locator('.today-task-row', { hasText: '失败重试撤回任务' })).toBeVisible();

  const duplicateUndo = await window.evaluate((value) => window.electronAPI.tasks.undoDelete(value), token);
  expect(duplicateUndo.success).toBe(false);
  expect(duplicateUndo.code).toBe('already_used');
  expect(await electronApp.evaluate(async ({}, id) => {
    const tasks = await global.__moliTodoApp.taskService.getAllTasks();
    return tasks.filter((task) => task.id === id).length;
  }, retryTask.id)).toBe(1);
});

test('已完成批量删除支持整体撤回；部分失败只撤回成功项并保留失败上下文', async ({ app, window }) => {
  const { electronApp } = app;
  const [firstId, secondId] = await seedTasks(electronApp, [
    { content: '批量撤回甲', status: 'done' },
    { content: '批量撤回乙', status: 'done' }
  ]);
  await window.reload();
  await waitForApp(window);
  await window.evaluate(() => {
    const channel = new BroadcastChannel('theme-sync');
    channel.postMessage({ type: 'theme-change', theme: 'dark' });
    channel.close();
  });
  await expect(window.locator('html')).toHaveClass(/dark/);
  await window.getByRole('navigation').getByRole('button', { name: /已完成/ }).click();
  const toast = feedback(window);

  const selectBtn = window.locator('.flat-task-group-select-btn').first();
  await selectBtn.click();
  await selectBtn.click();
  const deleteBtn = window.locator('.flat-task-group-delete-btn').first();
  await deleteBtn.click();
  await window.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('（2 个任务）');
  await expect(window.getByRole('alertdialog')).toHaveCount(0);
  await window.waitForTimeout(300);
  await window.screenshot({ path: 'screenshots/issue20/undo-feedback-dark.png' });
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await expect(window.locator('.flat-task-item', { hasText: '批量撤回甲' })).toBeVisible();
  await expect(window.locator('.flat-task-item', { hasText: '批量撤回乙' })).toBeVisible();
  expect((await electronApp.evaluate(async () => (await global.__moliTodoApp.taskService.getAllTasks()).map((task) => task.id))).sort())
    .toEqual([firstId, secondId].sort());

  // 部分失败：只删除成功项，对话框保留错误与重试上下文，撤回只恢复成功项
  await electronApp.evaluate(async ({}, failId) => {
    const moli = global.__moliTodoApp;
    const original = moli.taskService.deleteTask.bind(moli.taskService);
    global.__batchDeleteOriginal = original;
    moli.taskService.deleteTask = async (taskId) => {
      if (taskId === failId) throw new Error('注入批量失败');
      return original(taskId);
    };
  }, firstId);
  await window.locator('.flat-task-group-select-btn').first().click();
  await window.locator('.flat-task-group-select-btn').first().click();
  await window.locator('.flat-task-group-delete-btn').first().click();
  await window.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
  const dialog = window.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('已删除 1 个任务');
  await expect(dialog.getByRole('alert')).toContainText('注入批量失败');
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('已移入垃圾桶');
  // 实际只软删除一个任务
  expect(await electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    const all = await moli.taskService.getAllTasks();
    const deleted = await moli.taskService.getDeletedTasks();
    return { active: all.map((task) => task.id).sort(), deleted: deleted.map((task) => task.id) };
  })).toEqual({ active: [firstId], deleted: [secondId] });
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(toast).toContainText('已移入垃圾桶');
  await toast.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(toast).toHaveCount(0);
  await electronApp.evaluate(() => {
    global.__moliTodoApp.taskService.deleteTask = global.__batchDeleteOriginal;
  });
  expect(await electronApp.evaluate(async () => {
    const moli = global.__moliTodoApp;
    const all = await moli.taskService.getAllTasks();
    const deleted = await moli.taskService.getDeletedTasks();
    return { active: all.map((task) => task.id).sort(), deleted: deleted.map((task) => task.id) };
  })).toEqual({ active: [firstId, secondId].sort(), deleted: [] });
});
