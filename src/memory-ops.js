/**
 * ST-Persistent-Memory - 记忆领域 CRUD、单条状态流转与兼容门面 (Memory Operations, v0.1.60)
 * 职责：
 * 1. 单条记忆准入、越权提权拦截与保守融合去重 (addMemory)
 * 2. 单条记忆编辑、删除、生命周期与状态/类型轮转 (updateMemory / deleteMemory / setMemoryLifecycle / cycle*)
 * 3. 物理同源重导出 ./memory-match.js (复活门禁) 与 ./memory-lifecycle.js (回收/沉睡/血缘/导入导出/重建索引)
 */

import { MODULE_NAME, MEMORY_STATUS, MEMORY_LIFECYCLE, MEMORY_TYPES, MEMORY_SCOPE } from './config.js';
import { syncEnsureLocalEmbedding } from './vector.js';
import { getContextParticipants } from './acl-participants.js';
import { normalizeAndValidateMemory, checkAclEscalation, recordAclAudit } from './acl-ingress.js';
import { safeClone, sanitizeLorebookRef } from './normalizers.js';
import { getState, saveCurrentState, markContentDirty } from './store.js';
import { getSettings } from './settings.js';
import { calculateTextSimilarity, hasNegationWord, areSetsEqual, linkSupersedes } from './memory-match.js';

export { findDormantResurrectCandidate } from './memory-match.js';
export {
    exportMemoryData,
    importMemoryData,
    purgeArchivedMemories,
    applyInactivitySleep,
    getMemoryLineage,
    reindexAllMemories
} from './memory-lifecycle.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

