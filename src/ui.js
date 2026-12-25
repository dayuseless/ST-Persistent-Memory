/**
 * UI 管理器 (v0.1.60)：HUD 主抽屉外壳、生命周期装配与统一 UI 兼容门面
 * 面板各选项卡及弹窗已按职责拆分为：
 * - src/ui/panel-memories.js: 记忆流管理、搜索、批量操作与回溯提炼 UI
 * - src/ui/panel-scene.js: L0 现场快照编辑与历史时光机 UI
 * - src/ui/panel-settings.js: 基础设置、独立 API 配置与 JSON 备份导入导出 UI
 * - src/ui/panel-diagnostics.js: 准入拦截与降级诊断面板
 * - src/ui/modal-*.js: 世界书 / 高级设置 / 透视镜 / 血缘与历史切片模态框
 */

import { MODULE_NAME } from './config.js';
import { getState, getSettings, onStateChange, getMemoryLineage } from './state.js';
import { triggerAsyncDigest } from './extractor.js';
import { API_PRESETS, GAMEPLAY_PRESETS, applyGameplayPreset, getContext, escapeHtml, restoreRecommendedDefaults } from './ui/common.js';
import { renderMemoryCard } from './ui/cards.js';
import { showPromoteLoreModal, showAdvancedSettingsModal, showInjectionInspectorModal, showMemoryLineageModal, showHistoricalSliceModal, showGenerationTraceModal } from './ui/modal.js';
import { getLastInjectionSnapshot } from './injector.js';
import { createFloatingButton, resetBubblePosition, setBubbleState, getBubbleState, resolveHostWindow, wakeBubble, scheduleBubbleRest } from './ui/bubble.js';
import { createNativeExtensionDrawer, registerExtensionsMenuEntry, renderNativeDrawerContent, importSillyTavernApiConfig } from './ui/drawer.js';
import { renderStatusBar, registerSceneMacros } from './ui/statusbar.js';
import { renderAdmissionDiagnostics, renderChannelStatusBanner } from './ui/panel-diagnostics.js';
import { getChannelObservabilitySnapshot } from './channel-status.js';
import { renderMemoriesTab, bindMemoriesTabEvents } from './ui/panel-memories.js';
import { renderSceneTab, bindSceneTabEvents } from './ui/panel-scene.js';
import { renderSettingsTab, bindSettingsTabEvents } from './ui/panel-settings.js';
import {
    registerSlashCommands,
    executeRememberCommand,
    executeSceneCommand,
    executeInspectCommand,
    executeDigestCommand,
    executeForgetCommand,
    executePresetCommand,
    executeTraceCommand,
    parseCommandArgs,
    SLASH_COMMAND_DEFINITIONS
} from './commands.js';
import { registerGlobalApi, getGlobalApi } from './sdk.js';

let panelEl = null;
let currentTab = 'memories'; // 'memories' | 'scene' | 'settings'

/**
 * 初始化 UI 并绑定事件
 */
function initUI() {
    createPanelDOM();
    createFloatingButton(() => togglePanel());
    createNativeExtensionDrawer((show) => togglePanel(show), () => renderPanelContent());
    registerExtensionsMenuEntry((show) => togglePanel(show));
    renderStatusBar();
    registerSceneMacros();

    // 针对酒馆模板异步延迟生成与 DOM 动态挂载，进行多轮对齐补全与 MutationObserver 监听
    const alignAll = () => {
        createFloatingButton(() => togglePanel());
        createNativeExtensionDrawer((show) => togglePanel(show), () => renderPanelContent());
        registerExtensionsMenuEntry((show) => togglePanel(show));
        renderStatusBar();
        registerSceneMacros();
    };

    setTimeout(alignAll, 300);
    setTimeout(alignAll, 1000);
    setTimeout(alignAll, 3000);

    const W = resolveHostWindow() || (typeof window !== 'undefined' ? window : null);
    const D = W ? W.document : (typeof document !== 'undefined' ? document : null);

    if (typeof MutationObserver !== 'undefined' && D && D.body) {
        let alignCount = 0;
        const observer = new MutationObserver(() => {
            const hasBubble = !!D.getElementById('pm-floating-bubble');
            const hasDrawer = !!D.getElementById('pm-native-container');
            const hasMenu = !!D.getElementById('pm-menu-entry');
            if (!hasBubble || !hasDrawer || !hasMenu) {
                alignAll();
                alignCount++;
                if (alignCount > 25) {
                    observer.disconnect();
                }
            }
        });
        observer.observe(D.body, { childList: true, subtree: true });
        setTimeout(() => observer.disconnect(), 15000);
    }

    onStateChange(() => {
        renderPanelContent();
        renderNativeDrawerContent((show) => togglePanel(show), () => renderPanelContent());
        renderStatusBar();
        const bubble = D?.getElementById('pm-floating-bubble') || (typeof document !== 'undefined' ? document.getElementById('pm-floating-bubble') : null);
        if (bubble) {
            bubble.style.setProperty('display', (getSettings().showFloatingBubble !== false) ? 'flex' : 'none', 'important');
        }
    });
}

