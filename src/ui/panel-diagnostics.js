/**
 * ST-Persistent-Memory - 提炼准入诊断渲染器 (Panel Diagnostics, v0.2.1)
 * 职责：
 * 渲染上一轮提炼产生的拦截/复活阻断/权限降级原因详情，便于用户在 HUD 内直接核对。
 */

import { escapeHtml } from './common.js';

/**
 * 渲染上一轮提炼的准入诊断（被拒 / 降级条目）。
 *
 * 之前这些诊断只写进了 state 和控制台，UI 里看不到 —— 结果是
 * "摘要说拦了 3 条，但用户不知道是哪 3 条、为什么"。复活门禁尤其需要这条通路：
 * 它拦的是"疑似把退役事实重写回来"的条目，用户必须能核对是不是误伤。
 *
 * @param {object} state
 * @returns {string} HTML 片段（无诊断时返回空串）
 */
export function renderAdmissionDiagnostics(state) {
    const rejections = Array.isArray(state?.last_digest_rejections) ? state.last_digest_rejections : [];
    const downgrades = Array.isArray(state?.last_digest_downgrades) ? state.last_digest_downgrades : [];
    if (rejections.length === 0 && downgrades.length === 0) return '';

    const labelFor = (code) => {
        switch (code) {
            case 'RESURRECT_BLOCKED': return '复活拦截';
            case 'SUPERSEDES_ALREADY_RETIRED': return '重复取代';
            case 'SUPERSEDES_INVALID': return '取代无效';
            case 'SUPERSEDES_SCOPE_ESCALATION': return '越权取代';
            case 'INVALID_TYPE': return '类型非法';
            default: return '准入拦截';
        }
    };
    const isResurrect = (r) => r && r.code === 'RESURRECT_BLOCKED';

    const rows = [
        ...rejections.map(r => `
            <li style="margin: 3px 0; line-height: 1.45;">
                <span style="display:inline-block; padding:0 5px; border-radius:3px; font-size:10px; font-weight:600;
                    background:${isResurrect(r) ? 'rgba(245,158,11,0.18)' : 'rgba(239,68,68,0.14)'};
                    color:${isResurrect(r) ? '#b45309' : '#b91c1c'};">${escapeHtml(labelFor(r.code))}</span>
                <span style="color:#475569;">${escapeHtml(r.reason || '')}</span>
                ${r.snippet ? `<div style="font-family:monospace; font-size:10px; opacity:0.7; margin-top:1px; word-break:break-all;">候选: ${escapeHtml(r.snippet)}</div>` : ''}
            </li>`),
        ...downgrades.map(d => `
            <li style="margin: 3px 0; line-height: 1.45;">
                <span style="display:inline-block; padding:0 5px; border-radius:3px; font-size:10px; font-weight:600;
                    background:rgba(59,130,246,0.14); color:#1d4ed8;">权限降级</span>
                <span style="color:#475569;">${escapeHtml(d.reason || '')}</span>
                ${d.snippet ? `<div style="font-family:monospace; font-size:10px; opacity:0.7; margin-top:1px; word-break:break-all;">${escapeHtml(d.snippet)}</div>` : ''}
            </li>`)
    ].join('');

    const resurrectCount = rejections.filter(isResurrect).length;

    return `
            <div style="background: rgba(148,163,184,0.08); border-left: 3px solid #94a3b8; padding: 6px 10px; border-radius: 4px; margin-bottom: 8px; font-size: 11px;">
                <details>
                    <summary style="cursor: pointer; color: #475569; font-weight: 600;">
                        <i class="fa-solid fa-filter-circle-xmark"></i> 上轮准入诊断: 拦截 ${rejections.length} 条${resurrectCount ? `（其中复活拦截 ${resurrectCount} 条）` : ''}${downgrades.length ? ` / 降级 ${downgrades.length} 条` : ''}
                    </summary>
                    <ul style="margin: 6px 0 0; padding-left: 16px; list-style: disc;">
                        ${rows}
                    </ul>
                </details>
            </div>`;
}

const CHANNEL_STATUS_THEME = {
    healthy: { dot: '#10b981', bg: 'rgba(16, 185, 129, 0.07)', border: '#bbf7d0', text: '#065f46' },
    degraded: { dot: '#f59e0b', bg: 'rgba(245, 158, 11, 0.09)', border: '#fde68a', text: '#92400e' },
    error: { dot: '#ef4444', bg: 'rgba(239, 68, 68, 0.09)', border: '#fecaca', text: '#991b1b' },
    idle: { dot: '#94a3b8', bg: '#f8fafc', border: '#e2e8f0', text: '#475569' },
    disabled: { dot: '#94a3b8', bg: '#f8fafc', border: '#e2e8f0', text: '#64748b' }
};

/**
 * 渲染提炼与 Embedding 真实执行通道可观测性状态条
 * 显式呈现后端代理/主模型降级、Embedding 本地降级状态、以及一键重试/跳转 Trace 入口
 *
 * @param {object} snapshot - 来自 getChannelObservabilitySnapshot()
 * @returns {string} HTML 片段
 */
