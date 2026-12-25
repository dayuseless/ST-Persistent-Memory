/**
 * ST-Persistent-Memory - 数据迁移与导入导出服务 (Data Migration & Portability Service, v0.1.60)
 * 职责：
 * 1. 跨版本 Schema 迁移与平滑升级 (migrateLegacyState, migrateMemoryItems)
 * 2. 外部记忆/场景数据包导出与脱敏规范化 (exportMemoryData)
 * 3. 外部记忆/场景数据包导入、ACL 准入过滤与合并/替换策略执行 (importMemoryData)
 */

import { MODULE_NAME, EXTENSION_VERSION, MEMORY_STATUS, MEMORY_LIFECYCLE, MEMORY_TYPES, MEMORY_SCOPE } from './config.js';
import { syncEnsureLocalEmbedding } from './semantic.js';
import { getContextParticipants, normalizeAndValidateMemory, recordAclAudit } from './acl.js';
import { sanitizeLorebookRef, normalizeSceneState, normalizeSceneHistory, normalizeGenerationTraces } from './normalizers.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

/**
 * 校验并规范化记忆 ID
 */
export function sanitizeMemoryId(id) {
    if (typeof id === 'string' && /^[a-zA-Z0-9_\-\.]+$/.test(id.trim())) {
        return id.trim();
    }
    return 'mem-' + Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 6);
}

/**
 * 记忆列表平滑迁移与规范化 (旧版本兼容处理)
 * 包含：严格类型校验、知情范围保守封闭升级、L0 属性防御、生命周期修复
 *
 * @param {Array} rawMemories 原始记忆数组
 * @param {Object} context 上下文对象 (SillyTavern context)
 * @returns {{ migratedMemories: Array, stats: { total: number, upgraded: number, dormant: number } }}
 */
export function migrateMemoryItems(rawMemories, context = null) {
    const c = context || getContext();
    const VALID_TYPES = new Set(Object.values(MEMORY_TYPES));
    const VALID_SCOPES = new Set(Object.values(MEMORY_SCOPE));

    let migratedCount = 0;
    let upgradedCount = 0;
    let dormantCount = 0;

    const safeList = (Array.isArray(rawMemories) ? rawMemories : []).filter(
        m => m && typeof m === 'object' && typeof m.content === 'string' && m.content.trim().length > 0
    );

    const migratedMemories = safeList.map(m => {
        migratedCount++;

        // 严格类型校验与白名单归一化，杜绝存储型属性注入
        const type = VALID_TYPES.has(m.type) ? m.type : MEMORY_TYPES.FACT;

        let scope = m.scope;
        if (scope && !VALID_SCOPES.has(scope)) {
            scope = null;
        }

        let char = (typeof m.character === 'string' && m.character.trim()) ? m.character.trim() : '';
        let knownBy = Array.isArray(m.known_by)
            ? m.known_by.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
            : null;

        if (!scope) {
            upgradedCount++;
            // 审计修复：对于旧版未显式指定 scope 的记忆，遵循保守封闭原则，归属于当前角色 private (CHARACTER)，
            // 严禁擅自升级为 [name1, name2] 双向共享秘密，防止知情范围无故膨胀
            scope = MEMORY_SCOPE.CHARACTER;
            char = char || (c?.name2 || 'Character');
            knownBy = [char];
        } else if (scope === MEMORY_SCOPE.CHARACTER) {
            char = char || (c?.name2 || 'Character');
            knownBy = [char];
        } else if (scope === MEMORY_SCOPE.SHARED) {
            if (!knownBy || knownBy.length === 0) {
                knownBy = char ? [char] : [];
            }
            if (knownBy.length === 0) {
                dormantCount++;
            }
        } else {
            // WORLD
            knownBy = [];
        }

        const lorebookRef = sanitizeLorebookRef(m.lorebook_ref);

        return {
            ...m,
            id: sanitizeMemoryId(m.id),
            type: type,
            scope: scope,
            character: char,
            known_by: knownBy,
            lorebook_ref: lorebookRef,
            synced_to_world_info: Boolean(m.synced_to_world_info),
            synced_at: typeof m.synced_at === 'string' ? m.synced_at : null,
            // P1 修复旧记忆迁移语义：旧版无 lifecycle 的 archived 项仅代表检索休眠，绝不擅自篡改为 completed
            lifecycle: m.lifecycle || MEMORY_LIFECYCLE.ACTIVE,
            last_activated_floor: Number.isInteger(m.last_activated_floor) ? m.last_activated_floor : (Number.isInteger(m.floor) ? m.floor : 0)
        };
    });

    return {
        migratedMemories,
        stats: {
            total: migratedCount,
            upgraded: upgradedCount,
            dormant: dormantCount
        }
    };
}

