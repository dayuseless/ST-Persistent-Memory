/**
 * ST-Persistent-Memory - 模态对话框交互服务 (Modals & Dialogs)
 * 职责：
 * 1. 同步记忆事实差量至既有世界书条目确认框 (showSyncLoreModal)
 * 2. 升格记忆为世界书独立新条目配置框 (showPromoteLoreModal)
 * 3. 私密/共享记忆权限范围变更预警与防越权二次确认 (Escalation Guard)
 * 4. 详细与高级参数设置模态面板 (showAdvancedSettingsModal，支持详细调优与一键恢复默认)
 *
 * @version 0.1.60
 */

import { MEMORY_SCOPE, DEFAULT_SETTINGS } from '../config.js';
import { getSettings, updateSettings, saveSettingsImmediately, reindexAllMemories, getState, getMemoryLineage } from '../state.js';
import { getSceneHistory, restoreSceneSnapshot } from '../scene.js';
import { testEmbeddingApiConnection } from '../semantic.js';
import { getLastInjectionSnapshot } from '../injector.js';
import { escapeHtml, GAMEPLAY_PRESETS, applyGameplayPreset } from './common.js';

/**
 * 弹出记忆差量写回世界书条目的确认预览对话框
 */
export function showSyncLoreModal(preview, onConfirm) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-lore-sync-modal').forEach(el => el.remove());

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-lore-sync-modal">
            <div class="pm-modal-card">
                <div class="pm-modal-header">
                    <span style="font-weight: 700; color: #0284c7; font-size: 13px; display: flex; align-items: center; gap: 6px;">
                        <i class="fa-solid fa-book-atlas"></i> 同步事实至世界书设定 (Write-Back)
                    </span>
                    <button class="pm-modal-close" id="pm-lore-modal-close" style="background: none; border: none; font-size: 18px; cursor: pointer; color: #94a3b8; line-height: 1;">&times;</button>
                </div>
                <div class="pm-modal-body" style="padding: 10px 0;">
                    <div style="font-size: 12px; color: #334155; margin-bottom: 8px;">
                        目标设定：<b style="color: #0284c7;">${escapeHtml(preview.entryName)}</b> 
                        <span style="color: #64748b; font-size: 11px;">(世界书: ${escapeHtml(preview.bookName)}${preview.entryUid !== undefined && preview.entryUid !== null ? `, UID: ${preview.entryUid}` : ''})</span>
                    </div>
                    ${preview.restricted ? '<b style="color:#b45309">此记忆有知情限制。写入后由世界书规则决定哪些角色会读到它。</b>' : ''}
                    <div style="font-size: 11px; margin-bottom: 4px;">将追加以下动态事实</div>
                    <div class="pm-diff-preview" style="background: #f8fafc; border: 1px solid #e2e8f0; border-left: 3px solid #0284c7; padding: 8px; border-radius: 4px; font-size: 11px; color: #334155; max-height: 110px; overflow-y: auto; white-space: pre-wrap; font-family: monospace;">${escapeHtml(preview.appendedText)}</div>
                    <div style="margin-top: 10px;">
                        <label style="display: flex; align-items: center; gap: 6px; font-size: 12px; color: #334155; cursor: pointer;">
                            <input type="checkbox" id="pm-sync-mark-completed" checked>
                            <span>同步后将本记忆标记为<b>【履约/办结】</b>(不再重复作为动态记忆注入)</span>
                        </label>
                    </div>
                    ${preview && preview.canCompact ? `
                    <details><summary>查看合并后的完整内容</summary><pre style="white-space:pre-wrap">${escapeHtml(preview.compactedContent || '')}</pre></details>
                    <div style="margin-top: 8px; background: #f0fdf4; padding: 6px;">
                        <label style="display: flex; align-items: center; gap: 6px; font-size: 11px; color: #166534; cursor: pointer;">
                            <input type="checkbox" id="pm-sync-compact-updates">
                            <span><b>智能合并历史更新</b> (检测到既有 ${preview.existingUpdateCount} 处历史更新段落，勾选后精简归并去重，杜绝设定膨胀)</span>
                        </label>
                    </div>
                    ` : ''}
                </div>
                <div class="pm-modal-footer" style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px;">
                    <button class="pm-btn-secondary" id="pm-lore-modal-cancel" style="padding: 4px 12px; font-size: 12px;">取消</button>
                    <button class="pm-btn-primary" id="pm-lore-modal-confirm" style="padding: 4px 14px; font-size: 12px; background: #0284c7; border-color: #0369a1;"><i class="fa-solid fa-file-arrow-up"></i> 确认写回</button>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-lore-sync-modal');

    const closeModal = () => modalEl?.remove();

    modalEl.querySelector('#pm-lore-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-lore-modal-cancel')?.addEventListener('click', closeModal);

    modalEl.querySelector('#pm-lore-modal-confirm')?.addEventListener('click', () => {
        const markCompleted = Boolean(modalEl.querySelector('#pm-sync-mark-completed')?.checked);
        const compactUpdates = Boolean(modalEl.querySelector('#pm-sync-compact-updates')?.checked);
        closeModal();
        if (typeof onConfirm === 'function') {
            onConfirm(markCompleted, compactUpdates);
        }
    });
}

/**
 * 弹出记忆一键升格为世界书独立新词条的配置对话框
 * P2-01: 对受限范围 (私密/现场机密) 记忆增加显式权限变更预警与二次确认
 */
export function showPromoteLoreModal(mem, activeBookName, onConfirm) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-lore-promote-modal').forEach(el => el.remove());

    const defaultTitle = (mem.content || '').slice(0, 16).trim() || '新设定词条';
    const defaultKeys = (mem.trigger_keys || []).join(', ') || defaultTitle;
    const isRestrictedScope = mem.scope === MEMORY_SCOPE.CHARACTER || mem.scope === MEMORY_SCOPE.SHARED;

    const scopeWarningHtml = isRestrictedScope ? `
        <div class="pm-alert-warning" id="pm-promote-acl-warning" style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; font-size: 11px; color: #92400e; display: flex; align-items: flex-start; gap: 6px;">
            <i class="fa-solid fa-triangle-exclamation" style="font-size: 14px; margin-top: 1px; color: #d97706; flex-shrink: 0;"></i>
            <div>
                <b>权限范围变更预警：</b>该条记忆原为<b>【${mem.scope === MEMORY_SCOPE.CHARACTER ? `角色私密 (${escapeHtml(mem.character || '未知')})` : `现场机密 (知情: ${escapeHtml((mem.known_by || []).join(', '))})`}】</b>。
                写入后由世界书的触发规则决定哪些角色读到条目。其他绑定这本世界书的会话也可能读到内容。
            </div>
        </div>
    ` : '';

    const escalationCheckboxHtml = isRestrictedScope ? `
        <div style="margin-top: 8px; background: #fff7ed; border: 1px dashed #fdba74; border-radius: 4px; padding: 6px 8px;">
            <label style="display: flex; align-items: flex-start; gap: 6px; font-size: 11px; color: #9a3412; cursor: pointer;">
                <input type="checkbox" id="pm-promote-confirm-acl-escalation">
                <span>我知道知情范围可能扩大，确认写入这本世界书。</span>
            </label>
        </div>
    ` : '';

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-lore-promote-modal">
            <div class="pm-modal-card">
                <div class="pm-modal-header">
                    <span style="font-weight: 700; color: #b45309; font-size: 13px; display: flex; align-items: center; gap: 6px;">
                        <i class="fa-solid fa-crown" style="color: #f59e0b;"></i> 升格记忆为世界书独立新词条
                    </span>
                    <button class="pm-modal-close" id="pm-promote-modal-close" style="background: none; border: none; font-size: 18px; cursor: pointer; color: #94a3b8; line-height: 1;">&times;</button>
                </div>
                <div class="pm-modal-body" style="padding: 10px 0;">
                    ${scopeWarningHtml}
                    <div class="pm-input-row" style="margin-bottom: 8px;">
                        <label class="pm-input-label" style="font-size: 11px; font-weight: 600; color: #334155;">目标世界书名称：</label>
                        <input type="text" id="pm-promote-target-book" class="pm-input" value="${escapeHtml(activeBookName || '')}" placeholder="输入或确认世界书名称 (留空将自动匹配当前角色绑定的世界书)" style="width: 100%; box-sizing: border-box; font-size: 12px;">
                    </div>
                    <div class="pm-grid-2col" style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px;">
                        <div class="pm-input-row">
                            <label class="pm-input-label" style="font-size: 11px; font-weight: 600; color: #334155;">新词条标题 (Comment)：</label>
                            <input type="text" id="pm-promote-entry-name" class="pm-input" value="${escapeHtml(defaultTitle)}" placeholder="例如：霜之哀伤" style="width: 100%; box-sizing: border-box; font-size: 12px;">
                        </div>
                        <div class="pm-input-row">
                            <label class="pm-input-label" style="font-size: 11px; font-weight: 600; color: #334155;">触发关键词 (Keys，逗号分隔)：</label>
                            <input type="text" id="pm-promote-entry-keys" class="pm-input" value="${escapeHtml(defaultKeys)}" placeholder="例如：霜之哀伤, 符文剑" style="width: 100%; box-sizing: border-box; font-size: 12px;">
                        </div>
                    </div>
                    <div class="pm-input-row" style="margin-bottom: 8px;">
                        <label class="pm-input-label" style="font-size: 11px; font-weight: 600; color: #334155;">词条设定正文 (Content)：</label>
                        <textarea id="pm-promote-entry-content" class="pm-input" rows="3" style="width: 100%; box-sizing: border-box; font-size: 12px; resize: vertical; line-height: 1.4;">${escapeHtml(mem.content || '')}</textarea>
                    </div>
                    <div style="margin-top: 10px;">
                        <label style="display: flex; align-items: center; gap: 6px; font-size: 12px; color: #334155; cursor: pointer;">
                            <input type="checkbox" id="pm-promote-mark-completed" checked>
                            <span>升格后将本记忆标记为<b>【履约/办结】</b>(转化为静态世界书设定常驻，不再重复作为动态记忆抽取)</span>
                        </label>
                    </div>
                    ${escalationCheckboxHtml}
                </div>
                <div class="pm-modal-footer" style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px;">
                    <button class="pm-btn-secondary" id="pm-promote-modal-cancel" style="padding: 4px 12px; font-size: 12px;">取消</button>
                    <button class="pm-btn-primary" id="pm-promote-modal-confirm" style="padding: 4px 14px; font-size: 12px; background: #b45309; border-color: #92400e;"><i class="fa-solid fa-crown"></i> 确认升格</button>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-lore-promote-modal');

    const closeModal = () => modalEl?.remove();

    modalEl.querySelector('#pm-promote-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-promote-modal-cancel')?.addEventListener('click', closeModal);

    modalEl.querySelector('#pm-promote-modal-confirm')?.addEventListener('click', () => {
        if (isRestrictedScope) {
            const confirmedAcl = Boolean(modalEl.querySelector('#pm-promote-confirm-acl-escalation')?.checked);
            if (!confirmedAcl) {
                window.toastr?.warning?.('此记忆属于受限机密，升格世界书前请先勾选确认授权知情范围扩大。', '持续记忆安全提示');
                return;
            }
        }

        const bookName = modalEl.querySelector('#pm-promote-target-book')?.value?.trim();
        const entryName = modalEl.querySelector('#pm-promote-entry-name')?.value?.trim() || defaultTitle;
        const rawKeys = modalEl.querySelector('#pm-promote-entry-keys')?.value || '';
        const keys = rawKeys.split(/[,，]/).map(k => k.trim()).filter(Boolean);
        const content = modalEl.querySelector('#pm-promote-entry-content')?.value?.trim() || mem.content;
        const markCompleted = Boolean(modalEl.querySelector('#pm-promote-mark-completed')?.checked);

        closeModal();
        if (typeof onConfirm === 'function') {
            onConfirm({ bookName, entryName, keys, content, markCompleted });
        }
    });
}

