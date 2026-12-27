const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SqliteTaskRepository = require('../src/infrastructure/persistence/sqlite-task-repository');
const ToolsRuntime = require('../src/main/tools-runtime');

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

function makeClock(startIso = '2026-10-21T00:40:00.000Z') {
  let current = new Date(startIso);
  return {
    now: () => new Date(current),
    setNow(value) {
      current = new Date(value);
    },
    localDate(instant) {
      return new Date(new Date(instant).getTime() + 480 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
    },
    tzOffset() {
      return 480;
    }
  };
}

async function setup(t, { showNotifications = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'molitodo-notification-toggle-'));
  const repo = new SqliteTaskRepository(path.join(dir, 'tasks.db'));
  await repo.initialize();

  const config = { showNotifications, 'tools.autoPlace': true };
  const configStore = {
    get(key, defaultValue) {
      return Object.prototype.hasOwnProperty.call(config, key) ? config[key] : defaultValue;
    },
    set(key, value) {
      config[key] = value;
    }
  };
  const shown = [];
  const calls = { popupClosed: 0, sound: 0, focusCompleted: 0, broadcasts: 0 };
  const windowManager = {
    configStore,
    showReminderPopup(intents) {
      shown.push(intents);
    },
    closeReminderPopup() {
      calls.popupClosed++;
    },
    playNotificationSound() {
      calls.sound++;
    },
    notifyFocusCompleted() {
      calls.focusCompleted++;
    },
    broadcastToolsUpdated() {
      calls.broadcasts++;
    }
  };
  const clock = makeClock();
  const runtime = new ToolsRuntime({
    db: repo.db,
    windowManager,
    clock,
    tickIntervalMs: 60 * 60 * 1000
  });
  await runtime.initialize();

  t.after(async () => {
    runtime.dispose();
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { db: repo.db, clock, runtime, shown, calls, config, configStore };
}

async function createDueRule(runtime, type = 'water') {
  return runtime.createReminderRule({
    type,
    intervalMinutes: 60,
    anchorMode: 'created',
    windowStart: '09:00',
    windowEnd: '18:00',
    weekdays: []
  });
}

test('disabled notifications suppress health reminder popups, sounds and fake responses', async (t) => {
  const { clock, runtime, shown, calls, config } = await setup(t, { showNotifications: false });
  const rule = await createDueRule(runtime);

  clock.setNow('2026-10-21T01:40:10.000Z');
  const ticked = await runtime.tick();
  assert.equal(ticked.intents.length, 1);
  assert.equal(shown.length, 0);
  assert.equal(calls.sound, 0);
  assert.equal(runtime.getReminderPopupIntents().length, 0);

  const occurrenceId = ticked.intents[0].occurrence.id;
  const occurrence = await runtime.reminderRepository.findOccurrenceById(occurrenceId);
  assert.equal(occurrence.status, 'expired');

  // 规则继续按领域规则前进，但没有伪造用户响应或成长记录
  const afterRule = await runtime.reminderRepository.findRuleById(rule.id);
  assert.ok(afterRule.nextRunAt);
  assert.ok(new Date(afterRule.nextRunAt).getTime() > new Date('2026-10-21T01:40:10.000Z').getTime());
  const shell = await runtime.getShellSnapshot();
  assert.equal(shell.today.waterCount, 0);
  assert.equal(shell.today.totalGrowth, 0);
  assert.equal((await runtime.getHealthView()).pendingOccurrences?.length || 0, 0);

  // 重新打开后只处理未来到期提醒，不补发抑制期间的提醒
  config.showNotifications = true;
  await runtime.tick();
  assert.equal(shown.length, 0);
  assert.equal(runtime.getReminderPopupIntents().length, 0);

  clock.setNow('2026-10-21T02:40:10.000Z');
  const futureTick = await runtime.tick();
  assert.ok(futureTick.intents.length >= 1);
  assert.equal(shown.length, 1);
  assert.equal(calls.sound, 1);
  assert.notEqual(shown[0][0].occurrenceId, occurrenceId);
});

test('turning notifications off clears queued popups and closes the popup window', async (t) => {
  const { clock, runtime, shown, calls, config } = await setup(t);
  await createDueRule(runtime, 'water');
  await createDueRule(runtime, 'stand');

  clock.setNow('2026-10-21T01:40:10.000Z');
  const ticked = await runtime.tick();
  assert.equal(ticked.intents.length, 2);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].length, 2);
  assert.equal(runtime.getReminderPopupIntents().length, 2);

  config.showNotifications = false;
  await runtime.handleNotificationToggle(false, clock.now());
  assert.equal(runtime.getReminderPopupIntents().length, 0);
  assert.ok(calls.popupClosed >= 1);
  for (const intent of ticked.intents) {
    const occurrence = await runtime.reminderRepository.findOccurrenceById(intent.occurrence.id);
    assert.equal(occurrence.status, 'expired');
  }

  // 已清除的排队提示不会在重新打开后补发
  config.showNotifications = true;
  clock.setNow('2026-10-21T01:41:00.000Z');
  await runtime.tick();
  assert.equal(runtime.getReminderPopupIntents().length, 0);
  assert.equal(shown.length, 1);
});

test('focus completion delivery respects notifications while focus state still advances', async (t) => {
  const { clock, runtime, calls, config } = await setup(t, { showNotifications: false });
  await runtime.startFocus({ plannedMinutes: 15 });
  clock.setNow('2026-10-21T01:55:10.000Z');
  const completed = await runtime.tickFocus();
  assert.equal(completed.completed, true);
  assert.equal(calls.focusCompleted, 0);
  assert.equal(calls.sound, 0);
  const shell = await runtime.getShellSnapshot();
  assert.equal(shell.focus.phase, 'break');
  assert.equal(shell.today.focusCount, 1);

  // 重新打开不影响已完成的抑制结果；未来正常完成会正常投递
  config.showNotifications = true;
  await runtime.skipFocusBreak();
  await runtime.startFocus({ plannedMinutes: 15 });
  clock.setNow('2026-10-21T02:10:20.000Z');
  const second = await runtime.tickFocus();
  assert.equal(second.completed, true);
  assert.equal(calls.focusCompleted, 1);
});
