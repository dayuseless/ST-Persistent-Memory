/**
 * ST-Persistent-Memory - HUD 设置与 API 选项卡模块 (Panel Settings Tab, v0.2.1)
 * 职责：
 * 1. 渲染全局开关、悬浮球设置、独立提炼 API 配置、全托管规则简报与数据导入导出面板 (renderSettingsTab)
 * 2. 绑定基础配置保存、API 预设、酒馆主配置同步/连通测试、玩法流派预设及 JSON 备份导入导出事件 (bindSettingsTabEvents)
 */

import { updateSettings, saveSettingsImmediately } from '../settings.js';
import { exportMemoryData, importMemoryData } from '../memory-ops.js';
import { testCustomApiConnection, runDualTrackDiagnostics } from '../api.js';
import { getChannelObservabilitySnapshot } from '../channel-status.js';
import { triggerAsyncDigest } from '../extractor.js';
import { watchSession } from '../session.js';
import { GAMEPLAY_PRESETS, applyApiPreset, applyGameplayPreset, getContext, escapeHtml, restoreRecommendedDefaults, syncAllUiThemes, resolveEffectiveUiTheme } from './common.js';
import { resetBubblePosition, resolveHostWindow, wakeBubble, scheduleBubbleRest } from './bubble.js';
import { importSillyTavernApiConfig } from './drawer.js';
import { showAdvancedSettingsModal } from './modal-settings.js';
import { showGenerationTraceModal } from './modal-trace.js';
import { renderChannelStatusBanner } from './panel-diagnostics.js';

/**
 * 渲染设置与独立 API Tab HTML
 */