/**
 * 弹出详细与高级参数设置模态面板
 * 用于在“傻瓜式”默认托管之外，提供精细化的底层指标调整，并支持一键重置为官方推荐默认值
 */
export function showAdvancedSettingsModal(options = {}) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-advanced-settings-modal').forEach(el => el.remove());

    const settings = getSettings();

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-advanced-settings-modal" style="z-index: 9999999;">
            <div class="pm-modal-card" style="width: 94%; max-width: 680px; max-height: 88vh; display: flex; flex-direction: column; padding: 16px 20px; box-sizing: border-box; background: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.25);">
                <div class="pm-modal-header" style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px;">
                    <span style="font-weight: 700; color: #0f172a; font-size: 14px; display: flex; align-items: center; gap: 8px;">
                        <i class="fa-solid fa-sliders" style="color: #2563eb;"></i> 详细与高级参数设置 (详细模式)
                    </span>
                    <button class="pm-modal-close" id="pm-adv-modal-close" style="background: none; border: none; font-size: 22px; cursor: pointer; color: #94a3b8; line-height: 1;" title="关闭">&times;</button>
                </div>

                <div class="pm-modal-body" style="overflow-y: auto; flex: 1; padding: 12px 2px; margin: 4px 0;">
                    <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; font-size: 11px; color: #1e40af; line-height: 1.4;">
                        💡 <b>傻瓜式默认设想</b>：平时使用无需改动，系统默认已调优至黄金状态。若有特殊需求（如超长文本、自定义注入深度、特定模型 XML 模板、高阶语义权重），可在此微调底层指标。
                    </div>

                    <!-- 快捷流派预设 -->
                    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px;">
                        <div style="font-size: 11px; font-weight: 700; color: #0f172a; margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between;">
                            <span><i class="fa-solid fa-gamepad" style="color: #6366f1;"></i> 一键套用玩法流派预设 (Gameplay Presets)</span>
                            <span style="font-size: 10px; color: #64748b;">点击自动填入推荐参数</span>
                        </div>
                        <div class="pm-preset-row">
                            ${Object.values(GAMEPLAY_PRESETS).map(gp => `
                                <button type="button" class="pm-gameplay-pill ${(settings.activeGameplayPreset || '') === gp.id ? 'pm-gameplay-active' : ''}" data-gameplay="${gp.id}" title="${escapeHtml(gp.desc)}">
                                    <i class="fa-solid ${gp.icon}" style="color: ${gp.color};"></i> ${escapeHtml(gp.name)}
                                </button>
                            `).join('')}
                        </div>
                    </div>

                    <!-- 模块 1：提炼运行模式与节律编排 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-bolt" style="color: #f59e0b;"></i> 提炼运行模式与自适应节律
                        </div>
                        <div class="pm-input-row pm-mb-8">
                            <label class="pm-input-label">运行模式：</label>
                            <div class="pm-toggle-group">
                                <label class="pm-radio-label">
                                    <input type="radio" name="pm-adv-mode" value="async" ${settings.mode === 'async' ? 'checked' : ''}>
                                    <span>异步后台 (独立提炼)</span>
                                </label>
                                <label class="pm-radio-label">
                                    <input type="radio" name="pm-adv-mode" value="sync" ${settings.mode === 'sync' ? 'checked' : ''}>
                                    <span>伴随标签 (零额外请求)</span>
                                </label>
                            </div>
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">提炼频率 (每 N 轮):</label>
                                <input type="number" id="pm-adv-freq" class="pm-input" min="1" max="20" value="${settings.asyncFrequency || 3}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">历史回溯 (条数):</label>
                                <input type="number" id="pm-adv-slice" class="pm-input" min="2" max="15" value="${settings.digestSliceCount || 6}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">智能增量提炼节律：</label>
                                <select id="pm-adv-adaptive-cadence" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${settings.adaptiveCadenceEnabled !== false ? 'selected' : ''}>启用 (寒暄短句延迟以节约API)</option>
                                    <option value="0" ${settings.adaptiveCadenceEnabled === false ? 'selected' : ''}>停用 (按固定轮数强制触发)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">剧情增量门槛 (字数):</label>
                                <input type="number" id="pm-adv-adaptive-min-chars" class="pm-input" min="20" max="500" value="${settings.adaptiveCadenceMinChars || 60}">
                            </div>
                        </div>
                    </div>

                    <!-- 模块 2：Token 硬预算与配额保护 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-coins" style="color: #10b981;"></i> Token 硬预算与配额保护
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">现场快照上限 (Tok):</label>
                                <input type="number" id="pm-adv-scene-tokens" class="pm-input" min="50" max="800" value="${settings.maxSceneTokens || 150}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">记忆总 Token 预算:</label>
                                <input type="number" id="pm-adv-tokens" class="pm-input" min="150" max="2500" value="${settings.maxTotalMemoryTokens || 450}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">常驻记忆上限 (条):</label>
                                <input type="number" id="pm-adv-max-pinned" class="pm-input" min="1" max="15" value="${settings.maxPinnedCount || 5}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">激活记忆上限 (条):</label>
                                <input type="number" id="pm-adv-max-triggered" class="pm-input" min="1" max="30" value="${settings.maxTriggeredCount || 5}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">缓冲层上限 (条，0=关闭):</label>
                                <input type="number" id="pm-adv-max-warm" class="pm-input" min="0" max="10" value="${settings.maxWarmCount ?? 3}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">缓冲余温窗口 (轮):</label>
                                <input type="number" id="pm-adv-warm-window" class="pm-input" min="1" max="30" value="${settings.warmWindowTurns || 6}">
                            </div>
                        </div>
                    </div>

                    <div class="pm-section-card pm-mb-8">
                        <label><input type="checkbox" id="pm-hide-covered" ${settings.autoHideCovered === true ? 'checked' : ''}> 自动隐藏 AI 上下文中的已覆盖旧楼</label>
                        <label>保留最近楼数 <input type="number" id="pm-keep-floors" min="1" max="500" value="${Number(settings.keepRecentFloors) || 12}"></label>
                        <small>仅普通单聊 Chat Completion。提炼后核对当前聊天存档，逐楼以已保存事件替代原文。聊天界面不变，缺证据保留原文。</small>
                    </div>

                    <div class="pm-section-card pm-mb-8">
                        <label><input type="checkbox" id="pm-chapter-coop" ${settings.chapterCooperation === true ? 'checked' : ''}> Meowssiah 章节协作（实验）</label>
                        <small>单聊异步模式下检查已存档的新章节，暂停按轮自动提炼和旧楼隐藏。只提取以角色全名为主语的完整原句，不追补旧章。无法核对来源、姓名或原句的旧转述仅留档。手动提炼仍可用。</small>
                    </div>

                    <!-- 模块 3：提示词注入位置与格式模板 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-syringe" style="color: #6366f1;"></i> 提示词注入位置与格式模板
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">注入位置：</label>
                                <select id="pm-adv-inject-pos" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${(settings.injectionPosition ?? 1) == 1 ? 'selected' : ''}>对话内 (In-Chat @ 深度)</option>
                                    <option value="0" ${(settings.injectionPosition ?? 1) == 0 ? 'selected' : ''}>系统主提示词 (System Prompt)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">对话注入深度 (Depth):</label>
                                <input type="number" id="pm-adv-inject-depth" class="pm-input" min="0" max="20" value="${settings.injectionDepth ?? 2}">
                            </div>
                        </div>
                        <div class="pm-input-row">
                            <label class="pm-input-label">提示词注入格式模板：</label>
                            <select id="pm-adv-inject-template" class="pm-input" style="cursor: pointer;">
                                <option value="standard" ${settings.injectionTemplate === 'standard' || !settings.injectionTemplate ? 'selected' : ''}>🇨🇳 标准中文 (默认，通用RP)</option>
                                <option value="xml" ${settings.injectionTemplate === 'xml' ? 'selected' : ''}>🏷️ 结构化 XML (推荐 Claude 3.5 / GPT-4o)</option>
                                <option value="english" ${settings.injectionTemplate === 'english' ? 'selected' : ''}>🇬🇧 英文原生 English (推荐英文角色卡)</option>
                                <option value="compact" ${settings.injectionTemplate === 'compact' ? 'selected' : ''}>⚡ 极简紧凑 Compact (极致节省 Token)</option>
                            </select>
                        </div>
                    </div>

                    <label class="pm-input-label"><input type="checkbox" id="pm-adv-fallback" ${settings.allowMainModelFallback !== false ? 'checked' : ''}>
                        独立提炼接口失败时，允许把提炼内容交给酒馆主模型
                    </label>
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                            <span style="font-weight: 600; font-size: 12px; color: #0f172a; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-brain" style="color: #8b5cf6;"></i> 语义检索与混合向量 (Hybrid Search)
                            </span>
                            <div class="pm-switch">
                                <input type="checkbox" id="pm-adv-semantic-enabled" ${settings.semanticRetrievalEnabled !== false ? 'checked' : ''}>
                                <span class="pm-slider"></span>
                            </div>
                        </div>
                        <div id="pm-adv-semantic-body" style="${settings.semanticRetrievalEnabled !== false ? 'display: block;' : 'display: none;'}">
                            <div class="pm-grid-2col pm-mb-8">
                                <div class="pm-input-row">
                                    <label class="pm-input-label">向量计算引擎：</label>
                                    <select id="pm-adv-embedding-provider" class="pm-input" style="cursor: pointer;">
                                        <option value="local" ${(settings.embeddingProvider || 'local') === 'local' ? 'selected' : ''}>内置轻量向量引擎 (零依赖/全离线/秒级)</option>
                                        <option value="custom_api" ${settings.embeddingProvider === 'custom_api' ? 'selected' : ''}>外部 OpenAI 兼容端点 (/embeddings)</option>
                                    </select>
                                </div>
                                <div class="pm-input-row">
                                    <label class="pm-input-label">相似度激活门槛 (<span id="pm-adv-val-threshold">${Number(settings.semanticThreshold ?? 0.25).toFixed(2)}</span>):</label>
                                    <input type="range" id="pm-adv-semantic-threshold" min="0.10" max="0.90" step="0.05" value="${settings.semanticThreshold ?? 0.25}" style="width: 100%; cursor: pointer;">
                                </div>
                            </div>
                            <div class="pm-grid-2col pm-mb-8">
                                <div class="pm-input-row">
                                    <label class="pm-input-label">语义/词法打分权重 (<span id="pm-adv-val-weight">${Math.round((settings.semanticWeight ?? 0.60) * 100)}% 语义 + ${Math.round((1 - (settings.semanticWeight ?? 0.60)) * 100)}% 词法</span>):</label>
                                    <input type="range" id="pm-adv-semantic-weight" min="0.0" max="1.0" step="0.05" value="${settings.semanticWeight ?? 0.60}" style="width: 100%; cursor: pointer;">
                                </div>
                                <div class="pm-input-row" style="display: flex; align-items: flex-end;">
                                    <button type="button" id="pm-adv-reindex-btn" class="pm-btn-secondary" style="width: 100%; padding: 6px 10px; font-size: 11px;">
                                        <i class="fa-solid fa-arrows-rotate"></i> 重新索引全库向量
                                    </button>
                                </div>
                            </div>
                            <div id="pm-adv-embedding-api-box" style="${settings.embeddingProvider === 'custom_api' ? 'display: block;' : 'display: none;'} border-top: 1px dashed #cbd5e1; padding-top: 8px;">
                                <label class="pm-input-label"><input type="checkbox" id="pm-adv-external-query" ${settings.externalQueryEnabled === true ? 'checked' : ''}>
                                    允许将现场与最近两条消息发给向量端点，用于匹配同模型索引（默认关闭，关闭时本地检索）
                                </label>
                                <div class="pm-input-row">
                                    <label class="pm-input-label">Embedding Base URL:</label>
                                    <input type="text" id="pm-adv-embedding-url" class="pm-input" value="${escapeHtml(settings.embeddingApiUrl || '')}" placeholder="留空沿用提炼端点，或填写 https://api.openai.com/v1">
                                </div>
                                <div class="pm-grid-2col pm-mb-8">
                                    <div class="pm-input-row">
                                        <label class="pm-input-label">Embedding API Key:</label>
                                        <input type="password" id="pm-adv-embedding-key" class="pm-input" value="${escapeHtml(settings.embeddingApiKey || '')}" placeholder="留空沿用提炼密钥">
                                    </div>
                                    <div class="pm-input-row">
                                        <label class="pm-input-label">向量模型名称:</label>
                                        <input type="text" id="pm-adv-embedding-model" class="pm-input" value="${escapeHtml(settings.embeddingModel || 'text-embedding-3-small')}" placeholder="text-embedding-3-small">
                                    </div>
                                </div>
                                <div class="pm-input-row pm-mb-8">
                                    <label class="pm-input-label">批量请求节流延迟 (毫秒，防 429 速率限制):</label>
                                    <input type="number" id="pm-adv-embedding-throttle" class="pm-input" min="0" max="2000" step="50" value="${settings.embeddingBatchThrottleMs ?? 50}" placeholder="50">
                                </div>
                                <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
                                    <button type="button" id="pm-adv-test-emb-btn" class="pm-btn-test"><i class="fa-solid fa-plug"></i> 测试向量连接</button>
                                    <button type="button" id="pm-adv-inherit-emb-btn" class="pm-btn-test"><i class="fa-solid fa-copy"></i> 继承提炼 API 配置</button>
                                    <span id="pm-adv-emb-status" style="font-size: 11px; font-weight: 500;"></span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- 模块 5：长程演进与生命周期管理 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-boxes-packing" style="color: #0284c7;"></i> 长程演进与休眠生命周期
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">长程宏观自动归并：</label>
                                <select id="pm-adv-auto-consolidate" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${settings.autoConsolidate !== false ? 'selected' : ''}>启用 (达到阈值后台自动压缩)</option>
                                    <option value="0" ${settings.autoConsolidate === false ? 'selected' : ''}>停用 (仅允许手动触发)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">归并触发阈值 (条数):</label>
                                <input type="number" id="pm-adv-consolidate-threshold" class="pm-input" min="5" max="50" value="${settings.consolidateThreshold || 10}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">闲置记忆自动沉睡：</label>
                                <select id="pm-adv-auto-sleep" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${settings.autoSleepEnabled !== false ? 'selected' : ''}>启用 (超期未提及自动休眠)</option>
                                    <option value="0" ${settings.autoSleepEnabled === false ? 'selected' : ''}>停用 (始终保持活跃)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">沉睡未命中轮数：</label>
                                <input type="number" id="pm-adv-auto-sleep-turns" class="pm-input" min="5" max="100" value="${settings.autoSleepTurns || 20}">
                            </div>
                        </div>
                        <div class="pm-grid-2col" style="margin-top: 6px;">
                            <div class="pm-input-row" style="margin-bottom: 0;">
                                <label class="pm-input-label">沉睡唤醒匹配门槛 (Score):</label>
                                <input type="number" id="pm-adv-auto-sleep-wake-threshold" class="pm-input" min="0.30" max="0.95" step="0.05" value="${settings.autoSleepWakeThreshold !== undefined ? settings.autoSleepWakeThreshold : 0.60}">
                            </div>
                            <div class="pm-input-row" style="margin-bottom: 0; display: flex; align-items: flex-end;">
                                <span style="font-size: 11px; color: #64748b; line-height: 1.4;">
                                    休眠记忆仅在混合检索得分超过此门槛时被自动唤醒（默认 0.60）
                                </span>
                            </div>
                        </div>
                    </div>

                    <!-- 模块 6：世界书会话内协同 -->
                    <div class="pm-section-card" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                            <span style="font-weight: 600; font-size: 12px; color: #0f172a; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-book-atlas" style="color: #0284c7;"></i> 世界书深度协同与参考
                            </span>
                            <div class="pm-switch">
                                <input type="checkbox" id="pm-adv-worldbook-enabled" ${settings.worldBookIntegrationEnabled !== false ? 'checked' : ''}>
                                <span class="pm-slider"></span>
                            </div>
                        </div>
                        <div id="pm-adv-worldbook-body" style="${settings.worldBookIntegrationEnabled !== false ? 'display: block;' : 'display: none;'}">
                            <div class="pm-grid-2col">
                                <div class="pm-input-row" style="margin-bottom: 0;">
                                    <label class="pm-switch-wrapper">
                                        <span style="font-size: 12px; color: #334155; font-weight: 600;">提炼时参考世界书条目：</span>
                                        <div class="pm-switch" style="margin-left: 8px;">
                                            <input type="checkbox" id="pm-adv-worldbook-context" ${settings.worldBookContextToExtractor !== false ? 'checked' : ''}>
                                            <span class="pm-slider"></span>
                                        </div>
                                    </label>
                                </div>
                                <div class="pm-input-row" style="margin-bottom: 0;">
                                    <label class="pm-input-label">世界书条目加权 (<span id="pm-adv-val-boost">${Number(settings.worldBookBoostScore ?? 0.35).toFixed(2)}</span>):</label>
                                    <input type="range" id="pm-adv-worldbook-boost" min="0.0" max="1.0" step="0.05" value="${settings.worldBookBoostScore ?? 0.35}" style="width: 100%; cursor: pointer;">
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="pm-modal-footer" style="display: flex; justify-content: space-between; align-items: center; border-top: 1px solid #e2e8f0; padding-top: 12px; margin-top: 4px;">
                    <button type="button" class="pm-btn-secondary" id="pm-adv-restore-btn" style="padding: 6px 12px; font-size: 12px; color: #b45309; border-color: #fde68a; background: #fffbeb;" title="将本面板全部参数重置为官方推荐默认值（保持您的 API 设置）">
                        <i class="fa-solid fa-rotate-left"></i> 恢复推荐默认值
                    </button>
                    <div style="display: flex; gap: 8px;">
                        <button type="button" class="pm-btn-secondary" id="pm-adv-cancel-btn" style="padding: 6px 14px; font-size: 12px;">取消</button>
                        <button type="button" class="pm-btn-primary" id="pm-adv-save-btn" style="padding: 6px 16px; font-size: 12px; background: #059669; border-color: #047857;">
                            <i class="fa-solid fa-check"></i> 保存并应用详细设置
                        </button>
                    </div>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-advanced-settings-modal');
    if (!modalEl) return;

    const closeModal = () => {
        modalEl.remove();
        if (typeof options.onClose === 'function') options.onClose();
    };

    modalEl.querySelector('#pm-adv-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-adv-cancel-btn')?.addEventListener('click', closeModal);

    // 点击背景遮罩关闭
    modalEl.addEventListener('click', (e) => {
        if (e.target === modalEl) closeModal();
    });

    // 玩法流派快捷预设一键套用
    modalEl.querySelectorAll('.pm-gameplay-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            const gpId = btn.getAttribute('data-gameplay');
            if (gpId) {
                applyGameplayPreset(gpId);
                closeModal();
                showAdvancedSettingsModal(options);
            }
        });
    });

    // 滑块联动展示
    modalEl.querySelector('#pm-adv-semantic-threshold')?.addEventListener('input', (e) => {
        const valSpan = modalEl.querySelector('#pm-adv-val-threshold');
        if (valSpan) valSpan.textContent = Number(e.target.value).toFixed(2);
    });

    modalEl.querySelector('#pm-adv-semantic-weight')?.addEventListener('input', (e) => {
        const valSpan = modalEl.querySelector('#pm-adv-val-weight');
        const sem = Math.round(Number(e.target.value) * 100);
        const lex = 100 - sem;
        if (valSpan) valSpan.textContent = `${sem}% 语义 + ${lex}% 词法`;
    });

    modalEl.querySelector('#pm-adv-worldbook-boost')?.addEventListener('input', (e) => {
        const valSpan = modalEl.querySelector('#pm-adv-val-boost');
        if (valSpan) valSpan.textContent = Number(e.target.value).toFixed(2);
    });

    // 语义检索开关与 Provider 联动
    modalEl.querySelector('#pm-adv-semantic-enabled')?.addEventListener('change', (e) => {
        const body = modalEl.querySelector('#pm-adv-semantic-body');
        if (body) body.style.display = e.target.checked ? 'block' : 'none';
    });

    modalEl.querySelector('#pm-adv-embedding-provider')?.addEventListener('change', (e) => {
        const box = modalEl.querySelector('#pm-adv-embedding-api-box');
        if (box) box.style.display = e.target.value === 'custom_api' ? 'block' : 'none';
    });

    // 世界书开关联动
    modalEl.querySelector('#pm-adv-worldbook-enabled')?.addEventListener('change', (e) => {
        const body = modalEl.querySelector('#pm-adv-worldbook-body');
        if (body) body.style.display = e.target.checked ? 'block' : 'none';
    });

    // 测试 Embedding API 连接
    modalEl.querySelector('#pm-adv-test-emb-btn')?.addEventListener('click', async () => {
        const statusEl = modalEl.querySelector('#pm-adv-emb-status');
        const url = modalEl.querySelector('#pm-adv-embedding-url')?.value?.trim() || getSettings().customApiUrl;
        const key = modalEl.querySelector('#pm-adv-embedding-key')?.value?.trim() || getSettings().customApiKey;
        const model = modalEl.querySelector('#pm-adv-embedding-model')?.value?.trim() || 'text-embedding-3-small';

        if (statusEl) {
            statusEl.style.color = '#0284c7';
            statusEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 测试向量 API 连接中...';
        }

        const res = await testEmbeddingApiConnection({ url, key, model });
        if (statusEl) {
            if (res.ok) {
                statusEl.style.color = '#16a34a';
                statusEl.innerHTML = `<i class="fa-solid fa-check"></i> ${escapeHtml(res.message)}`;
            } else {
                statusEl.style.color = '#dc2626';
                statusEl.innerHTML = `<i class="fa-solid fa-xmark"></i> ${escapeHtml(res.message)}`;
            }
        }
    });

    // 继承提炼 API
    modalEl.querySelector('#pm-adv-inherit-emb-btn')?.addEventListener('click', () => {
        const cur = getSettings();
        const urlInput = modalEl.querySelector('#pm-adv-embedding-url');
        const keyInput = modalEl.querySelector('#pm-adv-embedding-key');
        if (urlInput) urlInput.value = cur.customApiUrl || '';
        if (keyInput) keyInput.value = cur.customApiKey || '';
        window.toastr?.info?.('已同步提炼 API Base URL 与密钥至向量配置', '持续记忆');
    });

    // 重新索引全库向量
    modalEl.querySelector('#pm-adv-reindex-btn')?.addEventListener('click', async e => {
        const button = e.currentTarget;
        const saved = getSettings();
        if (modalEl.querySelector('#pm-adv-embedding-provider')?.value !== saved.embeddingProvider ||
            modalEl.querySelector('#pm-adv-embedding-model')?.value?.trim() !== saved.embeddingModel ||
            modalEl.querySelector('#pm-adv-embedding-url')?.value?.trim() !== saved.embeddingApiUrl ||
            modalEl.querySelector('#pm-adv-embedding-key')?.value?.trim() !== saved.embeddingApiKey) {
            return window.toastr?.warning?.('请先保存向量设置，再重新索引');
        }
        button.disabled = true;
        try {
            const { total, updated, fallback } = await reindexAllMemories(true);
            const message = '已重新索引 ' + updated + ' / ' + total + ' 条记忆';
            if (fallback) window.toastr?.warning?.(message + '，其中 ' + fallback + ' 条使用本地向量', '持续记忆');
            else window.toastr?.success?.(message, '持续记忆');
        } catch (err) {
            window.toastr?.error?.(err.message, '重新索引失败');
        } finally { button.disabled = false; }
    });

    // 一键恢复推荐默认值
    modalEl.querySelector('#pm-adv-restore-btn')?.addEventListener('click', () => {
        const setVal = (sel, val) => {
            const el = modalEl.querySelector(sel);
            if (el) el.value = val;
        };
        const setChecked = (sel, val) => {
            const el = modalEl.querySelector(sel);
            if (el) el.checked = Boolean(val);
        };

        const modeRadios = modalEl.querySelectorAll('input[name="pm-adv-mode"]');
        modeRadios.forEach(r => { r.checked = (r.value === DEFAULT_SETTINGS.mode); });

        setVal('#pm-adv-freq', DEFAULT_SETTINGS.asyncFrequency);
        setVal('#pm-adv-slice', DEFAULT_SETTINGS.digestSliceCount);
        setVal('#pm-adv-adaptive-cadence', DEFAULT_SETTINGS.adaptiveCadenceEnabled ? '1' : '0');
        setVal('#pm-adv-adaptive-min-chars', DEFAULT_SETTINGS.adaptiveCadenceMinChars);

        setVal('#pm-adv-scene-tokens', DEFAULT_SETTINGS.maxSceneTokens);
        setVal('#pm-adv-tokens', DEFAULT_SETTINGS.maxTotalMemoryTokens);
        setVal('#pm-adv-max-pinned', DEFAULT_SETTINGS.maxPinnedCount);
        setVal('#pm-adv-max-triggered', DEFAULT_SETTINGS.maxTriggeredCount);
        setVal('#pm-adv-max-warm', DEFAULT_SETTINGS.maxWarmCount);
        setChecked('#pm-chapter-coop', false);
        setChecked('#pm-hide-covered', DEFAULT_SETTINGS.autoHideCovered);
        setVal('#pm-keep-floors', DEFAULT_SETTINGS.keepRecentFloors);
        setVal('#pm-adv-warm-window', DEFAULT_SETTINGS.warmWindowTurns);

        setVal('#pm-adv-inject-pos', String(DEFAULT_SETTINGS.injectionPosition));
        setVal('#pm-adv-inject-depth', DEFAULT_SETTINGS.injectionDepth);
        setVal('#pm-adv-inject-template', DEFAULT_SETTINGS.injectionTemplate);

        setChecked('#pm-adv-external-query', false);
        setChecked('#pm-adv-semantic-enabled', DEFAULT_SETTINGS.semanticRetrievalEnabled);
        setVal('#pm-adv-embedding-provider', DEFAULT_SETTINGS.embeddingProvider);
        setVal('#pm-adv-semantic-threshold', DEFAULT_SETTINGS.semanticThreshold);
        setVal('#pm-adv-semantic-weight', DEFAULT_SETTINGS.semanticWeight);
        setVal('#pm-adv-embedding-throttle', DEFAULT_SETTINGS.embeddingBatchThrottleMs || 50);

        setVal('#pm-adv-auto-consolidate', DEFAULT_SETTINGS.autoConsolidate ? '1' : '0');
        setVal('#pm-adv-consolidate-threshold', DEFAULT_SETTINGS.consolidateThreshold);
        setVal('#pm-adv-auto-sleep', DEFAULT_SETTINGS.autoSleepEnabled ? '1' : '0');
        setVal('#pm-adv-auto-sleep-turns', DEFAULT_SETTINGS.autoSleepTurns);
        setVal('#pm-adv-auto-sleep-wake-threshold', DEFAULT_SETTINGS.autoSleepWakeThreshold || 0.60);

        setChecked('#pm-adv-worldbook-enabled', DEFAULT_SETTINGS.worldBookIntegrationEnabled);
        setChecked('#pm-adv-worldbook-context', DEFAULT_SETTINGS.worldBookContextToExtractor);
        setVal('#pm-adv-worldbook-boost', DEFAULT_SETTINGS.worldBookBoostScore);

        const thSpan = modalEl.querySelector('#pm-adv-val-threshold');
        if (thSpan) thSpan.textContent = Number(DEFAULT_SETTINGS.semanticThreshold).toFixed(2);
        const wSpan = modalEl.querySelector('#pm-adv-val-weight');
        if (wSpan) wSpan.textContent = `${Math.round(DEFAULT_SETTINGS.semanticWeight * 100)}% 语义 + ${Math.round((1 - DEFAULT_SETTINGS.semanticWeight) * 100)}% 词法`;
        const bSpan = modalEl.querySelector('#pm-adv-val-boost');
        if (bSpan) bSpan.textContent = Number(DEFAULT_SETTINGS.worldBookBoostScore).toFixed(2);

        window.toastr?.info?.('已填入官方推荐最佳实践参数，点击【保存并应用】即可生效。', '持续记忆');
    });

    // 保存并应用详细设置
    modalEl.querySelector('#pm-adv-save-btn')?.addEventListener('click', () => {
        const mode = modalEl.querySelector('input[name="pm-adv-mode"]:checked')?.value || 'async';
        const asyncFrequency = Math.max(1, parseInt(modalEl.querySelector('#pm-adv-freq')?.value) || 3);
        const digestSliceCount = Math.max(2, Math.min(15, parseInt(modalEl.querySelector('#pm-adv-slice')?.value) || 6));
        const adaptiveCadenceEnabled = (modalEl.querySelector('#pm-adv-adaptive-cadence')?.value ?? '1') === '1';
        const adaptiveCadenceMinChars = Math.max(20, Math.min(500, parseInt(modalEl.querySelector('#pm-adv-adaptive-min-chars')?.value) || 60));

        const maxSceneTokens = Math.max(50, Math.min(800, parseInt(modalEl.querySelector('#pm-adv-scene-tokens')?.value) || 150));
        const maxTotalMemoryTokens = Math.max(150, Math.min(2500, parseInt(modalEl.querySelector('#pm-adv-tokens')?.value) || 450));
        const maxPinnedCount = Math.max(1, Math.min(15, parseInt(modalEl.querySelector('#pm-adv-max-pinned')?.value) || 5));
        const maxTriggeredCount = Math.max(1, Math.min(30, parseInt(modalEl.querySelector('#pm-adv-max-triggered')?.value) || 5));
        const rawMaxWarm = parseInt(modalEl.querySelector('#pm-adv-max-warm')?.value);
        const maxWarmCount = isNaN(rawMaxWarm) ? 3 : Math.max(0, Math.min(10, rawMaxWarm));
        const warmWindowTurns = Math.max(1, Math.min(30, parseInt(modalEl.querySelector('#pm-adv-warm-window')?.value) || 6));

        const rawPos = parseInt(modalEl.querySelector('#pm-adv-inject-pos')?.value);
        const injectionPosition = !isNaN(rawPos) ? rawPos : 1;
        const rawDep = parseInt(modalEl.querySelector('#pm-adv-inject-depth')?.value);
        const injectionDepth = !isNaN(rawDep) ? Math.max(0, Math.min(20, rawDep)) : 2;
        const injectionTemplate = modalEl.querySelector('#pm-adv-inject-template')?.value || 'standard';

        const semanticRetrievalEnabled = modalEl.querySelector('#pm-adv-semantic-enabled')?.checked ?? true;
        const embeddingProvider = modalEl.querySelector('#pm-adv-embedding-provider')?.value || 'local';
        const rawSemThresh = parseFloat(modalEl.querySelector('#pm-adv-semantic-threshold')?.value);
        const semanticThreshold = !isNaN(rawSemThresh) ? rawSemThresh : 0.25;
        const rawSemWeight = parseFloat(modalEl.querySelector('#pm-adv-semantic-weight')?.value);
        const semanticWeight = !isNaN(rawSemWeight) ? rawSemWeight : 0.60;
        const embeddingApiUrl = modalEl.querySelector('#pm-adv-embedding-url')?.value?.trim() || '';
        const embeddingApiKey = modalEl.querySelector('#pm-adv-embedding-key')?.value?.trim() || '';
        const embeddingModel = modalEl.querySelector('#pm-adv-embedding-model')?.value?.trim() || 'text-embedding-3-small';
        const rawEmbThrottle = parseInt(modalEl.querySelector('#pm-adv-embedding-throttle')?.value);
        const embeddingBatchThrottleMs = !isNaN(rawEmbThrottle) ? Math.max(0, Math.min(2000, rawEmbThrottle)) : 50;

        const autoConsolidate = (modalEl.querySelector('#pm-adv-auto-consolidate')?.value ?? '1') === '1';
        const rawConsolidateThreshold = parseInt(modalEl.querySelector('#pm-adv-consolidate-threshold')?.value);
        const consolidateThreshold = !isNaN(rawConsolidateThreshold) ? Math.max(5, Math.min(50, rawConsolidateThreshold)) : 10;
        const autoSleepEnabled = (modalEl.querySelector('#pm-adv-auto-sleep')?.value ?? '1') === '1';
        const rawSleepTurns = parseInt(modalEl.querySelector('#pm-adv-auto-sleep-turns')?.value);
        const autoSleepTurns = !isNaN(rawSleepTurns) ? Math.max(5, Math.min(100, rawSleepTurns)) : 20;
        const rawWakeThreshold = parseFloat(modalEl.querySelector('#pm-adv-auto-sleep-wake-threshold')?.value);
        const autoSleepWakeThreshold = (!isNaN(rawWakeThreshold) && rawWakeThreshold >= 0.1 && rawWakeThreshold <= 1.0)
            ? rawWakeThreshold
            : 0.60;

        const worldBookIntegrationEnabled = modalEl.querySelector('#pm-adv-worldbook-enabled')?.checked ?? true;
        const worldBookContextToExtractor = modalEl.querySelector('#pm-adv-worldbook-context')?.checked ?? true;
        const rawWbBoost = parseFloat(modalEl.querySelector('#pm-adv-worldbook-boost')?.value);
        const worldBookBoostScore = !isNaN(rawWbBoost) ? rawWbBoost : 0.35;

        updateSettings({
            mode,
            asyncFrequency,
            digestSliceCount,
            adaptiveCadenceEnabled,
            adaptiveCadenceMinChars,
            maxSceneTokens,
            maxTotalMemoryTokens,
            maxPinnedCount,
            maxTriggeredCount,
            maxWarmCount,
            warmWindowTurns,
            chapterCooperation: mode === 'async' && modalEl.querySelector('#pm-chapter-coop')?.checked === true,
            autoHideCovered: !(mode === 'async' && modalEl.querySelector('#pm-chapter-coop')?.checked) && modalEl.querySelector('#pm-hide-covered')?.checked === true,
            keepRecentFloors: Math.max(1, Math.min(500, parseInt(modalEl.querySelector('#pm-keep-floors')?.value, 10) || 12)),
            injectionPosition,
            injectionDepth,
            injectionTemplate,
            semanticRetrievalEnabled,
            embeddingProvider,
            allowMainModelFallback: modalEl.querySelector('#pm-adv-fallback')?.checked ?? true,
            externalQueryEnabled: embeddingProvider === 'custom_api' && !!modalEl.querySelector('#pm-adv-external-query')?.checked,
            semanticThreshold,
            semanticWeight,
            embeddingApiUrl,
            embeddingApiKey,
            embeddingModel,
            embeddingBatchThrottleMs,
            autoConsolidate,
            consolidateThreshold,
            autoSleepEnabled,
            autoSleepTurns,
            autoSleepWakeThreshold,
            worldBookIntegrationEnabled,
            worldBookContextToExtractor,
            worldBookBoostScore
        });

        const ok = saveSettingsImmediately();
        closeModal();

        if (typeof options.onSave === 'function') {
            options.onSave();
        }

        if (ok) {
            window.toastr?.success?.('详细高级参数已保存并立即生效！', '持续记忆');
        } else {
            window.toastr?.error?.('保存配置失败，请检查浏览器控制台', '持续记忆');
        }
    });
}

