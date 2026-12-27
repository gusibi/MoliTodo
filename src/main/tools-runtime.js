const { createClock } = require('./clock');
const ReminderPopupPresenter = require('./reminder-popup-presenter');
const SqliteActivityRepository = require('../infrastructure/persistence/sqlite-activity-repository');
const SqliteGardenRepository = require('../infrastructure/persistence/sqlite-garden-repository');
const SqliteReminderRepository = require('../infrastructure/persistence/sqlite-reminder-repository');
const SqliteFocusRepository = require('../infrastructure/persistence/sqlite-focus-repository');
const ToolsUseCases = require('../application/tools-use-cases');
const ReminderUseCases = require('../application/reminder-use-cases');
const GardenUseCases = require('../application/garden-use-cases');
const RewardUseCases = require('../application/reward-use-cases');
const FocusUseCases = require('../application/focus-use-cases');
const PlacementUseCases = require('../application/placement-use-cases');
const ToolsDataPort = require('../application/tools-data-port');
const ToolsReadModel = require('../application/tools-read-model');
const { waitForRestore } = require('../application/restore-lock');

/**
 * 主进程工具域运行时：装配仓储/用例，初始化花园，并按 20 秒心跳推进提醒。
 */
class ToolsRuntime {
  constructor({ db, windowManager, clock = createClock(), tickIntervalMs = 20 * 1000 }) {
    this.db = db;
    this.windowManager = windowManager;
    this.clock = clock;
    this.tickIntervalMs = tickIntervalMs;
    this.timer = null;
    this.focusTimer = null;
    this.tickInFlight = false;
    this.focusTickInFlight = false;
    this.focusPausedForSleep = false;
    // 专注完成后的待确认通知：保留到用户点击「进入休息」或开始下一轮。
    this.focusNotice = null;
    this.autoPlace = windowManager?.configStore?.get?.('tools.autoPlace', true) ?? true;

    this.activityRepository = new SqliteActivityRepository(db);
    this.gardenRepository = new SqliteGardenRepository(db);
    this.reminderRepository = new SqliteReminderRepository(db);
    this.focusRepository = new SqliteFocusRepository(db);
    this.toolsUseCases = new ToolsUseCases({
      db,
      clock,
      activityRepository: this.activityRepository,
      gardenRepository: this.gardenRepository
    });
    this.reminderUseCases = new ReminderUseCases({
      db,
      clock,
      reminderRepository: this.reminderRepository,
      toolsUseCases: this.toolsUseCases
    });
    this.gardenUseCases = new GardenUseCases({ db, clock, gardenRepository: this.gardenRepository });
    this.rewardUseCases = new RewardUseCases({ db, clock, gardenRepository: this.gardenRepository });
    this.focusUseCases = new FocusUseCases({
      db,
      clock,
      focusRepository: this.focusRepository,
      toolsUseCases: this.toolsUseCases
    });
    this.placementUseCases = new PlacementUseCases({
      db,
      clock,
      gardenRepository: this.gardenRepository
    });
    this.dataPort = new ToolsDataPort({
      db,
      clock,
      gardenUseCases: this.gardenUseCases
    });
    this.readModel = new ToolsReadModel({
      clock,
      activityRepository: this.activityRepository,
      gardenRepository: this.gardenRepository,
      focusRepository: this.focusRepository,
      reminderRepository: this.reminderRepository,
      growthPolicy: this.toolsUseCases.growthPolicy,
      getAutoPlace: () => this.autoPlace
    });
    this.popupPresenter = new ReminderPopupPresenter({
      windowManager,
      reminderUseCases: this.reminderUseCases,
      clock,
      onUpdated: () => this.broadcastToolsUpdated(),
      onShown: () => {
        if (this.isNotificationsEnabled() && windowManager && typeof windowManager.playNotificationSound === 'function') {
          windowManager.playNotificationSound();
        }
      }
    });
  }

