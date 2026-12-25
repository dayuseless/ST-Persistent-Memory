/**
 * 记忆批量生命周期管理、墓碑垃圾回收、沉睡巡检、血缘图谱与备份导入模块 (Memory Lifecycle, v0.1.60)
 *
 * 职责：
 * 1. 记忆与现场数据备份导出与导入合并 (exportMemoryData / importMemoryData)
 * 2. 终态记忆垃圾回收与血缘墓碑保留 (purgeArchivedMemories)
 * 3. 长周期不活跃自动沉睡巡检 (applyInactivitySleep)
 * 4. 演化血缘上下游追溯 (getMemoryLineage)
 * 5. 会话安全受控的批量向量重建 (reindexAllMemories)
 */

import { MODULE_NAME, MEMORY_STATUS, MEMORY_LIFECYCLE } from './config.js';
import { embeddingModelKey } from './vector.js';
import { reindexMemories, getLastEmbeddingExecutionInfo } from './embedding-client.js';
import { watchSession } from './session.js';
import { safeClone } from './normalizers.js';
import { exportMemoryDataPackage, importMemoryDataPackage } from './migration.js';
import { getState, saveCurrentState, batchUpdate, markContentDirty } from './store.js';
import { getSettings } from './settings.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

/**
 * 导出记忆与现场数据对象 (供备份与跨会话迁移)
 */
export function exportMemoryData() {
    return exportMemoryDataPackage(getState(), getContext());
}

/**
 * 导入并合并记忆数据
 * 支持策略：'merge' (合并去重) | 'replace' (全量覆盖)
 */
export function importMemoryData(data, strategy = 'merge') {
    return batchUpdate(() => {
        const result = importMemoryDataPackage(data, strategy, getState(), null, getContext());
        markContentDirty();
        return result;
    });
}

/**
 * 清理终态记忆 (完成已结项、已迭代或已证伪条目的垃圾回收，保护 active 活跃与常驻记忆)
 * 具备血缘墓碑机制 (Lineage Tombstone)：对于参与演化树拓扑的条目保留轻量级墓碑，
 * 剔除文本详情与向量以释放空间，同时确保 getMemoryLineage 血缘图谱不会发生分支断裂。
 */
export function purgeArchivedMemories() {
    return batchUpdate(() => {
        const s = getState();

        // 收集所有血缘引用关系，确保演化拓扑不被破坏
        const referencedInConsolidated = new Set();
        const referencedAsSuperseded = new Set();
        for (const m of s.memories) {
            if (Array.isArray(m.consolidated_from)) {
                for (const cid of m.consolidated_from) {
                    if (cid && typeof cid === 'string') referencedInConsolidated.add(cid.trim());
                }
            }
            if (m.superseded_by && typeof m.superseded_by === 'string') {
                referencedAsSuperseded.add(m.superseded_by.trim());
            }
            // 正向取代边也属于血缘挂靠：即使旧数据缺反向 superseded_by，
            // 也不能在清理时把前驱或后继直接物理删除。
            if (Array.isArray(m.supersedes)) {
                for (const sid of m.supersedes) {
                    if (sid && typeof sid === 'string') referencedAsSuperseded.add(sid.trim());
                }
            }
        }

        const nextMemories = [];
        let purgedCount = 0;
        let tombstonedCount = 0;

        for (const m of s.memories) {
            if (m.status === MEMORY_STATUS.PINNED) {
                nextMemories.push(m);
                continue;
            }

            // 严格基于生命周期判定终态，严禁误删仅处于 status=archived 检索休眠但事实仍有效的条目
            const isTerminal = m.lifecycle === MEMORY_LIFECYCLE.COMPLETED ||
                               m.lifecycle === MEMORY_LIFECYCLE.SUPERSEDED ||
                               m.lifecycle === MEMORY_LIFECYCLE.REFUTED;

            if (!isTerminal) {
                nextMemories.push(m);
                continue;
            }

            // 判断该终态记忆是否参与血缘演化树 (作为归并来源、被取代前身、或自身已有归并来源/取代指向)
            const hasLineageTies = referencedInConsolidated.has(m.id) ||
                                   referencedAsSuperseded.has(m.id) ||
                                   (Array.isArray(m.consolidated_from) && m.consolidated_from.length > 0) ||
                                   (Array.isArray(m.supersedes) && m.supersedes.length > 0) ||
                                   Boolean(m.superseded_by);

            if (hasLineageTies) {
                // 保留轻量级血缘墓碑 (Lineage Tombstone)：剥离文本详情与向量，保留拓扑关联
                const tombstone = {
                    id: m.id,
                    type: m.type,
                    scope: m.scope,
                    character: m.character,
                    known_by: m.known_by,
                    floor: m.floor || 0,
                    status: MEMORY_STATUS.ARCHIVED,
                    lifecycle: m.lifecycle,
                    content: m.is_tombstone ? m.content : `[已归档结项: ${m.content ? m.content.slice(0, 30) : m.id}]`,
                    // 复活门禁要拿原文做相似度比对：墓碑 content 已被改写成"[已归档结项: 前30字]"，
                    // 直接拿它比会把相似度拉低到门禁之下，等于给复活开绿灯。这里保留原文（上限 400 字）供比对；
                    // 旧的 80 字摘要由 findDormantResurrectCandidate 的等长前缀比对兼容。
                    content_digest: m.content_digest || (m.is_tombstone ? m.content_digest : (m.content || '').slice(0, 400)) || undefined,
                    trigger_keys: [],
                    embedding: null,
                    embedding_hash: null,
                    consolidated_from: m.consolidated_from,
                    supersedes: m.supersedes,
                    superseded_by: m.superseded_by,
                    is_tombstone: true,
                    purged_at: m.purged_at || new Date().toISOString(),
                    created_at: m.created_at,
                    updated_at: new Date().toISOString()
                };
                nextMemories.push(tombstone);
                tombstonedCount++;
            } else {
                // 无任何血缘挂靠的孤立终态条目，彻底物理移除
                purgedCount++;
            }
        }

        s.memories = nextMemories;
        if (purgedCount > 0 || tombstonedCount > 0) markContentDirty();
        return { success: true, removed: purgedCount, tombstoned: tombstonedCount, remaining: s.memories.length };
    });
}