/**
 * 弹出即时注入透视镜模态对话框 (Live Injection Inspector)
 * 实时展现当前轮次实际注入给大模型的完整提示词文本、Token 预算拆解、记忆激活评分细则与拦截归因审计
 * 
 * @param {object} [customSnapshot=null] - 可选直接传入快照，留空则自动从 injector 获取
 */
export function showInjectionInspectorModal(customSnapshot = null) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-injection-inspector-modal').forEach(el => el.remove());

    const snapshot = customSnapshot || getLastInjectionSnapshot(false);

    if (!snapshot) {
        window.toastr?.warning?.('尚未产生提示词注入数据，请先与 AI 发起一轮对话', '持续记忆');
        return;
    }

    const formatScopeBadge = (scope, character, knownBy) => {
        if (scope === 'character') {
            return `<span class="pm-filter-pill" style="background: #fdf2f8; color: #be185d; border-color: #fbcfe8;"><i class="fa-solid fa-lock"></i> 私知 · ${escapeHtml(character || '某角色')}</span>`;
        }
        if (scope === 'shared') {
            const kbText = Array.isArray(knownBy) ? knownBy.join(', ') : '共知';
            return `<span class="pm-filter-pill" style="background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe;"><i class="fa-solid fa-users"></i> 共享 · ${escapeHtml(kbText)}</span>`;
        }
        return `<span class="pm-filter-pill" style="background: #f0fdf4; color: #15803d; border-color: #bbf7d0;"><i class="fa-solid fa-globe"></i> 世界常识</span>`;
    };

    const recalledMemories = Array.isArray(snapshot.recalledMemories) ? snapshot.recalledMemories : [];
    const suppressedMemories = Array.isArray(snapshot.suppressedMemories) ? snapshot.suppressedMemories : [];

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-injection-inspector-modal" style="z-index: 9999999;">
            <div class="pm-modal-card" style="width: 95%; max-width: 740px; max-height: 90vh; display: flex; flex-direction: column; padding: 16px 20px; box-sizing: border-box; background: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.25);">
                <!-- 头部 -->
                <div class="pm-modal-header" style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px;">
                    <div>
                        <div style="font-weight: 700; color: #0f172a; font-size: 14px; display: flex; align-items: center; gap: 8px;">
                            <i class="fa-solid fa-eye" style="color: #0284c7;"></i> 即时注入透视镜 (Live Injection Inspector)
                        </div>
                        <div style="font-size: 11px; color: #64748b; margin-top: 3px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
                            <span>POV 主体: <b style="color: #0f172a;">${escapeHtml(snapshot.generatingEntity || '未知')}</b></span>
                            <span>模式: <b>${snapshot.mode === 'sync' ? '伴随模式 (Sync)' : '异步独立 (Async)'}</b></span>
                            <span>位置: <b>${escapeHtml(snapshot.positionText || 'In-Chat')}</b></span>
                            <span>时间: <b>${snapshot.timestamp ? snapshot.timestamp.split('T')[1].split('.')[0] : '实时测算'}</b></span>
                        </div>
                    </div>
                    <button class="pm-modal-close" id="pm-inspect-modal-close" style="background: none; border: none; font-size: 22px; cursor: pointer; color: #94a3b8; line-height: 1;" title="关闭">&times;</button>
                </div>

                <!-- 核心指标摘要横幅 (4 宫格) -->
                <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 10px 0;">
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 10px; text-align: center;">
                        <div style="font-size: 10px; color: #64748b;">Token 预算消耗</div>
                        <div style="font-size: 13px; font-weight: 700; color: #0284c7; margin-top: 2px;">~${snapshot.totalInjectedTokens || 0} <span style="font-size: 10px; color: #94a3b8; font-weight: 500;">/ ${snapshot.maxTotalTokens || 450}T</span></div>
                    </div>
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 10px; text-align: center;">
                        <div style="font-size: 10px; color: #64748b;">L0 现场快照占用</div>
                        <div style="font-size: 13px; font-weight: 700; color: #0f172a; margin-top: 2px;">~${snapshot.sceneTokenCost || 0} <span style="font-size: 10px; color: #94a3b8; font-weight: 500;">/ ${snapshot.maxSceneTokens || 150}T</span></div>
                    </div>
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 10px; text-align: center;">
                        <div style="font-size: 10px; color: #64748b;">已装载记忆条数</div>
                        <div style="font-size: 13px; font-weight: 700; color: #059669; margin-top: 2px;">${recalledMemories.length} 条</div>
                    </div>
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 10px; text-align: center;">
                        <div style="font-size: 10px; color: #64748b;">未召回 / 拦截归因</div>
                        <div style="font-size: 13px; font-weight: 700; color: #dc2626; margin-top: 2px;">${suppressedMemories.length} 条</div>
                    </div>
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 10px; text-align: center;">
                        <div style="font-size: 10px; color: #64748b;">检索融合模式</div>
                        <div style="font-size: 13px; font-weight: 700; color: #2563eb; margin-top: 2px;">${snapshot.fusionMethod === 'rrf' ? 'RRF 倒数融合' : '线性加权'}</div>
                    </div>
                </div>

                <!-- 选项卡切换头 -->
                <div style="display: flex; gap: 8px; border-bottom: 1px solid #e2e8f0; margin-bottom: 10px;">
                    <button class="pm-filter-pill pm-filter-active" id="pm-inspect-tab-btn-raw" data-tab="raw" style="border-radius: 4px 4px 0 0; border-bottom: none; cursor: pointer; padding: 6px 14px; font-size: 12px; font-weight: 600;">
                        <i class="fa-solid fa-file-code"></i> 真实注入 Prompt (${snapshot.totalInjectedTokens || 0} tok)
                    </button>
                    <button class="pm-filter-pill" id="pm-inspect-tab-btn-recalled" data-tab="recalled" style="border-radius: 4px 4px 0 0; border-bottom: none; cursor: pointer; padding: 6px 14px; font-size: 12px; font-weight: 600;">
                        <i class="fa-solid fa-bolt"></i> 激活记忆与召回评分 (${recalledMemories.length})
                    </button>
                    <button class="pm-filter-pill" id="pm-inspect-tab-btn-suppressed" data-tab="suppressed" style="border-radius: 4px 4px 0 0; border-bottom: none; cursor: pointer; padding: 6px 14px; font-size: 12px; font-weight: 600;">
                        <i class="fa-solid fa-shield-halved"></i> 未召回与拦截归因 (${suppressedMemories.length})
                    </button>
                </div>

                <!-- 选项卡主体 -->
                <div class="pm-modal-body" style="overflow-y: auto; flex: 1; padding: 4px 2px;">
                    <!-- TAB 1: 真实注入文本 -->
                    <div id="pm-inspect-panel-raw">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                            <span style="font-size: 11px; color: #64748b;">
                                💡 以下文本为本轮真正向 SillyTavern 提示词管道注入的完整块（包含 L0 现场快照、高频记忆条目与伴随协议）：
                            </span>
                            <button type="button" id="pm-inspect-copy-btn" class="pm-btn-test" style="font-size: 11px; padding: 3px 8px; cursor: pointer;">
                                <i class="fa-solid fa-copy"></i> 复制完整文本
                            </button>
                        </div>
                        <pre style="background: #0f172a; color: #f8fafc; padding: 12px 14px; border-radius: 6px; font-family: Consolas, Monaco, monospace; font-size: 11px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; max-height: 380px; overflow-y: auto; margin: 0; border: 1px solid #1e293b;">${escapeHtml(snapshot.fullPromptBlock || '（当前轮次未注入任何提示词内容）')}</pre>
                    </div>

                    <!-- TAB 2: 激活记忆细则 -->
                    <div id="pm-inspect-panel-recalled" style="display: none;">
                        ${recalledMemories.length === 0 ? `
                            <div style="text-align: center; color: #94a3b8; padding: 30px 0; font-size: 12px;">
                                <i class="fa-solid fa-box-open" style="font-size: 28px; margin-bottom: 8px; display: block;"></i>
                                本轮对话无记忆被装载注入（可能原因为：无匹配触发词、预算不足或现场角色权限限制）
                            </div>
                        ` : `
                            <div style="display: flex; flex-direction: column; gap: 8px;">
                                ${recalledMemories.map((m, idx) => `
                                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-left: 3px solid #059669; border-radius: 6px; padding: 8px 12px;">
                                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; flex-wrap: wrap; gap: 6px;">
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <span style="font-weight: 700; color: #0f172a; font-size: 12px;">#${idx + 1}</span>
                                                ${formatScopeBadge(m.scope, m.character, m.known_by)}
                                                <span class="pm-filter-pill" style="font-size: 10px;">${escapeHtml(m.type || 'fact')}</span>
                                                <span class="pm-filter-pill" style="background: ${m.reason?.includes('常驻') ? '#fef3c7; color: #b45309; border-color: #fde68a;' : (m.reason?.includes('唤醒') ? '#ecfdf5; color: #047857; border-color: #a7f3d0;' : '#e0e7ff; color: #4338ca; border-color: #c7d2fe;')}; font-weight: 600;">
                                                    ${escapeHtml(m.reason || '已激活')}
                                                </span>
                                            </div>
                                            <div style="font-size: 11px; color: #64748b;">
                                                消耗: <b>~${m.tokens || 0} tok</b>
                                                ${m.rrfScore !== undefined 
                                                    ? ` | RRF: <b style="color: #0284c7;">${Number(m.rrfScore).toFixed(4)}</b> <span style="font-size: 10px; color: #64748b;">(稠密#${m.semanticRank ?? '-'}, 词法#${m.lexicalRank ?? '-'})</span>` 
                                                    : (m.score !== undefined ? ` | 评分: <b style="color: #0284c7;">${Number(m.score).toFixed(2)}</b>` : '')}
                                            </div>
                                        </div>
                                        <div style="font-size: 12px; color: #1e293b; line-height: 1.4;">${escapeHtml(m.content)}</div>
                                        ${m.extraWarning ? `
                                            <div style="margin-top: 6px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 4px; padding: 4px 8px; font-size: 11px; color: #b45309;">
                                                <i class="fa-solid fa-shield-halved"></i> <b>现场保密约束</b>: ${escapeHtml(m.extraWarning)}
                                            </div>
                                        ` : ''}
                                    </div>
                                `).join('')}
                            </div>
                        `}
                    </div>

                    <!-- TAB 3: 未召回与拦截归因审计 -->
                    <div id="pm-inspect-panel-suppressed" style="display: none;">
                        ${suppressedMemories.length === 0 ? `
                            <div style="text-align: center; color: #059669; padding: 30px 0; font-size: 12px;">
                                <i class="fa-solid fa-circle-check" style="font-size: 28px; margin-bottom: 8px; display: block;"></i>
                                记忆库中所有条目均已成功装载进入本轮提示词中！
                            </div>
                        ` : `
                            <div style="display: flex; flex-direction: column; gap: 8px;">
                                ${suppressedMemories.map(m => `
                                    <div style="background: #fafafa; border: 1px solid #e5e5e5; border-left: 3px solid #94a3b8; border-radius: 6px; padding: 8px 12px;">
                                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; flex-wrap: wrap; gap: 6px;">
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <span class="pm-filter-pill" style="font-size: 10px;">${escapeHtml(m.type || 'fact')}</span>
                                                ${formatScopeBadge(m.scope, m.character, m.known_by)}
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 6px;">
                                                <span class="pm-filter-pill" style="background: #fef2f2; color: #dc2626; border-color: #fecaca; font-weight: 600;">
                                                    <i class="fa-solid fa-ban"></i> ${escapeHtml(m.reason || '未命中')}
                                                </span>
                                            </div>
                                        </div>
                                        <div style="font-size: 11px; color: #64748b; line-height: 1.4;">${escapeHtml(m.content || '（无正文）')}</div>
                                        ${m.fix ? `<div style="font-size: 11px; color: #b45309; background: #fffbeb; border: 1px solid #fde68a; border-radius: 4px; padding: 4px 8px; margin-top: 4px; line-height: 1.4;"><i class="fa-solid fa-screwdriver-wrench"></i> ${escapeHtml(m.fix)}</div>` : ''}
                                    </div>
                                `).join('')}
                            </div>
                        `}
                    </div>
                </div>

                <!-- 底部操作栏 -->
                <div class="pm-modal-footer" style="display: flex; justify-content: space-between; align-items: center; border-top: 1px solid #e2e8f0; padding-top: 10px; margin-top: 8px;">
                    <button type="button" id="pm-inspect-refresh-btn" class="pm-btn-secondary" style="font-size: 12px; padding: 5px 12px; cursor: pointer;">
                        <i class="fa-solid fa-arrows-rotate"></i> 重新测算并刷新 (Dry-Run)
                    </button>
                    <button type="button" id="pm-inspect-close-btn" class="pm-btn-primary" style="font-size: 12px; padding: 5px 16px; background: #0284c7; border-color: #0369a1; cursor: pointer;">
                        关闭
                    </button>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-injection-inspector-modal');

    const closeModal = () => modalEl?.remove();
    modalEl.querySelector('#pm-inspect-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-inspect-close-btn')?.addEventListener('click', closeModal);

    // 复制按钮
    modalEl.querySelector('#pm-inspect-copy-btn')?.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(snapshot.fullPromptBlock || '');
            window.toastr?.success?.('已将完整提示词复制到剪贴板！', '持续记忆');
        } catch {
            window.toastr?.info?.('复制失败，请手动选中文本复制', '持续记忆');
        }
    });

    // 选项卡切换
    const tabBtns = modalEl.querySelectorAll('[data-tab]');
    const panels = {
        raw: modalEl.querySelector('#pm-inspect-panel-raw'),
        recalled: modalEl.querySelector('#pm-inspect-panel-recalled'),
        suppressed: modalEl.querySelector('#pm-inspect-panel-suppressed')
    };

    tabBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const targetTab = btn.getAttribute('data-tab');
            tabBtns.forEach(b => {
                b.classList.toggle('pm-filter-active', b === btn);
            });
            Object.keys(panels).forEach(k => {
                if (panels[k]) {
                    panels[k].style.display = (k === targetTab) ? 'block' : 'none';
                }
            });
        });
    });

    // 刷新按钮 (强制 dryRun 重新测算)
    modalEl.querySelector('#pm-inspect-refresh-btn')?.addEventListener('click', () => {
        const freshSnapshot = getLastInjectionSnapshot(true);
        closeModal();
        showInjectionInspectorModal(freshSnapshot);
        window.toastr?.info?.('已按最新会话状态重新执行注入测算', '持续记忆');
    });
}

