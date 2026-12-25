/**
 * ST-Persistent-Memory - 生成痕迹追踪图谱模态对话框 (Generation Trace Graph Modal, v0.1.60)
 * 职责：
 * 1. 纯原生零依赖 SVG 有向无环图渲染器：展示横向生成时间轴、Swipe/重生成平行分叉、跨轮记忆因果连线
 * 2. 四段式流水线详情审阅器：触发 POV / 注入裁决 / 提炼网络通道 / 状态写回 Diff 与合规拦截
 * 3. 一键复制 Mermaid flowchart LR、导出脱敏 JSON 诊断包、记忆 ID 双向因果聚焦
 */

import {
    getGenerationTraces,
    getTraceFullPrompt,
    clearGenerationTraces,
    buildTraceGraph,
    exportTracePackage,
    formatTraceGraphMermaid
} from '../trace.js';
import { escapeHtml } from './common.js';
import { showMemoryLineageModal } from './modal-lineage.js';

const HEALTH_THEME = {
    ok: { fill: '#ecfdf5', stroke: '#10b981', badgeBg: '#d1fae5', badgeText: '#065f46', dot: '#10b981' },
    warn: { fill: '#fffbeb', stroke: '#f59e0b', badgeBg: '#fef3c7', badgeText: '#92400e', dot: '#f59e0b' },
    error: { fill: '#fef2f2', stroke: '#ef4444', badgeBg: '#fee2e2', badgeText: '#991b1b', dot: '#ef4444' },
    idle: { fill: '#f8fafc', stroke: '#cbd5e1', badgeBg: '#e2e8f0', badgeText: '#475569', dot: '#94a3b8' }
};

function truncateSvgText(str, maxLen) {
    const s = String(str ?? '').replace(/[\r\n]+/g, ' ').trim();
    return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
}

/**
 * 纯函数：将 Trace Graph 渲染为响应式 SVG 有向无环图字符串
 */
