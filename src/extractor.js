/**
 * 提炼引擎 (v0.1.60)
 * 严格落实：状态版本并发保护 (state_revision)、独立API传输层解耦 (src/api.js)、统一ACL准入层介入、长程归并引擎解耦 (src/consolidator.js)、全量历史回溯管道解耦 (src/backlog.js)、智能文本清洗与容错JSON解析解耦 (src/parser.js)、数据模式校验与防线准入网关解耦 (src/schema.js)、提示词模板与元指令编排模块解耦 (src/prompt.js)、提炼落盘与伴随协议流水线解耦 (src/apply.js)
 */

import { MODULE_NAME, MEMORY_TYPES, MEMORY_STATUS, MEMORY_LIFECYCLE, MEMORY_SCOPE } from './config.js';
import { getState, getSettings, saveCurrentState, batchUpdate, getActiveWorldBookInfo, applyInactivitySleep } from './state.js';
import { getContextParticipants, validateMemoryAcl, normalizeAndValidateMemory, checkAclEscalation, recordAclAudit, resolveCanonicalParticipant } from './acl.js';
import { withTimeout, executeDigestRequest, testCustomApiConnection, testTavernNativeConnection, runDualTrackDiagnostics, getLastDigestExecutionInfo, DIGEST_REQUEST_TIMEOUT_MS, TEST_CONNECTION_TIMEOUT_MS } from './api.js';
import {
    stripThinkingTags,
    repairTruncatedJson,
    unwrapJsonPayload,
    isQuietDigestPayload,
    cleanAndParseJson
} from './parser.js';
import {
    validateExtractedPayload,
    validateConsolidatedPayload,
    sanitizeTriggerKeys,
    MODEL_ALLOWED_LIFECYCLES,
    formatAdmissionDiagnostics
} from './schema.js';
import {
    SYNC_TAG_REGEX,
    UNTRUSTED_TRACE_HEADER,
    UNTRUSTED_TRACE_FOOTER,
    UNTRUSTED_SECURITY_NOTICE,
    getActionGuidance,
    getMemoryContentGuidance,
    buildDigestPrompt,
    buildBacklogDigestPrompt,
    buildConsolidationPrompt
} from './prompt.js';
import {
    buildConsolidationCandidateGroups,
    triggerMemoryConsolidation,
    isMemoryConsolidationRunning
} from './consolidator.js';
import {
    findMessageIndexByTurn,
    nextDigestIndex,
    abortBacklogDigest,
    isBacklogDigestRunning,
    triggerBacklogDigest
} from './backlog.js';
import {
    filterMemoriesForDigest,
    applyExtractedData,
    extractAndApplySyncTag
} from './apply.js';
import {
    getChatTurnCount,
    getChatIdentifier,
    isDigestRunningFor,
    hasActiveChatDigest,
    markChatDigestActive,
    unmarkChatDigestActive
} from './digest-shared.js';
import { setBubbleState } from './ui/bubble.js';

export {
    getChatTurnCount,
    getChatIdentifier,
    isDigestRunningFor,
    filterMemoriesForDigest,
    applyExtractedData,
    extractAndApplySyncTag,
    stripThinkingTags,
    repairTruncatedJson,
    unwrapJsonPayload,
    isQuietDigestPayload,
    cleanAndParseJson,
    validateExtractedPayload,
    validateConsolidatedPayload,
    sanitizeTriggerKeys,
    MODEL_ALLOWED_LIFECYCLES,
    SYNC_TAG_REGEX,
    UNTRUSTED_TRACE_HEADER,
    UNTRUSTED_TRACE_FOOTER,
    UNTRUSTED_SECURITY_NOTICE,
    getActionGuidance,
    getMemoryContentGuidance,
    buildDigestPrompt,
    buildBacklogDigestPrompt,
    buildConsolidationPrompt,
    getContextParticipants,
    resolveCanonicalParticipant,
    validateMemoryAcl,
    normalizeAndValidateMemory,
    checkAclEscalation,
    recordAclAudit,
    withTimeout,
    testCustomApiConnection,
    testTavernNativeConnection,
    runDualTrackDiagnostics,
    executeDigestRequest,
    getLastDigestExecutionInfo,
    DIGEST_REQUEST_TIMEOUT_MS,
    TEST_CONNECTION_TIMEOUT_MS,
    buildConsolidationCandidateGroups,
    triggerMemoryConsolidation,
    isMemoryConsolidationRunning,
    findMessageIndexByTurn,
    abortBacklogDigest,
    isBacklogDigestRunning,
    triggerBacklogDigest
};

