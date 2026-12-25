/**
 * ST-Persistent-Memory - 提炼落盘与伴随协议流水线 (Data Ingestion & Application Pipeline)
 * 职责：
 * 1. 同步伴随记忆标签解析与正文剥离 (extractAndApplySyncTag)
 * 2. 提炼候选活跃记忆场景化过滤 (filterMemoriesForDigest)
 * 3. 提炼/伴随结构化数据原子写回与生命周期流转 (applyExtractedData)
 *
 * @version 0.1.60
 */

import { MODULE_NAME, MEMORY_LIFECYCLE, MEMORY_SCOPE } from './config.js';
import { getState, updateScene, addMemory, setMemoryLifecycle, saveCurrentState, batchUpdate } from './state.js';
import { getContextParticipants } from './acl.js';
import { cleanAndParseJson } from './parser.js';
import { validateExtractedPayload } from './schema.js';
import { SYNC_TAG_REGEX } from './prompt.js';
import { chapterEvidence } from './chapter-coop.js';
import { attachDigestTrace } from './trace.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

/**
 * 仅返回与当前场景有关的活跃记忆，供提炼请求发送。
 * 已知场景（包括显式空场景）优先于近期发言者；只有场景未知时才使用近期对话作为保守回退。
 */
export function filterMemoriesForDigest(memories, {
    sceneParticipants,
    conversationParticipants = [],
    fallbackParticipants = []
} = {}) {
    const participants = Array.isArray(sceneParticipants)
        ? sceneParticipants
        : [...conversationParticipants, ...fallbackParticipants];
    const activeChars = new Set(participants.filter(Boolean));
    const supported = chapterEvidence(getContext());

    return (Array.isArray(memories) ? memories : []).filter(memory => {
        if (memory.lifecycle !== MEMORY_LIFECYCLE.ACTIVE || !supported(memory)) return false;
        if (memory.scope === MEMORY_SCOPE.WORLD) return true;
        if (memory.scope === MEMORY_SCOPE.CHARACTER) {
            return Boolean(memory.character && activeChars.has(memory.character));
        }
        if (memory.scope === MEMORY_SCOPE.SHARED) {
            const knownList = Array.isArray(memory.known_by)
                ? memory.known_by
                : (memory.character ? [memory.character] : []);
            return knownList.some(name => activeChars.has(name));
        }
        return false;
    });
}

function formatSceneFieldForDiff(val) {
    if (Array.isArray(val)) return val.join('、');
    if (val === undefined || val === null) return '';
    return String(val);
}

/**
 * 将解析出的数据更新到底层状态库
 */
export function applyExtractedData(payload, floor = 0, traceSink = null) {
    if (!payload || typeof payload !== 'object') return '无有效更新';

    return batchUpdate(() => {
        const state = getState();
        let sceneUpdated = false;
        let addedCount = 0;
        let updatedCount = 0;

        // 1. PATCH 语义更新现场快照 (精准区分继承与清空)
        if (payload.scene && typeof payload.scene === 'object') {
            const prevScene = traceSink ? {
                location: state?.scene?.location,
                time: state?.scene?.time,
                action: state?.scene?.action,
                tension: state?.scene?.tension,
                unresolved: state?.scene?.unresolved,
                in_scene_characters: Array.isArray(state?.scene?.in_scene_characters)
                    ? [...state.scene.in_scene_characters]
                    : state?.scene?.in_scene_characters
            } : null;

            updateScene(payload.scene, '模型提炼');
            sceneUpdated = true;

            if (traceSink && Array.isArray(traceSink.scene_diff) && prevScene) {
                const nextScene = state?.scene || {};
                for (const field of ['location', 'time', 'action', 'tension', 'unresolved', 'in_scene_characters']) {
                    const beforeStr = formatSceneFieldForDiff(prevScene[field]);
                    const afterStr = formatSceneFieldForDiff(nextScene[field]);
                    if (beforeStr !== afterStr) {
                        traceSink.scene_diff.push({
                            field,
                            before: beforeStr.slice(0, 60),
                            after: afterStr.slice(0, 60)
                        });
                    }
                }
            }
        }

        // 2. 显式生命周期流转 (completed / superseded / refuted)
        if (Array.isArray(payload.lifecycle_updates)) {
            const validLifecycles = new Set(Object.values(MEMORY_LIFECYCLE));
            for (const up of payload.lifecycle_updates) {
                if (up && up.id && up.lifecycle) {
                    const prevMem = traceSink && Array.isArray(traceSink.lifecycle)
                        ? (state?.memories || []).find(m => m.id === up.id)
                        : null;
                    setMemoryLifecycle(up.id, up.lifecycle);
                    if (prevMem && validLifecycles.has(up.lifecycle)) {
                        traceSink.lifecycle.push({
                            id: up.id,
                            from: prevMem.lifecycle || MEMORY_LIFECYCLE.ACTIVE,
                            to: up.lifecycle,
                            snippet: String(prevMem.content || '').slice(0, 60)
                        });
                    }
                    updatedCount++;
                }
            }
        }

        // 3. 追加新记忆（通过 addMemory 自动触发防幻觉与保守融合）
        if (Array.isArray(payload.new_memories)) {
            for (const m of payload.new_memories) {
                if (m && m.content) {
                    const beforeIds = traceSink
                        ? new Set((state?.memories || []).map(item => item.id))
                        : null;
                    const added = addMemory({
                        type: m.type,
                        content: m.content,
                        trigger_keys: m.trigger_keys,
                        status: m.status,
                        character: m.character,
                        scope: m.scope,
                        known_by: m.known_by,
                        lorebook_ref: m.lorebook_ref,
                        witness: m.witness,
                        // 本条声明取代的旧条目 (与旧条目 superseded_by 互为镜像，由 addMemory 建双向指针)
                        supersedes: Array.isArray(m.supersedes) ? m.supersedes : undefined,
                        floor: floor
                    }, {
                        // 这里必须沿用提炼来源：这批数据刚在 validateExtractedPayload 里按
                        // 'ai_extraction' 规则（含剧情实体降级）校验过。若此处退回默认的
                        // 'add_memory'，会拿人工录入的严格规则再判一次，把已降级的条目二次拒掉。
                        source: 'ai_extraction'
                    });
                    if (added) {
                        addedCount++;
                        if (traceSink && beforeIds) {
                            const ref = {
                                id: added.id,
                                type: added.type,
                                scope: added.scope,
                                snippet: String(added.content || '').slice(0, 60)
                            };
                            if (beforeIds.has(added.id)) {
                                if (Array.isArray(traceSink.merged)) traceSink.merged.push(ref);
                            } else {
                                if (Array.isArray(traceSink.added)) traceSink.added.push(ref);
                            }
                            if (Array.isArray(added.supersedes) && Array.isArray(traceSink.superseded)) {
                                for (const oldId of added.supersedes) {
                                    traceSink.superseded.push({ old_id: oldId, new_id: added.id });
                                }
                            }
                        }
                    }
                }
            }
        }

        const parts = [];
        if (sceneUpdated) parts.push('快照更新');
        if (addedCount > 0) parts.push(`沉淀 ${addedCount} 条记忆`);
        if (updatedCount > 0) parts.push(`流转 ${updatedCount} 条状态`);
        if (parts.length === 0) parts.push('情境稳定，无新记忆沉淀');

        return parts.join(' | ');
    });
}

