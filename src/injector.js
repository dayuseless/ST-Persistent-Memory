/**
 * 注入引擎编排与对外门面模块 (v0.2.1)
 * 严格落实：
 * 1. P0 统一 ACL 准出端 (Egress) 访问控制与 POV 知情范围路由
 * 2. P1-01 角色级知情范围严格路由 (生成主体 POV 与现场角色集合严格解耦)
 * 3. P2-01 L0 现场快照时间字段 (scene.time) 纳入与三态存在判定
 * 4. P2-02 真实 Token 预算全开销扣除 (包含韩文 Hangul 估算与 Sync 协议开销扣除)
 * 5. Fail-Closed 拒绝优先与知情者隔离防线
 */

import { MODULE_NAME, INJECT_KEY, INJECTION_TEMPLATES } from './config.js';
import { getState, getSettings, saveCurrentState } from './state.js';
import { embeddingModelKey } from './vector.js';
import { fetchQueryEmbedding } from './embedding-client.js';
import { buildQueryContext } from './retrieval.js';
import { watchSession } from './session.js';
import {
    getTemplateEnvelope,
    estimateTokens,
    buildRecalledEntry,
    resolveSyncProtocol,
    buildCompressedSceneLines
} from './injector-format.js';
import {
    resolveEffectiveInScene,
    partitionMemoryCandidates,
    rankTriggeredCandidates,
    packMemoryBuckets
} from './injector-select.js';
import { recordInjectionTrace } from './trace.js';

export {
    escapeXmlText,
    escapeXmlAttr,
    MEMORY_DATA_NOTICE,
    SYNC_PROTOCOL_TEXT,
    PROMPT_HEADER,
    PROMPT_DIVIDER,
    MEMORY_SECTION_HEADER,
    COMPACT_SYNC_PROTOCOL_TEXT,
    getTemplateEnvelope,
    estimateTokens,
    getMemoryPrefix,
    formatMemoryLine,
    assembleSceneLines
} from './injector-format.js';

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

/**
 * P1-01 核心函数：判定当前生成请求的接收主体 (Generating Recipient / POV)
 * 区分群聊特定回复角色、单聊专属角色与未知/旁白主体
 */
export function getGeneratingEntity(c) {
    if (!c) return null;
    // 1. 群聊或单聊中由 characterId / this_chid 指定的当前生成角色 (characterId 优先，支持数字与字符串索引)
    const chid = (c.characterId !== undefined && c.characterId !== null)
        ? c.characterId
        : c.this_chid;
    if (chid !== undefined && chid !== null && Array.isArray(c.characters)) {
        const char = c.characters[chid] || c.characters[Number(chid)];
        if (char && char.name) return char.name;
    }
    // 2. 单聊常规 fallback (无 groupId 时的对方角色名)
    if (!c.groupId && c.name2) {
        return c.name2;
    }
    return null;
}

let lastInjectionSnapshot = null;

/**
 * 获取最近一轮真实提示词注入快照与归因诊断数据 (Prompt & Memory Inspection Snapshot)
 * @param {boolean} [forceRefresh=false] - 是否按当前最新上下文与状态强制执行一次实时 dryRun 重新测算
 * @returns {object|null}
 */
export function getLastInjectionSnapshot(forceRefresh = false) {
    if (forceRefresh || !lastInjectionSnapshot) {
        buildAndInjectMemoryPrompt({ dryRun: true });
    }
    return lastInjectionSnapshot;
}

/**
 * 结合外置查询向量执行注入编排 (异步封装入口)
 */
export async function injectForMessage(options = {}) {
    const c = getContext();
    const settings = getSettings();
    if (!c || !settings.enabled) return;
    if (settings.embeddingProvider !== 'custom_api' || settings.externalQueryEnabled !== true ||
        settings.semanticRetrievalEnabled === false) return buildAndInjectMemoryPrompt(options);
    const state = getState();
    const current = watchSession(c, Math.max(0, c.chat.length - 2));
    let external;
    if (state.memories.some(m => m.embedding_provider === 'custom_api' && m.embedding_model_key === embeddingModelKey(settings))) {
        try {
            external = await fetchQueryEmbedding(buildQueryContext(c, state.scene, settings).queryText, settings);
        } catch { console.warn('[持续记忆] 查询向量不可用，本轮使用本地检索'); }
    }
    if (current()) return buildAndInjectMemoryPrompt({ ...options, external });
}