/**
 * 创建主抽屉 HUD 控制台 DOM (带导航 Tab)
 */
function createPanelDOM() {
    const W = resolveHostWindow() || (typeof window !== 'undefined' ? window : null);
    const D = W ? W.document : (typeof document !== 'undefined' ? document : null);
    if (!D) return;

    if (D.getElementById('pm-drawer-panel')) {
        panelEl = D.getElementById('pm-drawer-panel');
        return;
    }

    panelEl = D.createElement('div');
    panelEl.id = 'pm-drawer-panel';
    panelEl.className = 'pm-panel-container';
    panelEl.setAttribute('data-swipe-ignore', 'true');
    panelEl.innerHTML = `
        <div class="pm-panel-header">
            <div class="pm-title-group">
                <i class="fa-solid fa-brain pm-title-icon"></i>
                <span class="pm-title-text">持续记忆控制台</span>
                <div class="pm-header-stats" id="pm-header-badges">
                    <!-- 动态状态徽标 -->
                </div>
            </div>
            <div class="pm-header-actions">
                <button id="pm-open-trace-btn" class="pm-btn-icon" title="生成痕迹追踪图谱 (查看每轮生成注入、分叉、提炼通道与记忆因果)"><i class="fa-solid fa-diagram-project"></i></button>
                <button id="pm-open-inspector-btn" class="pm-btn-icon" title="即时注入透视镜 (查看当前轮次实际注入给 AI 的完整提示词与记忆得分)"><i class="fa-solid fa-eye"></i></button>
                <button id="pm-manual-digest-btn" class="pm-btn-icon" title="立即触发后台提炼"><i class="fa-solid fa-bolt"></i></button>
                <button id="pm-close-btn" class="pm-btn-icon" title="关闭"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </div>
        <div class="pm-tab-bar" id="pm-tab-bar">
            <button class="pm-tab-btn ${currentTab === 'memories' ? 'pm-active' : ''}" data-tab="memories">
                <i class="fa-solid fa-layer-group"></i> 记忆流
            </button>
            <button class="pm-tab-btn ${currentTab === 'scene' ? 'pm-active' : ''}" data-tab="scene">
                <i class="fa-solid fa-compass"></i> 现场快照
            </button>
            <button class="pm-tab-btn ${currentTab === 'settings' ? 'pm-active' : ''}" data-tab="settings">
                <i class="fa-solid fa-sliders"></i> 设置与 API
            </button>
        </div>
        <div class="pm-panel-body" id="pm-panel-body">
            <!-- 动态渲染 Tab 视图 -->
        </div>
    `;

    if (D.body) {
        D.body.appendChild(panelEl);
    }

    // 绑定 Tab 切换事件
    panelEl.querySelector('#pm-tab-bar')?.addEventListener('click', (e) => {
        const btn = e.target.closest('.pm-tab-btn');
        if (!btn) return;
        const tab = btn.getAttribute('data-tab');
        if (tab && tab !== currentTab) {
            currentTab = tab;
            panelEl.querySelectorAll('.pm-tab-btn').forEach(b => {
                b.classList.toggle('pm-active', b.getAttribute('data-tab') === currentTab);
            });
            renderPanelContent();
        }
    });

    panelEl.querySelector('#pm-open-trace-btn')?.addEventListener('click', () => {
        showGenerationTraceModal();
    });
    panelEl.querySelector('#pm-open-inspector-btn')?.addEventListener('click', () => {
        showInjectionInspectorModal();
    });
    panelEl.querySelector('#pm-close-btn')?.addEventListener('click', () => togglePanel(false));
    panelEl.querySelector('#pm-manual-digest-btn')?.addEventListener('click', async () => {
        const btn = panelEl.querySelector('#pm-manual-digest-btn');
        btn.classList.add('pm-spinning');
        window.toastr?.info?.('后台提炼任务已启动...', '持续记忆');
        try {
            const res = await triggerAsyncDigest(true);
            renderPanelContent();
            renderNativeDrawerContent();
            if (res?.success) {
                window.toastr?.success?.(res.summary || '提炼完成', '持续记忆');
            } else {
                window.toastr?.warning?.(res?.error || '提炼未产生有效更新', '持续记忆');
            }
        } finally {
            btn.classList.remove('pm-spinning');
        }
    });
}

