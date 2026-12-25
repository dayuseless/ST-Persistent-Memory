/**
 * ST-Persistent-Memory - 记忆领域 CRUD、复活门禁与生命周期演化服务 (Memory Operations, v0.1.60)
 * 职责：
 * 1. 记忆准入、越权提权拦截、保守融合去重与双向取代指针构建 (addMemory / linkSupersedes)
 * 2. 退役条目复活门禁检测 (findDormantResurrectCandidate)
 * 3. 记忆编辑、删除、状态/类型轮转、生命周期流转与演化血缘追溯
 * 4. 终态记忆垃圾回收与血缘墓碑保留 (purgeArchivedMemories)
 * 5. 自动沉睡巡检 (applyInactivitySleep)、向量重建 (reindexAllMemories) 与备份导出导入封装
 */

import { MODULE_NAME, MEMORY_STATUS, MEMORY_LIFECYCLE, MEMORY_TYPES, MEMORY_SCOPE } from './config.js';
import { syncEnsureLocalEmbedding, reindexMemories, embeddingModelKey } from './semantic.js';
import { getContextParticipants, normalizeAndValidateMemory, checkAclEscalation, recordAclAudit } from './acl.js';
import { watchSession } from './session.js';
import { safeClone, sanitizeLorebookRef } from './normalizers.js';
import { exportMemoryDataPackage, importMemoryDataPackage } from './migration.js';
import { getState, saveCurrentState, batchUpdate, markContentDirty } from './store.js';
import { getSettings } from './settings.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

/**
 * 归一化双文本相似度 [0.0, 1.0]
 */
function calculateTextSimilarity(str1, str2) {
    if (!str1 || !str2) return 0;
    if (str1 === str2) return 1.0;
    const s1 = String(str1).toLowerCase().replace(/\s+/g, '');
    const s2 = String(str2).toLowerCase().replace(/\s+/g, '');
    if (s1 === s2) return 1.0;

    // 包含关系加权 (严格夹紧在 1.0 以内)
    if (s1.includes(s2) || s2.includes(s1)) {
        const ratio = Math.min(s1.length, s2.length) / Math.max(s1.length, s2.length);
        return Math.min(1.0, ratio * 0.7 + 0.25);
    }

    const set1 = new Set();
    for (let i = 0; i < s1.length - 1; i++) set1.add(s1.slice(i, i + 2));
    const set2 = new Set();
    for (let i = 0; i < s2.length - 1; i++) set2.add(s2.slice(i, i + 2));

    if (set1.size === 0 || set2.size === 0) return 0;

    let intersection = 0;
    for (const item of set1) {
        if (set2.has(item)) intersection++;
    }

    const dice = (2 * intersection) / (set1.size + set2.size);
    return Math.max(0.0, Math.min(1.0, dice));
}

function hasNegationWord(text) {
    if (!text || typeof text !== 'string') return false;
    const s = text.toLowerCase();
    // P2 改进：英文单词边界精准匹配 (避免 notable, nobody, normal 等误判)
    if (/\b(not|never|no|deny|denies|denied|refuse|refuses|refused|cannot|can't|won't|don't|didn't|isn't|aren't)\b/i.test(s)) {
        return true;
    }
    // 中文：排除常见非否定虚词“不仅”、“不只”、“不断”等，匹配真正否定动词/形容词组合
    const cleanedZh = s.replace(/不仅|不只|不单|不断|不愧|不懈|无微不至|无所不在|无论/g, '');
    const zhNegationRegex = /(?:[不没未非别无莫弗])[\u4e00-\u9fa5]/;
    return zhNegationRegex.test(cleanedZh);
}

function areSetsEqual(arr1, arr2) {
    const s1 = new Set(Array.isArray(arr1) ? arr1 : []);
    const s2 = new Set(Array.isArray(arr2) ? arr2 : []);
    if (s1.size !== s2.size) return false;
    for (const item of s1) {
        if (!s2.has(item)) return false;
    }
    return true;
}

/**
 * 复活阻断阈值：候选与已退役旧条目的相似度达到它，且候选未声明取代该条时，
 * 视为"把退役事实换个说法又塞回来"，不得以新的 active 条目入库。
 */
const RESURRECT_SIMILARITY = 0.80;
const RESURRECT_BLOCKING_LIFECYCLES = new Set([
    MEMORY_LIFECYCLE.SUPERSEDED,
    MEMORY_LIFECYCLE.REFUTED
]);

/**
 * 复活比对时的类型族（内部使用）。
 *
 * fact 与 statement 描述的都是"已经发生过的事"，区别只在于它是叙述还是某人亲口说的，
 * 因此同一个事实在这两者之间改写时仍算同一件事 —— 否则模型把旧 statement 换成
 * fact 重写一遍，就能绕开复活门禁（合并也会因"类型不一致"跳过，两边都不管）。
 * inference（主观推测）单独成族，保护认知演变轨迹；todo 同理。
 */
const RESURRECT_TYPE_FAMILY = new Map([
    [MEMORY_TYPES.FACT, 'assertion'],
    [MEMORY_TYPES.STATEMENT, 'assertion']
]);

function areResurrectComparableTypes(a, b) {
    if (a === b) return true;
    const fa = RESURRECT_TYPE_FAMILY.get(a);
    const fb = RESURRECT_TYPE_FAMILY.get(b);
    return Boolean(fa) && fa === fb;
}