export function renderChannelStatusBanner(snapshot, options = {}) {
    if (!snapshot || typeof snapshot !== 'object') return '';
    const d = snapshot.digest || {};
    const e = snapshot.embedding || {};
    const overallTheme = CHANNEL_STATUS_THEME[snapshot.overallHealth] || CHANNEL_STATUS_THEME.idle;
    const digestTheme = CHANNEL_STATUS_THEME[d.status] || CHANNEL_STATUS_THEME.idle;
    const embTheme = CHANNEL_STATUS_THEME[e.status] || CHANNEL_STATUS_THEME.idle;

    const showTraceBtn = Boolean(d.lastTraceId);
    const isCalm = snapshot.overallHealth === 'healthy' || snapshot.overallHealth === 'idle';
    if (options?.compactWhenHealthy && isCalm) {
        return `
            <div class="pm-channel-banner pm-channel-compact" style="background: ${overallTheme.bg}; border: 1px solid ${overallTheme.border}; border-radius: 7px;">
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1;">
                    <span style="display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: ${digestTheme.dot}; flex-shrink: 0;"></span>
                    <span style="font-weight: 600; color: #334155;">提炼:</span>
                    <span style="color: ${digestTheme.text}; font-weight: 600;">${escapeHtml(d.providerLabel || '尚未执行')}</span>
                    <span style="color: #94a3b8;">·</span>
                    <span style="display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: ${embTheme.dot}; flex-shrink: 0;"></span>
                    <span style="font-weight: 600; color: #334155;">向量:</span>
                    <span style="color: ${embTheme.text}; font-weight: 600;">${escapeHtml(e.providerLabel || '本地 256D')}</span>
                </div>
                ${showTraceBtn ? `<button type="button" id="pm-btn-open-trace-from-diag" data-trace-id="${escapeHtml(d.lastTraceId)}" class="pm-btn-sm" style="padding: 1px 6px; font-size: 10px; background: #fff; border: 1px solid #cbd5e1; color: #0369a1; border-radius: 4px; cursor: pointer; flex-shrink: 0;" title="在生成痕迹追踪图谱中定位本轮执行详情"><i class="fa-solid fa-diagram-project"></i> 追踪</button>` : ''}
            </div>
        `;
    }

    const showRetry = Boolean(d.canRetry && (d.status === 'error' || d.status === 'degraded'));

    return `
        <div class="pm-channel-banner" style="background: ${overallTheme.bg}; border: 1px solid ${overallTheme.border}; border-radius: 7px; padding: 7px 10px; margin-bottom: 8px; font-size: 11px;">
            <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap;">
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1;">
                    <span style="display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: ${digestTheme.dot}; flex-shrink: 0;"></span>
                    <span style="font-weight: 700; color: #0f172a;">提炼通道:</span>
                    <span style="color: ${digestTheme.text}; font-weight: 600;">${escapeHtml(d.providerLabel || '尚未执行')}</span>
                    ${d.model ? `<span style="color: #64748b;">(${escapeHtml(d.model)})</span>` : ''}
                    ${typeof d.lastDurationMs === 'number' ? `<span style="color: #64748b;">${Number(d.lastDurationMs)}ms</span>` : ''}
                </div>
                <div style="display: flex; gap: 5px; align-items: center; flex-shrink: 0;">
                    ${showRetry ? `<button type="button" id="pm-btn-retry-digest" class="pm-btn-sm" style="padding: 2px 7px; font-size: 10px; background: #fff; border: 1px solid #fca5a5; color: #b91c1c; border-radius: 4px; cursor: pointer;" title="立即使用当前配置重新触发一次后台提炼"><i class="fa-solid fa-rotate-right"></i> 重试提炼</button>` : ''}
                    ${showTraceBtn ? `<button type="button" id="pm-btn-open-trace-from-diag" data-trace-id="${escapeHtml(d.lastTraceId)}" class="pm-btn-sm" style="padding: 2px 7px; font-size: 10px; background: #fff; border: 1px solid #cbd5e1; color: #0369a1; border-radius: 4px; cursor: pointer;" title="在生成痕迹追踪图谱中定位本轮执行详情"><i class="fa-solid fa-diagram-project"></i> 追踪</button>` : ''}
                </div>
            </div>
            ${d.lastError ? `<div style="margin-top: 3px; color: #b91c1c; font-size: 10.5px; word-break: break-word;"><i class="fa-solid fa-circle-xmark"></i> ${escapeHtml(d.lastError)}</div>` : (d.fallbackReason ? `<div style="margin-top: 3px; color: #92400e; font-size: 10.5px; word-break: break-word;"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(d.fallbackReason)}</div>` : '')}
            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 5px; padding-top: 5px; border-top: 1px dashed rgba(148, 163, 184, 0.35);">
                <span style="display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: ${embTheme.dot}; flex-shrink: 0;"></span>
                <span style="font-weight: 700; color: #0f172a;">向量引擎:</span>
                <span style="color: ${embTheme.text}; font-weight: 600;">${escapeHtml(e.providerLabel || '内置本地向量 (256D)')}</span>
                ${e.model ? `<span style="color: #64748b;">(${escapeHtml(e.model)})</span>` : ''}
                <span style="color: #64748b; margin-left: auto; font-size: 10px;">外部 ${Number(e.externalVectorCount || 0)} · 本地 ${Number(e.localVectorCount || 0)}</span>
            </div>
            ${e.status === 'degraded' ? `<div style="margin-top: 2px; color: #92400e; font-size: 10.5px; word-break: break-word;"><i class="fa-solid fa-circle-info"></i> 外部 Embedding 已降级本地向量 (${Number(e.fallbackCount || 0)} 条${e.fallbackReason ? ': ' + escapeHtml(e.fallbackReason) : ''})</div>` : ''}
        </div>
    `;
}
