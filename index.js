/**
 * SillyTavern 插件入口: 持续记忆 (Persistent Memory) v0.1.60
 * 遵循现场快照 (L0 Resume) 与事件驱动记忆架构
 */

import { armChapters, chapterTailMarker, cooperating, inspectChapter } from './src/chapter-coop.js';
import { createChapterObserver, createChapterWake } from './src/chapter-observer.js';
import { executeDigestRequest } from './src/api.js';
import { addMemory, batchUpdate, saveCurrentState } from './src/state.js';
import { isDigestRunningFor, isBacklogDigestRunning } from './src/extractor.js';
import { installEventProjection } from './src/event-projection.js';
import { MODULE_NAME, EXTENSION_VERSION } from './src/config.js';
import { loadCurrentState, getSettings, getState, onStateChange } from './src/state.js';
import { buildAndInjectMemoryPrompt, injectForMessage } from './src/injector.js';
import { extractAndApplySyncTag } from './src/apply.js';
import { watchSession, messageVersion, sessionKey } from './src/session.js';
import { SYNC_TAG_REGEX } from './src/prompt.js';
import { triggerAsyncDigest } from './src/extractor.js';
import { initUI } from './src/ui.js';
import { createFloatingButton } from './src/ui/bubble.js';
import { renderStatusBar, registerSceneMacros } from './src/ui/statusbar.js';
import { registerSlashCommands } from './src/commands.js';
import { registerGlobalApi } from './src/sdk.js';

// 立即挂载全局 SDK (window.STPersistentMemoryAPI)
try {
    registerGlobalApi();
} catch (e) {
    console.warn(`[${MODULE_NAME}] 全局 SDK 注册异常:`, e);
}

// 立即在首屏无感知预挂载悬浮球 (0 延迟、0 依赖)，彻底消除等待 SillyTavern 上下文与 APP_READY 的盲区
if (typeof document !== 'undefined') {
    const preMountEarlyBubble = () => {
        try {
            createFloatingButton(() => {
                const panel = document.getElementById('pm-drawer-panel');
                if (panel) {
                    panel.classList.toggle('pm-show');
                } else {
                    init().then(() => {
                        const p = document.getElementById('pm-drawer-panel');
                        if (p) p.classList.add('pm-show');
                    });
                }
            });
        } catch (e) {
            console.warn(`[${MODULE_NAME}] 早鸟悬浮球初始化降级:`, e);
        }
    };
    if (document.body) {
        preMountEarlyBubble();
    } else {
        document.addEventListener('DOMContentLoaded', preMountEarlyBubble, { once: true });
    }
}

const CTX_WAIT_MS = 250;
const CTX_TIMEOUT_MS = 30000;

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

/**
 * 轮询等待 SillyTavern 上下文就绪
 */
function waitForContext() {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
            const c = getContext();
            if (c && c.eventSource && typeof c.setExtensionPrompt === 'function') {
                return resolve(c);
            }
            if (Date.now() - start > CTX_TIMEOUT_MS) {
                return reject(new Error('等待 SillyTavern 上下文超时'));
            }
            setTimeout(tick, CTX_WAIT_MS);
        };
        tick();
    });
}

/**
 * 等待 APP_READY 事件
 */
function waitForAppReady(c) {
    return new Promise(resolve => {
        let done = false;
        const finish = () => { if (done) return; done = true; resolve(); };
        try {
            c.eventSource.on?.(c.event_types.APP_READY, finish);
        } catch { /* 忽略 */ }
        setTimeout(finish, 1000); // 兜底超时
    });
}

let isInitialized = false;

/**
 * 主初始化函数
 */
