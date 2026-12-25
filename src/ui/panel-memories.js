/**
 * ST-Persistent-Memory - HUD 记忆流选项卡模块 (Panel Memories Tab, v0.2.1)
 * 职责：
 * 1. 维护记忆流筛选、世界书过滤、搜索与多选状态
 * 2. 渲染统计横幅、诊断面板、回溯进度条、记忆卡片列表与快捷录入区 (renderMemoriesTab)
 * 3. 绑定记忆流增删改查、批量操作、归并、终态整理、世界书写回/升格与回溯提炼事件 (bindMemoriesTabEvents)
 */

import { MEMORY_STATUS, MEMORY_LIFECYCLE } from '../config.js';
import { getState, batchUpdate } from '../store.js';
import { updateSettings, saveSettingsImmediately } from '../settings.js';
import { addMemory, updateMemory, deleteMemory, purgeArchivedMemories, cycleMemoryStatus, cycleMemoryType } from '../memory-ops.js';
import { getContextParticipants } from '../acl.js';
import { getActiveWorldBookInfo, syncMemoryDeltaToWorldInfo, promoteMemoryToWorldInfo } from '../lorebook.js';
import { triggerMemoryConsolidation } from '../consolidator.js';
import { triggerBacklogDigest, abortBacklogDigest, isBacklogDigestRunning } from '../backlog.js';
import { watchSession } from '../session.js';
import { getContext, escapeHtml, estimateTokens } from './common.js';
import { renderMemoryCard } from './cards.js';
import { showSyncLoreModal, showPromoteLoreModal } from './modal-lore.js';
import { showInjectionInspectorModal } from './modal-inspector.js';
import { showMemoryLineageModal } from './modal-lineage.js';
import { showGenerationTraceModal } from './modal-trace.js';
import { renderAdmissionDiagnostics, renderChannelStatusBanner } from './panel-diagnostics.js';
import { getChannelObservabilitySnapshot } from '../channel-status.js';
import { triggerAsyncDigest } from '../extractor.js';

let memoryFilter = 'active'; // 'active' | 'dormant' | 'archived' | 'all'
let lorebookFilter = '';     // '' (全部) | '__unlinked__' (未关联) | '<entry_name>'
let memorySearchQuery = '';  // 实时搜索过滤关键字
let isQuickAddOpen = false;  // 手动新增表单默认折叠减负
const selectedMemoryIds = new Set(); // 批量操作选中的记忆 ID 集合

const isTerminal = m => m.lifecycle && m.lifecycle !== MEMORY_LIFECYCLE.ACTIVE;
const isDormant = m => m.status === MEMORY_STATUS.ARCHIVED && (!m.lifecycle || m.lifecycle === MEMORY_LIFECYCLE.ACTIVE);
const isTerminalOrArchived = m => m.status === MEMORY_STATUS.ARCHIVED || isTerminal(m);

function filterVisibleMemories(memories) {
    return (memories || []).filter(m => {
        if (memoryFilter === 'active' && isTerminalOrArchived(m)) return false;
        if (memoryFilter === 'dormant' && !isDormant(m)) return false;
        if (memoryFilter === 'archived' && !isTerminal(m)) return false;

        if (lorebookFilter === '__unlinked__') {
            if (m.lorebook_ref && m.lorebook_ref.entry_name) return false;
        } else if (lorebookFilter) {
            if (!m.lorebook_ref || m.lorebook_ref.entry_name !== lorebookFilter) return false;
        }

        if (memorySearchQuery) {
            const kw = memorySearchQuery.toLowerCase();
            const matchContent = m.content && m.content.toLowerCase().includes(kw);
            const matchChar = m.character && m.character.toLowerCase().includes(kw);
            const matchKeys = Array.isArray(m.trigger_keys) && m.trigger_keys.some(k => k.toLowerCase().includes(kw));
            const matchLb = m.lorebook_ref && m.lorebook_ref.entry_name && m.lorebook_ref.entry_name.toLowerCase().includes(kw);
            if (!matchContent && !matchChar && !matchKeys && !matchLb) return false;
        }

        return true;
    });
}

/**
 * 渲染记忆流 Tab HTML
 */
