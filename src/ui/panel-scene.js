/**
 * ST-Persistent-Memory - HUD 现场快照与时光机选项卡模块 (Panel Scene Tab, v0.1.60)
 * 职责：
 * 1. 渲染 L0 现场快照编辑界面与时光机历史折叠面板 (renderSceneTab)
 * 2. 绑定快照预算、手动保存、一键撤销回滚、版本恢复与切片预览事件 (bindSceneTabEvents)
 */

import { updateSettings, saveSettingsImmediately } from '../settings.js';
import { updateScene, rollbackScene, restoreSceneSnapshot, getSceneHistory } from '../scene.js';
import { escapeHtml } from './common.js';
import { showHistoricalSliceModal } from './modal-lineage.js';

let isSceneHistoryOpen = false;

/**
 * 渲染现场快照 Tab HTML
 */
export function renderSceneTab({ scene, settings }) {
    const rawChars = Array.isArray(scene.in_scene_characters)
        ? (scene.in_scene_characters.length === 0 ? '无' : scene.in_scene_characters.join(', '))
        : (scene.in_scene_characters === null ? '自动' : '');

    const sceneHistory = getSceneHistory();
    const hasHistory = sceneHistory.length > 0;

    let historyHtml = '';
    if (isSceneHistoryOpen) {
        if (sceneHistory.length === 0) {
            historyHtml = `
                <div class="pm-scene-history-panel" style="text-align: center; color: #94a3b8; font-size: 11px; padding: 12px;">
                    <i class="fa-solid fa-clock-rotate-left"></i> 暂无快照变更记录
                </div>
            `;
        } else {
            historyHtml = `
                <div class="pm-scene-history-panel">
                    <div style="font-size: 11px; font-weight: 600; color: #475569; margin-bottom: 6px; display: flex; justify-content: space-between;">
                        <span><i class="fa-solid fa-timeline"></i> 快照历史版本 (最近 ${sceneHistory.length} 次)</span>
                        <span style="font-size: 10px; color: #94a3b8;">点击即可秒级回滚</span>
                    </div>
                    ${sceneHistory.map((item, idx) => {
                        const sc = item.scene || {};
                        const timeStr = item.timestamp ? new Date(item.timestamp).toLocaleTimeString() : '';
                        const desc = [
                            sc.location ? `📍${sc.location}` : '',
                            sc.action ? `🏃${sc.action.slice(0, 30)}${sc.action.length > 30 ? '...' : ''}` : ''
                        ].filter(Boolean).join(' | ') || '无细节描述';
                        return `
                            <div class="pm-history-item">
                                <div style="flex: 1; min-width: 0;">
                                    <div class="pm-history-meta">
                                        <span style="font-weight: 600; color: #2563eb;">#${idx + 1} [第${item.floor || 0}轮]</span>
                                        <span>${timeStr}</span>
                                        <span style="background: #e2e8f0; padding: 1px 4px; border-radius: 3px;">${escapeHtml(item.reason || '更新')}</span>
                                    </div>
                                    <div class="pm-history-desc">${escapeHtml(desc)}</div>
                                </div>
                                <div style="display: flex; gap: 4px; align-items: center;">
                                    <button class="pm-history-slice-btn" data-history-idx="${idx}" title="查看当时现场切片与生效记忆">
                                        <i class="fa-solid fa-layer-group"></i> 切片
                                    </button>
                                    <button class="pm-history-revert-btn" data-history-idx="${idx}" title="将当前现场快照恢复为本版本">
                                        <i class="fa-solid fa-rotate-left"></i> 恢复
                                    </button>
                                </div>
                            </div>
                        `;
                    }).reverse().join('')}
                </div>
            `;
        }
    }

    return `
        <div class="pm-section-card">
            <div class="pm-section-header">
                <span class="pm-section-title"><i class="fa-solid fa-map-location-dot"></i> L0 现场快照 (Scene State)</span>
                <span class="pm-hero-pill">现场置顶</span>
            </div>
            <div style="font-size: 12px; color: #475569; margin-bottom: 12px; line-height: 1.4;">
                记录当前正在发生的客观局势。拥有独立硬 Token 预算（上限 ~${settings.maxSceneTokens || 150}），绝不遗忘此时此刻。
            </div>

            <div class="pm-grid-2col pm-mb-8" style="background: rgba(37, 99, 235, 0.04); border: 1px dashed #bfdbfe; border-radius: 6px; padding: 6px 10px; align-items: center;">
                <div class="pm-input-row" style="margin-bottom: 0;">
                    <label class="pm-input-label" style="font-weight: 600; color: #1e40af;"><i class="fa-solid fa-sliders"></i> 快照 Token 预算上限 (Tok):</label>
                    <input type="number" id="pm-scene-max-tokens" class="pm-input" min="50" max="800" value="${settings.maxSceneTokens || 150}" title="现场快照所允许占用的独立硬 Token 预算 (默认 150，范围 50~800)">
                </div>
                <div class="pm-input-row" style="margin-bottom: 0; display: flex; align-items: center; justify-content: flex-start;">
                    <span style="font-size: 11px; color: #64748b; line-height: 1.4;">💡 独立硬预算，超额自动截断保底</span>
                </div>
            </div>

            <!-- 现场快照时光机操作条 -->
            <div class="pm-scene-history-bar">
                <div style="display: flex; gap: 6px; align-items: center;">
                    <button id="pm-rollback-scene-btn" class="pm-bulk-btn" ${!hasHistory ? 'disabled style="opacity: 0.5; cursor: not-allowed;"' : ''} title="一键撤销并回滚到上一次快照">
                        <i class="fa-solid fa-rotate-left"></i> 撤销回滚 (${sceneHistory.length})
                    </button>
                    <button id="pm-toggle-scene-history-btn" class="pm-bulk-btn" title="查看或折叠最近快照历史记录">
                        <i class="fa-solid fa-clock-rotate-left"></i> ${isSceneHistoryOpen ? '收起历史' : '历史时光机'}
                    </button>
                </div>
                <span style="font-size: 10px; color: #64748b;">秒级纠偏模型幻觉</span>
            </div>
            ${historyHtml}

            <div class="pm-input-row">
                <label class="pm-input-label"><i class="fa-solid fa-location-dot"></i> 当前地点环境:</label>
                <input type="text" id="pm-scene-location" class="pm-input" value="${escapeHtml(scene.location || '')}" placeholder="例如: 阳谷县临街炊饼铺内堂">
            </div>

            <div class="pm-input-row">
                <label class="pm-input-label"><i class="fa-solid fa-clock"></i> 当前时段与天气环境:</label>
                <input type="text" id="pm-scene-time" class="pm-input" value="${escapeHtml(scene.time || '')}" placeholder="例如: 傍晚时分，窗外细雨蒙蒙">
            </div>

            <div class="pm-input-row">
                <label class="pm-input-label"><i class="fa-solid fa-person-running"></i> 当前正在进行的动作与细节:</label>
                <textarea id="pm-scene-action" class="pm-input" rows="2" style="resize: vertical; min-height: 48px; line-height: 1.4;" placeholder="例如: 两人坐在桌前，正端起茶碗饮用。窗外雨势渐大，屋内烛火摇曳。">${escapeHtml(scene.action || '')}</textarea>
            </div>

            <div class="pm-grid-2col pm-mb-8">
                <div class="pm-input-row" style="margin-bottom: 0;">
                    <label class="pm-input-label"><i class="fa-solid fa-gauge"></i> 心理张力/即时氛围:</label>
                    <input type="text" id="pm-scene-tension" class="pm-input" value="${escapeHtml(scene.tension || '')}" placeholder="例如: 表面平静，暗藏试探">
                </div>
                <div class="pm-input-row" style="margin-bottom: 0;">
                    <label class="pm-input-label"><i class="fa-solid fa-triangle-exclamation"></i> 悬而未决的冲突焦点:</label>
                    <input type="text" id="pm-scene-unresolved" class="pm-input" value="${escapeHtml(scene.unresolved || '')}" placeholder="例如: 药包已被金莲藏入袖中">
                </div>
            </div>

            <div class="pm-input-row pm-mb-12">
                <label class="pm-input-label">
                    <i class="fa-solid fa-users"></i> 现场在场角色 (知情权边界):
                    <span style="font-weight: 400; color: #64748b;">(填 "自动" 为未知回退，填 "无" 为明确无人)</span>
                </label>
                <input type="text" id="pm-scene-characters" class="pm-input" value="${escapeHtml(rawChars)}" placeholder="例如: 武大郎, 潘金莲">
            </div>

            <button id="pm-save-scene-btn" class="pm-btn-primary">
                <i class="fa-solid fa-check"></i> 保存快照变更
            </button>
        </div>
    `;
}