/**
 * 切换主抽屉面板显隐
 */
function togglePanel(show) {
    if (!panelEl) return;
    const shouldShow = show !== undefined ? show : !panelEl.classList.contains('pm-show');
    const W = resolveHostWindow() || (typeof window !== 'undefined' ? window : null);
    const D = W?.document || (typeof document !== 'undefined' ? document : null);
    const bubble = D?.getElementById('pm-floating-bubble');

    if (shouldShow) {
        panelEl.classList.add('pm-show');
        renderPanelContent();
        if (bubble) wakeBubble(bubble);
    } else {
        panelEl.classList.remove('pm-show');
        if (bubble) scheduleBubbleRest(bubble, 2500);
    }
}

/**
 * 渲染主抽屉面板内部组件并分发当前选项卡事件
 */
function renderPanelContent() {
    const body = document.getElementById('pm-panel-body');
    if (!body) return;

    try {
        const c = getContext();
        const state = getState();
        const settings = getSettings();
        const scene = state.scene || {};
        const memories = state.memories || [];

        // 更新顶部 Header 状态胶囊
        const badgesEl = document.getElementById('pm-header-badges');
        if (badgesEl) {
            const chSnap = getChannelObservabilitySnapshot({ state, settings });
            const healthPill = chSnap.overallHealth === 'error'
                ? '<span class="pm-hero-pill" style="background: rgba(239, 68, 68, 0.16); color: #dc2626; border-color: rgba(239, 68, 68, 0.35);">通道异常</span>'
                : (chSnap.overallHealth === 'degraded'
                    ? '<span class="pm-hero-pill" style="background: rgba(245, 158, 11, 0.16); color: #b45309; border-color: rgba(245, 158, 11, 0.35);">降级运行</span>'
                    : '');
            badgesEl.innerHTML = `
                <span class="pm-hero-pill">rev.<b>${state.state_revision || 0}</b></span>
                <span class="pm-hero-pill"><b>${memories.length}</b> 条</span>
                ${healthPill}
            `;
        }

        const callbacks = {
            onRefresh: () => renderPanelContent(),
            onRefreshDrawer: () => renderNativeDrawerContent((show) => togglePanel(show), () => renderPanelContent())
        };

        if (currentTab === 'memories') {
            body.innerHTML = renderMemoriesTab({ c, state, settings });
            bindMemoriesTabEvents(body, callbacks);
        } else if (currentTab === 'scene') {
            body.innerHTML = renderSceneTab({ scene, settings });
            bindSceneTabEvents(body, callbacks);
        } else if (currentTab === 'settings') {
            body.innerHTML = renderSettingsTab({ settings });
            bindSettingsTabEvents(body, callbacks);
        } else {
            body.innerHTML = '';
        }
    } catch (err) {
        console.error(`[${MODULE_NAME}] [UI] 渲染控制台失败:`, err);
        body.innerHTML = `<div class="pm-section-card" style="color: #dc2626;"><i class="fa-solid fa-triangle-exclamation"></i> 渲染控制台发生异常: ${escapeHtml(err.message)}</div>`;
    }
}

export {
    renderAdmissionDiagnostics,
    renderChannelStatusBanner,
    getChannelObservabilitySnapshot,
    API_PRESETS,
    GAMEPLAY_PRESETS,
    applyGameplayPreset,
    initUI,
    resetBubblePosition,
    importSillyTavernApiConfig,
    togglePanel,
    renderMemoryCard,
    showPromoteLoreModal,
    showAdvancedSettingsModal,
    showInjectionInspectorModal,
    showMemoryLineageModal,
    showHistoricalSliceModal,
    showGenerationTraceModal,
    getMemoryLineage,
    getLastInjectionSnapshot,
    restoreRecommendedDefaults,
    registerSlashCommands,
    executeRememberCommand,
    executeSceneCommand,
    executeInspectCommand,
    executeDigestCommand,
    setBubbleState,
    getBubbleState,
    executeForgetCommand,
    executePresetCommand,
    executeTraceCommand,
    parseCommandArgs,
    SLASH_COMMAND_DEFINITIONS,
    registerGlobalApi,
    getGlobalApi
};