export function renderMemoriesTab({ c, state, settings }) {
    const memories = state.memories || [];

    const activeCount = memories.filter(m => !isTerminalOrArchived(m)).length;
    const dormantCount = memories.filter(isDormant).length;
    const terminalCount = memories.filter(isTerminal).length;
    const archivedOrTerminalCount = memories.filter(isTerminalOrArchived).length;
    const pinnedCount = memories.filter(m => m.status === MEMORY_STATUS.PINNED).length;
    const triggeredCount = memories.filter(m => m.status === MEMORY_STATUS.TRIGGERED && m.lifecycle === MEMORY_LIFECYCLE.ACTIVE).length;

    // 统计世界书条目分布
    const uniqueLorebookEntries = Array.from(new Set(
        memories
            .filter(m => m.lorebook_ref && m.lorebook_ref.entry_name)
            .map(m => m.lorebook_ref.entry_name.trim())
    )).filter(Boolean).sort();
    const unlinkedCount = memories.filter(m => !m.lorebook_ref || !m.lorebook_ref.entry_name).length;

    // 根据当前筛选状态选择要渲染的卡片列表 (结合生命周期、世界书关联与实时搜索)
    const filteredMemories = filterVisibleMemories(memories);

    // 粗估活跃记忆的 Token 占用
    let activeTokenEstimate = 0;
    memories.filter(m => !isTerminalOrArchived(m)).forEach(m => {
        activeTokenEstimate += estimateTokens(m.content) + 12;
    });

    const currentFloor = Array.isArray(c?.chat) ? c.chat.length : (state.last_floor || 0);
    const isAllSelected = filteredMemories.length > 0 && filteredMemories.every(m => selectedMemoryIds.has(m.id));
    const emptyGuideHtml = (settings.enabled !== false && memories.length === 0 && !memorySearchQuery && !lorebookFilter && memoryFilter === 'active')
        ? `<div class="pm-empty-onboarding">
                <i class="fa-solid fa-sparkles" style="font-size: 22px; margin-bottom: 6px; display: block; color: #2563eb;"></i>
                <div style="font-weight: 700; font-size: 13px; color: #0f172a;">记忆库还是空的</div>
                <div style="font-size: 11px; margin-top: 4px; line-height: 1.45;">
                    正常对话时将按节律自动沉淀；也可以点击下方按钮立即提炼或手记一条。<br>
                    小技巧：聊天框支持 <code>/remember</code> 记事、<code>/trace</code> 看生成痕迹。
                </div>
                <div class="pm-empty-actions">
                    <button type="button" id="pm-empty-digest-btn" class="pm-btn-primary" style="width: auto; padding: 5px 12px; font-size: 11px;">
                        <i class="fa-solid fa-bolt"></i> 立即提炼本轮
                    </button>
                    <button type="button" id="pm-empty-add-btn" class="pm-btn-secondary" style="padding: 5px 12px; font-size: 11px;">
                        <i class="fa-solid fa-plus"></i> 手动记一条
                    </button>
                </div>
           </div>`
        : `<div class="pm-empty-hint"><i class="fa-solid fa-box-open" style="font-size: 24px; margin-bottom: 6px; display: block; opacity: 0.5;"></i>${memorySearchQuery ? `未找到包含 “${escapeHtml(memorySearchQuery)}” 的相关记忆` : (lorebookFilter ? `设定【${escapeHtml(lorebookFilter === '__unlinked__' ? '未关联' : lorebookFilter)}】下暂无匹配记忆` : (memoryFilter === 'dormant' ? '暂无沉睡休眠中的记忆' : (memoryFilter === 'archived' ? '暂无结项或历史归档记忆' : (memoryFilter === 'active' ? '暂无活跃记忆' : '记忆库暂无条目'))))}</div>`;

    const memCardsHtml = filteredMemories.length > 0
        ? filteredMemories.map(m => renderMemoryCard(m, selectedMemoryIds, currentFloor)).join('')
        : emptyGuideHtml;

    return `
        ${settings.enabled === false ? `
        <div class="pm-disabled-banner" id="pm-disabled-banner">
            <div class="pm-disabled-banner-text">
                <i class="fa-solid fa-circle-pause"></i>
                <span><b>持续记忆当前已暂停</b> · 开启后将自动记录现场与关键记忆</span>
            </div>
            <button type="button" id="pm-btn-quick-enable" class="pm-btn-primary" style="width: auto; padding: 4px 10px; font-size: 11px; flex-shrink: 0;">
                <i class="fa-solid fa-power-off"></i> 立即启用
            </button>
        </div>` : ''}

        <!-- 统计数据横幅 (大号清晰数字) -->
        <div class="pm-stats-banner">
            <div class="pm-stat-box">
                <span class="pm-stat-label"><i class="fa-solid fa-thumbtack"></i> 常驻记忆</span>
                <span class="pm-stat-value pm-text-amber">${pinnedCount} <span style="font-size: 11px; font-weight: 500; color: #64748b;">/ ${settings.maxPinnedCount || 5}</span></span>
            </div>
            <div class="pm-stat-box">
                <span class="pm-stat-label"><i class="fa-solid fa-bolt"></i> 动态触发</span>
                <span class="pm-stat-value pm-text-emerald">${triggeredCount} <span style="font-size: 11px; font-weight: 500; color: #64748b;">/ ${settings.maxTriggeredCount || 5}</span></span>
            </div>
            <div class="pm-stat-box" id="pm-stat-token-inspect" style="cursor: pointer;" title="点击打开即时注入透视镜 (查看完整 Prompt 与各条记忆得分细则)">
                <span class="pm-stat-label"><i class="fa-solid fa-gauge-high"></i> 估算占用 (点击透视)</span>
                <span class="pm-stat-value pm-text-sky">~${activeTokenEstimate} <span style="font-size: 11px; font-weight: 500; color: #64748b;">/ ${settings.maxTotalMemoryTokens || 450}T</span></span>
            </div>
        </div>

        ${renderChannelStatusBanner(getChannelObservabilitySnapshot({ c, state, settings }), { compactWhenHealthy: true })}

        <!-- P0 实时搜索框与批量管理条 -->
        <div class="pm-search-wrap pm-mb-8">
            <div class="pm-search-box">
                <i class="fa-solid fa-magnifying-glass pm-search-icon"></i>
                <input type="text" id="pm-mem-search-input" class="pm-search-input" placeholder="实时搜索记忆内容、触发词、关联角色..." value="${escapeHtml(memorySearchQuery)}">
                ${memorySearchQuery ? '<button id="pm-mem-search-clear" class="pm-search-clear-btn" title="清空搜索"><i class="fa-solid fa-xmark"></i></button>' : ''}
            </div>
        </div>

        ${selectedMemoryIds.size > 0 ? `
        <div class="pm-bulk-bar pm-mb-8">
            <span class="pm-bulk-badge"><i class="fa-solid fa-check-double"></i> 已选 <b>${selectedMemoryIds.size}</b> 项</span>
            <div class="pm-bulk-actions">
                <button id="pm-bulk-pin" class="pm-bulk-btn" title="批量设为常驻"><i class="fa-solid fa-thumbtack pm-text-amber"></i> 常驻</button>
                <button id="pm-bulk-trigger" class="pm-bulk-btn" title="批量设为条件激活"><i class="fa-solid fa-bolt pm-text-emerald"></i> 激活</button>
                <button id="pm-bulk-archive" class="pm-bulk-btn" title="批量设为沉睡休眠"><i class="fa-solid fa-moon" style="color: #6366f1;"></i> 休眠</button>
                <button id="pm-bulk-complete" class="pm-bulk-btn" title="批量标记为已履约/办结"><i class="fa-solid fa-check" style="color: #059669;"></i> 办结</button>
                <button id="pm-bulk-refute" class="pm-bulk-btn" title="批量标记为已证伪"><i class="fa-solid fa-xmark" style="color: #dc2626;"></i> 证伪</button>
                <button id="pm-bulk-delete" class="pm-bulk-btn pm-bulk-del" title="批量彻底删除"><i class="fa-solid fa-trash-can"></i> 删除</button>
                <button id="pm-bulk-cancel" class="pm-bulk-btn" title="取消选择"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </div>` : ''}

        ${state.last_sync_error ? `
        <div style="background: rgba(239, 68, 68, 0.08); border-left: 3px solid #ef4444; padding: 6px 10px; border-radius: 4px; margin-bottom: 8px; font-size: 11px;">
            <span style="color: #dc2626; font-weight: 600;"><i class="fa-solid fa-triangle-exclamation"></i> 伴生标签解析未通过 (${escapeHtml(state.last_sync_error.time)}):</span>
            <span style="color: #64748b;"> ${escapeHtml(state.last_sync_error.error)}</span>
            <div style="font-family: monospace; font-size: 10px; opacity: 0.75; margin-top: 2px; word-break: break-all;">${escapeHtml(state.last_sync_error.rawSnippet || '')}</div>
        </div>` : ''}
        ${state.last_digest_error ? `
        <div style="background: rgba(245, 158, 11, 0.08); border-left: 3px solid #f59e0b; padding: 6px 10px; border-radius: 4px; margin-bottom: 8px; font-size: 11px;">
            <span style="color: #d97706; font-weight: 600;"><i class="fa-solid fa-circle-exclamation"></i> 提炼请求异常:</span>
            <span style="color: #64748b;"> ${escapeHtml(state.last_digest_error)}</span>
        </div>` : ''}
        ${renderAdmissionDiagnostics(state)}

        ${isBacklogDigestRunning() ? `
        <!-- 全量回溯提炼进度指示器 -->
        <div id="pm-backlog-progress-wrap" style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 8px 10px; margin-bottom: 8px;">
            <div style="display: flex; justify-content: space-between; align-items: center; font-size: 11px; margin-bottom: 4px;">
                <span id="pm-backlog-prog-text" style="color: #16a34a; font-weight: 600;"><i class="fa-solid fa-spinner fa-spin"></i> 正在全量回溯提炼历史记忆...</span>
                <button id="pm-btn-cancel-backlog" style="background: none; border: 1px solid #fca5a5; color: #dc2626; border-radius: 4px; padding: 1px 6px; font-size: 10px; cursor: pointer;">中止</button>
            </div>
            <div style="width: 100%; height: 6px; background: #dcfce7; border-radius: 3px; overflow: hidden;">
                <div id="pm-backlog-prog-bar" style="width: 0%; height: 100%; background: #16a34a; transition: width 0.3s ease;"></div>
            </div>
        </div>` : ''}

        ${(!isBacklogDigestRunning() && Array.isArray(c?.chat) && c.chat.length >= 6 && (!memories || memories.length === 0)) ? `
        <!-- 中途启用用户智能引导条 -->
        <div class="pm-onboarding-card" style="background: linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%); border: 1px solid #bae6fd; border-radius: 8px; padding: 10px 12px; margin-bottom: 8px;">
            <div style="font-weight: 700; color: #0369a1; font-size: 12px; display: flex; align-items: center; gap: 6px;">
                <i class="fa-solid fa-sparkles" style="color: #0284c7;"></i> 检测到长程历史会话 (${c.chat.length} 条消息)
            </div>
            <div style="font-size: 11px; color: #475569; margin-top: 4px; line-height: 1.4;">
                检测到当前会话尚未沉淀任何记忆。点击可一键从头分批回溯提炼，自动沉淀全量历史事实并建立精准的现场快照。
            </div>
            <div style="margin-top: 8px;">
                <button id="pm-btn-digest-all-start" class="pm-btn-primary" style="padding: 4px 12px; font-size: 11px; background: #0284c7; border-color: #0369a1; width: auto; cursor: pointer;">
                    <i class="fa-solid fa-play"></i> 从头全量提炼 (${c.chat.length} 条)
                </button>
            </div>
        </div>` : ''}

        <!-- 记忆列表 -->
        <div class="pm-section-card" style="flex: 1; display: flex; flex-direction: column;">
            <div class="pm-section-header" style="flex-wrap: wrap; gap: 8px; justify-content: space-between;">
                <div style="display: flex; gap: 4px; align-items: center; flex-wrap: wrap;">
                    <label class="pm-select-all-label" title="全选/反选当前筛选出的记忆">
                        <input type="checkbox" id="pm-select-all-cb" ${isAllSelected ? 'checked' : ''}>
                        <span style="font-size: 11px; margin-left: 2px;">全选</span>
                    </label>
                    <button class="pm-filter-pill ${memoryFilter === 'active' ? 'pm-filter-active' : ''}" data-action="filter-mem" data-filter="active" title="常规活跃参与提示词注入的记忆">
                        活跃 (${activeCount})
                    </button>
                    <button class="pm-filter-pill ${memoryFilter === 'dormant' ? 'pm-filter-active' : ''}" data-action="filter-mem" data-filter="dormant" title="超期未提及自动沉睡、等待剧情触发唤醒的记忆">
                        <i class="fa-solid fa-moon" style="color: #6366f1;"></i> 沉睡 (${dormantCount})
                    </button>
                    <button class="pm-filter-pill ${memoryFilter === 'archived' ? 'pm-filter-active' : ''}" data-action="filter-mem" data-filter="archived" title="已结项/履约/证伪的历史记忆">
                        <i class="fa-solid fa-box-archive"></i> 结项 (${terminalCount})
                    </button>
                    <button class="pm-filter-pill ${memoryFilter === 'all' ? 'pm-filter-active' : ''}" data-action="filter-mem" data-filter="all">
                        全部 (${memories.length})
                    </button>
                    ${uniqueLorebookEntries.length > 0 ? `
                    <div style="display: inline-flex; align-items: center; margin-left: 4px;">
                        <select id="pm-filter-lorebook" class="pm-lore-filter-select" title="按关联世界书条目筛选">
                            <option value="" ${!lorebookFilter ? 'selected' : ''}>📖 全部设定 (${memories.length})</option>
                            <option value="__unlinked__" ${lorebookFilter === '__unlinked__' ? 'selected' : ''}>📄 未关联设定 (${unlinkedCount})</option>
                            ${uniqueLorebookEntries.map(name => {
                                const count = memories.filter(m => m.lorebook_ref && m.lorebook_ref.entry_name === name).length;
                                return `<option value="${escapeHtml(name)}" ${lorebookFilter === name ? 'selected' : ''}>📖 ${escapeHtml(name)} (${count})</option>`;
                            }).join('')}
                        </select>
                    </div>` : ''}
                </div>
                <div style="display: flex; gap: 6px; align-items: center;">
                    <button id="pm-btn-digest-backlog" class="pm-btn-secondary" style="padding: 3px 8px; font-size: 11px;" title="分批递进提炼历史未消化的上下文对话 (适应中途启用的用户)">
                        <i class="fa-solid fa-clock-rotate-left" style="color: #0284c7;"></i> 回溯提炼
                    </button>
                    <button id="pm-consolidate-now-btn" class="pm-btn-secondary" style="padding: 3px 8px; font-size: 11px;" title="智能将多条历史细节记忆浓缩为宏观长期事实">
                        <i class="fa-solid fa-compress" style="color: #2563eb;"></i> 宏观归并
                    </button>
                    ${archivedOrTerminalCount > 0 ? `
                    <button id="pm-purge-archived-btn" class="pm-btn-secondary" style="padding:3px 8px;font-size:11px;color:#dc2626" title="删除无关联终态记录，关联条目保留原文用于历史比对">
                        <i class="fa-solid fa-trash-can"></i> 整理终态
                    </button>` : ''}
                </div>
            </div>
            <div class="pm-mem-list" id="pm-mem-list-container">
                ${memCardsHtml}
            </div>
        </div>

        <!-- 快捷添加面板 (默认折叠，按需展开) -->
        ${!isQuickAddOpen ? `
        <button type="button" id="pm-toggle-quick-add-btn" class="pm-quick-add-toggle">
            <i class="fa-solid fa-plus"></i> 手动新增记忆条目
        </button>
        ` : `
        <div class="pm-quick-box">
            <div class="pm-section-header" style="margin-bottom: 8px;">
                <span class="pm-section-title">
                    <i class="fa-solid fa-plus"></i> 手动新增记忆条目
                </span>
                <button type="button" id="pm-collapse-quick-add-btn" class="pm-btn-secondary" style="padding: 2px 8px; font-size: 11px;" title="收起新增表单">
                    <i class="fa-solid fa-chevron-up"></i> 收起
                </button>
            </div>
            <div class="pm-input-row">
                <input type="text" id="pm-new-mem-content" class="pm-input" maxlength="400" placeholder="输入一句话记忆，按 Enter 快速录入 (上限 400 字)">
            </div>
            <div class="pm-grid-2col pm-mb-8">
                <div class="pm-input-row" style="margin-bottom: 0;">
                    <label class="pm-input-label">记忆类型 (Type):</label>
                    <select id="pm-new-mem-type" class="pm-input" style="cursor: pointer;">
                        <option value="fact" selected>📌 客观事实 (fact)</option>
                        <option value="statement">💬 言行约定 (statement)</option>
                        <option value="inference">🧠 主观推断 (inference)</option>
                        <option value="todo">📝 即时待办 (todo)</option>
                    </select>
                </div>
                <div class="pm-input-row" style="margin-bottom: 0;">
                    <label class="pm-input-label">知情范围 (Scope):</label>
                    <select id="pm-new-mem-scope" class="pm-input" style="cursor: pointer;">
                        <option value="world" selected>🌐 世界事实 (公共常识)</option>
                        <option value="shared">👥 共同经历 (在场者共知)</option>
                        <option value="character">👤 角色私密 (专属知晓)</option>
                    </select>
                </div>
            </div>
            <div class="pm-grid-2col pm-mb-8">
                <div class="pm-input-row" style="margin-bottom: 0;">
                    <label class="pm-input-label">触发关键词 (逗号隔开):</label>
                    <input type="text" id="pm-new-mem-keys" class="pm-input" placeholder="例如: 白马寺, 汇合">
                </div>
                <div class="pm-input-row" id="pm-target-row" style="margin-bottom: 0;">
                    <label class="pm-input-label">关联/知情角色 (留空自动匹配):</label>
                    <input type="text" id="pm-new-mem-target" class="pm-input" placeholder="例如: 武大郎, 潘金莲">
                </div>
            </div>
            <div class="pm-input-row pm-mb-8">
                <label class="pm-input-label"><i class="fa-solid fa-book-atlas"></i> 关联世界书条目 (可选):</label>
                <input type="text" id="pm-new-mem-lorebook" class="pm-input" placeholder="例如: 断钢圣剑 或 精灵之森 (填条目名称)">
            </div>
            <button id="pm-add-mem-btn" class="pm-btn-primary">
                <i class="fa-solid fa-plus"></i> 录入到记忆库
            </button>
        </div>
        `}
    `;
}