export function renderSettingsTab({ settings }) {
    return `
        <!-- 全局启用总开关与悬浮球入口 -->
        <div class="pm-section-card pm-mb-8">
            <div class="flex-container alignitemscenter wide100p pm-mb-4" style="justify-content: space-between;">
                <label class="pm-switch-wrapper flex1">
                    <span style="font-weight: 700; color: #0f172a; font-size: 13px;">
                        <i class="fa-solid fa-power-off" style="color: #2563eb;"></i> 启用持续记忆系统 (全局总开关)
                    </span>
                    <div class="pm-switch">
                        <input type="checkbox" id="pm-setting-hud-enabled" ${settings.enabled ? 'checked' : ''}>
                        <span class="pm-slider"></span>
                    </div>
                </label>
            </div>
            <div class="pm-switch-wrapper wide100p" style="padding-top: 8px; border-top: 1px solid #e2e8f0;">
                <div style="color: #475569; font-size: 12px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                    <i class="fa-solid fa-circle-dot" style="color: #2563eb;"></i>
                    <span>屏幕快捷悬浮球 (关后可从右侧抽屉打开)</span>
                    <button type="button" id="pm-reset-bubble-btn" class="pm-btn-test" style="padding: 1px 7px; font-size: 10px;" title="重置悬浮球到初始屏幕位置">
                        <i class="fa-solid fa-arrows-rotate"></i> 重置位置
                    </button>
                </div>
                <label class="pm-switch">
                    <input type="checkbox" id="pm-setting-hud-bubble" ${settings.showFloatingBubble !== false ? 'checked' : ''}>
                    <span class="pm-slider"></span>
                </label>
            </div>
            <div class="flex-container alignitemscenter wide100p" style="justify-content: space-between; padding-top: 6px; border-top: 1px dashed #e2e8f0; margin-top: 6px;">
                <label class="pm-switch-wrapper flex1">
                    <span style="color: #475569; font-size: 12px; font-weight: 600;">
                        <i class="fa-solid fa-arrows-left-right-to-line" style="color: #10b981;"></i> 边缘吸附与静止半隐藏 (闲置时自动缩进侧边)
                    </span>
                    <div class="pm-switch">
                        <input type="checkbox" id="pm-setting-hud-autodock" ${settings.bubbleAutoDock !== false ? 'checked' : ''}>
                        <span class="pm-slider"></span>
                    </div>
                </label>
            </div>
            <div class="flex-container alignitemscenter wide100p" style="justify-content: space-between; padding-top: 8px; border-top: 1px dashed #e2e8f0; margin-top: 6px; gap: 8px; flex-wrap: wrap;">
                <span style="color: #475569; font-size: 12px; font-weight: 600;">
                    <i class="fa-solid fa-circle-half-stroke" style="color: #6366f1;"></i> 界面外观主题
                </span>
                <div class="pm-theme-seg" role="group" aria-label="界面外观主题">
                    <button type="button" class="pm-theme-seg-btn ${(settings.uiTheme || 'auto') === 'auto' ? 'pm-theme-active' : ''}" data-ui-theme="auto" title="自动检测酒馆当前深浅色主题">自动跟随</button>
                    <button type="button" class="pm-theme-seg-btn ${settings.uiTheme === 'light' ? 'pm-theme-active' : ''}" data-ui-theme="light">浅色</button>
                    <button type="button" class="pm-theme-seg-btn ${settings.uiTheme === 'dark' ? 'pm-theme-active' : ''}" data-ui-theme="dark">暗夜</button>
                </div>
            </div>
        </div>

        <!-- ⚡ 独立提炼 API 端点配置 (自定义兼容 OpenAI 格式) -->
        <div class="pm-section-card pm-mb-8">
            <label class="pm-switch-wrapper pm-mb-8">
                <span class="pm-section-title">
                    <i class="fa-solid fa-server"></i> 独立提炼 API (自定义兼容 OpenAI)
                </span>
                <div class="pm-switch">
                    <input type="checkbox" id="pm-setting-custom-api-enabled" ${settings.useCustomApi ? 'checked' : ''}>
                    <span class="pm-slider"></span>
                </div>
            </label>
            <div style="font-size: 12px; color: #475569; margin-bottom: 10px; line-height: 1.4;">
                提炼任务走通用 OpenAI 格式专属 API 独立发送（完全支持 DeepSeek、OpenAI、Claude 代理、通义千问、硅基流动、本地 Ollama / LM Studio / vLLM 等所有兼容接口）。完全脱离酒馆主聊天链路，彻底根除 DeepSeek 思维链丢失 400 报错与主提示词干扰。
            </div>

            ${renderChannelStatusBanner(getChannelObservabilitySnapshot({ settings }))}

            <div style="display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap;">
                <button type="button" id="pm-btn-dual-diagnose" class="pm-btn-test" title="同时分别探测独立提炼 API 与酒馆原生主模型通道，清晰定位 CORS 与降级路径">
                    <i class="fa-solid fa-stethoscope"></i> 双轨诊断 (独立 + 酒馆原生)
                </button>
            </div>
            <div id="pm-dual-diag-result" style="display: none; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; font-size: 11px; line-height: 1.5;"></div>

            <div id="pm-custom-api-fields" style="${settings.useCustomApi ? 'display: block;' : 'display: none;'}">
                <div class="pm-input-row">
                    <label class="pm-input-label">API Base URL (例如 https://api.openai.com/v1 或本地 http://localhost:11434/v1):</label>
                    <input type="text" id="pm-setting-custom-api-url" class="pm-input" value="${escapeHtml(settings.customApiUrl || '')}" placeholder="https://api.openai.com/v1">
                </div>

                <div class="pm-grid-2col pm-mb-8">
                    <div class="pm-input-row" style="margin-bottom: 0;">
                        <label class="pm-input-label">API Key (密钥):</label>
                        <input type="password" id="pm-setting-custom-api-key" class="pm-input" value="${escapeHtml(settings.customApiKey || '')}" placeholder="sk-... (无密码端点可留空)">
                    </div>
                    <div class="pm-input-row" style="margin-bottom: 0;">
                        <label class="pm-input-label">模型名称:</label>
                        <input type="text" id="pm-setting-custom-api-model" class="pm-input" value="${escapeHtml(settings.customApiModel || 'gpt-4o-mini')}" placeholder="gpt-4o-mini">
                    </div>
                </div>

                <div style="display: flex; gap: 10px; align-items: center; margin-top: 10px; flex-wrap: wrap;">
                    <button id="pm-btn-test-api" class="pm-btn-test">
                        <i class="fa-solid fa-plug"></i> 测试 API 连通性
                    </button>
                    <button id="pm-btn-import-st-api" class="pm-btn-test" title="一键同步酒馆主连接设置中填写的 Custom / OpenAI 端点与模型">
                        <i class="fa-solid fa-file-import"></i> 同步酒馆主 API 配置
                    </button>
                    <span id="pm-api-test-status" style="font-size: 11px; font-weight: 500;"></span>
                </div>

                <div class="pm-input-row pm-mt-8" style="margin-top: 10px;">
                    <label class="pm-input-label" style="font-size: 11px; color: #475569;">
                        <i class="fa-solid fa-wand-magic-sparkles" style="color: #2563eb;"></i> 快速填充常用 API 预设：
                    </label>
                    <div class="pm-preset-group">
                        <button type="button" class="pm-preset-pill" data-preset="deepseek">DeepSeek 官方</button>
                        <button type="button" class="pm-preset-pill" data-preset="siliconflow">硅基流动</button>
                        <button type="button" class="pm-preset-pill" data-preset="ollama">Ollama (本地)</button>
                        <button type="button" class="pm-preset-pill" data-preset="openai">OpenAI 官方</button>
                        <button type="button" class="pm-preset-pill" data-preset="openrouter">OpenRouter</button>
                    </div>
                </div>
            </div>
        </div>

        <!-- 🚀 傻瓜式全托管运行概览与详细参数入口 -->
        <div class="pm-section-card pm-mb-8">
            <div class="pm-section-header" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                <span class="pm-section-title" style="font-weight: 700; color: #0f172a; font-size: 13px; display: flex; align-items: center; gap: 6px;">
                    <i class="fa-solid fa-wand-magic-sparkles" style="color: #2563eb;"></i> 傻瓜式全托管模式 (官方推荐)
                </span>
                <span class="pm-hero-pill" style="background: rgba(37, 99, 235, 0.1); color: #2563eb; border: 1px solid rgba(37, 99, 235, 0.25); font-size: 11px; padding: 2px 8px; border-radius: 12px; font-weight: 600;">
                    已就绪
                </span>
            </div>
            <div style="font-size: 12px; color: #475569; margin-bottom: 12px; line-height: 1.5;">
                无需繁杂调试，系统已根据酒馆最佳实践预置黄金调控参数。记忆提炼、Token 硬预算隔离、混合语义检索与长程归并全自动无感运行。
            </div>

            <!-- 四大 RP 玩法流派专属一键预设 -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 12px;">
                <div style="font-size: 11px; font-weight: 700; color: #0f172a; margin-bottom: 4px; display: flex; align-items: center; justify-content: space-between;">
                    <span><i class="fa-solid fa-gamepad" style="color: #6366f1;"></i> 玩法流派一键预设</span>
                    <span style="font-size: 10px; color: #64748b; font-weight: normal;">点击即刻按题材自动调优</span>
                </div>
                <div class="pm-preset-row">
                    ${Object.values(GAMEPLAY_PRESETS).map(gp => `
                        <button type="button" class="pm-gameplay-pill ${(settings.activeGameplayPreset || '') === gp.id ? 'pm-gameplay-active' : ''}" data-gameplay="${gp.id}" title="${escapeHtml(gp.desc)}">
                            <i class="fa-solid ${gp.icon}" style="color: ${gp.color};"></i> ${escapeHtml(gp.name)}
                        </button>
                    `).join('')}
                </div>
            </div>

            <!-- 4 宫格全托管规则简报 -->
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px;">
                <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px;">
                    <div style="font-size: 11px; font-weight: 600; color: #0f172a; display: flex; align-items: center; gap: 4px;">
                        <i class="fa-solid fa-clock-rotate-left" style="color: #f59e0b;"></i> 自适应节律
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">
                        每 ${settings.asyncFrequency || 3} 轮后台静默提炼，智能过滤无剧情闲聊
                    </div>
                </div>
                <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px;">
                    <div style="font-size: 11px; font-weight: 600; color: #0f172a; display: flex; align-items: center; gap: 4px;">
                        <i class="fa-solid fa-shield-halved" style="color: #10b981;"></i> Token 安全预算
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">
                        快照 ${settings.maxSceneTokens || 150} T + 记忆 ${settings.maxTotalMemoryTokens || 450} T 动态硬上限
                    </div>
                </div>
                <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px;">
                    <div style="font-size: 11px; font-weight: 600; color: #0f172a; display: flex; align-items: center; gap: 4px;">
                        <i class="fa-solid fa-brain" style="color: #8b5cf6;"></i> 混合语义检索
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">
                        本地向量引擎 + 关键词近义关联召回
                    </div>
                </div>
                <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px;">
                    <div style="font-size: 11px; font-weight: 600; color: #0f172a; display: flex; align-items: center; gap: 4px;">
                        <i class="fa-solid fa-boxes-packing" style="color: #0284c7;"></i> 长期演进维护
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">
                        满 ${settings.consolidateThreshold || 10} 条自动宏观归并，${settings.autoSleepTurns || 20} 轮闲置沉睡
                    </div>
                </div>
            </div>

            <!-- 详细设置入口与一键恢复 -->
            <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px;">
                <button id="pm-open-advanced-modal-btn" class="pm-btn-primary" style="flex: 1; padding: 9px 14px; font-size: 12px; background: #2563eb; border-color: #1d4ed8;">
                    <i class="fa-solid fa-sliders"></i> 打开详细与高级参数设置 (弹出面板)
                </button>
                <button id="pm-restore-defaults-quick-btn" class="pm-btn-secondary" style="padding: 9px 14px; font-size: 12px;" title="将除 API 外的全部底层参数还原为官方推荐黄金默认值">
                    <i class="fa-solid fa-rotate-left"></i> 一键恢复推荐默认值
                </button>
            </div>

            <div class="pm-mt-8" style="margin-top: 10px; border-top: 1px dashed #e2e8f0; padding-top: 8px;">
                <button id="pm-save-all-settings-btn" class="pm-btn-primary" style="width: 100%; padding: 8px 14px; font-size: 12px; background: #059669; border-color: #047857;">
                    <i class="fa-solid fa-floppy-disk"></i> 保存插件基础设置
                </button>
            </div>
        </div>

        <!-- 记忆数据备份与跨会话迁移 -->
        <div class="pm-section-card pm-mt-12" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; margin-top: 14px;">
            <div style="font-weight: 600; font-size: 13px; color: #1e293b; margin-bottom: 4px; display: flex; align-items: center; gap: 6px;">
                <i class="fa-solid fa-file-export" style="color: #2563eb;"></i> 记忆数据备份与迁移
            </div>
            <div style="font-size: 12px; color: #64748b; margin-bottom: 10px; line-height: 1.4;">
                可将当前会话的现场快照与全部记忆库导出为标准 JSON 备份文件，或导入外部备份进行智能合并。
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                <button id="pm-export-memories-btn" class="pm-btn-secondary" style="cursor: pointer;">
                    <i class="fa-solid fa-download"></i> 导出记忆数据 (JSON)
                </button>
                <button id="pm-import-memories-btn" class="pm-btn-secondary" style="cursor: pointer;">
                    <i class="fa-solid fa-upload"></i> 导入/合并记忆 (JSON)
                </button>
                <input type="file" id="pm-import-file-input" accept=".json" style="display: none;">
            </div>
        </div>
    `;
}

