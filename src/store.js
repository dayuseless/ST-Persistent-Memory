/**
 * ST-Persistent-Memory - 会话状态缓存、原子事务与 5 级容灾持久化核心 (State Store, v0.1.60)
 * 职责：
 * 1. 按会话 ID 维护 LRU 状态缓存字典 (stateCacheMap) 与当前加载会话指针
 * 2. 提供事务式批量更新包装器 (batchUpdate) 与失败完整回滚语义
 * 3. 维护 state_revision 与 content_revision 双版本计数器
 * 4. 执行 5 级容灾恢复与宿主元数据 / localStorage 双重落盘自愈
 * 5. 向外部订阅者派发状态变更通知 (onStateChange)
 */

import { MODULE_NAME, DEFAULT_STATE } from './config.js';
import { resetSession, sessionKey } from './session.js';
import { migrateLegacyState } from './migration.js';
import { safeClone } from './normalizers.js';

let stateCache = null;
const stateCacheMap = new Map();
let currentLoadedChatId = null;
const stateChangeListeners = new Set();
let isBatchUpdating = false;
// 内容脏标记：只有记忆/场景内容被真实增删改时才置位，用于独立推进 content_revision，
// 避免注入书签、唤醒楼层、自动沉睡等纯检索态写入冲掉在途的提炼结果。
let contentDirty = false;

export function markContentDirty() {
    contentDirty = true;
}

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

export const getCurrentChatId = sessionKey;

function rememberState(id) {
    stateCacheMap.delete(id);
    stateCacheMap.set(id, stateCache);
    if (stateCacheMap.size > 8) stateCacheMap.delete(stateCacheMap.keys().next().value);
}

export function clearStateCache() {
    resetSession();
    contentDirty = false;
    stateCache = null;
    stateCacheMap.clear();
    currentLoadedChatId = null;
}

function notifyChange() {
    for (const listener of stateChangeListeners) {
        try {
            listener(stateCache);
        } catch (e) {
            console.error(`[${MODULE_NAME}] State change listener error:`, e);
        }
    }
}

export function onStateChange(fn) {
    stateChangeListeners.add(fn);
    return () => stateChangeListeners.delete(fn);
}

/**
 * 将当前缓存写入聊天元数据。调用方负责处理批处理状态。
 */
function persistCurrentStateInternal(options = {}) {
    const silent = Boolean(options && options.silent);
    const c = getContext();
    const chatId = getCurrentChatId(c);
    const metadata = c?.chatMetadata ?? c?.chat_metadata;
    if (!stateCache) return false;
    if (currentLoadedChatId !== chatId) throw new Error('会话已切换，拒绝写入过期状态');

    // 每次实际落盘增加修订版本号 (容灾自愈与落盘频次核验使用)。
    stateCache.state_revision = (stateCache.state_revision || 0) + 1;
    // 内容修订号 (content_revision) 仅在内容真实变更时递增；检索书签类写入不参与并发一致性核验。
    if (contentDirty) {
        stateCache.content_revision = (stateCache.content_revision || 0) + 1;
        contentDirty = false;
    }

    let hostSuccess = false;
    let localSuccess = false;
    const failureErrors = [];
    const prevMetadataSnapshot = metadata?.[MODULE_NAME];
    if (metadata) {
        // Keep the last published state detached from future in-place edits.
        metadata[MODULE_NAME] = safeClone(stateCache);
        try {
            const save = c.saveMetadata ?? c.saveMetadataDebounced;
            if (typeof save !== 'function') throw new Error('宿主没有提供保存接口');
            const pending = save.call(c);
            if (pending === false || pending?.ok === false) throw new Error('宿主拒绝保存');
            if (pending?.then) {
                Promise.resolve(pending).then(status => {
                    if (status === false || status?.ok === false) throw new Error('宿主拒绝保存');
                }).catch(error => {
                    console.error('[持续记忆] 宿主异步保存失败', error);
                    window.toastr?.error?.(localSuccess ? '宿主保存失败，已保留本地备份' : '宿主和本地备份均保存失败，请立即导出记忆');
                });
            }
            hostSuccess = true; // accepted by host, not a disk acknowledgement
        } catch (err) {
            failureErrors.push('saveMetadata: ' + (err.message || err));
        }
    }

    // 双重落盘保险：将会话快照同步备份至本地存储，防止未及时落盘导致编辑丢失
    if (typeof localStorage !== 'undefined') {
        try {
            localStorage.setItem('ST_PM_STATE_BACKUP_' + chatId, JSON.stringify(stateCache));
            localSuccess = true;
        } catch (err) {
            failureErrors.push(`localStorage: ${err.message || err}`);
        }
    }

    // P2-01 & P1 修复: 若宿主写入与本地存储均彻底失败，严禁吞噬异常，且必须还原宿主元数据挂载，触发 batchUpdate 事务回滚
    const hasStorageMedium = Boolean(metadata || typeof localStorage !== 'undefined');
    if (hasStorageMedium && !hostSuccess && !localSuccess) {
        if (metadata) {
            if (prevMetadataSnapshot !== undefined) {
                metadata[MODULE_NAME] = prevMetadataSnapshot;
            } else {
                delete metadata[MODULE_NAME];
            }
        }
        const detail = failureErrors.length > 0 ? ` (${failureErrors.join('; ')})` : '';
        // 落盘彻底失败时回滚脏标记，交由 batchUpdate 的完整回滚统一复位
        contentDirty = false;
        if (!isBatchUpdating && prevMetadataSnapshot) {
            stateCache = safeClone(prevMetadataSnapshot);
            rememberState(chatId);
        }
        throw new Error(`[${MODULE_NAME}] 持久化存储彻底失败: 宿主元数据与本地存储均无法写入${detail}`);
    }

    if (failureErrors.length) {
        console.warn('[持续记忆] 部分保存失败', failureErrors);
        window.toastr?.warning?.(localSuccess ? '宿主保存失败，已保留本地备份' : '本地备份失败，请检查酒馆保存状态');
    }
    rememberState(chatId);
    currentLoadedChatId = chatId;

    if (!silent) {
        notifyChange();
    }
    return true;
}