/**
 * 组装并注入当前上下文记忆 (带严格 Token 预算与原子化防撑爆截断)
 * @param {object} [options={}]
 * @param {boolean} [options.dryRun=false] - 是否仅执行测算与快照记录而不真正向 SillyTavern 注入
 */
export function buildAndInjectMemoryPrompt(options = {}) {
    const isDryRun = Boolean(options && options.dryRun);
    const c = getContext();
    const settings = getSettings();

    const position = Number(settings.injectionPosition !== undefined ? settings.injectionPosition : 1);
    const depth = Number(settings.injectionDepth !== undefined ? settings.injectionDepth : 2);

    const maxSceneTokens = Math.max(50, Number(settings?.maxSceneTokens) || 150);
    const maxTotalTokens = Math.max(100, Number(settings?.maxTotalMemoryTokens) || 450);

    if (!c || !settings.enabled) {
        if (!isDryRun) {
            c?.setExtensionPrompt?.(INJECT_KEY, '', position, depth);
        }
        lastInjectionSnapshot = {
            timestamp: new Date().toISOString(),
            chatId: c?.chatId || 'default',
            dryRun: isDryRun,
            enabled: false,
            mode: settings?.extractionMode || 'async',
            fusionMethod: settings?.retrievalFusionMethod || 'linear',
            maxSceneTokens,
            maxTotalTokens,
            sceneTokenCost: 0,
            reason: !c ? '未检测到 SillyTavern 会话上下文' : '持续记忆全局总开关未开启',
            totalInjectedTokens: 0,
            fullPromptBlock: '',
            recalledMemories: [],
            suppressedMemories: []
        };
        return '';
    }

    const state = getState();
    const scene = state.scene || {};
    const memories = state.memories || [];

    // 1. 确定当前在场角色
    const charName = getGeneratingEntity(c);
    const userName = c.name1 || 'User';
    const inScene = resolveEffectiveInScene(c, scene, charName, userName);

    // 2. 组装 L0 现场快照并落实硬预算
    const template = settings.injectionTemplate || INJECTION_TEMPLATES.STANDARD;
    const envelope = getTemplateEnvelope(template);

    const { syncProtocol, maxAvailableForContent } = resolveSyncProtocol(settings, envelope, maxTotalTokens);
    const effectiveMaxSceneTokens = Math.min(maxSceneTokens, maxAvailableForContent);
    const sceneLines = buildCompressedSceneLines(scene, inScene, template, effectiveMaxSceneTokens, maxAvailableForContent, envelope);

    // 3. 计算剩余记忆预算 (扣减 L0 实际消耗与模板全开销)
    const sceneTokenCost = sceneLines.length > 0 ? estimateTokens(sceneLines.join('\n')) : 0;
    const initialRemainingTokens = Math.max(0, maxAvailableForContent - sceneTokenCost);
    const memorySectionHeaderTokens = estimateTokens([envelope.memSectionHeader, envelope.memSectionFooter].filter(Boolean).join('\n')) + 1;

    // 4. 构建现场语义查询与扫描上下文
    const queryContext = buildQueryContext(c, scene, settings);
    if (settings.externalQueryEnabled === true && options.external?.key === embeddingModelKey(settings)
        && options.external.queryText === queryContext.queryText) queryContext.external = options.external;

    // P1-01 核心修复：确定当前生成请求的接收主体 (Generating Entity / POV)
    const generatingEntity = getGeneratingEntity(c);
    const currentTurn = (options && Number.isInteger(options.currentTurn))
        ? options.currentTurn
        : (Array.isArray(c?.chat) ? (c.chat.filter(m => !m.is_user).length || c.chat.length) : 0);

    const { pinnedCandidates, eligibleTriggeredPool, suppressedCandidates } = partitionMemoryCandidates(memories, {
        c,
        settings,
        generatingEntity,
        inScene,
        template,
        syncProtocol
    });

    const { triggeredCandidates, isRrfMode } = rankTriggeredCandidates(eligibleTriggeredPool, queryContext, settings, suppressedCandidates);

    const {
        selectedPinnedItems,
        selectedTriggeredItems,
        selectedWarmItems,
        orderedActiveItems,
        remainingTokens,
        hasMemoryStateMutated
    } = packMemoryBuckets({
        pinnedCandidates,
        triggeredCandidates,
        remainingTokens: initialRemainingTokens,
        memorySectionHeaderTokens,
        maxTotalTokens,
        settings,
        currentTurn,
        isDryRun,
        suppressedCandidates
    });

    if (hasMemoryStateMutated && !isDryRun) {
        saveCurrentState();
    }

    // 7. 组装记忆条目文本
    const selectedPinnedLines = selectedPinnedItems.map(item => item.line);
    const memLines = [];
    const allSelectedMemLines = [...selectedPinnedLines, ...orderedActiveItems.map(item => item.line)];
    if (allSelectedMemLines.length > 0) {
        if (envelope.memSectionHeader) memLines.push(envelope.memSectionHeader);
        memLines.push(...allSelectedMemLines);
        if (envelope.memSectionFooter) memLines.push(envelope.memSectionFooter);
    }

    // 8. 组合成最终注入块 (若处于伴随标签模式，需附带输出协议)
    if (sceneLines.length === 0 && memLines.length === 0 && !syncProtocol) {
        if (!isDryRun) {
            c.setExtensionPrompt?.(INJECT_KEY, '', position, depth);
        }
        lastInjectionSnapshot = {
            timestamp: new Date().toISOString(),
            chatId: c?.chatId || 'default',
            dryRun: isDryRun,
            generatingEntity: generatingEntity || (c?.name2 || '未知'),
            inSceneCharacters: Array.isArray(inScene) ? inScene : [],
            mode: settings.mode,
            positionText: position === 0 ? 'System Prompt' : `In-Chat @ 深度 ${depth}`,
            position,
            depth,
            template,
            maxTotalTokens,
            maxSceneTokens,
            sceneTokenCost: 0,
            totalInjectedTokens: 0,
            budgetRemaining: maxAvailableForContent,
            fullPromptBlock: '',
            syncProtocolIncluded: false,
            sceneSnapshot: {
                location: scene.location || '',
                time: scene.time || '',
                action: scene.action || '',
                tension: scene.tension || '',
                unresolved: scene.unresolved || '',
                lines: []
            },
            recalledMemories: [],
            suppressedMemories: suppressedCandidates.map(item => ({
                id: item.mem?.id || '',
                mem: item.mem,
                content: item.mem?.content || '',
                type: item.mem?.type || '',
                scope: item.mem?.scope || '',
                character: item.mem?.character || '',
                known_by: Array.isArray(item.mem?.known_by) ? item.mem.known_by : [],
                reason: item.reason,
                fix: item.fix || '',
                score: typeof item.score === 'number' ? item.score : 0
            }))
        };
        if (options.recordTrace === true && !isDryRun) {
            try {
                recordInjectionTrace(lastInjectionSnapshot, {
                    triggerType: options.triggerType || 'normal',
                    floor: currentTurn,
                    messageId: options.messageId ?? null,
                    swipeId: options.swipeId ?? null,
                    wokenIds: []
                });
            } catch {}
        }
        return '';
    }

    const promptParts = [envelope.header];
    if (sceneLines.length > 0) promptParts.push(...sceneLines);
    if (memLines.length > 0) promptParts.push(...memLines);

    if (syncProtocol) {
        promptParts.push(syncProtocol);
    }
    if (envelope.footer) {
        promptParts.push(envelope.footer);
    }
    if (envelope.divider) {
        promptParts.push(envelope.divider);
    }

    const fullPromptBlock = promptParts.join('\n');

    // 9. 执行注入 (非 dryRun 模式下真正提交给 SillyTavern)
    if (!isDryRun) {
        c.setExtensionPrompt?.(
            INJECT_KEY,
            fullPromptBlock,
            position,
            depth,
            false,
            0
        );
    }

    // 10. 记录全量注入透视快照 (Prompt & Memory Inspection Snapshot)
    lastInjectionSnapshot = {
        timestamp: new Date().toISOString(),
        chatId: c?.chatId || 'default',
        dryRun: isDryRun,
        generatingEntity: generatingEntity || (c?.name2 || '未知'),
        inSceneCharacters: Array.isArray(inScene) ? inScene : [],
        mode: settings.mode,
        fusionMethod: isRrfMode ? 'rrf' : 'linear',
        positionText: position === 0 ? 'System Prompt' : `In-Chat @ 深度 ${depth}`,
        position,
        depth,
        template,
        maxTotalTokens,
        maxSceneTokens,
        sceneTokenCost,
        totalInjectedTokens: estimateTokens(fullPromptBlock),
        budgetRemaining: remainingTokens,
        fullPromptBlock,
        syncProtocolIncluded: Boolean(syncProtocol),
        sceneSnapshot: {
            location: scene.location || '',
            time: scene.time || '',
            action: scene.action || '',
            tension: scene.tension || '',
            unresolved: scene.unresolved || '',
            lines: sceneLines
        },
        // 溯序必须与实际注入的文本顺序一致：常驻 → 场景条目（缓冲+动态，按发生楼层正序）
        // 否则透视镜里看到的顺序和模型读到的不是一回事
        recalledMemories: [
            ...selectedPinnedItems.map(item => buildRecalledEntry(item, '常驻置顶 (Pinned)', { score: 1.0, fusionMethod: 'pinned' })),
            ...orderedActiveItems.map(item => {
                const isWarm = selectedWarmItems.includes(item);
                const reason = isWarm
                    ? `缓冲层 (Warm, 最近激活第 ${item.mem.last_activated_floor} 层)`
                    : (item.wasArchived ? '沉睡唤醒 (Wake-Up)' : '动态匹配激活 (Triggered)');
                return buildRecalledEntry(item, reason, {
                    score: item.score,
                    rrfScore: item.rrfScore,
                    semanticRank: item.semanticRank,
                    lexicalRank: item.lexicalRank,
                    semanticScore: item.semanticScore,
                    lexicalScore: item.lexicalScore,
                    fusionMethod: item.fusionMethod || (isRrfMode ? 'rrf' : 'linear')
                });
            })
        ],
        suppressedMemories: suppressedCandidates.map(item => ({
            id: item.mem?.id || '',
            mem: item.mem,
            content: item.mem?.content || '',
            type: item.mem?.type || '',
            scope: item.mem?.scope || '',
            character: item.mem?.character || '',
            reason: item.reason,
            fix: item.fix || '',
            score: typeof item.score === 'number' ? item.score : 0,
            rrfScore: item.rrfScore,
            semanticRank: item.semanticRank,
            lexicalRank: item.lexicalRank,
            fusionMethod: item.fusionMethod || (isRrfMode ? 'rrf' : 'linear')
        }))
    };

    if (!isDryRun) {
        console.log(`[${MODULE_NAME}] [Injector] 成功注入提示词 (模式: ${settings.mode}, 位置: ${position === 0 ? 'System Prompt' : 'In-Chat @ 深度 ' + depth}, 长度: ${fullPromptBlock.length} 字符, 伴随协议: ${syncProtocol ? '已包含' : '未开启'})`);

        if (settings.logVerbose) {
            console.log(`[${INJECT_KEY}] 预算控制：注入 L0 快照 (~${sceneTokenCost} tok, 硬上限 ${maxSceneTokens}) + ${selectedPinnedLines.length} 条常驻 + ${selectedTriggeredItems.length} 条激活记忆 + ${selectedWarmItems.length} 条缓冲，结余预算 ~${remainingTokens} tok`);
        }
    }

    if (options.recordTrace === true && !isDryRun) {
        try {
            const wokenIds = selectedTriggeredItems.filter(i => i.wasArchived).map(i => i.mem?.id).filter(Boolean);
            recordInjectionTrace(lastInjectionSnapshot, {
                triggerType: options.triggerType || 'normal',
                floor: currentTurn,
                messageId: options.messageId ?? null,
                swipeId: options.swipeId ?? null,
                wokenIds
            });
        } catch {}
    }

    return fullPromptBlock;
}