export function renderTraceGraphSvg(graph, options = {}) {
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const edges = Array.isArray(graph?.edges) ? graph.edges : [];
    const selectedTraceId = options.selectedTraceId || null;
    const focusMemoryId = graph?.focusMemoryId || null;

    if (nodes.length === 0) {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="170" viewBox="0 0 520 170" style="display: block; max-width: 100%; background: #f8fafc; border-radius: 8px;">
            <text x="260" y="78" text-anchor="middle" fill="#64748b" font-size="13" font-family="sans-serif">暂无符合条件的生成痕迹节点</text>
            <text x="260" y="102" text-anchor="middle" fill="#94a3b8" font-size="11" font-family="sans-serif">发起对话生成、Swipe 重抽或同步/异步提炼后，轨迹将自动绘制于此处</text>
        </svg>`;
    }

    const NODE_W = 204;
    const NODE_H = 92;
    const COL_GAP = 54;
    const LANE_GAP = 30;
    const PAD_X = 24;
    const PAD_Y = 26;

    const maxCol = nodes.reduce((m, n) => Math.max(m, n.col || 0), 0);
    const maxLane = nodes.reduce((m, n) => Math.max(m, n.lane || 0), 0);

    const svgW = Math.max(520, PAD_X * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP);
    const svgH = Math.max(180, PAD_Y * 2 + (maxLane + 1) * NODE_H + maxLane * LANE_GAP);

    const coordMap = new Map();
    for (const n of nodes) {
        const x = PAD_X + (n.col || 0) * (NODE_W + COL_GAP);
        const y = PAD_Y + (n.lane || 0) * (NODE_H + LANE_GAP);
        coordMap.set(n.id, { x, y, node: n });
    }

    const defs = `
        <defs>
            <marker id="pm-arrow-tl" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 8 5 L 0 9 z" fill="#94a3b8" />
            </marker>
            <marker id="pm-arrow-br" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 8 5 L 0 9 z" fill="#7c3aed" />
            </marker>
            <marker id="pm-arrow-causal" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 8 5 L 0 9 z" fill="#2563eb" />
            </marker>
        </defs>
    `;

    const edgePaths = [];
    for (const e of edges) {
        const fromBox = coordMap.get(e.from);
        const toBox = coordMap.get(e.to);
        if (!fromBox || !toBox) continue;

        if (e.kind === 'timeline') {
            const sx = fromBox.x + NODE_W;
            const sy = fromBox.y + NODE_H / 2;
            const tx = toBox.x;
            const ty = toBox.y + NODE_H / 2;
            const mx = (sx + tx) / 2;
            const opacity = e.dimmed ? '0.18' : (e.focused ? '1' : '0.85');
            const stroke = e.focused ? '#0f172a' : '#94a3b8';
            const sw = e.focused ? '2.4' : '1.8';
            edgePaths.push(`<path d="M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ty}, ${tx} ${ty}" fill="none" stroke="${stroke}" stroke-width="${sw}" opacity="${opacity}" marker-end="url(#pm-arrow-tl)" />`);
        } else if (e.kind === 'branch') {
            const sx = fromBox.x + NODE_W / 2;
            const sy = fromBox.y + NODE_H;
            const tx = toBox.x + NODE_W / 2;
            const ty = toBox.y;
            const cpx = sx + 38;
            const cpy = (sy + ty) / 2;
            const opacity = e.dimmed ? '0.2' : '0.92';
            edgePaths.push(`<path d="M ${sx} ${sy} Q ${cpx} ${cpy}, ${tx} ${ty}" fill="none" stroke="#7c3aed" stroke-width="2" stroke-dasharray="5 4" opacity="${opacity}" marker-end="url(#pm-arrow-br)" />`);
            const lx = Math.round((sx + cpx + tx) / 3);
            const ly = Math.round((sy + ty) / 2);
            edgePaths.push(`<text x="${lx}" y="${ly}" font-size="10" fill="#7c3aed" font-family="sans-serif" opacity="${opacity}">${escapeHtml(e.label || 'branch')}</text>`);
        } else if (e.kind === 'memory_causal') {
            const touchesSelected = selectedTraceId && (e.from === selectedTraceId || e.to === selectedTraceId);
            const isEmphasized = Boolean(e.focused || (!focusMemoryId && touchesSelected));
            const opacity = e.dimmed ? '0.08' : (isEmphasized ? '0.95' : '0.26');
            const strokeWidth = isEmphasized ? '2.4' : '1.3';
            const strokeColor = e.relation === 'supersede'
                ? '#e11d48'
                : (e.relation === 'born_to_suppress' ? '#d97706' : '#2563eb');
            const sx = fromBox.x + NODE_W * 0.72;
            const sy = fromBox.y + 4;
            const tx = toBox.x + NODE_W * 0.28;
            const ty = toBox.y + 4;
            const arcLift = 20 + Math.min(46, Math.abs(toBox.x - fromBox.x) * 0.09);
            const cx = (sx + tx) / 2;
            const cy = Math.min(sy, ty) - arcLift;
            edgePaths.push(`<path class="pm-trace-causal-edge" data-causal-mem="${escapeHtml(e.memoryId || '')}" d="M ${sx} ${sy} Q ${cx} ${cy}, ${tx} ${ty}" fill="none" stroke="${strokeColor}" stroke-width="${strokeWidth}" opacity="${opacity}" marker-end="url(#pm-arrow-causal)" />`);
        }
    }

    const nodeCards = [];
    for (const n of nodes) {
        const box = coordMap.get(n.id);
        if (!box) continue;
        const { x, y } = box;
        const t = n.trace;
        const theme = HEALTH_THEME[n.health] || HEALTH_THEME.idle;
        const isSelected = selectedTraceId === n.id;
        const opacity = n.dimmed ? '0.28' : '1';
        const strokeColor = isSelected ? '#0284c7' : (n.focused ? '#2563eb' : theme.stroke);
        const strokeWidth = (isSelected || n.focused) ? '2.8' : '1.5';

        const headerText = `#${t.seq} F${t.floor} · ${truncateSvgText(t.pov || '未知', 12)}`;
        const trigText = truncateSvgText(t.trigger_type || 'normal', 10);
        const midText = `~${t.inject?.total_tokens || 0}T · 召${t.inject?.recalled?.length || 0} · 抑${t.inject?.suppressed?.length || 0}`;
        const mutAdded = t.mutations?.added?.length || 0;
        const mutMerged = t.mutations?.merged?.length || 0;
        const mutLc = (t.mutations?.lifecycle?.length || 0) + (t.mutations?.superseded?.length || 0);
        const mutText = `+${mutAdded} ~${mutMerged}${mutLc > 0 ? ` ↺${mutLc}` : ''}`;
        const statusText = t.digest?.error
            ? 'ERR'
            : (t.digest?.fallback_reason ? `${t.digest?.status}/降级` : (t.digest?.status || 'pending'));

        nodeCards.push(`
            <g class="pm-trace-node" data-trace-id="${escapeHtml(t.id)}" style="cursor: pointer;" opacity="${opacity}">
                <rect x="${x}" y="${y}" width="${NODE_W}" height="${NODE_H}" rx="8" ry="8" fill="${theme.fill}" stroke="${strokeColor}" stroke-width="${strokeWidth}" />
                <circle cx="${x + 12}" cy="${y + 16}" r="4.5" fill="${theme.dot}" />
                <text x="${x + 22}" y="${y + 20}" font-size="11.5" font-weight="700" fill="#0f172a" font-family="sans-serif">${escapeHtml(headerText)}</text>
                <rect x="${x + NODE_W - 64}" y="${y + 7}" width="56" height="17" rx="4" fill="${theme.badgeBg}" />
                <text x="${x + NODE_W - 36}" y="${y + 19}" text-anchor="middle" font-size="9.5" font-weight="600" fill="${theme.badgeText}" font-family="sans-serif">${escapeHtml(trigText)}</text>
                <text x="${x + 12}" y="${y + 45}" font-size="11" fill="#334155" font-family="sans-serif">${escapeHtml(midText)}</text>
                <text x="${x + 12}" y="${y + 67}" font-size="10.5" font-weight="600" fill="#0369a1" font-family="sans-serif">写回: ${escapeHtml(mutText)}</text>
                <text x="${x + NODE_W - 10}" y="${y + 67}" text-anchor="end" font-size="10" font-weight="600" fill="${n.health === 'error' ? '#dc2626' : '#475569'}" font-family="sans-serif">${escapeHtml(truncateSvgText(statusText, 12))}</text>
                <text x="${x + 12}" y="${y + 84}" font-size="9.5" fill="#64748b" font-family="sans-serif">${escapeHtml(truncateSvgText(t.digest?.summary || t.digest?.error || t.scene_before?.location || '点击查看四段流水线详情', 26))}</text>
            </g>
        `);
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; min-width: ${svgW}px; background: #f8fafc;">
        ${defs}
        <g class="pm-trace-edges">${edgePaths.join('')}</g>
        <g class="pm-trace-nodes">${nodeCards.join('')}</g>
    </svg>`;
}

/**
 * 纯函数：渲染单次生成节点的四段式详情面板 HTML
 */
export function renderTraceDetailHtml(trace, graph = null) {
    if (!trace || typeof trace !== 'object') {
        return `<div style="padding: 18px; text-align: center; color: #64748b; font-size: 12px;">
            <i class="fa-solid fa-diagram-project" style="font-size: 18px; margin-bottom: 6px; display: block; color: #94a3b8;"></i>
            点击上方图谱中的任意生成节点，即可展开四段式流水线因果详情。
        </div>`;
    }

    const memRefBtn = (id, label = null) => `
        <button class="pm-trace-focus-btn" data-focus-mem="${escapeHtml(id)}" style="border: 1px solid #bfdbfe; background: #eff6ff; color: #1d4ed8; border-radius: 4px; padding: 1px 6px; font-size: 10px; cursor: pointer;" title="高亮该记忆的跨轮因果链">
            <i class="fa-solid fa-crosshairs"></i> ${escapeHtml(label || id)}
        </button>
        <button class="pm-trace-lineage-btn" data-lineage-mem="${escapeHtml(id)}" style="border: 1px solid #e2e8f0; background: #ffffff; color: #475569; border-radius: 4px; padding: 1px 5px; font-size: 10px; cursor: pointer;" title="打开静态演化血缘图">
            血缘
        </button>
    `;

    const sceneFields = [
        trace.scene_before?.location ? `地点: ${escapeHtml(trace.scene_before.location)}` : '',
        trace.scene_before?.time ? `时段: ${escapeHtml(trace.scene_before.time)}` : '',
        trace.scene_before?.action ? `动作: ${escapeHtml(trace.scene_before.action)}` : '',
        trace.scene_before?.tension ? `张力: ${escapeHtml(trace.scene_before.tension)}` : '',
        trace.scene_before?.unresolved ? `悬念: ${escapeHtml(trace.scene_before.unresolved)}` : ''
    ].filter(Boolean);

    const recalledList = trace.inject?.recalled || [];
    const suppressedList = trace.inject?.suppressed || [];
    const fullPrompt = getTraceFullPrompt(trace.id);

    const mut = trace.mutations || {};
    const focusInfo = graph?.focusMemoryId && graph?.memoryIndex?.[graph.focusMemoryId]
        ? graph.memoryIndex[graph.focusMemoryId]
        : null;

    return `
        <div style="display: flex; flex-direction: column; gap: 10px; font-size: 12px;">
            ${focusInfo ? `
                <div style="background: #eff6ff; border: 1px solid #93c5fd; border-radius: 6px; padding: 8px 10px; display: flex; flex-direction: column; gap: 4px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <span style="font-weight: 700; color: #1e40af; font-size: 11px;">
                            <i class="fa-solid fa-route"></i> 记忆因果轨迹 · ${escapeHtml(focusInfo.id)} ${focusInfo.snippet ? `(${escapeHtml(focusInfo.snippet)})` : ''}
                        </span>
                        <button class="pm-trace-clear-focus-btn" style="border: none; background: #dbeafe; color: #1e40af; border-radius: 4px; padding: 2px 6px; font-size: 10px; cursor: pointer;">清除高亮</button>
                    </div>
                    <div style="display: flex; flex-wrap: wrap; gap: 6px; font-size: 10.5px; color: #1e3a8a;">
                        ${focusInfo.events.map(ev => `<span style="background: #ffffff; border: 1px solid #bfdbfe; border-radius: 4px; padding: 2px 6px;">#${ev.seq} (F${ev.floor}) <b>${escapeHtml(ev.role)}</b>: ${escapeHtml(ev.detail)}</span>`).join('')}
                    </div>
                </div>
            ` : ''}

            <!-- ① 触发与现场 -->
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 9px 11px;">
                <div style="font-weight: 700; color: #0f172a; margin-bottom: 4px;">
                    ① 触发与现场 (#${trace.seq} · 楼层 F${trace.floor} · ${escapeHtml(trace.trigger_type || 'normal')})
                </div>
                <div style="color: #475569; font-size: 11px; display: flex; gap: 10px; flex-wrap: wrap;">
                    <span>POV 主体: <b>${escapeHtml(trace.pov || '未知')}</b></span>
                    <span>在场名单: <b>${(trace.in_scene && trace.in_scene.length > 0) ? escapeHtml(trace.in_scene.join('、')) : '（空/未知）'}</b></span>
                    ${trace.message_id !== null ? `<span>消息 #${trace.message_id}</span>` : ''}
                    ${trace.swipe_id !== null ? `<span>Swipe #${trace.swipe_id}</span>` : ''}
                    ${trace.branch_of ? `<span style="color: #7c3aed;">分叉自: ${escapeHtml(trace.branch_of)}</span>` : ''}
                </div>
                ${sceneFields.length > 0 ? `<div style="margin-top: 4px; font-size: 11px; color: #64748b;">L0 注入前: ${sceneFields.join(' ｜ ')}</div>` : ''}
            </div>

            <!-- ② 注入裁决 -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px; padding: 9px 11px;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                    <span style="font-weight: 700; color: #0f172a;">② 注入裁决 (${escapeHtml(trace.inject?.fusion_method || 'linear')} · ${escapeHtml(trace.inject?.template || 'standard')})</span>
                    <span style="font-size: 11px; color: #0284c7; font-weight: 600;">~${trace.inject?.total_tokens || 0} / ${trace.inject?.budget_max || 450} tok (L0 ${trace.inject?.scene_tokens || 0}T)</span>
                </div>
                ${recalledList.length > 0 ? `
                    <div style="font-size: 11px; font-weight: 600; color: #059669; margin-bottom: 4px;">已召回注入 (${recalledList.length})</div>
                    <div style="display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px;">
                        ${recalledList.map(r => `
                            <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 4px; padding: 4px 7px; font-size: 11px;">
                                <div style="flex: 1; min-width: 0;">
                                    <span style="font-weight: 600; color: #065f46;">[${escapeHtml(r.tier)}]</span>
                                    <span style="color: #1e293b;">${escapeHtml(r.snippet || r.id)}</span>
                                    <span style="color: #64748b; font-size: 10px;"> (${r.tokens}T${r.score !== null ? `, score=${r.score}` : ''})</span>
                                </div>
                                <div style="display: flex; gap: 3px; flex-shrink: 0;">${memRefBtn(r.id)}</div>
                            </div>
                        `).join('')}
                    </div>
                ` : '<div style="font-size: 11px; color: #94a3b8; margin-bottom: 6px;">本轮未注入任何记忆条目</div>'}
                ${suppressedList.length > 0 ? `
                    <div style="font-size: 11px; font-weight: 600; color: #b45309; margin-bottom: 4px;">未召回 / 拦截归因 (${suppressedList.length})</div>
                    <div style="display: flex; flex-direction: column; gap: 4px;">
                        ${suppressedList.map(s => `
                            <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 4px; padding: 4px 7px; font-size: 11px;">
                                <div style="flex: 1; min-width: 0;">
                                    <span style="font-weight: 600; color: #92400e;">[${escapeHtml(s.reason_code)}]</span>
                                    <span style="color: #1e293b;">${escapeHtml(s.snippet || s.id)}</span>
                                    <span style="color: #78350f; font-size: 10px;"> — ${escapeHtml(s.reason)}</span>
                                </div>
                                <div style="display: flex; gap: 3px; flex-shrink: 0;">${memRefBtn(s.id)}</div>
                            </div>
                        `).join('')}
                    </div>
                ` : ''}
                ${fullPrompt ? `
                    <details style="margin-top: 8px;">
                        <summary style="cursor: pointer; font-size: 11px; color: #0284c7; font-weight: 600;">展开本次实际注入完整提示词 (当前会话内存)</summary>
                        <pre style="margin-top: 6px; background: #0f172a; color: #e2e8f0; padding: 8px; border-radius: 6px; font-size: 11px; max-height: 160px; overflow: auto; white-space: pre-wrap;">${escapeHtml(fullPrompt)}</pre>
                    </details>
                ` : ''}
            </div>

            <!-- ③ 提炼通道 -->
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 9px 11px;">
                <div style="font-weight: 700; color: #0f172a; margin-bottom: 4px;">
                    ③ 提炼通道 (${escapeHtml(trace.digest?.status || 'pending')})
                </div>
                <div style="font-size: 11px; color: #475569; display: flex; gap: 10px; flex-wrap: wrap;">
                    <span>模式: <b>${escapeHtml(trace.digest?.mode || '-')}</b></span>
                    <span>通道: <b>${escapeHtml(trace.digest?.provider || '-')}</b></span>
                    ${trace.digest?.model ? `<span>模型: <b>${escapeHtml(trace.digest.model)}</b></span>` : ''}
                    ${trace.digest?.duration_ms !== null ? `<span>耗时: <b>${trace.digest.duration_ms} ms</b></span>` : ''}
                </div>
                ${trace.digest?.fallback_reason ? `<div style="margin-top: 4px; font-size: 11px; color: #b45309;"><i class="fa-solid fa-triangle-exclamation"></i> 降级原因: ${escapeHtml(trace.digest.fallback_reason)}</div>` : ''}
                ${trace.digest?.summary ? `<div style="margin-top: 4px; font-size: 11px; color: #334155;">摘要: ${escapeHtml(trace.digest.summary)}</div>` : ''}
                ${trace.digest?.error ? `<div style="margin-top: 4px; font-size: 11px; color: #dc2626; font-weight: 600;">错误: ${escapeHtml(trace.digest.error)}</div>` : ''}
            </div>

            <!-- ④ 状态写回 Diff 与合规审计 -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px; padding: 9px 11px;">
                <div style="font-weight: 700; color: #0f172a; margin-bottom: 6px;">④ 状态写回与合规审计</div>
                <div style="display: flex; flex-direction: column; gap: 4px; font-size: 11px;">
                    ${(mut.added || []).map(a => `<div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;"><span style="color: #059669;">+ 新增 [${escapeHtml(a.scope || '')}/${escapeHtml(a.type || '')}]: ${escapeHtml(a.snippet || a.id)}</span><span>${memRefBtn(a.id)}</span></div>`).join('')}
                    ${(mut.merged || []).map(m => `<div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;"><span style="color: #0284c7;">~ 融合: ${escapeHtml(m.snippet || m.id)}</span><span>${memRefBtn(m.id)}</span></div>`).join('')}
                    ${(mut.lifecycle || []).map(l => `<div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;"><span style="color: #7c3aed;">↺ 流转 ${escapeHtml(l.from)} → ${escapeHtml(l.to)}: ${escapeHtml(l.snippet || l.id)}</span><span>${memRefBtn(l.id)}</span></div>`).join('')}
                    ${(mut.superseded || []).map(s => `<div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;"><span style="color: #be123c;">⇄ 取代: ${escapeHtml(s.old_id)} → ${escapeHtml(s.new_id)}</span><span>${memRefBtn(s.old_id)}</span></div>`).join('')}
                    ${(mut.woken || []).map(id => `<div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;"><span style="color: #d97706;">☀ 唤醒沉睡记忆: ${escapeHtml(id)}</span><span>${memRefBtn(id)}</span></div>`).join('')}
                    ${(mut.slept || []).map(id => `<div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;"><span style="color: #64748b;">🌙 自动转入沉睡: ${escapeHtml(id)}</span><span>${memRefBtn(id)}</span></div>`).join('')}
                    ${(mut.scene_diff || []).map(d => `<div style="color: #334155;">📍 场景变更 [${escapeHtml(d.field)}]: "${escapeHtml(d.before || '空')}" → "${escapeHtml(d.after || '空')}"</div>`).join('')}
                    ${(mut.rejections || []).map(r => `<div style="color: #dc2626;">⛔ 准入拦截 (${escapeHtml(r.scope || 'ACL')}): ${escapeHtml(r.content || '')} — ${escapeHtml(r.reason)}</div>`).join('')}
                    ${(mut.downgrades || []).map(d => `<div style="color: #b45309;">⚠ 范围降级 (${escapeHtml(d.from || '')}): ${escapeHtml(d.content || '')} — ${escapeHtml(d.reason)}</div>`).join('')}
                    ${(!mut.added?.length && !mut.merged?.length && !mut.lifecycle?.length && !mut.superseded?.length && !mut.woken?.length && !mut.slept?.length && !mut.scene_diff?.length && !mut.rejections?.length && !mut.downgrades?.length) ? '<div style="color: #94a3b8;">本轮未写回状态变更</div>' : ''}
                </div>
            </div>
        </div>
    `;
}

/**
 * 弹出交互式生成痕迹追踪图谱模态框
 */
export function showGenerationTraceModal(options = {}) {
    if (typeof document === 'undefined') return;

    document.querySelectorAll('#pm-trace-graph-modal').forEach(el => el.remove());

    let filterMode = ['all', 'issues', 'branches', 'mutations'].includes(options.filterMode) ? options.filterMode : 'all';
    let focusMemoryId = (typeof options.focusMemoryId === 'string' && options.focusMemoryId.trim())
        ? options.focusMemoryId.trim()
        : null;
    let selectedTraceId = options.selectedTraceId || null;

    const backdrop = document.createElement('div');
    backdrop.className = 'pm-modal-backdrop';
    backdrop.id = 'pm-trace-graph-modal';
    backdrop.style.zIndex = '9999999';
    backdrop.innerHTML = `
        <div class="pm-modal-card" style="width: 96%; max-width: 940px; max-height: 92vh; display: flex; flex-direction: column; padding: 16px 20px; box-sizing: border-box; background: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.28);">
            <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px; gap: 10px;">
                <div>
                    <div style="font-weight: 700; color: #0f172a; font-size: 14px; display: flex; align-items: center; gap: 8px;">
                        <i class="fa-solid fa-diagram-project" style="color: #0284c7;"></i> 生成痕迹追踪图谱 (Generation Trace Graph)
                    </div>
                    <div id="pm-trace-stats-bar" style="font-size: 11px; color: #64748b; margin-top: 3px;"></div>
                </div>
                <div style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap;">
                    <button id="pm-trace-refresh-btn" class="pm-btn-sm" style="padding: 4px 9px; font-size: 11px;"><i class="fa-solid fa-rotate"></i> 刷新</button>
                    <button id="pm-trace-copy-mermaid-btn" class="pm-btn-sm" style="padding: 4px 9px; font-size: 11px;"><i class="fa-solid fa-code-branch"></i> 复制 Mermaid</button>
                    <button id="pm-trace-export-json-btn" class="pm-btn-sm" style="padding: 4px 9px; font-size: 11px;"><i class="fa-solid fa-file-export"></i> 导出 JSON</button>
                    <button id="pm-trace-clear-btn" class="pm-btn-sm" style="padding: 4px 9px; font-size: 11px; color: #dc2626;"><i class="fa-solid fa-trash-can"></i> 清空</button>
                    <button id="pm-trace-close-btn" style="background: none; border: none; font-size: 22px; cursor: pointer; color: #94a3b8; line-height: 1;" title="关闭">&times;</button>
                </div>
            </div>

            <!-- 过滤与记忆因果聚焦条 -->
            <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin: 10px 0;">
                <div id="pm-trace-filter-bar" style="display: flex; gap: 6px; flex-wrap: wrap;">
                    <button class="pm-filter-pill" data-trace-filter="all">全部轮次</button>
                    <button class="pm-filter-pill" data-trace-filter="issues">异常与降级</button>
                    <button class="pm-filter-pill" data-trace-filter="branches">仅分叉</button>
                    <button class="pm-filter-pill" data-trace-filter="mutations">有状态写回</button>
                </div>
                <div style="display: flex; align-items: center; gap: 6px;">
                    <label style="font-size: 11px; color: #64748b;" for="pm-trace-mem-select">因果聚焦:</label>
                    <select id="pm-trace-mem-select" style="font-size: 11px; padding: 3px 6px; border: 1px solid #cbd5e1; border-radius: 5px; max-width: 240px; background: #fff; color: #0f172a;"></select>
                </div>
            </div>

            <!-- SVG DAG 画布 -->
            <div id="pm-trace-svg-wrap" style="border: 1px solid #e2e8f0; border-radius: 8px; background: #f8fafc; overflow-x: auto; overflow-y: auto; max-height: 310px; min-height: 175px;"></div>

            <!-- 图例说明 -->
            <div style="display: flex; gap: 14px; flex-wrap: wrap; font-size: 10.5px; color: #64748b; padding: 6px 2px;">
                <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#10b981;"></span> 正常</span>
                <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#f59e0b;"></span> 降级/拦截</span>
                <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#ef4444;"></span> 异常报错</span>
                <span style="color:#7c3aed;">┄┄ Swipe/重生成分叉</span>
                <span style="color:#2563eb;">━━ 记忆诞生/召回/演进因果</span>
            </div>

            <!-- 下方四段式详情面板 -->
            <div id="pm-trace-detail-pane" style="flex: 1; overflow-y: auto; padding-right: 4px; border-top: 1px solid #e2e8f0; padding-top: 10px;"></div>
        </div>
    `;

    document.body.appendChild(backdrop);

    const rerender = () => {
        const traces = getGenerationTraces();
        const graph = buildTraceGraph(traces, { filterMode, focusMemoryId });
        if (!selectedTraceId || !graph.nodes.some(n => n.id === selectedTraceId)) {
            selectedTraceId = graph.nodes.length > 0 ? graph.nodes[graph.nodes.length - 1].id : null;
        }
        const selectedTrace = graph.nodes.find(n => n.id === selectedTraceId)?.trace || null;

        const statsEl = backdrop.querySelector('#pm-trace-stats-bar');
        if (statsEl) {
            statsEl.innerHTML = `共 <b>${graph.stats.totalTraces}</b> 轮记录 ｜ 分叉 <b>${graph.stats.branchCount}</b> 次 ｜ 异常/降级 <b>${graph.stats.issueCount}</b> 次 ｜ 均值 <b>~${graph.stats.avgTokens} tok</b> ｜ 触及记忆 <b>${graph.stats.uniqueMemoriesTouched}</b> 条`;
        }

        backdrop.querySelectorAll('[data-trace-filter]').forEach(btn => {
            const active = btn.getAttribute('data-trace-filter') === filterMode;
            btn.style.background = active ? '#0284c7' : '#f1f5f9';
            btn.style.color = active ? '#ffffff' : '#334155';
            btn.style.borderColor = active ? '#0284c7' : '#cbd5e1';
        });

        const memSelect = backdrop.querySelector('#pm-trace-mem-select');
        if (memSelect) {
            const memEntries = Object.values(graph.memoryIndex || {});
            memSelect.innerHTML = `<option value="">-- 显示全部记忆因果 --</option>` + memEntries.map(m =>
                `<option value="${escapeHtml(m.id)}" ${focusMemoryId === m.id ? 'selected' : ''}>${escapeHtml(m.snippet ? `${m.snippet} (${m.events.length}次)` : `${m.id} (${m.events.length}次)`)}</option>`
            ).join('');
        }

        const svgWrap = backdrop.querySelector('#pm-trace-svg-wrap');
        if (svgWrap) {
            svgWrap.innerHTML = renderTraceGraphSvg(graph, { selectedTraceId });
        }

        const detailEl = backdrop.querySelector('#pm-trace-detail-pane');
        if (detailEl) {
            detailEl.innerHTML = renderTraceDetailHtml(selectedTrace, graph);
        }
    };

    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop || e.target.closest('#pm-trace-close-btn')) {
            backdrop.remove();
            return;
        }
        const filterBtn = e.target.closest('[data-trace-filter]');
        if (filterBtn) {
            filterMode = filterBtn.getAttribute('data-trace-filter') || 'all';
            rerender();
            return;
        }
        const nodeEl = e.target.closest('.pm-trace-node');
        if (nodeEl) {
            selectedTraceId = nodeEl.getAttribute('data-trace-id');
            rerender();
            return;
        }
        const focusBtn = e.target.closest('[data-focus-mem]');
        if (focusBtn) {
            focusMemoryId = focusBtn.getAttribute('data-focus-mem') || null;
            rerender();
            return;
        }
        if (e.target.closest('.pm-trace-clear-focus-btn')) {
            focusMemoryId = null;
            rerender();
            return;
        }
        const lineageBtn = e.target.closest('[data-lineage-mem]');
        if (lineageBtn) {
            const memId = lineageBtn.getAttribute('data-lineage-mem');
            if (memId) showMemoryLineageModal(memId);
        }
    });

    backdrop.querySelector('#pm-trace-mem-select')?.addEventListener('change', (e) => {
        focusMemoryId = e.target.value || null;
        rerender();
    });

    backdrop.querySelector('#pm-trace-refresh-btn')?.addEventListener('click', () => rerender());

    backdrop.querySelector('#pm-trace-copy-mermaid-btn')?.addEventListener('click', async () => {
        const text = formatTraceGraphMermaid(null, { filterMode, focusMemoryId });
        let copied = false;
        try {
            if (navigator?.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                copied = true;
            }
        } catch {}
        if (!copied) {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.left = '-9999px';
                document.body.appendChild(ta);
                ta.select();
                copied = document.execCommand('copy');
                ta.remove();
            } catch {}
        }
        window.toastr?.[copied ? 'success' : 'info']?.(copied ? '已复制 Mermaid 图谱文本至剪贴板' : '已生成 Mermaid 文本（请允许剪贴板权限）', '生成痕迹');
    });

    backdrop.querySelector('#pm-trace-export-json-btn')?.addEventListener('click', () => {
        const pkg = exportTracePackage();
        const json = JSON.stringify(pkg, null, 2);
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ST-PM-trace-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        window.toastr?.success?.(`已导出 ${pkg.traces.length} 轮生成痕迹诊断包`, '生成痕迹');
    });

    backdrop.querySelector('#pm-trace-clear-btn')?.addEventListener('click', () => {
        clearGenerationTraces();
        focusMemoryId = null;
        selectedTraceId = null;
        rerender();
        window.toastr?.info?.('已清空当前会话生成痕迹', '生成痕迹');
    });

    rerender();
}