export function addMemory(item, options = {}) {
    if (!item || typeof item !== 'object') return null;
    const s = getState();
    const c = options.context || getContext();

    // 统一数据准入判定层执行格式规范化与权威参与者 ACL 核验 (v0.1.28)
    const norm = normalizeAndValidateMemory(item, {
        participants: options.participants !== undefined ? options.participants : getContextParticipants(c, s),
        source: options.source || 'add_memory',
        context: c,
        maxContentLen: options.maxContentLen ?? 400,
        bypassAcl: options.bypassAcl
    });

    if (!norm.valid) {
        console.warn(`[${MODULE_NAME}] [Fail-Closed] 记忆数据未能通过准入校验: ${norm.reason}`);
        return null;
    }

    const candidate = norm.memory;
    let targetScope = candidate.scope;
    let targetChar = candidate.character;
    let knownBy = candidate.known_by;
    const content = candidate.content;
    const targetType = candidate.type;

    // 规则 C (P1-03 核心)：越权提权防线——若既有记忆库中已存在语义吻合的私有/共享条目，严禁通过新输出扩大既有知识范围
    for (const existing of s.memories) {
        if (existing.lifecycle === MEMORY_LIFECYCLE.COMPLETED ||
            existing.lifecycle === MEMORY_LIFECYCLE.SUPERSEDED ||
            existing.lifecycle === MEMORY_LIFECYCLE.REFUTED) {
            continue;
        }
        const sim = calculateTextSimilarity(existing.content, content);
        if (sim >= 0.70) {
            const escCheck = checkAclEscalation(existing, { scope: targetScope, character: targetChar, known_by: knownBy });
            if (escCheck.violated) {
                console.warn(`[${MODULE_NAME}] [Visibility Escalation Guard] 拦截模型扩大已有受限条目 (ID: ${existing.id}) 的可见范围，强制继承既有 ACL`);
                targetScope = escCheck.inheritedAcl.scope;
                targetChar = escCheck.inheritedAcl.character || '';
                knownBy = escCheck.inheritedAcl.known_by ? [...escCheck.inheritedAcl.known_by] : [];
                recordAclAudit(s, 'scope_escalation_blocked', { existingId: existing.id, attemptedScope: candidate.scope, inheritedScope: targetScope });
                break;
            }
        }
    }

    const newKeys = Array.isArray(item.trigger_keys)
        ? Array.from(new Set(item.trigger_keys
            .filter(k => typeof k === 'string' && k.trim())
            .map(k => k.trim().slice(0, 30)))
          ).slice(0, 12)
        : [];

    const itemHasNegation = hasNegationWord(content);

    const exactOnly = getSettings().activeGameplayPreset === 'mystery_detective';
    const numbers = text => JSON.stringify(text.match(/\d+(?:\.\d+)?/g) || []);
    for (const existing of s.memories) {
        // Chapter reports must not merge with primary evidence or other chapters.
        if (options.chapterOrigin || existing.chapter_origin) continue;
        // 规则 1：类型不一致绝对不合并
        if (existing.type !== targetType || candidate.supersedes?.includes(existing.id)) continue;
        if (content !== existing.content && (exactOnly || numbers(existing.content) !== numbers(content))) continue;

        // 规则 2：知情范围或目标角色不一致绝对不合并 (防串戏)
        if (existing.scope !== targetScope || (existing.character || '') !== targetChar) {
            continue;
        }

        // 规则 2.1 (P1 修复)：对于 shared 共享记忆，双方知情者集合必须完全等价才允许合并！
        // 绝不因为甲知道某事、乙也知道某事，就粗暴合并为甲乙共同经历！
        if (targetScope === MEMORY_SCOPE.SHARED) {
            if (!areSetsEqual(existing.known_by, knownBy)) {
                continue;
            }
        }

        // 规则 3：否定立场对立绝对不合并
        if (itemHasNegation !== hasNegationWord(existing.content)) continue;

        // 规则 4：已完成 (completed)、已被取代 (superseded) 或已被证伪 (refuted) 绝不参与合并或复活
        if (existing.lifecycle === MEMORY_LIFECYCLE.COMPLETED ||
            existing.lifecycle === MEMORY_LIFECYCLE.SUPERSEDED ||
            existing.lifecycle === MEMORY_LIFECYCLE.REFUTED) {
            continue;
        }

        // 规则 5：主观推断 (Inference) 绝不轻易合并，保护认知演变时间线
        const threshold = targetType === MEMORY_TYPES.INFERENCE ? 0.94 : 0.86;
        const similarity = calculateTextSimilarity(existing.content, content);

        if (similarity >= threshold) {
            existing.trigger_keys = Array.from(new Set([...(existing.trigger_keys || []), ...newKeys])).slice(0, 12);

            if (content.length > existing.content.length && content.includes(existing.content)) {
                existing.content = content;
            }

            // 常驻状态不被融合吞掉：显式置顶的新条目应把既有条目一并提升为常驻
            if (item.status === MEMORY_STATUS.PINNED) {
                existing.status = MEMORY_STATUS.PINNED;
            }

            // witness 融合遵循保守 AND：任一来源"未亲历"即判未亲历；仅当双方都显式亲历才升级为 true
            const incomingWitness = typeof candidate.witness === 'boolean' ? candidate.witness : undefined;
            if (incomingWitness === false || existing.witness === false) {
                existing.witness = false;
            } else if (incomingWitness === true && existing.witness === true) {
                existing.witness = true;
            }

            // 保留条目初始创建楼层，仅刷新最后活跃楼层
            const currentFloor = Number.isInteger(item.floor) ? item.floor : (Number.isInteger(existing.last_activated_floor) ? existing.last_activated_floor : (existing.floor || 0));
            existing.last_activated_floor = currentFloor;
            existing.updated_at = new Date().toISOString();

            if (candidate.consolidated_from?.length) {
                existing.consolidated_from = [...new Set([...(existing.consolidated_from || []),
                    ...candidate.consolidated_from])].filter(id => id !== existing.id);
            }
            syncEnsureLocalEmbedding(existing);
            markContentDirty();
            // 融合条目同样可以承担"取代"职责：把被声明的旧条目接到这条既有条目上
            const linkedOnMerge = linkSupersedes(s, existing.id, candidate.supersedes);
            if (linkedOnMerge.length > 0) {
                existing.supersedes = Array.from(new Set([...(existing.supersedes || []), ...linkedOnMerge])).slice(0, 3);
            }

            console.log(`[${MODULE_NAME}] [保守融合] 匹配到高度吻合条目，融合触发词: "${existing.content}"`);
            saveCurrentState();
            return safeClone(existing);
        }
    }

    // 创建全新独立条目
    const newItem = {
        id: 'mem-' + Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 6),
        type: targetType,
        ...(options.chapterOrigin ? { chapter_origin: safeClone(options.chapterOrigin) } : {}),
        content: content,
        trigger_keys: newKeys,
        status: item.status || MEMORY_STATUS.TRIGGERED,
        lifecycle: item.lifecycle || MEMORY_LIFECYCLE.ACTIVE,
        character: targetChar,
        scope: targetScope,
        known_by: knownBy,
        lorebook_ref: sanitizeLorebookRef(item.lorebook_ref),
        floor: item.floor || 0,
        last_activated_floor: item.floor || 0,
        consolidated_from: Array.isArray(item.consolidated_from) ? item.consolidated_from.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim()) : undefined,
        superseded_by: (typeof item.superseded_by === 'string' && item.superseded_by.trim()) ? item.superseded_by.trim() : undefined,
        last_woken_floor: Number.isInteger(item.last_woken_floor) ? item.last_woken_floor : undefined,
        // witness 三态透传：显式 true/false 才写，缺失保持 undefined（旧数据与漏标注均按可见处理）
        ...(typeof candidate.witness === 'boolean' ? { witness: candidate.witness } : {}),
        // supersedes 由落库后的双向链接确认，未联通的 ID 不写入（见下方 linkSupersedes）
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
    };

    // 建立双向取代指针：旧条目 → superseded_by 指向本条，本条 → supersedes 记录成功的旧 ID
    const linkedOnCreate = linkSupersedes(s, newItem.id, candidate.supersedes);
    if (linkedOnCreate.length > 0) {
        newItem.supersedes = linkedOnCreate.slice(0, 3);
    }

    try {
        syncEnsureLocalEmbedding(newItem);
    } catch {}

    s.memories.push(newItem);
    markContentDirty();
    saveCurrentState();
    return safeClone(newItem);
}