/**
 * 弹出指定记忆的演化血缘追溯 (Evolution Lineage) 模态窗口
 */
export function showMemoryLineageModal(memoryId) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-lineage-modal').forEach(el => el.remove());

    const lineage = getMemoryLineage(memoryId);
    if (!lineage || !lineage.memory) {
        window.toastr?.warning?.('未能检索到该记忆的演化血缘数据', '血缘追溯');
        return;
    }

    const mem = lineage.memory;
    const ancestors = lineage.ancestors || [];
    const supersededBy = lineage.supersededBy;
    const successors = lineage.successors || [];

    const formatType = (t) => {
        if (t === 'statement') return '约定';
        if (t === 'inference') return '推断';
        if (t === 'todo') return '待办';
        return '事实';
    };

    let ancestorsHtml = '';
    if (ancestors.length > 0) {
        ancestorsHtml = `
            <div class="pm-lineage-section">
                <div class="pm-lineage-section-title">
                    <i class="fa-solid fa-seedling" style="color: #10b981;"></i> 
                    <span>演化前身源细节 (${ancestors.length} 条原始事实已融入当前宏观概括)</span>
                </div>
                ${ancestors.map(anc => `
                    <div class="pm-lineage-card">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; font-size: 10px; color: #64748b;">
                            <span style="font-weight: 600; color: #059669;">[${formatType(anc.type)}] 诞生于第 ${anc.floor || 0} 轮</span>
                            ${anc.is_tombstone ? `
                                <span style="background: #f1f5f9; color: #475569; padding: 1px 5px; border-radius: 3px; border: 1px solid #cbd5e1;">🪦 结项墓碑 (拓扑保留)</span>
                            ` : `
                                <span style="background: #e2e8f0; padding: 1px 4px; border-radius: 3px;">已被当前事实取代 (superseded)</span>
                            `}
                        </div>
                        <div style="font-size: 12px; color: #1e293b; line-height: 1.4;">${escapeHtml(anc.content)}</div>
                        ${Array.isArray(anc.trigger_keys) && anc.trigger_keys.length > 0 ? `
                            <div style="margin-top: 4px; display: flex; gap: 4px; flex-wrap: wrap;">
                                ${anc.trigger_keys.map(k => `<span class="pm-key-pill" style="font-size: 10px; padding: 1px 4px;">${escapeHtml(k)}</span>`).join('')}
                            </div>
                        ` : ''}
                    </div>
                `).join('')}
            </div>
            <div class="pm-lineage-arrow">
                <i class="fa-solid fa-arrow-down"></i> 经长程归并引擎提炼浓缩 (Consolidation) <i class="fa-solid fa-arrow-down"></i>
            </div>
        `;
    }

    let targetCardHtml = `
        <div class="pm-lineage-section pm-lineage-target">
            <div class="pm-lineage-section-title">
                <i class="fa-solid fa-bullseye" style="color: #2563eb;"></i>
                <span style="font-weight: 700; color: #1e40af;">当前记忆实体 (Target Memory)</span>
                <span style="font-size: 10px; color: #64748b; margin-left: auto;">ID: ${escapeHtml(mem.id)}</span>
            </div>
            <div style="font-size: 13px; font-weight: 500; color: #0f172a; line-height: 1.5; margin-bottom: 6px;">
                ${escapeHtml(mem.content)}
            </div>
            <div style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-size: 11px;">
                <span class="pm-type-badge pm-type-${mem.type || 'fact'}"><i class="fa-solid fa-file-lines"></i> ${formatType(mem.type)}</span>
                <span style="background: #e0f2fe; color: #0369a1; padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: 500;">
                    第 ${mem.floor || 0} 轮建立
                </span>
                <span style="background: #f1f5f9; color: #475569; padding: 2px 6px; border-radius: 4px; font-size: 10px;">
                    状态: ${mem.status || 'triggered'} (${mem.lifecycle || 'active'})
                </span>
                ${mem.lorebook_ref?.entry_name ? `
                    <span class="pm-lorebook-tag" style="font-size: 10px;"><i class="fa-solid fa-book-atlas"></i> ${escapeHtml(mem.lorebook_ref.entry_name)}</span>
                ` : ''}
            </div>
        </div>
    `;

    let successorsHtml = '';
    if (supersededBy) {
        successorsHtml = `
            <div class="pm-lineage-arrow" style="color: #d97706;">
                <i class="fa-solid fa-arrow-down"></i> 该记忆已被更高层级的宏观事实迭代取代 <i class="fa-solid fa-arrow-down"></i>
            </div>
            <div class="pm-lineage-section" style="background: #fffbeb; border-color: #fde68a;">
                <div class="pm-lineage-section-title">
                    <i class="fa-solid fa-rotate" style="color: #d97706;"></i>
                    <span style="font-weight: 700; color: #92400e;">替代此条事实的宏观记忆 (Successor Macro Memory)</span>
                </div>
                <div class="pm-lineage-card" style="border-color: #fef08a;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; font-size: 10px; color: #64748b;">
                        <span style="font-weight: 600; color: #b45309;">[${formatType(supersededBy.type)}] 第 ${supersededBy.floor || 0} 轮归并入库</span>
                        <span style="color: #92400e; font-weight: 600;">当前活跃事实</span>
                    </div>
                    <div style="font-size: 12px; color: #1e293b; line-height: 1.4;">${escapeHtml(supersededBy.content)}</div>
                </div>
            </div>
        `;
    } else if (successors.length > 0) {
        successorsHtml = `
            <div class="pm-lineage-arrow" style="color: #0284c7;">
                <i class="fa-solid fa-arrow-down"></i> 该记忆被下游宏观概括引用 <i class="fa-solid fa-arrow-down"></i>
            </div>
            <div class="pm-lineage-section">
                <div class="pm-lineage-section-title">
                    <i class="fa-solid fa-code-merge" style="color: #0284c7;"></i>
                    <span>下游宏观提炼事实 (${successors.length} 条)</span>
                </div>
                ${successors.map(sc => `
                    <div class="pm-lineage-card">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; font-size: 10px; color: #64748b;">
                            <span style="font-weight: 600; color: #0369a1;">[${formatType(sc.type)}] 第 ${sc.floor || 0} 轮</span>
                        </div>
                        <div style="font-size: 12px; color: #1e293b; line-height: 1.4;">${escapeHtml(sc.content)}</div>
                    </div>
                `).join('')}
            </div>
        `;
    }

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-lineage-modal">
            <div class="pm-modal-card" style="max-width: 580px; width: 92vw; max-height: 85vh; display: flex; flex-direction: column;">
                <div class="pm-modal-header">
                    <span style="font-weight: 700; color: #4338ca; font-size: 13px; display: flex; align-items: center; gap: 6px;">
                        <i class="fa-solid fa-code-branch"></i> 记忆演化血缘追溯 (Evolution Lineage)
                    </span>
                    <button class="pm-modal-close" id="pm-lineage-modal-close" style="background: none; border: none; font-size: 18px; cursor: pointer; color: #94a3b8; line-height: 1;">&times;</button>
                </div>
                <div class="pm-modal-body" style="padding: 12px 0; overflow-y: auto; flex: 1;">
                    <div style="font-size: 11px; color: #64748b; margin-bottom: 10px; line-height: 1.4;">
                        本视图展示该记忆的前身源起与演化关系。长程归并引擎提炼宏观事实时，将自动记录双向演化血缘，确保任何宏观总结都可查证原始细节出处。
                    </div>
                    ${ancestorsHtml}
                    ${targetCardHtml}
                    ${successorsHtml}
                </div>
                <div class="pm-modal-footer" style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; padding-top: 8px; border-top: 1px solid #e2e8f0;">
                    <button class="pm-btn-secondary" id="pm-lineage-modal-done" style="padding: 5px 16px; font-size: 12px;">关闭</button>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-lineage-modal');
    const closeModal = () => modalEl?.remove();

    modalEl.querySelector('#pm-lineage-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-lineage-modal-done')?.addEventListener('click', closeModal);
}

