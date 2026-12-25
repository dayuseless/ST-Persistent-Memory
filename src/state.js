/**
 * 记忆状态管理器 - 对外兼容门面 (v0.1.60)
 * 底层职责已按领域拆分为：
 * - src/store.js: 状态缓存、原子事务 (batchUpdate) 与 5 级容灾持久化
 * - src/settings.js: 插件配置读写、脱敏备份与即时保存
 * - src/memory-ops.js: 记忆 CRUD、复活门禁、演化血缘与生命周期流转
 * - src/acl.js / src/lorebook.js / src/scene.js / src/migration.js: 权限、世界书、现场时光机与迁移服务
 *
 * 本模块保留全部历史公开导出，确保既有调用方与 SDK 100% 同源透明兼容。
 */

export {
    markContentDirty,
    getCurrentChatId,
    clearStateCache,
    onStateChange,
    batchUpdate,
    loadCurrentState,
    saveCurrentState,
    getState,
    getStateSnapshot
} from './store.js';

export {
    getSettings,
    updateSettings,
    saveSettingsImmediately
} from './settings.js';

export {
    findDormantResurrectCandidate,
    addMemory,
    updateMemory,
    exportMemoryData,
    importMemoryData,
    deleteMemory,
    purgeArchivedMemories,
    applyInactivitySleep,
    setMemoryLifecycle,
    getMemoryLineage,
    cycleMemoryStatus,
    cycleMemoryType,
    reindexAllMemories
} from './memory-ops.js';

export {
    getContextParticipants,
    validateMemoryAcl,
    normalizeAndValidateMemory,
    checkAclEscalation,
    recordAclAudit,
    canRecipientAccessMemory
} from './acl.js';

export {
    sanitizeLorebookRef,
    getActiveWorldBookInfo,
    syncMemoryDeltaToWorldInfo,
    promoteMemoryToWorldInfo,
    compactLorebookEntryContent
} from './lorebook.js';

export {
    pushSceneSnapshot,
    rollbackScene,
    restoreSceneSnapshot,
    getSceneHistory,
    updateScene
} from './scene.js';

export {
    sanitizeMemoryId,
    migrateMemoryItems,
    migrateLegacyState,
    exportMemoryDataPackage,
    importMemoryDataPackage
} from './migration.js';