export function updateMemory(id, patch) {
    if (!patch || typeof patch !== 'object') return null;
    const s = getState();
    const idx = s.memories.findIndex(m => m.id === id);
    if (idx === -1) return null;

    const current = s.memories[idx];
    const updated = { ...current };

    if (typeof patch.content === 'string') {
        // 与准入网关保持一致的内容上限 (最长 400 字)，杜绝 UI 编辑长记忆时被静默截断
        const maxLen = Math.max(150, Math.min(400, Number(getSettings().maxMemContentLen) || 400));
        const trimmed = patch.content.trim().slice(0, maxLen);
        if (trimmed) {
            updated.content = trimmed;
        }
    }

    if (Array.isArray(patch.trigger_keys)) {
        updated.trigger_keys = Array.from(new Set(patch.trigger_keys
            .filter(k => typeof k === 'string' && k.trim())
            .map(k => k.trim().slice(0, 30))
        )).slice(0, 12);
    }

    if (patch.type) {
        const VALID_TYPES = new Set(Object.values(MEMORY_TYPES));
        if (VALID_TYPES.has(patch.type)) {
            updated.type = patch.type;
        }
    }

    if (patch.status) {
        const VALID_STATUSES = new Set(Object.values(MEMORY_STATUS));
        if (VALID_STATUSES.has(patch.status)) {
            updated.status = patch.status;
        }
    }

    if (patch.lifecycle) {
        const VALID_LIFECYCLES = new Set(Object.values(MEMORY_LIFECYCLE));
        if (VALID_LIFECYCLES.has(patch.lifecycle)) {
            updated.lifecycle = patch.lifecycle;
        }
    }

    // 用户手动编辑 witness：显式 true/false 才覆盖；传 null 表示清除标注（回到"缺失=可见"）
    if (patch.witness === true || patch.witness === false) {
        updated.witness = patch.witness;
    } else if (patch.witness === null) {
        delete updated.witness;
    }

    if (patch.lorebook_ref !== undefined) {
        updated.lorebook_ref = sanitizeLorebookRef(patch.lorebook_ref);
    }
    if (updated.content !== current.content ||
        (patch.lorebook_ref !== undefined && JSON.stringify(updated.lorebook_ref) !== JSON.stringify(current.lorebook_ref))) {
        updated.synced_to_world_info = false;
        updated.synced_at = null;
    }
    if (patch.synced_to_world_info !== undefined) {
        updated.synced_to_world_info = Boolean(patch.synced_to_world_info);
    }

    if (patch.synced_at !== undefined) {
        updated.synced_at = typeof patch.synced_at === 'string' ? patch.synced_at : null;
    }

    if (patch.consolidated_from !== undefined) {
        updated.consolidated_from = Array.isArray(patch.consolidated_from)
            ? patch.consolidated_from.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
            : null;
    }

    if (patch.superseded_by !== undefined) {
        updated.superseded_by = (typeof patch.superseded_by === 'string' && patch.superseded_by.trim())
            ? patch.superseded_by.trim()
            : null;
    }

    if (patch.last_woken_floor !== undefined) {
        updated.last_woken_floor = Number.isInteger(patch.last_woken_floor) ? patch.last_woken_floor : null;
    }

    if (patch.content !== undefined || patch.trigger_keys !== undefined || patch.type !== undefined || patch.lorebook_ref !== undefined) {
        try {
            syncEnsureLocalEmbedding(updated);
        } catch {}
    }

    updated.updated_at = new Date().toISOString();
    s.memories[idx] = updated;
    markContentDirty();
    saveCurrentState();
    return safeClone(updated);
}