/**
 * 绑定设置与 API Tab 事件
 */
export function bindSettingsTabEvents(container, { onRefresh, onRefreshDrawer } = {}) {
    const refresh = () => {
        if (typeof onRefresh === 'function') onRefresh();
    };
    const refreshDrawer = () => {
        if (typeof onRefreshDrawer === 'function') onRefreshDrawer();
    };

    // 全局插件启用
    container.querySelector('#pm-setting-hud-enabled')?.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        updateSettings({ enabled: isChecked });
        const nativeToggle = document.getElementById('pm-setting-enabled');
        if (nativeToggle) nativeToggle.checked = isChecked;
    });

    // 屏幕悬浮球显隐、吸附与重置
    container.querySelector('#pm-setting-hud-bubble')?.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        updateSettings({ showFloatingBubble: isChecked });
        const bubble = document.getElementById('pm-floating-bubble');
        if (bubble) bubble.style.display = isChecked ? 'flex' : 'none';
        const nativeCb = document.getElementById('pm-native-bubble-enabled');
        if (nativeCb) nativeCb.checked = isChecked;
    });

    container.querySelector('#pm-setting-hud-autodock')?.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        updateSettings({ bubbleAutoDock: isChecked });
        const W = resolveHostWindow() || (typeof window !== 'undefined' ? window : null);
        const D = W?.document || (typeof document !== 'undefined' ? document : null);
        const bubble = D?.getElementById('pm-floating-bubble');
        if (bubble) {
            if (!isChecked) {
                wakeBubble(bubble);
            } else {
                scheduleBubbleRest(bubble, 2500);
            }
        }
    });

    container.querySelector('#pm-reset-bubble-btn')?.addEventListener('click', () => {
        resetBubblePosition();
        window.toastr?.info?.('悬浮球位置已重置至默认推荐位置', '持续记忆');
    });

    // 界面外观主题 3 段切换 (自动跟随 / 浅色 / 暗夜)
    container.querySelectorAll('.pm-theme-seg-btn[data-ui-theme]').forEach(btn => {
        btn.addEventListener('click', () => {
            const pref = btn.getAttribute('data-ui-theme') || 'auto';
            updateSettings({ uiTheme: pref });
            saveSettingsImmediately();
            const effective = syncAllUiThemes(pref);
            const resolved = resolveEffectiveUiTheme(pref);
            const nameMap = { auto: `自动跟随 (${resolved === 'dark' ? '暗夜' : '浅色'})`, light: '浅色', dark: '暗夜' };
            window.toastr?.info?.(`界面外观：${nameMap[pref] || effective}`, '持续记忆');
            refresh();
            refreshDrawer();
        });
    });

    // 独立提炼 API 配置监听
    container.querySelector('#pm-setting-custom-api-enabled')?.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        const fields = container.querySelector('#pm-custom-api-fields');
        if (fields) fields.style.display = isChecked ? 'block' : 'none';
        updateSettings({ useCustomApi: isChecked });
        // 双向同步原生抽屉
        const nativeCb = document.getElementById('pm-native-custom-api-enabled');
        if (nativeCb) {
            nativeCb.checked = isChecked;
            const nativeBody = document.getElementById('pm-native-custom-api-body');
            if (nativeBody) nativeBody.style.display = isChecked ? 'block' : 'none';
        }
    });

    const syncHudApiInputs = () => {
        const url = (container.querySelector('#pm-setting-custom-api-url')?.value || '').trim();
        const key = (container.querySelector('#pm-setting-custom-api-key')?.value || '').trim();
        const model = (container.querySelector('#pm-setting-custom-api-model')?.value || 'gpt-4o-mini').trim();
        updateSettings({ customApiUrl: url, customApiKey: key, customApiModel: model });
    };

    ['input', 'change'].forEach(evt => {
        container.querySelector('#pm-setting-custom-api-url')?.addEventListener(evt, syncHudApiInputs);
        container.querySelector('#pm-setting-custom-api-key')?.addEventListener(evt, syncHudApiInputs);
        container.querySelector('#pm-setting-custom-api-model')?.addEventListener(evt, syncHudApiInputs);
    });

    // 同步酒馆主 API 配置
    container.querySelector('#pm-btn-import-st-api')?.addEventListener('click', () => {
        const conf = importSillyTavernApiConfig();
        let count = 0;
        if (conf.url) {
            const el = container.querySelector('#pm-setting-custom-api-url');
            if (el) { el.value = conf.url; count++; }
        }
        if (conf.key) {
            const el = container.querySelector('#pm-setting-custom-api-key');
            if (el) { el.value = conf.key; count++; }
        }
        if (conf.model) {
            const el = container.querySelector('#pm-setting-custom-api-model');
            if (el) { el.value = conf.model; count++; }
        }
        syncHudApiInputs();
        if (count > 0) {
            window.toastr?.success?.(`已同步酒馆配置 (端点: ${conf.url || '未变'}, 模型: ${conf.model || '未变'})`, '持续记忆');
        } else {
            window.toastr?.info?.('未能从酒馆连接设置读取到有效 Custom/OpenAI 配置，请在酒馆连接处填写或手动输入', '持续记忆');
        }
    });

    // 测试 API 连通性
    container.querySelector('#pm-btn-test-api')?.addEventListener('click', async () => {
        syncHudApiInputs();
        const statusEl = container.querySelector('#pm-api-test-status');
        if (statusEl) {
            statusEl.style.color = '#38bdf8';
            statusEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 测试连通性中...';
        }
        const res = await testCustomApiConnection();
        if (res.success) {
            if (statusEl) {
                statusEl.style.color = '#34d399';
                statusEl.innerHTML = `<i class="fa-solid fa-check"></i> 连接成功！(${res.latency}ms)`;
            }
            window.toastr?.success?.(`API 连接成功！响应延时 ${res.latency}ms，模型: ${res.model}`, '持续记忆');
        } else {
            if (statusEl) {
                statusEl.style.color = '#f87171';
                const shortErr = res.isCors ? '跨域限制 (CORS)' : escapeHtml(res.error).slice(0, 35);
                statusEl.innerHTML = `<i class="fa-solid fa-xmark"></i> 失败: ${shortErr}`;
            }
            window.toastr?.error?.(res.error, res.isCors ? 'API 跨域限制 (CORS)' : 'API 连接失败', { timeOut: res.isCors ? 10000 : 5000 });
        }
    });

    // 双轨诊断按钮 (独立 API vs 酒馆原生接口分别显式排查)
    container.querySelector('#pm-btn-dual-diagnose')?.addEventListener('click', async (e) => {
        syncHudApiInputs();
        const btn = e.currentTarget;
        const box = container.querySelector('#pm-dual-diag-result');
        if (btn) btn.disabled = true;
        if (box) {
            box.style.display = 'block';
            box.innerHTML = '<span style="color: #0284c7;"><i class="fa-solid fa-spinner fa-spin"></i> 正在并行探测独立 API 与酒馆原生主模型接口...</span>';
        }
        try {
            const diag = await runDualTrackDiagnostics();
            if (box) {
                const cTrack = diag.customApi?.skipped
                    ? `<span style="color: #64748b;">已跳过 (${escapeHtml(diag.customApi.reason || '未开启')})</span>`
                    : (diag.customApi?.success
                        ? `<span style="color: #059669; font-weight: 600;">通过 (${escapeHtml(diag.customApi.via || 'direct')}, ${Number(diag.customApi.latency || 0)}ms)</span>`
                        : `<span style="color: #dc2626; font-weight: 600;">失败 (${escapeHtml(String(diag.customApi?.error || '未知错误').slice(0, 90))})</span>`);
                const nTrack = diag.tavernNative?.success
                    ? `<span style="color: #059669; font-weight: 600;">通过 (${escapeHtml(diag.tavernNative.via || 'native')}, ${Number(diag.tavernNative.latency || 0)}ms)</span>`
                    : `<span style="color: #dc2626; font-weight: 600;">失败 (${escapeHtml(String(diag.tavernNative?.error || '不可用').slice(0, 90))})</span>`;
                box.innerHTML = `
                    <div><b>轨道 1 · 独立提炼 API:</b> ${cTrack}</div>
                    <div><b>轨道 2 · 酒馆原生接口:</b> ${nTrack}</div>
                    <div style="margin-top: 4px; color: #1e293b; border-top: 1px dashed #cbd5e1; padding-top: 4px;"><b>诊断建议:</b> ${escapeHtml(diag.recommendation || '')}</div>
                `;
            }
        } catch (err) {
            if (box) {
                box.innerHTML = `<span style="color: #dc2626;">双轨诊断异常: ${escapeHtml(err.message || String(err))}</span>`;
            }
        } finally {
            if (btn) btn.disabled = false;
        }
    });

    container.querySelector('#pm-btn-retry-digest')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 重试中...';
        }
        try {
            const res = await triggerAsyncDigest(true);
            if (res?.success) {
                window.toastr?.success?.(res.summary || '重试提炼完成', '持续记忆');
            } else {
                window.toastr?.warning?.(res?.error || '重试提炼未产生更新', '持续记忆');
            }
        } catch (err) {
            window.toastr?.error?.('重试提炼失败: ' + err.message, '持续记忆');
        } finally {
            refresh();
            refreshDrawer();
        }
    });

    container.querySelector('#pm-btn-open-trace-from-diag')?.addEventListener('click', (e) => {
        const traceId = e.currentTarget?.getAttribute('data-trace-id') || null;
        showGenerationTraceModal({ selectedTraceId: traceId });
    });

    // P0 常用 API 预设快速填充按钮
    container.querySelectorAll('.pm-preset-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            const p = btn.getAttribute('data-preset');
            applyApiPreset(p, false);
        });
    });

    // 玩法流派专属一键预设快速切换
    container.querySelectorAll('.pm-gameplay-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            const gpId = btn.getAttribute('data-gameplay');
            if (gpId) {
                applyGameplayPreset(gpId);
                refresh();
            }
        });
    });

    // 打开详细与高级参数设置模态面板
    container.querySelector('#pm-open-advanced-modal-btn')?.addEventListener('click', () => {
        showAdvancedSettingsModal({
            onSave: () => {
                refresh();
                refreshDrawer();
            }
        });
    });

    // 傻瓜式一键恢复官方推荐默认值
    container.querySelector('#pm-restore-defaults-quick-btn')?.addEventListener('click', () => {
        restoreRecommendedDefaults();
        refresh();
        refreshDrawer();
    });

    // 保存设置按钮 (Tab 3: 保存 API 配置与开关)
    container.querySelector('#pm-save-all-settings-btn')?.addEventListener('click', () => {
        syncHudApiInputs();
        const isEnabled = container.querySelector('#pm-setting-hud-enabled')?.checked ?? true;
        const showBubble = container.querySelector('#pm-setting-hud-bubble')?.checked ?? true;
        const isAutoDock = container.querySelector('#pm-setting-hud-autodock')?.checked ?? true;
        const useCustom = container.querySelector('#pm-setting-custom-api-enabled')?.checked ?? false;

        updateSettings({
            enabled: isEnabled,
            showFloatingBubble: showBubble,
            bubbleAutoDock: isAutoDock,
            useCustomApi: useCustom
        });

        const ok = saveSettingsImmediately();
        const btn = container.querySelector('#pm-save-all-settings-btn');
        if (btn) {
            btn.innerHTML = '<i class="fa-solid fa-check"></i> 设置已保存！';
            setTimeout(() => {
                btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> 保存插件基础设置';
            }, 1800);
        }
        if (ok) {
            window.toastr?.success?.('设置已保存并立即生效！', '持续记忆');
        } else {
            window.toastr?.error?.('保存配置失败，请检查浏览器控制台', '持续记忆');
        }
    });

    // 记忆数据导出与导入 (JSON 备份与跨会话迁移)
    container.querySelector('#pm-export-memories-btn')?.addEventListener('click', () => {
        try {
            const data = exportMemoryData();
            const jsonStr = JSON.stringify(data, null, 2);
            const blob = new Blob([jsonStr], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const charName = data.character_name || 'Chat';
            const safeName = charName.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
            const dateStr = new Date().toISOString().slice(0, 10);
            a.href = url;
            a.download = `ST-Memory-${safeName}-${dateStr}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            window.toastr?.success?.(`已成功导出 ${data.memories.length} 条记忆数据！`, '持续记忆');
        } catch (err) {
            console.error('[st_persistent_memory] 导出记忆失败:', err);
            window.toastr?.error?.('导出记忆失败: ' + err.message, '持续记忆');
        }
    });

    const fileInput = container.querySelector('#pm-import-file-input');
    container.querySelector('#pm-import-memories-btn')?.addEventListener('click', () => {
        fileInput?.click();
    });

    fileInput?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;

        const current = watchSession(getContext());
        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                if (!current()) throw new Error('会话已切换，请重新导入');
                const parsed = JSON.parse(event.target.result);
                const res = importMemoryData(parsed, 'merge');
                let msg = `成功导入 ${res.count} 条新记忆 (当前总数: ${res.total})`;
                if (res.aclRejected > 0) {
                    msg += `，${res.aclRejected} 条因非当前会话参战角色越权被安全拦截`;
                    window.toastr?.warning?.(msg, '持续记忆导入');
                } else {
                    window.toastr?.success?.(msg, '持续记忆');
                }
            } catch (err) {
                console.error('[st_persistent_memory] 导入记忆数据失败:', err);
                window.toastr?.error?.('导入失败: ' + (err.message || '文件格式畸形'), '持续记忆');
            } finally {
                fileInput.value = '';
            }
        };
        reader.readAsText(file);
    });
}