/**
 * 完整聊天持久化状态的 Schema 迁移与初始化规范化
 *
 * @param {Object} stored 存储在 metadata[MODULE_NAME] 中的原始对象
 * @param {Object} defaultState 默认状态模板
 * @param {Object} context 上下文对象
 * @returns {Object} 规范化后的 stateCache
 */
export function migrateLegacyState(stored, defaultState, context = null) {
    const c = context || getContext();
    if (!stored || typeof stored !== 'object') {
        return JSON.parse(JSON.stringify(defaultState));
    }

    const rawScene = stored.scene || {};
    const isLegacyVersion = !stored.version || stored.version < 3;

    const { migratedMemories, stats } = migrateMemoryItems(stored.memories, c);

    if (isLegacyVersion && stats.total > 0) {
        console.log(`[${MODULE_NAME}] [Migration Report] 旧版本记忆数据平滑升级完成：共载入 ${stats.total} 条 (自动补齐知情范围 ${stats.upgraded} 条, 知情者待补休眠 ${stats.dormant} 条)`);
    }

    return {
        version: 3,
        state_revision: Number(stored.state_revision) || 0,
        content_revision: Number.isInteger(stored.content_revision)
            ? stored.content_revision
            : (stored.content_revision === undefined ? Number(stored.state_revision) || 0 : 0),
        scene: normalizeSceneState(stored.scene),
        scene_history: normalizeSceneHistory(stored.scene_history),
        memories: migratedMemories,
        chapter_receipts: Array.isArray(stored.chapter_receipts) ? stored.chapter_receipts.filter(t => typeof t === 'string' && /^[a-f0-9]{64}$/.test(t)) : [],
        floor_events: Array.isArray(stored.floor_events) ? stored.floor_events.filter(x => Number.isInteger(x?.index)).slice(-500) : [],
        turn_count: Number(stored.turn_count) || 0,
        last_digest_floor: Number(stored.last_digest_floor) || 0,
        last_digest_message: Number.isInteger(stored.last_digest_message) ? stored.last_digest_message : 0,
        last_digest_time: stored.last_digest_time || '',
        last_digest_summary: stored.last_digest_summary || '尚未执行提炼',
        acl_audit_log: Array.isArray(stored.acl_audit_log)
            ? stored.acl_audit_log.filter(v => v && typeof v.action === 'string').slice(-30) : [],
        last_digest_provider: typeof stored.last_digest_provider === 'string' ? stored.last_digest_provider : null,
        last_digest_model: typeof stored.last_digest_model === 'string' ? stored.last_digest_model : null,
        last_digest_fallback_reason: typeof stored.last_digest_fallback_reason === 'string' ? stored.last_digest_fallback_reason : null,
        last_embedding_provider: typeof stored.last_embedding_provider === 'string' ? stored.last_embedding_provider : null,
        last_embedding_model: typeof stored.last_embedding_model === 'string' ? stored.last_embedding_model : null,
        last_embedding_fallback_count: Number.isInteger(stored.last_embedding_fallback_count) && stored.last_embedding_fallback_count >= 0 ? stored.last_embedding_fallback_count : 0,
        last_embedding_fallback_reason: typeof stored.last_embedding_fallback_reason === 'string' ? stored.last_embedding_fallback_reason : null,
        last_sync_error: stored.last_sync_error && typeof stored.last_sync_error === 'object'
            ? {
                time: typeof stored.last_sync_error.time === 'string' ? stored.last_sync_error.time : '',
                error: typeof stored.last_sync_error.error === 'string' ? stored.last_sync_error.error : '',
                rawSnippet: typeof stored.last_sync_error.rawSnippet === 'string' ? stored.last_sync_error.rawSnippet : '',
                truncated: Boolean(stored.last_sync_error.truncated)
            }
            : null,
        last_digest_error: typeof stored.last_digest_error === 'string' ? stored.last_digest_error : null,
        // 准入诊断同属可观测性数据：重载后保留，避免"零沉淀原因"查不到
        last_digest_rejections: Array.isArray(stored.last_digest_rejections)
            ? stored.last_digest_rejections.filter(r => r && typeof r === 'object').slice(0, 20)
            : [],
        last_digest_downgrades: Array.isArray(stored.last_digest_downgrades)
            ? stored.last_digest_downgrades.filter(r => r && typeof r === 'object').slice(0, 20)
            : [],
        generation_traces: normalizeGenerationTraces(stored.generation_traces)
    };
}