/**
 * 事务式批量更新包装器 (具备完整内存快照与异常回滚能力)
 * 在事务块执行期间暂停单独持久化；若执行过程中发生任何异常，完整恢复先前快照，严禁落盘半修改状态。
 */
export function batchUpdate(fn) {
    if (isBatchUpdating) {
        return fn();
    }
    const originalDirty = contentDirty;
    isBatchUpdating = true;
    const c = getContext();
    const activeChatId = getCurrentChatId(c);
    const metadata = c?.chatMetadata ?? c?.chat_metadata;

    // 事务开始前完整保留内存状态指针、内容深拷贝、映射表条目与宿主元数据快照
    const hadOrigStateCache = stateCache !== null;
    const origStateCache = hadOrigStateCache ? safeClone(stateCache) : null;
    const origLoadedChatId = currentLoadedChatId;

    const hadOrigMapEntry = stateCacheMap.has(activeChatId);
    const origMapEntry = stateCacheMap.get(activeChatId) === stateCache
        ? origStateCache : safeClone(stateCacheMap.get(activeChatId));

    const hadOrigHostMetadata = Boolean(metadata && metadata[MODULE_NAME] !== undefined);
    const origHostMetadataEntry = hadOrigHostMetadata ? metadata[MODULE_NAME] : undefined;

    try {
        const result = fn();
        // 仅在全部操作执行成功后才统一落盘
        // 这里不能调用 saveCurrentState()：它会在批处理标志为 true 时正确地拒绝嵌套保存。
        persistCurrentStateInternal();
        return result;
    } catch (err) {
        contentDirty = originalDirty;
        console.error(`[${MODULE_NAME}] [Transaction Rollback] 批量更新发生异常，执行状态完整回滚:`, err);

        // 1. 恢复当前内存状态指针与内容 (P1 闭环：冷启动/空缓存时彻底重置为 null，杜绝脏缓存驻留)
        if (hadOrigStateCache) {
            stateCache = origStateCache;
        } else {
            stateCache = null;
        }
        currentLoadedChatId = origLoadedChatId;

        // 2. 恢复会话缓存字典 stateCacheMap
        if (hadOrigMapEntry) {
            stateCacheMap.set(activeChatId, origMapEntry);
        } else {
            stateCacheMap.delete(activeChatId);
        }

        // 3. 恢复宿主元数据引用与内容
        if (metadata) {
            if (hadOrigHostMetadata) {
                metadata[MODULE_NAME] = origHostMetadataEntry;
            } else {
                delete metadata[MODULE_NAME];
            }
        }

        // 4. 始终触发观察者通知，向外部广播回滚后的真实状态
        notifyChange();
        throw err;
    } finally {
        isBatchUpdating = false;
    }
}

/**
 * 初始化或加载当前聊天的记忆状态 (支持 5 级容灾恢复与本地备份自愈策略)
 */
