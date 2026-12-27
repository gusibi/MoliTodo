const { test, expect, seedTasks } = require('./fixtures');

test('连续切换以最后一次操作为准，减少动态效果下仍可切换与展开', async ({ app, window }) => {
  await seedTasks(app.electronApp, [{ content: '连续切换 Long task title' }]);
  await window.reload();
  await window.getByRole('navigation').getByRole('button', { name: /全部/ }).click();
  const view = (name) => window.getByRole('button', { name, exact: true });
  await view('看板视图').click();
  await view('月视图').click();
  await view('列表视图').click();
  const row = window.locator('.flat-task-item', { hasText: '连续切换' });
  await expect(row).toBeVisible();
  await expect(window.locator('.kanban-board, .monthly-view')).toHaveCount(0);

  await window.emulateMedia({ reducedMotion: 'reduce' });
  await view('看板视图').click();
  const card = window.locator('.kanban-card', { hasText: '连续切换' });
  await card.press('Enter');
  await expect(window.locator('.kanban-edit-panel-container')).toBeVisible();
  const activeMotion = await window.evaluate(() => document.getAnimations()
    .filter((animation) => animation.playState === 'running')
    .map((animation) => animation.animationName || animation.transitionProperty));
  expect(activeMotion).toEqual([]);
});