/**
 * 导出记忆与现场数据对象 (供备份与跨会话迁移)
 *
 * @param {Object} state 当前完整状态
 * @param {Object} context 上下文对象
 * @returns {Object} 导出数据包
 */
export function exportMemoryDataPackage(state, context = null) {
    const s = state || {};
    const c = context || getContext();
    return {
        plugin: MODULE_NAME,
        version: EXTENSION_VERSION,
        exported_at: new Date().toISOString(),
        character_name: c?.name2 || 'Character',
        chat_id: c?.chatId || '',
        scene: JSON.parse(JSON.stringify(s.scene || {})),
        scene_history: JSON.parse(JSON.stringify(s.scene_history || [])),
        memories: JSON.parse(JSON.stringify(s.memories || []))
    };
}

/**
 * 导入并合并记忆数据
 * 支持策略：'merge' (合并去重) | 'replace' (全量覆盖)
 *
 * @param {Object} data 待导入的数据包
 * @param {string} strategy 'merge' | 'replace'
 * @param {Object} state 当前状态对象
 * @param {Function} batchUpdateFn 批量更新执行器
 * @param {Object} context 上下文对象
 * @returns {Object} 导入统计与结果
 */
export function importMemoryDataPackage(data, strategy = 'merge', state, batchUpdateFn, context = null) {
    if (!data || typeof data !== 'object') {
        throw new Error('无效的导入数据：根对象不存在');
    }
    if (!Array.isArray(data.memories)) {
        throw new Error('无效的导入数据：缺失 memories 列表');
    }

    const c = context || getContext();

    // 统一数据准入判定层执行格式规范化与权威参与者 ACL 核验 (v0.1.28)
    const participants = getContextParticipants(c, state);
    let aclRejectedCount = 0;
    let skippedCount = 0;
    const validMemories = [];

    // P1-01: 备份导入预处理——通过 migrateMemoryItems 统一处理旧版本缺失 scope/character 等字段，
    // 确保未指定范围的记忆保守升级为当前角色私有 (CHARACTER)，严禁提权至 WORLD
    const { migratedMemories } = migrateMemoryItems(data.memories, c);

    for (const m of migratedMemories) {
        const norm = normalizeAndValidateMemory(m, {
            participants,
            source: 'backup_import',
            maxContentLen: 400,
            context: c,
            defaultScope: MEMORY_SCOPE.CHARACTER
        });

        if (!norm.valid) {
            if (norm.aclRejected) {
                console.warn(`[${MODULE_NAME}] [Import ACL 拦截] ${norm.reason} (内容: "${(m?.content || '').slice(0, 30)}")`);
                aclRejectedCount++;
                try {
                    if (state) recordAclAudit(state, 'import_acl_rejected', { content: m?.content?.slice(0, 30), reason: norm.reason });
                } catch {}
            } else {
                skippedCount++;
            }
            continue;
        }

        validMemories.push(norm.memory);
    }

    const runImport = () => {
        const s = state;
        let importedCount = 0;

        if (strategy === 'replace') {
            const ids = new Set(validMemories.map(m => m.id));
            if (ids.size !== validMemories.length || (data.memories.length && !ids.size)) {
                throw new Error('备份没有有效记忆或存在重复 ID，原库未替换');
            }
            for (const item of validMemories) {
                try { syncEnsureLocalEmbedding(item); } catch {}
            }
            s.memories = validMemories;
            importedCount = validMemories.length;
            // P1-02: 严格规范化场景与时光机栈，防原型污染或脏数据绕过 ACL
            if (data.scene) {
                s.scene = normalizeSceneState(data.scene, s.scene);
            }
            if (data.scene_history) {
                s.scene_history = normalizeSceneHistory(data.scene_history);
            }
        } else {
            // merge: 按内容与 ID 进行保守去重
            const existingIds = new Set(s.memories.map(m => m.id));
            const identity = m => JSON.stringify([
                m.content.trim(), m.type, m.scope, m.character || '', [...(m.known_by || [])].sort(),
                m.lifecycle, m.witness, m.status, !!m.is_tombstone, m.content_digest,
                m.lorebook_ref?.file_name || m.lorebook_ref?.book, m.lorebook_ref?.entry_uid
            ]);
            const existingContents = new Map(s.memories.map(m => [identity(m), m.id]));
            const importedItems = [];
            const remappedIds = new Map();

            for (const item of validMemories) {
                const equivalent = existingContents.get(identity(item));
                if (equivalent) {
                    if (equivalent !== item.id) remappedIds.set(item.id, equivalent);
                    skippedCount++;
                    continue;
                }
                if (existingIds.has(item.id)) {
                    const originalId = item.id;
                    let newId = sanitizeMemoryId(null);
                    while (existingIds.has(newId)) newId = sanitizeMemoryId(null);
                    item.id = newId;
                    remappedIds.set(originalId, newId);
                }
                try { syncEnsureLocalEmbedding(item); } catch {}
                s.memories.push(item);
                importedItems.push(item);
                existingIds.add(item.id);
                existingContents.set(identity(item), item.id);
                importedCount++;
            }

            // ID 冲突改号必须同步改写导入包内部的血缘引用。否则后继的 supersedes
            // 仍会指向当前会话里那个同 ID 的无关条目，形成静默错接。
            if (remappedIds.size > 0) {
                const remap = id => remappedIds.get(id) || id;
                for (const item of importedItems) {
                    if (item.superseded_by) item.superseded_by = remap(item.superseded_by);
                    if (Array.isArray(item.supersedes)) item.supersedes = item.supersedes.map(remap);
                    if (Array.isArray(item.consolidated_from)) item.consolidated_from = item.consolidated_from.map(remap);
                }
            }
            // P1-02: 合并时场景未初始化则安全注入规范化数据
            if (data.scene && (!s.scene.location || s.scene.location === '现场未知')) {
                s.scene = normalizeSceneState(data.scene, s.scene);
            }
            if (Array.isArray(data.scene_history) && (!s.scene_history || s.scene_history.length === 0)) {
                s.scene_history = normalizeSceneHistory(data.scene_history);
            }
        }

        // 血缘指针一致性修补：导入包可能只带了后继条目、没带前驱（或反之），
        // 留下指向不存在 ID 的 superseded_by。这种悬空指针会让注入器把条目
        // 当作"已被替代"压制掉，而用户在血缘图里又找不到是谁替代的。
        const liveIds = new Set(s.memories.map(m => m.id));
        for (const m of s.memories) {
            if (m.superseded_by && (m.id === m.superseded_by || !liveIds.has(m.superseded_by))) {
                m.superseded_by = undefined;
            }
            if (Array.isArray(m.supersedes)) {
                const kept = m.supersedes.filter(id => id !== m.id && liveIds.has(id));
                if (kept.length > 0) m.supersedes = kept;
                else delete m.supersedes;
            }
            if (Array.isArray(m.consolidated_from)) {
                const kept = m.consolidated_from.filter(id => id !== m.id && liveIds.has(id));
                if (kept.length > 0) m.consolidated_from = kept;
                else delete m.consolidated_from;
            }
        }

        return {
            success: true,
            count: importedCount,
            imported: importedCount,
            total: s.memories.length,
            skipped: skippedCount,
            aclRejected: aclRejectedCount
        };
    };

    if (typeof batchUpdateFn === 'function') {
        return batchUpdateFn(runImport);
    }
    return runImport();
}