/**
 * 同步伴随标签解析与正文剥离
 */
export function extractAndApplySyncTag(rawText) {
    if (!rawText || typeof rawText !== 'string') return rawText;

    const match = rawText.match(SYNC_TAG_REGEX);
    if (!match) return rawText;

    const jsonStr = match[1].trim();
    const cleanText = rawText.replace(SYNC_TAG_REGEX, '').trim();

    const state = getState();
    const participants = getContextParticipants(getContext(), state);
    const rawPayload = cleanAndParseJson(jsonStr);
    const payload = validateExtractedPayload(rawPayload, state.memories || [], participants);

    if (payload) {
        // P2 修复：将合法伴随数据入库与 last_sync_error 清除纳入同一原子事务，确保清除操作立即落盘并持久化
        const summary = batchUpdate(() => {
            const turn = getContext()?.chat?.filter(m => !m.is_user).length ?? 0;
            const traceSink = { added: [], merged: [], lifecycle: [], superseded: [], scene_diff: [] };
            const res = applyExtractedData(payload, turn, traceSink);
            state.turn_count = turn;
            state.last_digest_rejections = payload.rejections || [];
            state.last_digest_downgrades = payload.downgrades || [];
            state.last_sync_error = null;
            try {
                attachDigestTrace({
                    status: 'success',
                    mode: 'sync',
                    provider: 'sync_tag',
                    summary: res,
                    mutations: {
                        ...traceSink,
                        rejections: payload.rejections || [],
                        downgrades: payload.downgrades || []
                    }
                }, { floor: turn, triggerType: 'sync_tag', persist: false });
            } catch {}
            return res;
        });
        console.log(`[${MODULE_NAME}] [Sync] 伴生标签通过验证并成功入库: ${summary}`);
        window.toastr?.success?.(summary, '伴随标签提炼入库');
        return cleanText;
    } else {
        // P2-05 修复：标签校验失败绝不静默丢弃，留存错误日志并提供 HUD 可观测性
        const failReason = !rawPayload ? 'JSON 解析失败 (标签格式畸形)' : 'Schema 校验未通过 (缺少必要核心字段或类型非法)';
        console.warn(`[${MODULE_NAME}] [Sync] 伴生标签验证失败: ${failReason}`, jsonStr.slice(0, 160));
        const MAX_SYNC_ERROR_RAW_CHARS = 4000;
        state.last_sync_error = {
            time: new Date().toLocaleTimeString(),
            error: failReason,
            // 保留足够完整的原始标签用于排错，同时使用明确上限避免聊天元数据无限增长。
            rawSnippet: jsonStr.slice(0, MAX_SYNC_ERROR_RAW_CHARS),
            truncated: jsonStr.length > MAX_SYNC_ERROR_RAW_CHARS
        };
        const failTurn = getContext()?.chat?.filter(m => !m.is_user).length ?? (state.turn_count || 0);
        try {
            attachDigestTrace({
                status: 'error',
                mode: 'sync',
                provider: 'sync_tag',
                error: failReason
            }, { floor: failTurn, triggerType: 'sync_tag', persist: false });
        } catch {}
        saveCurrentState();
        window.toastr?.warning?.(`伴随记忆标签未通过验证: ${failReason} (已记录至状态面板，可展开查看)`, '伴随标签异常');
        // P2-03 修复：伴生标签校验或解析失败时，必须完整保留原始文本，严禁破坏性擦除内容
        return rawText;
    }
}