async function init() {
    if (isInitialized) {
        console.log(`[${MODULE_NAME}] 插件已完成初始化，跳过重复初始化`);
        return;
    }
    isInitialized = true;
    console.log(`[${MODULE_NAME}] 正在初始化持续记忆插件 (v${EXTENSION_VERSION})...`);
    const c = await waitForContext();
    await waitForAppReady(c);

    // 1. 优先初始化 UI 面板 (保证悬浮球与原生抽屉绝对稳定呈现，不受后续逻辑干扰)
    try {
        initUI();
    } catch (e) {
        console.error(`[${MODULE_NAME}] UI 初始化异常:`, e);
    }

    // 2. 注册原生快捷斜杠指令与原生动态宏
    try {
        await registerSlashCommands();
        registerSceneMacros();
    } catch (e) {
        console.warn(`[${MODULE_NAME}] 斜杠指令与宏注册异常:`, e);
    }

    // 3. 初始化当前聊天的状态并执行初次注入
    try {
        loadCurrentState();
        armChapters(getContext(), getSettings());
        renderStatusBar();
        if (getSettings().enabled) {
            buildAndInjectMemoryPrompt();
        }
    } catch (e) {
        console.error(`[${MODULE_NAME}] 状态加载与初次注入异常:`, e);
    }

    // 3. 监听切档与聊天载入事件
    installEventProjection(c, () => window.SillyTavern.getContext(), getSettings, getState);
    const processedSyncMessages = new Set();
    const processedAsyncMessages = new Set();
    let pendingDigest = null;
    let previewGeneration = false;

    function markMessageProcessed(set, key, maxItems = 500) {
        set.add(key);
        if (set.size > maxItems) {
            const first = set.values().next().value;
            set.delete(first);
        }
    }

    function getMessageFingerprint(context, id, message) {
        return JSON.stringify([sessionKey(context), id, messageVersion(message)]);
    }

    const onChatReset = () => {
        console.log(`[${MODULE_NAME}] 会话切换/载入，对齐状态并更新提示词注入`);
        processedSyncMessages.clear();
        processedAsyncMessages.clear();
        pendingDigest = null;
        previewGeneration = false;
        chapterObserver.stop();
        loadCurrentState();
        armChapters(getContext(), getSettings());
        scheduleChapter(getContext(), 'resume', true);
        renderStatusBar();
        if (getSettings().enabled) {
            buildAndInjectMemoryPrompt();
        }
    };
    c.eventSource.on(c.event_types.CHAT_CHANGED, onChatReset);
    if (c.event_types.CHAT_LOADED) {
        c.eventSource.on(c.event_types.CHAT_LOADED, onChatReset);
    }

    // 4. 发送前/生成前精准钩子：确保在提示词组装 (getCombinedPrompt & prepareOpenAIMessages) 之前完成注入
    // 移除时序过晚的 CHAT_COMPLETION_PROMPT_READY (其触发时 Chat Completion 消息体已定型)
    // 移除提前量冗余的 GENERATION_STARTED (在斜杠指令前触发)
    // 采用 GENERATION_AFTER_COMMANDS (斜杠指令处理完成后、组装提示词前) 与 GENERATE_BEFORE_COMBINE_PROMPTS
    let lastInjectTime = 0;
    const ensurePromptInjected = (force = false, traceOptions = null) => {
        if (!getSettings().enabled) return;
        const now = Date.now();
        if (!force && (now - lastInjectTime < 50)) {
            return;
        }
        lastInjectTime = now;
        buildAndInjectMemoryPrompt(traceOptions || {});
    };

    if (c.event_types.GENERATION_AFTER_COMMANDS) {
        c.eventSource.on(c.event_types.GENERATION_AFTER_COMMANDS, (type, _options, dryRun) => {
            previewGeneration = Boolean(dryRun);
            if (previewGeneration) return buildAndInjectMemoryPrompt({ dryRun: true });
            const triggerType = ['continue', 'swipe', 'regenerate'].includes(type) ? type : 'normal';
            const lastIdx = Array.isArray(c?.chat) && c.chat.length > 0 ? c.chat.length - 1 : null;
            const lastMsg = lastIdx !== null ? c.chat[lastIdx] : null;
            const swipeId = Number.isInteger(lastMsg?.swipe_id) ? lastMsg.swipe_id : null;
            const traceOpts = { recordTrace: true, triggerType, messageId: lastIdx, swipeId };
            if (['continue', 'swipe', 'regenerate'].includes(type)) return injectForMessage(traceOpts);
            ensurePromptInjected(true, traceOpts);
        });
    }
    if (c.event_types.GENERATE_BEFORE_COMBINE_PROMPTS) {
        c.eventSource.on(c.event_types.GENERATE_BEFORE_COMBINE_PROMPTS, () => {
            if (!previewGeneration && !getSettings().externalQueryEnabled) ensurePromptInjected(false);
        });
    }
    if (c.event_types.MESSAGE_SENT) {
        c.eventSource.on(c.event_types.MESSAGE_SENT, () => {
            lastInjectTime = Date.now();
            const lastIdx = Array.isArray(c?.chat) && c.chat.length > 0 ? c.chat.length - 1 : null;
            return injectForMessage({ recordTrace: true, triggerType: 'normal', messageId: lastIdx });
        });
    }
    if (c.event_types.MESSAGE_DELETED) {
        c.eventSource.on(c.event_types.MESSAGE_DELETED, () => ensurePromptInjected(true));
    }
    if (c.event_types.MESSAGE_UPDATED) {
        c.eventSource.on(c.event_types.MESSAGE_UPDATED, () => ensurePromptInjected(true));
    }
    if (c.event_types.MESSAGE_SWIPED) {
        c.eventSource.on(c.event_types.MESSAGE_SWIPED, () => ensurePromptInjected(true));
    }

    // 5. 记忆状态或快照发生变动时，实时对齐注入词
    onStateChange(() => {
        ensurePromptInjected(true);
    });

    // The host awaits listeners in sequence. Start extraction immediately but
    // don't hold up rendering or the host's own save while the model responds.
    function scheduleDigest(live, key, id) {
        if (processedAsyncMessages.has(key) || pendingDigest?.key === key) return;
        const current = watchSession(live, id, id + 1);
        const run = async () => {
            if (!current() || processedAsyncMessages.has(key)) return;
            const result = await triggerAsyncDigest(false);
            if (result?.success && current()) markMessageProcessed(processedAsyncMessages, key, 64);
        };
        const done = (pendingDigest ? pendingDigest.done.then(run) : run())
            .catch(err => console.error('[持续记忆] 后台提炼失败', err))
            .finally(() => { if (pendingDigest?.done === done) pendingDigest = null; });
        pendingDigest = { key, done };
    }

    const chapterObserver = createChapterObserver({
        valid: run => run.stillHere() && cooperating(getContext(), getSettings()) &&
            getSettings().chapterEpoch === run.epoch,
        busy: () => isDigestRunningFor(getContext()) || isBacklogDigestRunning(),
        inspect: run => inspectChapter(getContext(), {
            settings: getSettings, context: getContext, state: getState,
            batch: batchUpdate, add: addMemory,
            save: () => {
                if (run.saveRetried) return;
                run.saveRetried = true;
                saveCurrentState();
            },
            request: (ctx, prompt, settings) => executeDigestRequest({ ...ctx, generateQuietPrompt: undefined }, prompt, settings),
        }),
        warn: status => console.warn('[ST-PM] Chapter cooperation:', status),
    });
    function scheduleChapter(live, key, resume = false) {
        if (!cooperating(live, getSettings()) || !getSettings().chapterEpoch) return;
        chapterObserver.start({
            key, stillHere: watchSession(live), epoch: getSettings().chapterEpoch,
        }, { resume });
    }
    scheduleChapter(getContext(), 'resume', true);

    createChapterWake({
        sample: () => {
            const settings = getSettings();
            if (!settings.enabled || !settings.chapterCooperation || !settings.chapterEpoch) return null;
            const live = getContext();
            if (!cooperating(live, settings)) return null;
            return { live, scope: JSON.stringify([sessionKey(live), settings.chapterEpoch]), tail: chapterTailMarker(live) };
        },
        wake: ({ live, scope, tail }) => scheduleChapter(live, JSON.stringify(["chapter", scope, tail])),
    }).start();

    function consume(mesid, renderOnly) {
        const settings = getSettings();
        if (!settings.enabled || (renderOnly && settings.mode !== 'sync')) return;
        const live = getContext();
        const id = Number(mesid);
        const msg = live?.chat?.[id];
        if (!msg || msg.is_user || msg.is_system || typeof msg.mes !== 'string') return;
        const key = getMessageFingerprint(live, id, msg);
        if (settings.mode === 'async') {
            if (cooperating(live, settings)) scheduleChapter(live, key);
            else scheduleDigest(live, key, id);
            return;
        }
        if (settings.mode !== 'sync' || !SYNC_TAG_REGEX.test(msg.mes) || processedSyncMessages.has(key)) return;
        const cleaned = extractAndApplySyncTag(msg.mes);
        if (cleaned === msg.mes) return;
        markMessageProcessed(processedSyncMessages, key, 64);
        msg.mes = cleaned;
        if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) &&
            msg.swipe_id >= 0 && msg.swipe_id < msg.swipes.length) msg.swipes[msg.swipe_id] = cleaned;
        try {
            if (live.saveMetadataDebounced) live.saveMetadataDebounced();
            else if (live.saveChatDebounced) live.saveChatDebounced();
            else if (live.saveChat) Promise.resolve(live.saveChat()).catch(console.error);
        } catch (e) { console.warn('[持续记忆] 保存消息失败', e); }
        const el = document.querySelector('#chat > .mes[mesid="' + id + '"] .mes_text');
        if (el && live.messageFormatting) {
            el.innerHTML = live.messageFormatting(cleaned, msg.name, msg.is_system, msg.is_user, id);
        }
    }
    c.eventSource.on(c.event_types.CHARACTER_MESSAGE_RENDERED, id => consume(id, true));
    c.eventSource.on(c.event_types.MESSAGE_RECEIVED, id => consume(id, false));

    console.log(`[${MODULE_NAME}] 持续记忆系统 (v${EXTENSION_VERSION}) 初始化就绪`);

    // 暴露全局调试接口 (读取走纯内存快照，严禁以重新加载元数据冒充只读，避免覆盖内存态与重跑自愈)
    window.__persistentMemory = {
        getState: () => (typeof structuredClone === 'function' ? structuredClone(getState()) : JSON.parse(JSON.stringify(getState()))),
        getStateSnapshot: () => (typeof structuredClone === 'function' ? structuredClone(getState()) : JSON.parse(JSON.stringify(getState()))),
        injectNow: () => buildAndInjectMemoryPrompt(),
        digestNow: () => triggerAsyncDigest(true)
    };
}

// 启动入口 (支持立即执行与 jQuery ready 双重保活)
if (typeof document !== 'undefined' && (document.readyState === 'complete' || document.readyState === 'interactive')) {
    init().catch(e => console.error(`[${MODULE_NAME}] 启动失败:`, e));
} else {
    jQuery(async () => {
        try {
            await init();
        } catch (e) {
            console.error(`[${MODULE_NAME}] 启动失败:`, e);
        }
    });
}