import { watchSession, sessionKey } from './session.js';
import { cooperating } from './chapter-coop.js';
import { collectEvents, eventInstructions, mergeEvents } from './event-projection.js';
import { digestWindows } from './digest-window.js';
import { attachDigestTrace } from './trace.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}


/**
 * P0-1 核心修复：带会话身份与 state_revision 版本一致性核验的异步提炼
 */
export async function triggerAsyncDigest(force = false) {
    const c = getContext();
    const settings = getSettings();

    if (!c || !settings.enabled) return;
    if (!force && (settings.mode !== 'async' || cooperating(c, settings))) return;

    const chat = c.chat;
    if (!Array.isArray(chat) || chat.length < 2) return;

    // 捕获任务启动时的会话身份
    const startChatId = getChatIdentifier(c);
    if (!startChatId) {
        console.warn(`[${MODULE_NAME}] [Async] 无法获取有效会话标识，拒绝启动提炼任务`);
        return;
    }

    // 捕获任务启动时的状态修订号快照与轮次 (P2: 统一使用真实对话轮次)
    const state = getState();
    const startContentRevision = state.content_revision || 0;
    let currentTurn = getChatTurnCount(chat);
    const taskKey = sessionKey(c);

    // 针对同一 ChatID 防止并发重入
    if (hasActiveChatDigest(taskKey) || isBacklogDigestRunning()) {
        console.log(`[${MODULE_NAME}] [Async] 会话 ${startChatId} 的提炼正在运行中，跳过本次重入`);
        return;
    }

    // 检查真实轮数间隔与回退自愈
    const frequency = Math.max(1, Number(settings.asyncFrequency) || 3);
    if (currentTurn < (state.last_digest_floor || 0)) {
        console.log(`[${MODULE_NAME}] [Async] 检测到对话轮次发生回退或裁剪 (${state.last_digest_floor} -> ${currentTurn})，自动校准提炼基准楼层`);
        state.last_digest_floor = Math.max(0, currentTurn - frequency);
        state.last_digest_message = 0;
        saveCurrentState();
    }
    if (!force && (currentTurn - state.last_digest_floor < frequency)) {
        try {
            attachDigestTrace({
                status: 'skipped',
                mode: 'async',
                summary: `未达提炼周期 (${currentTurn - (state.last_digest_floor || 0)}/${frequency})`
            }, { floor: currentTurn, persist: true });
        } catch {}
        return;
    }

    // P2: 智能信息增量感知与自适应提炼节律 (防止寒暄/短消息徒增 API 消耗)
    if (!force && settings.adaptiveCadenceEnabled !== false) {
        const deltaTurns = currentTurn - (state.last_digest_floor || 0);
        const maxDelayTurns = Math.max(4, frequency * 2);
        if (deltaTurns < maxDelayTurns) {
            const startMsgIdx = nextDigestIndex(chat, state);
            const incrementalMessages = chat.slice(startMsgIdx);
            const totalIncrementalChars = incrementalMessages
                .map(m => (typeof m.mes === 'string' ? m.mes.trim() : ''))
                .join('').length;

            const minChars = Math.max(20, Number(settings.adaptiveCadenceMinChars) || 60);
            if (totalIncrementalChars < minChars) {
                console.log(`[${MODULE_NAME}] [Adaptive] 近期 ${deltaTurns} 轮增量对话总字数仅 ${totalIncrementalChars} 字 (< 设定阈值 ${minChars} 字)，未检测到实质剧情推进，智能延迟提炼以节约 API 消耗`);
                try {
                    attachDigestTrace({
                        status: 'skipped',
                        mode: 'async',
                        summary: `增量字符不足 (${totalIncrementalChars}/${minChars})`
                    }, { floor: currentTurn, persist: true });
                } catch {}
                return;
            }
        }
    }

    const digestStartedAt = Date.now();
    markChatDigestActive(taskKey);
    let stillCurrent = watchSession(c);
    setBubbleState('digesting');
    console.log(`[${MODULE_NAME}] [Async] 启动提炼任务 (会话: ${startChatId}, 内容版本: rev.${startContentRevision}, 轮次: 第 ${currentTurn} 轮)...`);

    let currentState = state;
    try {
        const sliceCount = Math.max(2, Math.min(15, Number(settings.digestSliceCount) || 6));
        const pending = nextDigestIndex(chat, state);
        // Automatic cadence can defer up to two intervals of short turns.
        const count = !force && settings.adaptiveCadenceEnabled !== false
            ? Math.min(30, Math.max(sliceCount, frequency * 4)) : sliceCount;
        let win;
        if (pending < chat.length) {
            win = digestWindows(chat, c.name1, pending, chat.length, count, 0, true)[0];
        } else {
            // A manual refresh with no pending messages must include the
            // newest reply even when the selected history exceeds the budget.
            for (let start = chat.length - 1; start >= Math.max(0, chat.length - sliceCount); start--) {
                const candidate = digestWindows(chat, c.name1, start, chat.length, sliceCount, 0, true)[0];
                if (candidate.end !== chat.length) break;
                win = candidate;
            }
        }
        const recentSlice = chat.slice(win.start, win.end);
        const conversationText = win.text;
        currentTurn = getChatTurnCount(chat.slice(0, win.end));
        stillCurrent = watchSession(c, win.start, win.end);
        if (win.end < chat.length) {
            window.toastr?.info?.('尚有未处理消息，可使用增量回溯补齐。', '持续记忆', { preventDuplicates: true });
        }

        const currentScene = JSON.stringify(state.scene, null, 2);

        // 私有记忆的上送遵循当前场景；仅当场景未知时才按近期发言者回退。
        // 该生产函数也被测试直接覆盖，避免测试重写一套与实际代码不同的过滤逻辑。
        const activeMemList = filterMemoriesForDigest(state.memories, {
            sceneParticipants: state.scene.in_scene_characters,
            conversationParticipants: recentSlice
                .map(m => m.is_user ? (c.name1 || 'User') : (m.name || 'AI')),
            fallbackParticipants: [c.name1, c.name2]
        })
            .slice(-10)
            .map(m => `(ID: ${m.id}) [${m.type}] [归属:${m.character || '公共'}] [范围:${m.scope}] ${m.chapter_origin ? m.content : String(m.content || '').slice(0, 90)}`)
            .join('\n') || '（暂无活跃记忆）';

        let activeWbSection = '';
        if (settings.worldBookIntegrationEnabled !== false && settings.worldBookContextToExtractor !== false) {
            try {
                const wb = await getActiveWorldBookInfo();
                if (wb && Array.isArray(wb.entries) && wb.entries.length > 0) {
                    const selectedEntries = wb.entries.slice(0, 15).map(e => {
                        const keysStr = Array.isArray(e.keys) && e.keys.length > 0 ? ` (触发词: ${e.keys.slice(0, 4).join(', ')})` : '';
                        const contentBrief = e.content ? ` - 概要: ${e.content.slice(0, 60).replace(/\s+/g, ' ')}...` : '';
                        return `- [UID: ${e.uid}] "${e.comment}"${keysStr}${contentBrief}`;
                    }).join('\n');
                    activeWbSection = `\n【当前会话关联世界书条目 (${wb.bookName})】：\n${selectedEntries}\n`;
                }
            } catch (err) {
                console.warn(`[${MODULE_NAME}] 获取世界书条目供提炼失败:`, err);
            }
        }

        const maxSceneTok = Math.max(50, Number(settings?.maxSceneTokens) || 150);
        const maxTotalTok = Math.max(100, Number(settings?.maxTotalMemoryTokens) || 450);

        const digestPrompt = buildDigestPrompt({
            currentScene,
            activeWbSection,
            activeMemList,
            conversationText,
            maxSceneTokens: maxSceneTok,
            maxTotalMemoryTokens: maxTotalTok
        });

        // 执行提炼请求 (优先独立 API，或调用 generateRaw 纯净单轮接口，绝不附带污染历史与丢失的 reasoning_content)
        if (!stillCurrent() || !getSettings().enabled) return { success: false, error: '会话或消息已变化，取消提炼' };
        const response = await executeDigestRequest(c, digestPrompt + eventInstructions(c, settings, win), settings);
        if (!response) {
            console.warn(`[${MODULE_NAME}] [Async] 静默提炼未收到有效回复`);
            try {
                if (stillCurrent() && getSettings().enabled && getState() === state) {
                    attachDigestTrace({
                        status: 'error',
                        mode: 'async',
                        duration_ms: Date.now() - digestStartedAt,
                        error: '模型未返回有效内容'
                    }, { floor: currentTurn, triggerType: force ? 'manual_digest' : 'normal', persist: true });
                }
            } catch {}
            return { success: false, error: '模型未返回有效内容' };
        }

        // ══════════════════════════════════════════════════════════════════════
        // ★ P0-1 核心安全屏障：会话身份 + content_revision 双重版本一致性核验！
        // ══════════════════════════════════════════════════════════════════════
        const finishChatId = getChatIdentifier(getContext());
        if (!stillCurrent() || !getSettings().enabled || (!force && cooperating(c, getSettings())) || finishChatId !== startChatId) {
            console.warn(`[${MODULE_NAME}] [会话隔离拦截] 检测到用户在提炼期间切换了会话 (${startChatId} -> ${finishChatId})，已丢弃旧结果！`);
            return { success: false, error: '提炼期间会话发生切换，已丢弃' };
        }

        currentState = getState();
        if ((currentState.content_revision || 0) !== startContentRevision) {
            console.warn(`[${MODULE_NAME}] [内容版本冲突拦截] 在提炼期间，记忆或场景内容已被增删改 (启动版本: rev.${startContentRevision} -> 当前版本: rev.${currentState.content_revision})。已丢弃旧提炼结果，保护用户最新手改与内容一致性！`);
            return { success: false, error: '提炼期间内容被编辑，为防冲突已放弃提交' };
        }

        const participants = getContextParticipants(getContext(), currentState);
        const rawPayload = cleanAndParseJson(response);
        const events = await collectEvents(c, settings, win, unwrapJsonPayload(rawPayload));
        if (!stillCurrent() || !getSettings().enabled || (currentState.content_revision || 0) !== startContentRevision) {
            return { success: false, aborted: true, reason: '会话或内容已变化' };
        }

        if (!rawPayload) {
            const rawSnippet = String(response || '').trim().replace(/[\r\n]+/g, ' ').slice(0, 100);
            const parseErr = `模型返回无法解析为有效 JSON (可能因上下文膨胀或思考耗尽 Token 被腰斩截断)。片段: "${rawSnippet}..."`;
            console.warn(`[${MODULE_NAME}] [Async] ${parseErr}`);
            currentState.last_digest_error = parseErr;
            try {
                attachDigestTrace({
                    status: 'error',
                    mode: 'async',
                    duration_ms: Date.now() - digestStartedAt,
                    error: parseErr
                }, { floor: currentTurn, triggerType: force ? 'manual_digest' : 'normal', persist: false });
            } catch {}
            saveCurrentState();
            return { success: false, error: parseErr };
        }

        const execInfo = getLastDigestExecutionInfo();

        // 检查是否为模型输出的良性“无变化/空摘要”轮次
        if (isQuietDigestPayload(rawPayload)) {
            const quietSummary = unwrapJsonPayload(rawPayload)?.summary || '情境平稳，本轮对话无关键新记忆沉淀';
            batchUpdate(() => {
                currentState.turn_count = currentTurn;
                currentState.last_digest_floor = currentTurn;
                currentState.last_digest_message = win.end;
                if (settings.autoHideCovered === true && !settings.chapterCooperation) mergeEvents(currentState, events, win);
                currentState.last_digest_time = new Date().toLocaleTimeString();
                currentState.last_digest_summary = quietSummary;
                currentState.last_digest_error = null;
                currentState.last_digest_rejections = [];
                currentState.last_digest_downgrades = [];
                if (execInfo.provider) {
                    currentState.last_digest_provider = execInfo.provider;
                    currentState.last_digest_model = execInfo.model;
                    currentState.last_digest_fallback_reason = execInfo.fallbackReason;
                }
                // 执行超期未激活记忆自动沉睡巡检 (同周期原子落盘)
                const sleepRes = applyInactivitySleep(currentTurn, settings);
                try {
                    attachDigestTrace({
                        status: 'quiet',
                        mode: 'async',
                        provider: execInfo.provider || null,
                        model: execInfo.model || null,
                        fallback_reason: execInfo.fallbackReason || null,
                        duration_ms: Date.now() - digestStartedAt,
                        summary: quietSummary,
                        mutations: { slept: sleepRes?.sleptIds || [] }
                    }, { floor: currentTurn, triggerType: force ? 'manual_digest' : 'normal', persist: false });
                } catch {}
            });
            setBubbleState('idle');
            console.log(`[${MODULE_NAME}] [Async] 识别为良性静默提炼 (${quietSummary})，状态保持平稳`);
            return { success: true, summary: quietSummary };
        }

        const payload = validateExtractedPayload(rawPayload, currentState.memories || [], participants);

        if (payload) {
            batchUpdate(() => {
                const traceSink = { added: [], merged: [], lifecycle: [], superseded: [], scene_diff: [] };
                const summary = applyExtractedData(payload, currentTurn, traceSink);
                currentState.turn_count = currentTurn;
                currentState.last_digest_floor = currentTurn;
                currentState.last_digest_message = win.end;
                if (settings.autoHideCovered === true && !settings.chapterCooperation) mergeEvents(currentState, events, win);
                currentState.last_digest_time = new Date().toLocaleTimeString();
                currentState.last_digest_rejections = payload.rejections || [];
                currentState.last_digest_downgrades = payload.downgrades || [];
                currentState.last_digest_summary = summary + formatAdmissionDiagnostics(payload);
                currentState.last_digest_error = null;
                if (execInfo.provider) {
                    currentState.last_digest_provider = execInfo.provider;
                    currentState.last_digest_model = execInfo.model;
                    currentState.last_digest_fallback_reason = execInfo.fallbackReason;
                }
                // 执行超期未激活记忆自动沉睡巡检 (同周期原子落盘)
                const sleepRes = applyInactivitySleep(currentTurn, settings);
                try {
                    attachDigestTrace({
                        status: 'success',
                        mode: 'async',
                        provider: execInfo.provider || null,
                        model: execInfo.model || null,
                        fallback_reason: execInfo.fallbackReason || null,
                        duration_ms: Date.now() - digestStartedAt,
                        summary: currentState.last_digest_summary,
                        mutations: {
                            ...traceSink,
                            slept: sleepRes?.sleptIds || [],
                            rejections: payload.rejections || [],
                            downgrades: payload.downgrades || []
                        }
                    }, { floor: currentTurn, triggerType: force ? 'manual_digest' : 'normal', persist: false });
                } catch {}
            });
            setBubbleState('success');
            console.log(`[${MODULE_NAME}] [Async] 提炼原子提交落盘 (会话: ${startChatId}, rev.${currentState.state_revision}): ${currentState.last_digest_summary}`);

            // 检查是否达到长程记忆归并阈值 (由后台异步触发，不阻塞当前响应)
            if (settings.autoConsolidate !== false) {
                setTimeout(() => {
                    if (!stillCurrent() || !getSettings().enabled || getSettings().autoConsolidate === false) return;
                    triggerMemoryConsolidation(false).catch(err => {
                        console.error(`[${MODULE_NAME}] [Auto-Consolidate] 自动归并异常:`, err);
                    });
                }, 1000);
            }

            return { success: true, summary: currentState.last_digest_summary };
        } else {
            setBubbleState('error');
            console.warn(`[${MODULE_NAME}] [Async] 提炼内容未通过数据完整性校验，已安全丢弃`);
            const schemaErr = '模型返回字段缺失或记忆知情权限未通过 (Schema 校验未通过)';
            currentState.last_digest_error = schemaErr;
            try {
                attachDigestTrace({
                    status: 'error',
                    mode: 'async',
                    provider: execInfo.provider || null,
                    model: execInfo.model || null,
                    fallback_reason: execInfo.fallbackReason || null,
                    duration_ms: Date.now() - digestStartedAt,
                    error: schemaErr
                }, { floor: currentTurn, triggerType: force ? 'manual_digest' : 'normal', persist: false });
            } catch {}
            saveCurrentState();
            return { success: false, error: schemaErr };
        }
    } catch (e) {
        setBubbleState('error');
        console.error(`[${MODULE_NAME}] [Async] 后台提炼异常:`, e);
        const errorMessage = e.message || String(e);
        // 会话已切换时不得将旧请求的失败状态写入新聊天。
        if (stillCurrent() && getSettings().enabled && currentState === getState()) {
            const errorState = currentState;
            errorState.last_digest_error = errorMessage;
            try {
                attachDigestTrace({
                    status: 'error',
                    mode: 'async',
                    duration_ms: Date.now() - digestStartedAt,
                    error: errorMessage
                }, { floor: currentTurn, triggerType: force ? 'manual_digest' : 'normal', persist: false });
            } catch {}
            saveCurrentState();
        } else {
            console.warn(`[${MODULE_NAME}] [Async] 提炼失败时会话已切换，未写入其他聊天的错误状态`);
        }
        return { success: false, error: errorMessage };
    } finally {
        unmarkChatDigestActive(taskKey);
    }
}


