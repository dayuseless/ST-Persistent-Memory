/**
 * ST-Persistent-Memory - 提炼准入诊断渲染器 (Panel Diagnostics, v0.1.60)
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
