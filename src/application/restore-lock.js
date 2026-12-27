const { AsyncLocalStorage } = require('async_hooks');

const restoreContext = new AsyncLocalStorage();
let activeRestore = null;

/**
 * 备份恢复为跨存储写入，期间其他写入等待恢复结束后再执行，避免交错。
 * 恢复流程内部（通过 AsyncLocalStorage 标记）不会被阻塞。
 */
async function waitForRestore() {
  if (restoreContext.getStore()?.inRestore) return;
  while (activeRestore) {
    try {
      await activeRestore;
    } catch (error) {
      // 恢复失败不影响后续写入
    }
  }
}

async function runRestoreExclusive(work) {
  while (activeRestore) {
    try {
      await activeRestore;
    } catch (error) {
      // 上一个恢复失败后继续排队
    }
  }
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  activeRestore = gate;
  try {
    return await restoreContext.run({ inRestore: true }, work);
  } finally {
    if (activeRestore === gate) activeRestore = null;
    release();
  }
}

function isInRestoreContext() {
  return Boolean(restoreContext.getStore()?.inRestore);
}

module.exports = { waitForRestore, runRestoreExclusive, isInRestoreContext };