/**
 * 绑定记忆流 Tab 事件
 */
export function bindMemoriesTabEvents(container, { onRefresh, onRefreshDrawer } = {}) {
    const refresh = () => {
        if (typeof onRefresh === 'function') onRefresh();
    };
    const refreshDrawer = () => {
        if (typeof onRefreshDrawer === 'function') onRefreshDrawer();
    };

    // 未开启时一键启用
    container.querySelector('#pm-btn-quick-enable')?.addEventListener('click', () => {
        updateSettings({ enabled: true });
        saveSettingsImmediately();
        const nativeToggle = document.getElementById('pm-setting-enabled');
        if (nativeToggle) nativeToggle.checked = true;
        window.toastr?.success?.('持续记忆系统已启用！', '持续记忆');
        refresh();
        refreshDrawer();
    });

    // 零状态一键提炼 / 打开新增表单
    container.querySelector('#pm-empty-digest-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 提炼中...';
        }
        try {
            const res = await triggerAsyncDigest(true);
            if (res?.success) {
                window.toastr?.success?.(res.summary || '提炼完成', '持续记忆');
            } else {
                window.toastr?.warning?.(res?.error || '本轮未提取到新记忆', '持续记忆');
            }
        } finally {
            refresh();
            refreshDrawer();
        }
    });

    container.querySelector('#pm-empty-add-btn')?.addEventListener('click', () => {
        isQuickAddOpen = true;
        refresh();
        setTimeout(() => document.getElementById('pm-new-mem-content')?.focus(), 0);
    });

    // 快捷新增表单展开/收起
    container.querySelector('#pm-toggle-quick-add-btn')?.addEventListener('click', () => {
        isQuickAddOpen = true;
        refresh();
        setTimeout(() => document.getElementById('pm-new-mem-content')?.focus(), 0);
    });
    container.querySelector('#pm-collapse-quick-add-btn')?.addEventListener('click', () => {
        isQuickAddOpen = false;
        refresh();
    });

    container.querySelector('#pm-new-mem-content')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            container.querySelector('#pm-add-mem-btn')?.click();
        }
    });

    // 点击估算 Token 横幅打开即时注入透视镜
    container.querySelector('#pm-stat-token-inspect')?.addEventListener('click', () => {
        showInjectionInspectorModal();
    });

    // 添加记忆
    container.querySelector('#pm-add-mem-btn')?.addEventListener('click', () => {
        const contentInput = container.querySelector('#pm-new-mem-content');
        const typeSelect = container.querySelector('#pm-new-mem-type');
        const keysInput = container.querySelector('#pm-new-mem-keys');
        const scopeSelect = container.querySelector('#pm-new-mem-scope');
        const targetInput = container.querySelector('#pm-new-mem-target');
        const loreInput = container.querySelector('#pm-new-mem-lorebook');

        const content = (contentInput?.value || '').trim().slice(0, 400);
        if (!content) return;

        const type = typeSelect?.value || 'fact';
        const keys = (keysInput?.value || '').split(/[,，]/).map(k => k.trim()).filter(Boolean);
        const scope = scopeSelect?.value || 'world';
        const targets = (targetInput?.value || '').split(/[,，]/).map(k => k.trim()).filter(Boolean);
        const loreName = (loreInput?.value || '').trim();

        const state = getState();
        const c = window.SillyTavern?.getContext?.();
        const curCharName = c?.characters?.[c.characterId ?? c.this_chid]?.name || c?.name2 || '';
        const currentTurn = Array.isArray(c?.chat) ? c.chat.filter(m => !m.is_user).length : 0;

        const memData = {
            type: type,
            content: content,
            trigger_keys: keys,
            scope: scope,
            status: MEMORY_STATUS.TRIGGERED,
            floor: currentTurn,
            last_activated_floor: currentTurn
        };

        if (loreName) {
            memData.lorebook_ref = { entry_name: loreName };
        }

        if (scope === 'character') {
            memData.character = targets[0] || curCharName;
        } else if (scope === 'shared') {
            const authoritativeParts = Array.from(getContextParticipants(c, state));
            memData.known_by = targets.length > 0 ? targets : (authoritativeParts.length > 0 ? authoritativeParts : [curCharName, c?.name1 || 'User']);
        }

        const added = addMemory(memData);
        if (added) {
            window.toastr?.success?.(`已录入 [${type}] 记忆: "${content.slice(0, 15)}..."`, '持续记忆');
        }

        contentInput.value = '';
        keysInput.value = '';
        if (targetInput) targetInput.value = '';
        if (loreInput) loreInput.value = '';
    });

    // 卡片动作 (点击切换状态 / 点击切换类型 / 行内编辑 / 删除)
    container.querySelectorAll('.pm-card').forEach(card => {
        const id = card.getAttribute('data-id');
        card.querySelector('[data-action="cycle"]')?.addEventListener('click', () => {
            cycleMemoryStatus(id);
        });
        card.querySelector('[data-action="cycle-type"]')?.addEventListener('click', () => {
            cycleMemoryType(id);
        });
        card.querySelector('[data-action="toggle-witness"]')?.addEventListener('click', () => {
            const memObj = getState().memories.find(m => m.id === id);
            if (!memObj) return;
            const nextWitness = memObj.witness === false ? true : false;
            updateMemory(id, { witness: nextWitness });
            window.toastr?.success?.(
                nextWitness ? '已标记为主角亲历，将参与正常提示词注入' : '已标记为未亲历（仅留档，不注入）',
                '持续记忆'
            );
        });
        card.querySelector('[data-action="delete"]')?.addEventListener('click', () => {
            deleteMemory(id);
        });

        // 行内编辑切换
        const viewContent = card.querySelector('[data-role="view-content"]');
        const viewKeys = card.querySelector('[data-role="view-keys"]');
        const editBox = card.querySelector('[data-role="edit-box"]');
        const editContentInput = card.querySelector('.pm-edit-content-input');
        const editKeysInput = card.querySelector('.pm-edit-keys-input');
        const editCharCountEl = card.querySelector('.pm-edit-char-count');

        editContentInput?.addEventListener('input', (e) => {
            if (editCharCountEl) {
                editCharCountEl.textContent = `${e.target.value.length} / 400`;
            }
        });

        card.querySelector('[data-action="edit"]')?.addEventListener('click', () => {
            if (editBox) {
                const isEditing = editBox.style.display !== 'none';
                if (isEditing) {
                    editBox.style.display = 'none';
                    if (viewContent) viewContent.style.display = 'block';
                    if (viewKeys) viewKeys.style.display = 'block';
                } else {
                    editBox.style.display = 'block';
                    if (viewContent) viewContent.style.display = 'none';
                    if (viewKeys) viewKeys.style.display = 'none';
                    editContentInput?.focus();
                }
            }
        });

        card.querySelector('[data-action="cancel-edit"]')?.addEventListener('click', () => {
            if (editBox) {
                editBox.style.display = 'none';
                if (viewContent) viewContent.style.display = 'block';
                if (viewKeys) viewKeys.style.display = 'block';
            }
        });

        card.querySelector('[data-action="save-edit"]')?.addEventListener('click', () => {
            const newContent = editContentInput?.value?.trim();
            if (!newContent) {
                window.toastr?.warning?.('记忆正文不可为空', '持续记忆');
                return;
            }
            const rawKeys = editKeysInput?.value || '';
            const newKeys = rawKeys.split(/[,，]/)
                .map(k => k.trim())
                .filter(k => k.length >= 2 && k.length <= 15)
                .slice(0, 5);
            const newLore = card.querySelector('.pm-edit-lore-input')?.value?.trim() || '';
            const witnessRaw = card.querySelector('.pm-edit-witness-select')?.value;
            const witnessVal = witnessRaw === 'true' ? true : (witnessRaw === 'false' ? false : null);

            const memObj = getState().memories.find(m => m.id === id);
            const updated = updateMemory(id, {
                content: newContent,
                trigger_keys: newKeys,
                witness: witnessVal,
                lorebook_ref: newLore ? { ...memObj?.lorebook_ref, entry_name: newLore,
                    entry_uid: newLore === memObj?.lorebook_ref?.entry_name ? memObj.lorebook_ref.entry_uid : null } : null
            });
            if (updated) {
                window.toastr?.success?.('记忆已成功修改！', '持续记忆');
            }
        });

        // 安全写回世界书条目 (Write-Back Hook)
        card.querySelector('[data-action="sync-lore"]')?.addEventListener('click', async () => {
            const syncBtn = card.querySelector('[data-action="sync-lore"]');
            if (syncBtn) syncBtn.disabled = true;

            try {
                // 1. Dry run 获取差量与目标信息
                const current = watchSession(getContext());
                const previewRes = await syncMemoryDeltaToWorldInfo(id, { dryRun: true });
                if (!previewRes.success) {
                    if (previewRes.alreadySynced) {
                        window.toastr?.info?.(previewRes.reason, '持续记忆');
                    } else {
                        window.toastr?.warning?.(previewRes.reason || '无法同步至世界书', '持续记忆');
                    }
                    if (syncBtn) syncBtn.disabled = false;
                    return;
                }

                // 2. 弹出确认框 (显示 diff 预览与勾选项)
                showSyncLoreModal(previewRes.preview, async (markCompleted, compactUpdates) => {
                    if (!current()) return window.toastr?.warning?.('会话已切换，请重新预览');
                    const commitRes = await syncMemoryDeltaToWorldInfo(id, { markCompleted, compactUpdates, preview: previewRes.preview });
                    if (commitRes.success) {
                        window.toastr?.success?.(`已成功将动态事实写回至世界书【${commitRes.bookName} - ${commitRes.entryName}】！`, '持续记忆');
                        refresh();
                    } else {
                        window.toastr?.error?.(`写回失败: ${commitRes.reason}`, '持续记忆');
                    }
                });
            } catch (err) {
                window.toastr?.error?.('同步异常: ' + err.message, '持续记忆');
            } finally {
                if (syncBtn) syncBtn.disabled = false;
            }
        });

        // P2: 一键升格为世界书独立新词条 (Promote to Lorebook Entry)
        card.querySelector('[data-action="promote-lore"]')?.addEventListener('click', async () => {
            const promoteBtn = card.querySelector('[data-action="promote-lore"]');
            if (promoteBtn) promoteBtn.disabled = true;

            try {
                const memObj = getState().memories.find(m => m.id === id);
                if (!memObj) {
                    window.toastr?.error?.('未找到该条记忆', '持续记忆');
                    return;
                }

                const current = watchSession(getContext());
                const version = memObj.updated_at;
                const activeBookInfo = await getActiveWorldBookInfo();
                const defaultBook = activeBookInfo?.bookName || '';

                showPromoteLoreModal(memObj, defaultBook, async ({ bookName, entryName, keys, content, markCompleted }) => {
                    if (!current() || !getState().memories.includes(memObj) || memObj.updated_at !== version) {
                        return window.toastr?.warning?.('会话或记忆已变化，请重新确认');
                    }
                    const res = await promoteMemoryToWorldInfo(id, {
                        bookName,
                        entryName,
                        keys,
                        content,
                        markCompleted
                    });

                    if (res.success) {
                        window.toastr?.success?.(`已成功将事实升格为世界书【${res.bookName} - ${res.entryName}】(UID: ${res.entryUid})！`, '持续记忆');
                        refresh();
                    } else {
                        window.toastr?.error?.(`升格失败: ${res.reason}`, '持续记忆');
                    }
                });
            } catch (err) {
                window.toastr?.error?.('升格异常: ' + err.message, '持续记忆');
            } finally {
                if (promoteBtn) promoteBtn.disabled = false;
            }
        });

        // P4: 查看记忆演化血缘追溯 (Evolution Lineage)
        card.querySelector('[data-action="view-lineage"]')?.addEventListener('click', () => {
            showMemoryLineageModal(id);
        });
    });

    // 记忆列表视图筛选 (活跃 / 归档 / 全部)
    container.querySelectorAll('[data-action="filter-mem"]').forEach(btn => {
        btn.addEventListener('click', () => {
            const filter = btn.getAttribute('data-filter');
            if (filter) {
                memoryFilter = filter;
                refresh();
            }
        });
    });

    // P0 实时搜索输入与清空
    const searchInput = container.querySelector('#pm-mem-search-input');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            memorySearchQuery = e.target.value;
            refresh();
            const reSearchInput = document.getElementById('pm-mem-search-input');
            if (reSearchInput) {
                reSearchInput.focus();
                reSearchInput.setSelectionRange(reSearchInput.value.length, reSearchInput.value.length);
            }
        });
    }
    container.querySelector('#pm-mem-search-clear')?.addEventListener('click', () => {
        memorySearchQuery = '';
        refresh();
    });

    // P0 卡片复选框事件
    container.querySelectorAll('.pm-card-select-cb').forEach(cb => {
        cb.addEventListener('change', (e) => {
            e.stopPropagation();
            const id = e.target.getAttribute('data-id');
            if (e.target.checked) selectedMemoryIds.add(id);
            else selectedMemoryIds.delete(id);
            refresh();
        });
    });

    // P0 全选/反选当前列表
    container.querySelector('#pm-select-all-cb')?.addEventListener('change', (e) => {
        const isChecked = e.target.checked;
        const curList = filterVisibleMemories(getState().memories || []);

        if (isChecked) {
            curList.forEach(m => selectedMemoryIds.add(m.id));
        } else {
            curList.forEach(m => selectedMemoryIds.delete(m.id));
        }
        refresh();
    });

    // P0 批量操作按钮
    container.querySelector('#pm-bulk-pin')?.addEventListener('click', () => {
        if (selectedMemoryIds.size === 0) return;
        const count = selectedMemoryIds.size;
        batchUpdate(() => {
            const s = getState();
            for (const id of selectedMemoryIds) {
                const target = s.memories.find(m => m.id === id);
                if (target) {
                    target.status = MEMORY_STATUS.PINNED;
                    target.lifecycle = MEMORY_LIFECYCLE.ACTIVE;
                }
            }
        });
        window.toastr?.success?.(`已将选中的 ${count} 条记忆设为常驻置顶`, '持续记忆');
        selectedMemoryIds.clear();
        refresh();
    });

    container.querySelector('#pm-bulk-trigger')?.addEventListener('click', () => {
        if (selectedMemoryIds.size === 0) return;
        const count = selectedMemoryIds.size;
        batchUpdate(() => {
            const s = getState();
            for (const id of selectedMemoryIds) {
                const target = s.memories.find(m => m.id === id);
                if (target) {
                    target.status = MEMORY_STATUS.TRIGGERED;
                    target.lifecycle = MEMORY_LIFECYCLE.ACTIVE;
                }
            }
        });
        window.toastr?.success?.(`已将选中的 ${count} 条记忆设为条件激活`, '持续记忆');
        selectedMemoryIds.clear();
        refresh();
    });

    container.querySelector('#pm-bulk-archive')?.addEventListener('click', () => {
        if (selectedMemoryIds.size === 0) return;
        const count = selectedMemoryIds.size;
        batchUpdate(() => {
            const s = getState();
            for (const id of selectedMemoryIds) {
                const target = s.memories.find(m => m.id === id);
                if (target) target.status = MEMORY_STATUS.ARCHIVED;
            }
        });
        window.toastr?.success?.(`已将选中的 ${count} 条记忆归档休眠`, '持续记忆');
        selectedMemoryIds.clear();
        refresh();
    });

    container.querySelector('#pm-bulk-complete')?.addEventListener('click', () => {
        if (selectedMemoryIds.size === 0) return;
        const count = selectedMemoryIds.size;
        batchUpdate(() => {
            const s = getState();
            for (const id of selectedMemoryIds) {
                const target = s.memories.find(m => m.id === id);
                if (target) {
                    target.lifecycle = MEMORY_LIFECYCLE.COMPLETED;
                    target.status = MEMORY_STATUS.ARCHIVED;
                }
            }
        });
        window.toastr?.success?.(`已将选中的 ${count} 条记忆标记为已履约/办结`, '持续记忆');
        selectedMemoryIds.clear();
        refresh();
    });

    container.querySelector('#pm-bulk-refute')?.addEventListener('click', () => {
        if (selectedMemoryIds.size === 0) return;
        const count = selectedMemoryIds.size;
        batchUpdate(() => {
            const s = getState();
            for (const id of selectedMemoryIds) {
                const target = s.memories.find(m => m.id === id);
                if (target) {
                    target.lifecycle = MEMORY_LIFECYCLE.REFUTED;
                    target.status = MEMORY_STATUS.ARCHIVED;
                }
            }
        });
        window.toastr?.success?.(`已将选中的 ${count} 条记忆标记为已证伪`, '持续记忆');
        selectedMemoryIds.clear();
        refresh();
    });

    container.querySelector('#pm-bulk-delete')?.addEventListener('click', () => {
        if (selectedMemoryIds.size === 0) return;
        const count = selectedMemoryIds.size;
        if (confirm(`确定要彻底删除已选中的 ${count} 条记忆吗？此操作无法撤销。`)) {
            batchUpdate(() => {
                const s = getState();
                s.memories = s.memories.filter(m => !selectedMemoryIds.has(m.id));
            });
            window.toastr?.success?.(`已成功批量删除 ${count} 条记忆`, '持续记忆');
            selectedMemoryIds.clear();
            refresh();
        }
    });

    container.querySelector('#pm-bulk-cancel')?.addEventListener('click', () => {
        selectedMemoryIds.clear();
        refresh();
    });

    // 关联世界书条目筛选
    container.querySelector('#pm-filter-lorebook')?.addEventListener('change', (e) => {
        lorebookFilter = e.target.value;
        refresh();
    });

    // 手动立即触发宏观记忆归并
    container.querySelector('#pm-consolidate-now-btn')?.addEventListener('click', async () => {
        const btn = container.querySelector('#pm-consolidate-now-btn');
        if (btn) btn.disabled = true;
        window.toastr?.info?.('正在执行记忆高阶归并与浓缩，请稍候...', '持续记忆');
        try {
            const res = await triggerMemoryConsolidation(true);
            if (res.success) {
                if (res.count > 0) {
                    window.toastr?.success?.(`成功生成 ${res.count} 条宏观记忆，已将 ${res.superseded} 条旧条目转入迭代状态！`, '持续记忆');
                } else {
                    window.toastr?.info?.(res.reason || '当前候选记忆各自独立，无需归并', '持续记忆');
                }
            } else {
                window.toastr?.warning?.(res.reason || res.error || '未产生归并变更', '持续记忆');
            }
        } catch (err) {
            window.toastr?.error?.('归并失败: ' + err.message, '持续记忆');
        } finally {
            if (btn) btn.disabled = false;
        }
    });

    // 清理已结项与废弃归档记忆
    container.querySelector('#pm-purge-archived-btn')?.addEventListener('click', () => {
        const confirmed = confirm('将删除无关联的终态记录。关联记录保留原文（最多 400 字）用于历史比对，仍可导出。置顶和仍有效的休眠记录会保留。此操作不可撤销，继续吗？');
        if (confirmed) {
            const res = purgeArchivedMemories();
            if (res.success) {
                window.toastr?.success?.('已删除 ' + res.removed + ' 条，保留历史关联 ' + res.tombstoned + ' 条', '持续记忆');
            }
        }
    });

    // 全量与历史上下文回溯提炼 (Backlog Digestion UI)
    async function runBacklogDigestionUI(fromStart = false) {
        if (isBacklogDigestRunning()) {
            window.toastr?.info?.('全量提炼任务正在执行中...', '持续记忆');
            return;
        }

        const c = getContext();
        const chatLen = Array.isArray(c?.chat) ? c.chat.length : 0;
        if (chatLen < 2) {
            window.toastr?.warning?.('当前对话消息过少，无需回溯提炼', '持续记忆');
            return;
        }

        const confirmMsg = fromStart
            ? `确认从头开始分批回溯提炼当前会话全部 ${chatLen} 条历史消息吗？\n将按时序分批消化并累积沉淀关键记忆。`
            : `确认对当前未消化的历史消息进行分批回溯提炼吗？`;

        if (!confirm(confirmMsg)) return;

        window.toastr?.info?.('已启动全量历史回溯提炼...', '持续记忆');
        refresh();

        try {
            const res = await triggerBacklogDigest({
                fromStart: fromStart,
                chunkSize: 8,
                overlap: 2,
                onProgress: (p) => {
                    const progText = document.getElementById('pm-backlog-prog-text');
                    const progBar = document.getElementById('pm-backlog-prog-bar');
                    if (progText) {
                        progText.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> 正在提炼 (${p.percent}%): 第 ${p.currentBatch}/${p.totalBatches} 批 (共沉淀 ${p.memCount} 条)...`;
                    }
                    if (progBar) {
                        progBar.style.width = `${p.percent}%`;
                    }
                }
            });

            if (res.success) {
                window.toastr?.success?.(`全量提炼完成！共处理 ${res.batchesProcessed} 个批次，当前记忆库共 ${res.totalMemories} 条！`, '持续记忆');
            } else if (res.aborted) {
                window.toastr?.warning?.(res.reason || '回溯提炼已中止', '持续记忆');
            } else {
                window.toastr?.error?.(`提炼异常: ${res.reason || res.error}`, '持续记忆');
            }
        } catch (e) {
            window.toastr?.error?.('回溯提炼失败: ' + e.message, '持续记忆');
        } finally {
            refresh();
            refreshDrawer();
        }
    }

    // 中途启用引导：一键从头全量提炼
    container.querySelector('#pm-btn-digest-all-start')?.addEventListener('click', () => {
        runBacklogDigestionUI(true);
    });

    // 头部回溯提炼按钮：支持从头全量或增量补全
    container.querySelector('#pm-btn-digest-backlog')?.addEventListener('click', () => {
        const state = getState();
        const hasMemories = state.memories && state.memories.length > 0;
        const fromStart = !hasMemories || confirm('是否从第 1 条消息从头全量提炼？\n【确定】从头全量提炼 (推荐中途启用用户)\n【取消】仅补全未提炼的增量楼层');
        runBacklogDigestionUI(fromStart);
    });

    // 通道可观测性状态条：一键重试提炼 / 跳转生成痕迹图谱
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

    // 中止全量回溯
    container.querySelector('#pm-btn-cancel-backlog')?.addEventListener('click', () => {
        abortBacklogDigest();
        window.toastr?.info?.('正在中止全量提炼...', '持续记忆');
    });
}