export function deleteMemory(id) {
    if (!id || typeof id !== 'string') return false;
    const s = getState();
    const initialLen = s.memories.length;
    s.memories = s.memories.filter(m => m.id !== id);
    if (s.memories.length !== initialLen) {
        // 同步清理指向被删条目的血缘引用，避免演化拓扑悬空
        for (const m of s.memories) {
            if (m && m.superseded_by === id) m.superseded_by = null;
            if (m && Array.isArray(m.supersedes) && m.supersedes.includes(id)) {
                m.supersedes = m.supersedes.filter(sid => sid !== id);
                if (m.supersedes.length === 0) delete m.supersedes;
            }
            if (m && Array.isArray(m.consolidated_from) && m.consolidated_from.includes(id)) {
                m.consolidated_from = m.consolidated_from.filter(cid => cid !== id);
            }
        }
        markContentDirty();
        saveCurrentState();
        return true;
    }
    return false;
}

/**
 * 显式更新条目生命周期状态 (completed / superseded / refuted)
 */
export function setMemoryLifecycle(id, newLifecycle) {
    const validLifecycles = new Set(Object.values(MEMORY_LIFECYCLE));
    if (!validLifecycles.has(newLifecycle)) return;

    updateMemory(id, {
        lifecycle: newLifecycle,
        status: newLifecycle === MEMORY_LIFECYCLE.ACTIVE ? MEMORY_STATUS.TRIGGERED : MEMORY_STATUS.ARCHIVED
    });
}

export function cycleMemoryStatus(id) {
    const s = getState();
    const item = s.memories.find(m => m.id === id);
    if (!item) return;

    if (item.status === MEMORY_STATUS.PINNED) {
        item.status = MEMORY_STATUS.TRIGGERED;
    } else if (item.status === MEMORY_STATUS.TRIGGERED) {
        item.status = MEMORY_STATUS.ARCHIVED;
    } else {
        item.status = MEMORY_STATUS.PINNED;
        // 若手动将记忆置为常驻，且其当前处于非 active 状态，自动唤醒为 active，防止出现“已常驻却被生命周期拦截不注入”的误解
        if (item.lifecycle && item.lifecycle !== MEMORY_LIFECYCLE.ACTIVE) {
            item.lifecycle = MEMORY_LIFECYCLE.ACTIVE;
        }
    }

    markContentDirty();
    saveCurrentState();
}

export function cycleMemoryType(id) {
    const s = getState();
    const item = s.memories.find(m => m.id === id);
    if (!item) return;

    const types = [MEMORY_TYPES.FACT, MEMORY_TYPES.STATEMENT, MEMORY_TYPES.INFERENCE, MEMORY_TYPES.TODO];
    const currentIdx = types.indexOf(item.type);
    const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % types.length;
    item.type = types[nextIdx];
    item.updated_at = new Date().toISOString();

    syncEnsureLocalEmbedding(item);
    markContentDirty();
    saveCurrentState();
}