/**
 * 绑定现场快照 Tab 事件
 */
export function bindSceneTabEvents(container, { onRefresh } = {}) {
    const refresh = () => {
        if (typeof onRefresh === 'function') onRefresh();
    };

    // Tab 2 快照独立 Token 上限实时双向绑定
    container.querySelector('#pm-scene-max-tokens')?.addEventListener('input', (e) => {
        const raw = parseInt(e.target.value);
        if (!isNaN(raw) && raw >= 50 && raw <= 800) {
            updateSettings({ maxSceneTokens: raw });
            const hudScene = document.getElementById('pm-setting-scene-tokens');
            if (hudScene && document.activeElement !== hudScene) hudScene.value = raw;
            const nativeScene = document.getElementById('pm-native-scene-tokens');
            if (nativeScene && document.activeElement !== nativeScene) nativeScene.value = raw;
        }
    });
    container.querySelector('#pm-scene-max-tokens')?.addEventListener('change', (e) => {
        const val = Math.max(50, Math.min(800, parseInt(e.target.value) || 150));
        updateSettings({ maxSceneTokens: val });
        saveSettingsImmediately();
        const hudScene = document.getElementById('pm-setting-scene-tokens');
        if (hudScene && document.activeElement !== hudScene) hudScene.value = val;
        const nativeScene = document.getElementById('pm-native-scene-tokens');
        if (nativeScene && document.activeElement !== nativeScene) nativeScene.value = val;
    });

    // 保存快照 (同步保存现场内容与快照 Token 上限)
    container.querySelector('#pm-save-scene-btn')?.addEventListener('click', () => {
        const rawLocation = container.querySelector('#pm-scene-location')?.value || '';
        const rawTime = container.querySelector('#pm-scene-time')?.value || '';
        const rawAction = container.querySelector('#pm-scene-action')?.value || '';
        const rawTension = container.querySelector('#pm-scene-tension')?.value || '';
        const rawUnresolved = container.querySelector('#pm-scene-unresolved')?.value || '';
        const rawChars = container.querySelector('#pm-scene-characters')?.value?.trim() || '';

        // 同步检查与保存现场快照 Token 上限
        const rawSceneTok = parseInt(container.querySelector('#pm-scene-max-tokens')?.value);
        if (!isNaN(rawSceneTok)) {
            const sceneTok = Math.max(50, Math.min(800, rawSceneTok));
            updateSettings({ maxSceneTokens: sceneTok });
            saveSettingsImmediately();
        }

        let charsToSave;
        if (!rawChars || rawChars === '自动' || rawChars.toLowerCase() === 'auto') {
            charsToSave = null; // 重置为未知
        } else if (rawChars === '无' || rawChars.toLowerCase() === 'none' || rawChars === '[]') {
            charsToSave = []; // 明确无人
        } else {
            charsToSave = rawChars.split(/[,，]/).map(s => s.trim()).filter(Boolean);
        }

        updateScene({
            location: rawLocation,
            time: rawTime,
            action: rawAction,
            tension: rawTension,
            unresolved: rawUnresolved,
            in_scene_characters: charsToSave
        }, '手动保存');
        const btn = container.querySelector('#pm-save-scene-btn');
        if (btn) {
            btn.innerHTML = '<i class="fa-solid fa-check-double"></i> 快照已保存';
            setTimeout(() => { btn.innerHTML = '<i class="fa-solid fa-check"></i> 保存快照变更'; }, 1500);
        }
        window.toastr?.success?.('现场快照与上限设置已成功保存', '持续记忆');
    });

    // 现场快照时光机：一键撤销回滚
    container.querySelector('#pm-rollback-scene-btn')?.addEventListener('click', () => {
        const res = rollbackScene();
        if (res.success) {
            window.toastr?.success?.('已成功回滚到上一次现场快照', '快照时光机');
            refresh();
        } else {
            window.toastr?.warning?.(res.message || '回滚失败', '快照时光机');
        }
    });

    // 现场快照时光机：展开/收起历史面板
    container.querySelector('#pm-toggle-scene-history-btn')?.addEventListener('click', () => {
        isSceneHistoryOpen = !isSceneHistoryOpen;
        refresh();
    });

    // 现场快照时光机：恢复指定历史版本
    container.querySelectorAll('.pm-history-revert-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const idx = parseInt(e.currentTarget.getAttribute('data-history-idx'), 10);
            if (!isNaN(idx)) {
                const res = restoreSceneSnapshot(idx);
                if (res.success) {
                    window.toastr?.success?.('已恢复目标快照版本', '快照时光机');
                    refresh();
                } else {
                    window.toastr?.warning?.(res.message || '恢复快照失败', '快照时光机');
                }
            }
        });
    });

    // 现场快照时光机：查看该轮次切片 (Historical Slice Replay)
    container.querySelectorAll('.pm-history-slice-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const idx = parseInt(e.currentTarget.getAttribute('data-history-idx'), 10);
            if (!isNaN(idx)) {
                showHistoricalSliceModal(idx, () => {
                    refresh();
                });
            }
        });
    });
}
