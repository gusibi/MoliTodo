const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withTransaction, waitForPendingTransactions } = require('../infrastructure/persistence/with-transaction');
const { runRestoreExclusive, waitForRestore } = require('./restore-lock');
const { validateBackup } = require('../main/backup-schema');
const { TOOL_TABLES } = require('./tools-data-port');

const RECOVERY_SUFFIX = '.restore-recovery.json';
const DB_BACKUP_SUFFIX = '.restore-recovery.db';
const CONFIG_BACKUP_SUFFIX = '.restore-recovery.config.json';

const GARDEN_TABLES = new Set([
  'plant_instances',
  'seed_inventory',
  'species_unlocks',
  'growth_days',
  'garden_state',
  'garden_expansions',
  'milestone_unlocks',
  'reward_claims',
  'inventory_items',
  'garden_placements'
]);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getRecoveryPaths(dbPath) {
  return {
    manifestPath: `${dbPath}${RECOVERY_SUFFIX}`,
    dbBackupPath: `${dbPath}${DB_BACKUP_SUFFIX}`,
    configBackupPath: `${dbPath}${CONFIG_BACKUP_SUFFIX}`
  };
}

function parseBackupVersion(version) {
  if (version === undefined || version === null || version === '') {
    return { raw: null, version: null, legacy: true, major: 0 };
  }
  const raw = String(version).trim();
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    throw new Error(`不支持的备份版本：${raw}`);
  }
  const major = Number(match[1]);
  if (major > 3) {
    throw new Error(`当前版本不支持该备份版本（v${raw}）`);
  }
  return { raw: version, version: raw, legacy: major === 0, major };
}