/**
 * 记忆长周期衰减与自动沉睡巡检引擎 (Inactivity Dormancy Engine)
 * 当某些细节记忆经历多轮对话 (autoSleepTurns) 从未被上下文提及或激活，
 * 自动将其置为 MEMORY_STATUS.ARCHIVED (沉睡休眠)，退出日常活跃池。
 */
export function applyInactivitySleep(currentTurn, overrideSettings = null) {
    const settings = overrideSettings || getSettings();
    if (settings.autoSleepEnabled === false) return { sleptCount: 0 };

    const sleepTurns = Math.max(5, Number(settings.autoSleepTurns) || 20);
    const s = getState();
    let sleptCount = 0;
    const sleptIds = [];

    for (const mem of s.memories) {
        // 仅处理处于 active 生命周期且 status 为 triggered 的非常驻条目
        if (mem.lifecycle === MEMORY_LIFECYCLE.ACTIVE && mem.status === MEMORY_STATUS.TRIGGERED) {
            const lastActive = Number.isInteger(mem.last_activated_floor)
                ? mem.last_activated_floor
                : (Number.isInteger(mem.floor) ? mem.floor : 0);
            if (currentTurn - lastActive >= sleepTurns) {
                mem.status = MEMORY_STATUS.ARCHIVED;
                mem.last_woken_floor = null;
                mem.updated_at = new Date().toISOString();
                sleptCount++;
                sleptIds.push(mem.id);
                console.log(`[${MODULE_NAME}] [Auto-Sleep] 记忆 [${mem.id}] 超过 ${sleepTurns} 轮未命中 (最后活跃: 楼层 ${lastActive}, 当前: 楼层 ${currentTurn})，已自动转入沉睡休眠`);
            }
        }
    }

    if (sleptCount > 0) {
        saveCurrentState();
    }
    return { sleptCount, sleptIds };
}

/**
 * 获取指定记忆的演化血缘追溯 (Memory Evolution Lineage)
 * 包括：
 * 1. memory: 目标记忆本体
 * 2. ancestors: 该记忆由哪些历史原始条目归并提炼而来 (consolidated_from)
 * 3. supersededBy: 该记忆被哪条后续宏观事实所取代 (superseded_by)
 * 4. successors: 下游将当前记忆列为归并源的宏观条目
 */
export function getMemoryLineage(id) {
    if (!id || typeof id !== 'string') return null;
    const s = getState();
    const target = (s.memories || []).find(m => m.id === id);
    if (!target) return null;

    const ancestors = (Array.isArray(target.consolidated_from) ? target.consolidated_from : [])
        .map(aid => (s.memories || []).find(m => m.id === aid))
        .filter(Boolean);

    let supersededBy = null;
    if (target.superseded_by) {
        supersededBy = (s.memories || []).find(m => m.id === target.superseded_by) || null;
    }

    const successors = (s.memories || []).filter(m =>
        Array.isArray(m.consolidated_from) && m.consolidated_from.includes(id)
    );

    return {
        memory: target,
        ancestors,
        supersededBy,
        successors
    };
}

/**
 * 重新为所有记忆建立向量索引 (支持强行重建与增量更新)
 */
export async function reindexAllMemories(force = false, onProgress = null) {
    const s = getState();
    const current = watchSession(getContext());
    const revision = s.content_revision;
    const settings = { ...getSettings() };
    const isCurrent = () => {
        if (!current() || getState() !== s || s.content_revision !== revision) return false;
        const now = getSettings();
        return now.enabled === settings.enabled && now.embeddingProvider === settings.embeddingProvider &&
            embeddingModelKey(now) === embeddingModelKey(settings);
    };
    settings.isCurrent = isCurrent;
    const draft = safeClone(s.memories);
    if (force) {
        for (const m of draft) m.embedding = null;
    }
    const result = await reindexMemories(draft, settings, onProgress);
    if (!isCurrent()) throw new Error('会话或记忆已变化，请在原会话重新索引');
    const fallbackCount = settings.embeddingProvider === 'custom_api'
        ? draft.filter(m => m.embedding_provider !== 'custom_api').length : 0;
    if (result.updated > 0) {
        batchUpdate(() => {
            for (const [i, m] of draft.entries()) {
                const { embedding, embedding_hash, embedding_provider, embedding_model_key } = m;
                Object.assign(s.memories[i], { embedding, embedding_hash, embedding_provider, embedding_model_key });
            }
            s.last_embedding_provider = fallbackCount > 0 ? 'local_fallback' : (settings.embeddingProvider || 'local');
            s.last_embedding_model = settings.embeddingProvider === 'custom_api'
                ? (settings.embeddingModel || 'text-embedding-3-small')
                : 'local-256d';
            s.last_embedding_fallback_count = fallbackCount;
            s.last_embedding_fallback_reason = fallbackCount > 0
                ? (getLastEmbeddingExecutionInfo().fallbackReason || '外部 Embedding API 降级至本地向量')
                : null;
        });
    }
    result.fallback = fallbackCount;
    return result;
}