/**
 * 弹出指定历史轮次的现场切片与生效记忆重放 (Historical Slice Replay) 模态窗口
 */
export function showHistoricalSliceModal(historyIndex, onRestored) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-history-slice-modal').forEach(el => el.remove());

    const sceneHistory = getSceneHistory();
    const item = sceneHistory[historyIndex];
    if (!item) {
        window.toastr?.warning?.('指定的快照记录已不存在', '切片重放');
        return;
    }

    const sc = item.scene || {};
    const sliceFloor = item.floor || 0;
    const timeStr = item.timestamp ? new Date(item.timestamp).toLocaleString() : '未知时间';

    // 筛选在该切片楼层时已存在且未被证伪的记忆 (排除纯内部墓碑)
    const s = getState();
    const sliceMemories = (s.memories || []).filter(m => {
        if (m.is_tombstone) return false;
        const memFloor = Number.isInteger(m.floor) ? m.floor : 0;
        return memFloor <= sliceFloor && m.lifecycle !== 'refuted';
    });

    const charsStr = Array.isArray(sc.in_scene_characters)
        ? (sc.in_scene_characters.length === 0 ? '无 (无人/空镜)' : sc.in_scene_characters.join(', '))
        : '未限定 (自动)';

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-history-slice-modal">
            <div class="pm-modal-card" style="max-width: 600px; width: 92vw; max-height: 85vh; display: flex; flex-direction: column;">
                <div class="pm-modal-header">
                    <span style="font-weight: 700; color: #0284c7; font-size: 13px; display: flex; align-items: center; gap: 6px;">
                        <i class="fa-solid fa-layer-group"></i> 历史时光切片重放 (第 ${sliceFloor} 轮现场快照与事实楼层投影)
                    </span>
                    <button class="pm-modal-close" id="pm-slice-modal-close" style="background: none; border: none; font-size: 18px; cursor: pointer; color: #94a3b8; line-height: 1;">&times;</button>
                </div>
                <div class="pm-modal-body" style="padding: 12px 0; overflow-y: auto; flex: 1;">
                    <div style="font-size: 11px; color: #64748b; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;">
                        <span>快照保存原因: <b style="color: #334155;">${escapeHtml(item.reason || '自动保存')}</b></span>
                        <span>时间: ${escapeHtml(timeStr)}</span>
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-bottom: 10px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 4px; padding: 4px 8px;">
                        💡 <b>切片语义说明</b>：展示第 ${sliceFloor} 轮捕获的 L0 现场快照，以及当前记忆库中不晚于该楼层且未证伪的事实投影。
                    </div>

                    <!-- 现场状态切片 (Scene Snapshot) -->
                    <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 10px; margin-bottom: 12px;">
                        <div style="font-size: 12px; font-weight: 700; color: #166534; margin-bottom: 6px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-map-location-dot"></i> 当时 L0 实时现场状态 (Scene State)
                        </div>
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px; font-size: 11px; color: #1e293b;">
                            <div><b>📍 地点:</b> ${escapeHtml(sc.location || '未记录')}</div>
                            <div><b>🕒 时间:</b> ${escapeHtml(sc.time || '未记录')}</div>
                            <div><b>👥 在场角色:</b> ${escapeHtml(charsStr)}</div>
                            <div><b>⚡ 局势张力:</b> ${escapeHtml(sc.tension || '正常')}</div>
                        </div>
                        ${sc.action ? `
                            <div style="margin-top: 6px; font-size: 11px; color: #1e293b;">
                                <b>🏃 正在进行的动作:</b> ${escapeHtml(sc.action)}
                            </div>
                        ` : ''}
                        ${sc.unresolved ? `
                            <div style="margin-top: 4px; font-size: 11px; color: #854d0e; background: #fef9c3; padding: 4px 6px; border-radius: 4px;">
                                <b>❓ 未决悬念:</b> ${escapeHtml(sc.unresolved)}
                            </div>
                        ` : ''}
                    </div>

                    <!-- 该轮次历史记忆池 (Active Memories at that Floor) -->
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px;">
                        <div style="font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center;">
                            <span><i class="fa-solid fa-clock-rotate-left"></i> 当时记忆状态库 (截至第 ${sliceFloor} 轮共 ${sliceMemories.length} 条)</span>
                            <span style="font-size: 10px; color: #64748b; font-weight: normal;">按当时轮次过滤</span>
                        </div>
                        ${sliceMemories.length === 0 ? `
                            <div style="font-size: 11px; color: #94a3b8; text-align: center; padding: 8px;">该轮次前暂无记录记忆</div>
                        ` : `
                            <div style="max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px;">
                                ${sliceMemories.map(m => `
                                    <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 4px; padding: 5px 8px; font-size: 11px;">
                                        <div style="display: flex; justify-content: space-between; margin-bottom: 2px;">
                                            <span class="pm-type-badge pm-type-${m.type || 'fact'}" style="font-size: 9px; padding: 1px 4px;">${escapeHtml(m.type || 'fact')}</span>
                                            <span style="font-size: 9px; color: #64748b;">楼层 ${m.floor || 0}</span>
                                        </div>
                                        <div style="color: #1e293b; line-height: 1.3;">${escapeHtml(m.content)}</div>
                                    </div>
                                `).join('')}
                            </div>
                        `}
                    </div>
                </div>
                <div class="pm-modal-footer" style="display: flex; justify-content: space-between; align-items: center; margin-top: 10px; padding-top: 8px; border-top: 1px solid #e2e8f0;">
                    <button class="pm-btn-primary" id="pm-slice-restore-btn" style="padding: 5px 14px; font-size: 12px; background: #0284c7; border-color: #0369a1;">
                        <i class="fa-solid fa-rotate-left"></i> 一键恢复现场快照至此切片
                    </button>
                    <button class="pm-btn-secondary" id="pm-slice-modal-close-btn" style="padding: 5px 14px; font-size: 12px;">关闭</button>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-history-slice-modal');
    const closeModal = () => modalEl?.remove();

    modalEl.querySelector('#pm-slice-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-slice-modal-close-btn')?.addEventListener('click', closeModal);

    modalEl.querySelector('#pm-slice-restore-btn')?.addEventListener('click', () => {
        const res = restoreSceneSnapshot(historyIndex);
        if (res.success) {
            window.toastr?.success?.(`已成功恢复至第 ${sliceFloor} 轮现场快照！`, '快照时光机');
            closeModal();
            if (typeof onRestored === 'function') {
                onRestored(res);
            }
        } else {
            window.toastr?.warning?.(res.message || '恢复快照失败', '快照时光机');
        }
    });
}