async function removeFileIfExists(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function readJsonFile(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  return JSON.parse(content);
}

/**
 * 恢复中断的备份恢复：仅当存在 pending 恢复点标记时回滚数据库与配置。
 * 必须在 SQLite 连接和 electron-store 配置加载之前调用。
 */
async function recoverInterruptedRestore({ dbPath } = {}) {
  if (!dbPath || dbPath === ':memory:') {
    return { recovered: false, cleaned: false };
  }
  const paths = getRecoveryPaths(dbPath);
  if (!fsSync.existsSync(paths.manifestPath)) {
    return { recovered: false, cleaned: false };
  }

  let manifest;
  try {
    manifest = await readJsonFile(paths.manifestPath);
  } catch (error) {
    return {
      recovered: false,
      cleaned: false,
      recoveryPointKept: true,
      error: `恢复点标记无法读取：${error.message}`
    };
  }

  if (manifest.status !== 'pending') {
    await Promise.all([
      removeFileIfExists(manifest.dbBackupPath || paths.dbBackupPath),
      removeFileIfExists(manifest.configBackupPath || paths.configBackupPath),
      removeFileIfExists(paths.manifestPath)
    ]);
    return { recovered: false, cleaned: true };
  }

  try {
    if (manifest.dbBackupPath) {
      if (!fsSync.existsSync(manifest.dbBackupPath)) {
        throw new Error('恢复点数据库备份缺失');
      }
      const dbBackup = await fs.readFile(manifest.dbBackupPath);
      if (manifest.dbHash && sha256(dbBackup) !== manifest.dbHash) {
        throw new Error('恢复点数据库备份校验失败');
      }
    }

    if (manifest.configBackupPath) {
      if (!fsSync.existsSync(manifest.configBackupPath)) {
        throw new Error('恢复点配置备份缺失');
      }
      const configBackup = await fs.readFile(manifest.configBackupPath, 'utf8');
      if (manifest.configHash && sha256(configBackup) !== manifest.configHash) {
        throw new Error('恢复点配置备份校验失败');
      }
    }

    if (manifest.dbBackupPath) {
      const targetDbPath = manifest.dbPath || dbPath;
      await removeFileIfExists(`${targetDbPath}-wal`);
      await removeFileIfExists(`${targetDbPath}-shm`);
      await fs.copyFile(manifest.dbBackupPath, targetDbPath);
    }

    if (manifest.configBackupPath && manifest.configPath) {
      await fs.copyFile(manifest.configBackupPath, manifest.configPath);
    }

    await Promise.all([
      removeFileIfExists(manifest.dbBackupPath || paths.dbBackupPath),
      removeFileIfExists(manifest.configBackupPath || paths.configBackupPath),
      removeFileIfExists(paths.manifestPath)
    ]);

    return { recovered: true, cleaned: true };
  } catch (error) {
    console.error('恢复中断的备份恢复失败，已保留恢复点:', error);
    return {
      recovered: false,
      cleaned: false,
      recoveryPointKept: true,
      error: error.message
    };
  }
}

class BackupRestoreService {
  constructor({
    db,
    dbPath,
    taskService,
    listService,
    notificationService,
    toolsRuntime = null,
    windowManager,
    onReminder = null,
    clock = () => new Date(),
    broadcastTaskUpdates = null,
    broadcastListUpdates = null,
    onConfigApplied = null,
    validate = validateBackup
  }) {
    this.db = db;
    this.dbPath = dbPath || taskService?.taskRepository?.dbPath || null;
    this.taskService = taskService;
    this.listService = listService;
    this.notificationService = notificationService;
    this.toolsRuntime = toolsRuntime;
    this.windowManager = windowManager;
    this.onReminder = onReminder;
    this.clock = typeof clock === 'function' ? clock : () => new Date();
    this.broadcastTaskUpdates = broadcastTaskUpdates;
    this.broadcastListUpdates = broadcastListUpdates;
    this.onConfigApplied = onConfigApplied;
    this.validate = validate;
    this.pendingSessions = new Map();
    this.usedTokens = new Set();
    this.applying = false;
  }

  updateDependencies(deps = {}) {
    Object.assign(this, deps);
  }

  async previewFile(filePath) {
    let content;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      throw new Error(`无法读取备份文件：${error.message}`);
    }
    return this.previewContent(content, { filePath });
  }

  async previewData(data, meta = {}) {
    let content;
    try {
      content = JSON.stringify(data);
    } catch (error) {
      throw new Error('备份内容无法序列化');
    }
    return this.previewContent(content, { ...meta, data });
  }

  async previewContent(content, { filePath = null, data = null } = {}) {
    let parsed = data;
    if (parsed === null || parsed === undefined) {
      try {
        parsed = JSON.parse(content);
      } catch (error) {
        throw new Error('备份文件不是有效的 JSON 文件');
      }
    }
    this.validate(parsed);
    const version = parseBackupVersion(parsed.version);

    const snapshot = clone(parsed);
    const listsPresent = Array.isArray(snapshot.lists);
    const configPresent = Boolean(snapshot.config && typeof snapshot.config === 'object' && !Array.isArray(snapshot.config));
    const toolsPresent = Boolean(snapshot.tools && typeof snapshot.tools === 'object');

    const incomingTableCounts = {};
    for (const table of TOOL_TABLES) {
      const rows = snapshot.tools?.tables?.[table];
      incomingTableCounts[table] = Array.isArray(rows) ? rows.length : 0;
    }
    const toolTotal = Object.values(incomingTableCounts).reduce((sum, count) => sum + count, 0);
    const gardenRowCount = Object.entries(incomingTableCounts)
      .filter(([table]) => GARDEN_TABLES.has(table))
      .reduce((sum, [, count]) => sum + count, 0);

    if (this.db) await waitForPendingTransactions(this.db);
    const current = await this.getCurrentCounts();

    const token = crypto.randomUUID();
    const preview = {
      token,
      filePath,
      fileName: filePath ? path.basename(filePath) : null,
      version: version.version,
      legacy: version.legacy,
      supportedVersion: version.version || 'legacy',
      exportDate: snapshot.exportDate || null,
      counts: {
        incoming: {
          tasks: snapshot.tasks.length,
          lists: listsPresent ? snapshot.lists.length : null,
          configKeys: configPresent ? Object.keys(snapshot.config).length : null,
          tools: toolsPresent
            ? {
                present: true,
                total: toolTotal,
                gardenRows: gardenRowCount,
                reminderRules: incomingTableCounts.reminder_rules,
                reminderOccurrences: incomingTableCounts.reminder_occurrences,
                focusSessions: incomingTableCounts.focus_sessions,
                tables: incomingTableCounts
              }
            : { present: false, total: 0, gardenRows: 0, reminderRules: 0, reminderOccurrences: 0, focusSessions: 0, tables: incomingTableCounts }
        },
        current
      },
      effects: {
        tasks: 'replace',
        lists: listsPresent ? 'replace' : 'keep',
        config: configPresent ? 'overwrite' : 'keep',
        tools: toolsPresent ? 'replace' : 'reset'
      }
    };

    const session = {
      token,
      snapshot,
      sourcePath: filePath,
      sourceHash: sha256(content),
      sourceSize: Buffer.byteLength(content),
      listsPresent,
      configPresent,
      toolsPresent,
      preview,
      createdAt: this.now().toISOString()
    };
    this.pendingSessions.set(token, session);
    return preview;
  }

  cancelPreview(token) {
    if (!token) return { success: false };
    const existed = this.pendingSessions.delete(token);
    return { success: true, canceled: existed };
  }

  now() {
    const value = this.clock();
    return value instanceof Date ? value : new Date(value);
  }

  async getCurrentCounts() {
    let tasks = 0;
    let lists = 0;
    let toolsTotal = 0;
    if (this.db) {
      try {
        const taskRow = await this.db.get('SELECT COUNT(*) AS count FROM tasks');
        tasks = taskRow?.count || 0;
      } catch (_) {
        const active = await this.taskService.getAllTasks().catch(() => []);
        const deleted = await this.taskService.getDeletedTasks().catch(() => []);
        tasks = active.length + deleted.length;
      }
      try {
        const listRow = await this.db.get('SELECT COUNT(*) AS count FROM lists');
        lists = listRow?.count || 0;
      } catch (_) {
        const allLists = this.listService ? await this.listService.getAllLists().catch(() => []) : [];
        lists = allLists.length;
      }
    } else {
      const active = await this.taskService.getAllTasks().catch(() => []);
      const deleted = await this.taskService.getDeletedTasks().catch(() => []);
      tasks = active.length + deleted.length;
      const allLists = this.listService ? await this.listService.getAllLists().catch(() => []) : [];
      lists = allLists.length;
    }

    if (this.toolsRuntime?.exportToolsData) {
      try {
        const tools = await this.toolsRuntime.exportToolsData();
        toolsTotal = TOOL_TABLES.reduce((sum, table) => {
          const rows = tools?.tables?.[table];
          return sum + (Array.isArray(rows) ? rows.length : 0);
        }, 0);
      } catch (error) {
        console.warn('统计当前工具数据失败:', error);
      }
    }
    return { tasks, lists, toolsTotal };
  }

  getConfigSnapshot() {
    if (!this.windowManager?.getConfig) return null;
    try {
      const config = this.windowManager.getConfig();
      return config && typeof config === 'object' ? clone(config) : null;
    } catch (error) {
      return null;
    }
  }

  getConfigPath() {
    if (this.windowManager?.getConfigPath) return this.windowManager.getConfigPath();
    if (this.windowManager?.configStore?.path) return this.windowManager.configStore.path;
    if (this.windowManager && this.dbPath && this.dbPath !== ':memory:') {
      return path.join(path.dirname(this.dbPath), 'config.json');
    }
    return null;
  }

  applyConfigSnapshot(snapshot, { silent = false } = {}) {
    if (!snapshot) return;
    if (this.windowManager?.applyConfigSnapshot) {
      this.windowManager.applyConfigSnapshot(snapshot, { silent });
      return;
    }
    if (this.windowManager?.updateConfig) {
      Object.entries(snapshot).forEach(([key, value]) => this.windowManager.updateConfig(key, value));
    }
  }

  async createRecoveryPoint(session, currentConfig) {
    const manifest = {
      version: 1,
      status: 'pending',
      createdAt: this.now().toISOString(),
      token: session.token,
      dbPath: this.dbPath,
      configPath: this.getConfigPath(),
      dbBackupPath: null,
      configBackupPath: null,
      dbHash: null,
      configHash: null
    };

    const isFileBacked = this.dbPath && this.dbPath !== ':memory:' && fsSync.existsSync(this.dbPath);
    if (!isFileBacked && !manifest.configPath) {
      return { manifest, manifestPath: null, verified: false };
    }

    const paths = getRecoveryPaths(this.dbPath || manifest.configPath);
    manifest.dbBackupPath = isFileBacked ? paths.dbBackupPath : null;
    manifest.configBackupPath = manifest.configPath && currentConfig ? paths.configBackupPath : null;

    try {
      if (isFileBacked) {
        if (this.db?.all) {
          const rows = await this.db.all('PRAGMA wal_checkpoint(TRUNCATE)');
          const result = Array.isArray(rows) ? rows[0] : null;
          if (result && (Number(result.busy) !== 0 || Number(result.log) !== Number(result.checkpointed))) {
            throw new Error('数据库仍有未写入主文件的已提交内容，无法建立恢复点');
          }
        } else if (this.db?.exec) {
          await this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        }
        await fs.copyFile(this.dbPath, paths.dbBackupPath);
        const dbContent = await fs.readFile(paths.dbBackupPath);
        manifest.dbHash = sha256(dbContent);
        if (fsSync.existsSync(this.dbPath)) {
          const sourceContent = await fs.readFile(this.dbPath);
          if (sha256(sourceContent) !== manifest.dbHash) {
            throw new Error('恢复点数据库备份校验失败');
          }
        }
      }

      if (manifest.configBackupPath && currentConfig) {
        const configContent = JSON.stringify(currentConfig, null, 2);
        await fs.writeFile(paths.configBackupPath, configContent, 'utf8');
        const written = await fs.readFile(paths.configBackupPath, 'utf8');
        if (written !== configContent) {
          throw new Error('恢复点配置备份校验失败');
        }
        manifest.configHash = sha256(configContent);
      }

      const tempManifest = `${paths.manifestPath}.tmp`;
      await fs.mkdir(path.dirname(paths.manifestPath), { recursive: true });
      await fs.writeFile(tempManifest, JSON.stringify(manifest, null, 2), 'utf8');
      await fs.rename(tempManifest, paths.manifestPath);
      return { manifest, manifestPath: paths.manifestPath, verified: true };
    } catch (error) {
      await this.cleanupRecoveryPoint(manifest, paths.manifestPath).catch(() => {});
      throw new Error(`无法建立可验证的恢复点：${error.message}`);
    }
  }

  async markRecoveryPointCommitted(manifest, manifestPath = manifest?.manifestPath) {
    if (!manifestPath) return;
    const committed = { ...manifest, status: 'committed', committedAt: this.now().toISOString() };
    delete committed.manifestPath;
    try {
      const temp = `${manifestPath}.tmp`;
      await fs.writeFile(temp, JSON.stringify(committed, null, 2), 'utf8');
      await fs.rename(temp, manifestPath);
    } catch (error) {
      console.warn('更新恢复点状态失败:', error);
    }
  }

  async cleanupRecoveryPoint(manifest, manifestPath = manifest?.manifestPath) {
    if (!manifest && !manifestPath) return;
    const paths = this.dbPath && this.dbPath !== ':memory:'
      ? getRecoveryPaths(this.dbPath)
      : (manifestPath ? getRecoveryPaths(manifestPath.replace(RECOVERY_SUFFIX, '')) : null);
    const files = new Set();
    if (manifest?.dbBackupPath) files.add(manifest.dbBackupPath);
    if (manifest?.configBackupPath) files.add(manifest.configBackupPath);
    if (manifestPath) files.add(manifestPath);
    if (paths) {
      files.add(paths.dbBackupPath);
      files.add(paths.configBackupPath);
      files.add(paths.manifestPath);
    }
    for (const file of files) {
      await removeFileIfExists(file).catch(() => {});
    }
  }

  async verifySessionSource(session) {
    if (!session.sourcePath) return { unchanged: true };
    try {
      const content = await fs.readFile(session.sourcePath, 'utf8');
      if (sha256(content) !== session.sourceHash) {
        return {
          unchanged: false,
          error: '备份文件在预览后发生了变化，请重新选择并预览'
        };
      }
      return { unchanged: true };
    } catch (error) {
      return {
        unchanged: false,
        error: `备份文件已无法读取：${error.message}`
      };
    }
  }

  async apply(token) {
    if (!token) {
      return { success: false, code: 'invalid_token', error: '恢复预览已失效，请重新选择备份文件' };
    }
    if (this.applying) {
      return { success: false, code: 'busy', error: '正在恢复数据，请稍候', retryable: true };
    }
    const session = this.pendingSessions.get(token);
    if (!session) {
      const code = this.usedTokens.has(token) ? 'already_applied' : 'invalid_token';
      return {
        success: false,
        code,
        error: code === 'already_applied'
          ? '该备份已经恢复完成，请勿重复提交'
          : '恢复预览已失效，请重新选择备份文件'
      };
    }
    if (session.inFlight) {
      return { success: false, code: 'busy', error: '正在恢复数据，请稍候', retryable: true };
    }

    this.applying = true;
    session.inFlight = true;
    try {
      const sourceCheck = await this.verifySessionSource(session);
      if (!sourceCheck.unchanged) {
        return { success: false, code: 'source_changed', error: sourceCheck.error };
      }
      return await runRestoreExclusive(() => this.applyExclusive(session, token));
    } finally {
      session.inFlight = false;
      this.applying = false;
    }
  }

  async applyExclusive(session, token) {
    const snapshot = clone(session.snapshot);
    const currentConfig = this.getConfigSnapshot();
    let configChanged = false;
    let recovery = null;
    let rollbackSucceeded = true;
    let transactionStarted = false;
    let committed = false;

    try {
      if (this.db) await waitForPendingTransactions(this.db);
      const existingManifestPath = this.dbPath && this.dbPath !== ':memory:'
        ? getRecoveryPaths(this.dbPath).manifestPath
        : null;
      if (existingManifestPath && fsSync.existsSync(existingManifestPath)) {
        return {
          success: false,
          code: 'recovery_pending',
          error: `上次恢复未完成，已保留恢复点${existingManifestPath ? `：${existingManifestPath}` : ''}。请重启应用自动恢复原始数据后再重试。`,
          recoveryPoint: existingManifestPath,
          retryable: false
        };
      }
      recovery = await this.createRecoveryPoint(session, currentConfig);
      const nextConfig = session.configPresent && snapshot.config
        ? { ...(currentConfig || {}), ...clone(snapshot.config) }
        : null;

      let importedTaskCount = 0;
      let importedListCount = 0;

      const work = async () => {
        transactionStarted = true;
        await this.taskService.clearAllTasks();

        if (session.listsPresent) {
          if (typeof this.listService?.replaceLists === 'function') {
            importedListCount = await this.listService.replaceLists(clone(snapshot.lists), {
              manageTransaction: false
            });
          } else if (typeof this.listService?.importListData === 'function') {
            const result = await this.listService.importListData(clone(snapshot), {
              overwriteExisting: true,
              handleNameConflicts: 'rename'
            });
            importedListCount = result.importedLists;
          } else {
            throw new Error('当前数据模式不支持恢复清单');
          }
        }

        const availableListIds = session.listsPresent
          ? new Set(snapshot.lists.map(list => list.id))
          : null;
        for (const originalTask of snapshot.tasks) {
          const taskData = clone(originalTask);
          if (availableListIds && taskData.listId && taskData.listId !== 0 && !availableListIds.has(taskData.listId)) {
            taskData.listId = 0;
          }
          await this.taskService.importTask(taskData);
          importedTaskCount++;
        }

        if (this.toolsRuntime?.importToolsData) {
          await this.toolsRuntime.importToolsData(session.toolsPresent ? clone(snapshot.tools) : null, {
            manageTransaction: false,
            deferEffects: true
          });
        }

        if (nextConfig) {
          configChanged = true;
          this.applyConfigSnapshot(nextConfig, { silent: true });
        }
      };

      if (this.db?.exec) {
        await withTransaction(this.db, work);
      } else {
        await work();
      }

      committed = true;

      // 数据库与配置均已提交：更新恢复点状态，再刷新内存调度与窗口
      await this.markRecoveryPointCommitted(recovery?.manifest, recovery?.manifestPath);

      try {
        if (this.toolsRuntime?.resetAfterImport) {
          await this.toolsRuntime.resetAfterImport({ broadcast: false });
        }
      } catch (error) {
        console.error('刷新工具域运行时状态失败:', error);
      }

      try {
        if (this.notificationService) {
          if (typeof this.notificationService.clearAllSchedules === 'function') {
            this.notificationService.clearAllSchedules();
          }
          const tasks = await this.taskService.getAllTasks();
          if (typeof this.notificationService.restoreReminders === 'function') {
            this.notificationService.restoreReminders(tasks, (task) => {
              if (this.onReminder) this.onReminder(task);
            });
          }
        }
      } catch (error) {
        console.error('恢复任务提醒调度失败:', error);
      }

      if (recovery) {
        await this.cleanupRecoveryPoint(recovery.manifest).catch(() => {});
      }

      try {
        if (configChanged && this.windowManager?.applyConfigSnapshot) {
          this.windowManager.applyConfigSnapshot(nextConfig, { silent: false });
        }
      } catch (error) {
        console.error('广播恢复后的配置失败:', error);
      }

      try {
        if (this.broadcastTaskUpdates) this.broadcastTaskUpdates();
        if (this.broadcastListUpdates) this.broadcastListUpdates();
        if (this.toolsRuntime?.broadcastToolsUpdated) this.toolsRuntime.broadcastToolsUpdated();
      } catch (error) {
        console.error('广播恢复结果失败:', error);
      }
      if (this.onConfigApplied) {
        try {
          await this.onConfigApplied(nextConfig || currentConfig || {});
        } catch (error) {
          console.error('恢复后同步配置回调失败:', error);
        }
      }

      this.pendingSessions.delete(token);
      this.usedTokens.add(token);

      return {
        success: true,
        taskCount: importedTaskCount,
        listCount: importedListCount,
        listsRestored: session.listsPresent,
        configRestored: Boolean(nextConfig),
        toolsImported: Boolean(this.toolsRuntime),
        toolsReset: !session.toolsPresent,
        version: session.preview.version,
        legacy: session.preview.legacy
      };
    } catch (error) {
      if (committed) {
        console.error('恢复已提交，但提交后的收尾步骤失败:', error);
        this.pendingSessions.delete(token);
        this.usedTokens.add(token);
        return {
          success: true,
          taskCount: 0,
          listCount: 0,
          listsRestored: session.listsPresent,
          configRestored: Boolean(configChanged),
          toolsImported: Boolean(this.toolsRuntime),
          toolsReset: !session.toolsPresent,
          version: session.preview.version,
          legacy: session.preview.legacy,
          warning: error.message
        };
      }
      console.error('恢复备份失败:', error);
      rollbackSucceeded = !error.rollbackFailed;

      if (configChanged && currentConfig) {
        try {
          this.applyConfigSnapshot(currentConfig, { silent: true });
        } catch (restoreConfigError) {
          console.error('回滚配置失败:', restoreConfigError);
          rollbackSucceeded = false;
        }
      }

      if (rollbackSucceeded) {
        if (recovery) {
          await this.cleanupRecoveryPoint(recovery.manifest).catch(() => {});
        }
        return {
          success: false,
          code: 'apply_failed',
          error: error.message || '恢复失败，当前数据未发生变化',
          retryable: true
        };
      }

      const recoveryPath = recovery?.manifestPath || (this.dbPath ? getRecoveryPaths(this.dbPath).manifestPath : null);
      return {
        success: false,
        code: 'rollback_failed',
        error: `恢复失败且回滚未完成，已保留恢复点${recoveryPath ? `：${recoveryPath}` : ''}。请重启应用以自动恢复原始数据。`,
        recoveryPoint: recoveryPath,
        retryable: true
      };
    }
  }
}

module.exports = BackupRestoreService;
module.exports.BackupRestoreService = BackupRestoreService;
module.exports.recoverInterruptedRestore = recoverInterruptedRestore;
module.exports.parseBackupVersion = parseBackupVersion;
module.exports.getRecoveryPaths = getRecoveryPaths;