/**
 * 查找"已退役但仍与候选高度相似"的旧条目 (Dormant Resurrect Candidate)。
 *
 * 用途：在落库前挡住"被取代/被证伪的事实被重新提炼成一条全新条目"。
 * 注意这是纯文本判定，不依赖模型是否标注 supersedes；模型显式声明取代某条时，
 * 该条会被跳过（正规的换代路径）。
 *
 * @param {object} state - 记忆系统状态
 * @param {{content:string,type:string,scope:string,character?:string,known_by?:Array<string>,supersedes?:Array<string>}} candidate
 * @returns {object|null} 命中的旧条目（safeClone 前的原对象），没有则 null
 */
export function findDormantResurrectCandidate(state, candidate) {
    if (!state || !candidate || typeof candidate.content !== 'string' || !candidate.content.trim()) return null;
    const declared = new Set(
        Array.isArray(candidate.supersedes)
            ? candidate.supersedes.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim())
            : []
    );
    const scope = candidate.scope;
    const character = candidate.character || '';

    for (const existing of state.memories || []) {
        if (!existing || !RESURRECT_BLOCKING_LIFECYCLES.has(existing.lifecycle)) continue;
        if (declared.has(existing.id)) continue;                 // 正规换代：允许
        if (!areResurrectComparableTypes(existing.type, candidate.type)) continue; // 跨语义族不算同一事实
        if ((existing.scope || '') !== (scope || '')) continue;   // 跨权限范围不算复活
        if ((existing.character || '') !== character) continue;
        if (scope === MEMORY_SCOPE.SHARED && !areSetsEqual(existing.known_by, candidate.known_by || [])) continue;

        const comparisonText = getResurrectComparisonText(existing);
        let sim = calculateTextSimilarity(comparisonText, candidate.content);
        // 兼容 v0.1.58 已生成的 80 字墓碑摘要：旧数据无法还原完整原文，
        // 额外与候选的等长前缀比对，避免长原文在清理归档后再次绕过门禁。
        if (existing.is_tombstone && comparisonText && candidate.content.length > comparisonText.length) {
            sim = Math.max(sim, calculateTextSimilarity(
                comparisonText,
                candidate.content.slice(0, comparisonText.length)
            ));
        }
        if (sim >= RESURRECT_SIMILARITY) {
            return { ...existing, _resurrectSimilarity: sim };
        }
    }
    return null;
}

/**
 * 取用于复活相似度比对的历史文本（内部使用）。
 *
 * 墓碑条目的 content 在归档清理时会被改写成 `[已归档结项: 前30字]`，
 * 直接拿它比对会把相似度系统性拉低，让门禁对已归档的旧事实失效。
 * 因此优先使用 content_digest（原文摘要），其次才是 content。
 *
 * @param {object} mem
 * @returns {string}
 */
function getResurrectComparisonText(mem) {
    if (!mem) return '';
    if (typeof mem.content_digest === 'string' && mem.content_digest.trim()) return mem.content_digest;
    return typeof mem.content === 'string' ? mem.content : '';
}

/**
 * 建立取代关系的双向指针（内部使用）。
 *
 * 输入：状态、新条目 ID、候选声明的旧条目 ID 列表。
 * 行为：仅当旧条目存在且不等于新条目时，写 old.superseded_by = newId 并把旧条目置为 superseded；
 *       返回真正建立成功的 ID 列表，供新条目记录 supersedes（保证双向一致）。
 * 输出：string[] 成功联通的旧条目 ID。
 */
function linkSupersedes(s, newId, supersedes) {
    const linked = [];
    if (!newId || !Array.isArray(supersedes)) return linked;
    for (const oldId of supersedes) {
        if (typeof oldId !== 'string' || !oldId.trim() || oldId === newId) continue;
        const old = s.memories.find(m => m.id === oldId);
        if (!old) continue;
        // 已经被别的条目取代过：绝不改写指针。
        // 否则上一个后继会从这条链上脱落（它的 supersedes 还指着 old，而 old 已指向别人），
        // 血缘追溯在这里断掉，而且旧的 superseded_by 信息无法恢复。
        if (old.superseded_by && old.superseded_by !== newId) continue;
        old.superseded_by = newId;
        old.lifecycle = MEMORY_LIFECYCLE.SUPERSEDED;
        old.updated_at = new Date().toISOString();
        linked.push(oldId);
    }
    return linked;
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
                console.log(`[${MODULE_NAME}] [Auto-Sleep] 记忆 [${mem.id}] 超过 ${sleepTurns} 轮未命中 (最后活跃: 楼层 ${lastActive}, 当前: 楼层 ${currentTurn})，已自动转入沉睡休眠`);
            }
        }
    }

    if (sleptCount > 0) {
        saveCurrentState();
    }
    return { sleptCount };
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
    if (result.updated > 0) {
        batchUpdate(() => {
            for (const [i, m] of draft.entries()) {
                const { embedding, embedding_hash, embedding_provider, embedding_model_key } = m;
                Object.assign(s.memories[i], { embedding, embedding_hash, embedding_provider, embedding_model_key });
            }
        });
    }
    result.fallback = settings.embeddingProvider === 'custom_api'
        ? draft.filter(m => m.embedding_provider !== 'custom_api').length : 0;
    return result;
}