  async initialize() {
    const garden = await this.gardenUseCases.initializeGarden(this.clock.now());
    if (garden.initialized) {
      await this.placementUseCases.autoPlace({ now: this.clock.now() });
    }
    await this.focusUseCases.interruptActive(this.clock.now());
    await this.reminderUseCases.rescheduleMissing(this.clock.now());
    await this.tick();
    const pending = await this.reminderUseCases.resumePending(this.clock.now());
    await this.deliverReminderIntents(pending, this.clock.now());
    await this.tickFocus();
    this.syncFocusHeartbeat();
    this.start();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((error) => {
        console.error('健康提醒心跳失败:', error);
      });
    }, this.tickIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  /**
   * 专注心跳只在有进行中的会话（含休息阶段）时运行，
   * 避免 2 秒一次的 SQLite 写事务在空闲时无谓空转。
   */
  _setFocusHeartbeat(active) {
    if (active && !this.focusTimer) {
      this.focusTimer = setInterval(() => {
        this.tickFocus().catch((error) => {
          console.error('专注心跳失败:', error);
        });
      }, 2000);
      if (this.focusTimer.unref) this.focusTimer.unref();
    } else if (!active && this.focusTimer) {
      clearInterval(this.focusTimer);
      this.focusTimer = null;
    }
  }

  async syncFocusHeartbeat() {
    await waitForRestore();
    try {
      const active = await this.focusRepository.findActiveSession();
      this._setFocusHeartbeat(Boolean(active && active.status === 'running'));
    } catch (error) {
      console.warn('同步专注心跳状态失败:', error.message);
    }
  }