export function loadCurrentState() {
    resetSession();
    contentDirty = false;
    const c = getContext();
    const chatId = getCurrentChatId(c);
    const metadata = c?.chatMetadata ?? c?.chat_metadata;

    // Never restore by filename alone when the host has a real owner identity.
    // An older device can have a newer filename-only copy. Leave it intact.
    let localBackup = null;
    if (typeof localStorage !== 'undefined' && chatId) {
        try {
            const raw = localStorage.getItem('ST_PM_STATE_BACKUP_' + chatId);
            if (raw) {
                localBackup = JSON.parse(raw);
            } else if (c?.chatId && chatId !== c.chatId) {
                const legacy = JSON.parse(localStorage.getItem('ST_PM_STATE_BACKUP_' + c.chatId) || 'null');
                if (Number(legacy?.state_revision) > (Number(metadata?.[MODULE_NAME]?.state_revision) || 0)) {
                    window.toastr?.warning?.('检测到同名旧版备份，归属无法确认，已保留且未自动恢复。请先核对宿主存档。', '持续记忆', { preventDuplicates: true });
                }
            }
        } catch (e) {
            console.warn(`[${MODULE_NAME}] 读取本地容灾备份失败:`, e);
        }
    }

    const localRev = Number(localBackup?.state_revision) || 0;
    const hasValidLocalBackup = Boolean(
        localBackup &&
        typeof localBackup === 'object' &&
        (localRev > 0 || (Array.isArray(localBackup.memories) && localBackup.memories.length > 0))
    );

    // ─────────────────────────────────────────────────────────────
    // 5 级容灾恢复与数据一致性自愈判定策略 (P2 闭环)
    // ─────────────────────────────────────────────────────────────

    // 第 1 级：宿主元数据对象完全缺失 (!metadata)
    // 场景：宿主环境尚未挂载元数据，或宿主会话对象处于未连接状态
    if (!metadata) {
        if (hasValidLocalBackup) {
            console.log(`[${MODULE_NAME}] [容灾恢复 L1] 宿主元数据对象缺失，从本地备份恢复会话 (${chatId}) 状态 (rev: ${localRev})`);
            stateCache = migrateLegacyState(localBackup, DEFAULT_STATE, c);
        } else {
            stateCache = JSON.parse(JSON.stringify(DEFAULT_STATE));
        }
        rememberState(chatId);
        currentLoadedChatId = chatId;
        return stateCache;
    }

    const hostEntry = metadata[MODULE_NAME];

    // 第 2 级：宿主元数据对象存在，但插件状态条目缺失 (!hostEntry)
    // 场景：宿主异常重启导致插件数据丢失，或宿主清理了扩展条目；若本地有既往有效提交历史，执行自愈还原
    if (!hostEntry) {
        if (hasValidLocalBackup && localRev > 0) {
            console.log(`[${MODULE_NAME}] [容灾自愈 L2] 宿主元数据缺失插件条目，从本地备份自动还原会话 (${chatId}) 状态 (rev: ${localRev})`);
            metadata[MODULE_NAME] = JSON.parse(JSON.stringify(localBackup));
        } else {
            metadata[MODULE_NAME] = JSON.parse(JSON.stringify(DEFAULT_STATE));
        }
    }
    // 第 3 级：插件条目存在，但 revision 缺失或非法 (hostRev <= 0)
    // 场景：旧版无 revision 数据或写入畸形；若本地备份有有效正向 revision，采纳本地备份自愈
    else if (!hostEntry.state_revision || Number(hostEntry.state_revision) <= 0) {
        if (hasValidLocalBackup && localRev > 0) {
            console.log(`[${MODULE_NAME}] [容灾自愈 L3] 宿主元数据条目缺少有效修订号，采纳本地备份自愈 (rev: ${localRev})`);
            metadata[MODULE_NAME] = JSON.parse(JSON.stringify(localBackup));
        }
    }
    // 第 4 级：插件条目存在且有修订号，但落后于本地备份 (localRev > hostRev)
    // 场景：宿主发生写入异常、回滚或崩溃后从旧存档重启，本地备份保持较新进度
    else if (hasValidLocalBackup && localRev > Number(hostEntry.state_revision)) {
        console.log(`[${MODULE_NAME}] [容灾自愈 L4] 本地备份版本 (rev:${localRev}) 高于宿主元数据 (rev:${hostEntry.state_revision})，自愈还原宿主元数据`);
        metadata[MODULE_NAME] = JSON.parse(JSON.stringify(localBackup));
    }
    // 第 5 级：双方 revision 相同，或宿主修订号领先 (hostRev >= localRev)
    // 宿主元数据为权威源，保持宿主数据

    stateCache = migrateLegacyState(metadata[MODULE_NAME], DEFAULT_STATE, c);
    rememberState(chatId);
    currentLoadedChatId = chatId;
    notifyChange();
    return stateCache;
}

export function saveCurrentState(options = {}) {
    if (isBatchUpdating) {
        return; // 事务进行中，由 batchUpdate 统一在结尾原子落盘
    }
    persistCurrentStateInternal(options);
}

export function getState() {
    const c = getContext();
    const activeChatId = getCurrentChatId(c);
    if (!stateCache || currentLoadedChatId !== activeChatId) {
        if (stateCacheMap.has(activeChatId)) {
            resetSession();
            contentDirty = false;
            stateCache = stateCacheMap.get(activeChatId);
            rememberState(activeChatId);
            currentLoadedChatId = activeChatId;
            return stateCache;
        }
        return loadCurrentState();
    }
    return stateCache;
}

/**
 * 获取当前记忆状态的只读深拷贝快照 (物理阻断外部原位篡改 stateCache)
 * @returns {object}
 */
export function getStateSnapshot() {
    return safeClone(getState());
}