  dispose() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.focusTimer) {
      clearInterval(this.focusTimer);
      this.focusTimer = null;
    }
    this.popupPresenter.dispose();
  }

  broadcastToolsUpdated() {
    if (this.windowManager && typeof this.windowManager.broadcastToolsUpdated === 'function') {
      this.windowManager.broadcastToolsUpdated();
    }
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

  async suppressReminderIntents(intents = [], now = this.clock.now()) {
    let suppressed = 0;
    for (const intent of intents) {
      const occurrenceId = intent?.occurrence?.id;
      if (!occurrenceId) continue;
      try {
        await this.reminderUseCases.expireOccurrence(occurrenceId, now);
        suppressed++;
      } catch (error) {
        console.error('抑制健康提醒失败:', error);
      }
    }
    return suppressed;
  }

  async deliverReminderIntents(intents = [], now = this.clock.now()) {
    if (!intents || intents.length === 0) return false;
    if (!this.isNotificationsEnabled()) {
      await this.suppressReminderIntents(intents, now);
      return false;
    }
    await this.popupPresenter.present(intents);
    return true;
  }

  async handleNotificationToggle(enabled, now = this.clock.now()) {
    await waitForRestore();
    if (enabled !== false) return;
    const queued = this.popupPresenter.queue ? [...this.popupPresenter.queue] : [];
    for (const intent of queued) {
      const occurrenceId = intent?.occurrence?.id;
      if (!occurrenceId) continue;
      try {
        await this.reminderUseCases.expireOccurrence(occurrenceId, now);
      } catch (error) {
        console.error('清除排队健康提醒失败:', error);
      }
    }
    this.popupPresenter.reset();
    this.broadcastToolsUpdated();
  }

  async tick(now = this.clock.now()) {
    await waitForRestore();
    if (this.tickInFlight) return null;
    this.tickInFlight = true;
    try {
      const result = await this.reminderUseCases.tick(now);
      await this.deliverReminderIntents(result.intents, now);
      if (result.intents.length > 0 || result.cleaned > 0) {
        this.broadcastToolsUpdated();
      }
      return result;
    } finally {
      this.tickInFlight = false;
    }
  }

  async tickFocus(now = this.clock.now()) {
    await waitForRestore();
    if (this.focusTickInFlight) return null;
    this.focusTickInFlight = true;
    try {
      const result = await this.focusUseCases.tick(now);
      if (result.completed || result.breakCompleted) {
        if (result.completed) {
          const completedAt = this.clock.now().toISOString();
          this.focusNotice = {
            sessionId: result.completedSession?.id ?? null,
            completedAt,
            minutes: Math.max(
              1,
              Math.round((result.completedSession?.plannedSeconds || 0) / 60)
            )
          };
          if (this.isNotificationsEnabled()) {
            this.windowManager?.notifyFocusCompleted?.(result.state);
          }
          await this.autoPlaceNewItem(result.activity?.inventoryItemId);
        }
        this.broadcastToolsUpdated();
        // 会话结束后停掉心跳；进入休息阶段则保持
        await this.syncFocusHeartbeat();
      }
      return result;
    } finally {
      this.focusTickInFlight = false;
    }
  }

  async autoPlaceNewItem(inventoryItemId) {
    await waitForRestore();
    if (!this.autoPlace || !inventoryItemId) return [];
    return this.placementUseCases.autoPlace({
      now: this.clock.now(),
      inventoryIds: [inventoryItemId]
    });
  }

  async setAutoPlace(enabled) {
    await waitForRestore();
    this.autoPlace = Boolean(enabled);
    if (this.windowManager?.configStore?.set) {
      this.windowManager.configStore.set('tools.autoPlace', this.autoPlace);
    }
    this.broadcastToolsUpdated();
    return this.autoPlace;
  }

  async getFocusState(now = this.clock.now()) {
    await waitForRestore();
    const state = await this.focusUseCases.getState(now);
    return { ...state, notice: this.focusNotice };
  }

  async startFocus(input = {}) {
    await waitForRestore();
    const state = await this.focusUseCases.start(input);
    this.focusNotice = null;
    this.broadcastToolsUpdated();
    this.syncFocusHeartbeat();
    return state;
  }

  async dismissFocusNotice() {
    await waitForRestore();
    this.focusNotice = null;
    const state = await this.getFocusState();
    this.broadcastToolsUpdated();
    return state;
  }

  async pauseFocus(now = this.clock.now()) {
    await waitForRestore();
    const state = await this.focusUseCases.pause(now);
    this.broadcastToolsUpdated();
    this.syncFocusHeartbeat();
    return state;
  }

  async resumeFocus(now = this.clock.now()) {
    await waitForRestore();
    const state = await this.focusUseCases.resume(now);
    this.broadcastToolsUpdated();
    this.syncFocusHeartbeat();
    return state;
  }

  async cancelFocus(now = this.clock.now()) {
    await waitForRestore();
    const state = await this.focusUseCases.cancel(now);
    this.broadcastToolsUpdated();
    this.syncFocusHeartbeat();
    return state;
  }

  async skipFocusBreak(now = this.clock.now()) {
    await waitForRestore();
    const state = await this.focusUseCases.skipBreak(now);
    this.broadcastToolsUpdated();
    this.syncFocusHeartbeat();
    return state;
  }

  async handleSuspend() {
    await waitForRestore();
    const active = await this.focusRepository.findActiveSession();
    if (active && active.status === 'running') {
      await this.focusUseCases.pause(this.clock.now());
      this.focusPausedForSleep = true;
      this.broadcastToolsUpdated();
    }
    this.syncFocusHeartbeat();
  }

  async handleResume() {
    await waitForRestore();
    if (!this.focusPausedForSleep) return;
    this.focusPausedForSleep = false;
    const active = await this.focusRepository.findActiveSession();
    if (active && active.status === 'paused') {
      await this.focusUseCases.resume(this.clock.now());
      this.broadcastToolsUpdated();
    }
    this.syncFocusHeartbeat();
  }

  async listReminderRules() {
    await waitForRestore();
    return this.reminderRepository.listRules();
  }

  async createReminderRule(input) {
    await waitForRestore();
    const rule = await this.reminderUseCases.createRule(input);
    this.broadcastToolsUpdated();
    return rule;
  }

  async updateReminderRule(ruleId, updates) {
    await waitForRestore();
    const rule = await this.reminderUseCases.updateRule(ruleId, updates);
    this.broadcastToolsUpdated();
    return rule;
  }

  async deleteReminderRule(ruleId) {
    await waitForRestore();
    const result = await this.reminderUseCases.deleteRule(ruleId);
    this.broadcastToolsUpdated();
    return result;
  }

  getReminderPopupIntents() {
    return this.popupPresenter.getIntents();
  }

  async respondReminder(occurrenceId, action) {
    await waitForRestore();
    const result = this.popupPresenter.has(occurrenceId)
      ? await this.popupPresenter.respond(occurrenceId, action)
      : await this.reminderUseCases.respond(occurrenceId, action, this.clock.now());
    await this.autoPlaceNewItem(result.activity?.inventoryItemId);
    this.broadcastToolsUpdated();
    return result;
  }

  async getShellSnapshot(now = this.clock.now()) {
    await waitForRestore();
    return this.readModel.getShellSnapshot(now);
  }

  async getGardenView(now = this.clock.now()) {
    await waitForRestore();
    return this.readModel.getGardenView(now);
  }

  async getHealthView(now = this.clock.now()) {
    await waitForRestore();
    return this.readModel.getHealthView(now);
  }

  async getClaimOptions(claimId) {
    await waitForRestore();
    return this.rewardUseCases.getClaimOptions(claimId);
  }

  async claimReward(claimId, selectedItemId = null) {
    await waitForRestore();
    const result = await this.rewardUseCases.claimReward(
      claimId,
      { selectedItemId },
      this.clock.now()
    );
    await this.autoPlaceNewItem(result.inventoryItemId);
    this.broadcastToolsUpdated();
    return result;
  }

  async placeItem(inventoryId, position = null) {
    await waitForRestore();
    const placement = await this.placementUseCases.placeItem({ inventoryId, position });
    this.broadcastToolsUpdated();
    return placement;
  }

  async moveItem(inventoryId, position) {
    await waitForRestore();
    const placement = await this.placementUseCases.moveItem({ inventoryId, position });
    this.broadcastToolsUpdated();
    return placement;
  }

  async removePlacement(inventoryId) {
    await waitForRestore();
    const placement = await this.placementUseCases.removeItem(inventoryId);
    this.broadcastToolsUpdated();
    return placement;
  }

  async exportToolsData() {
    await waitForRestore();
    return this.dataPort.exportToolsData();
  }

  async importToolsData(snapshot, { manageTransaction = true, deferEffects = false } = {}) {
    await waitForRestore();
    const result = await this.dataPort.importToolsData(snapshot, { manageTransaction });
    if (!deferEffects) {
      await this.resetAfterImport({ broadcast: true });
    }
    return result;
  }

  async resetAfterImport({ broadcast = true } = {}) {
    await waitForRestore();
    this.focusPausedForSleep = false;
    this.popupPresenter.reset();
    await this.reminderUseCases.rescheduleMissing(this.clock.now());
    await this.syncFocusHeartbeat();
    if (broadcast) this.broadcastToolsUpdated();
  }

  async clearToolsData() {
    await waitForRestore();
    await this.dataPort.clearToolsData();
    await this.resetAfterImport({ broadcast: true });
  }

  async plantSeed(speciesId) {
    await waitForRestore();
    const result = await this.gardenUseCases.plantSeed({ speciesId });
    this.broadcastToolsUpdated();
    return result;
  }

  async claimBasicSeed() {
    await waitForRestore();
    const result = await this.gardenUseCases.claimBasicSeed();
    this.broadcastToolsUpdated();
    return result;
  }

  async mergeTrees({ speciesId, fromTier } = {}) {
    await waitForRestore();
    const result = await this.gardenUseCases.mergeTrees({
      speciesId,
      fromTier,
      now: this.clock.now()
    });
    if (result.merged && this.autoPlace) {
      await this.placementUseCases.autoPlace({
        now: this.clock.now(),
        inventoryIds: [result.inventoryItemId]
      });
    }
    this.broadcastToolsUpdated();
    return result;
  }
}

module.exports = ToolsRuntime;
