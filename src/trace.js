/**
 * 生成痕迹追踪引擎与因果有向无环图构建器 (Generation Trace Graph, v0.1.60)
 *
 * 职责：
 * 1. 记录每次对话生成的全链路四段轻量化痕迹：触发与现场 POV -> 注入与拦截 -> 提炼网络通道 -> 状态写回 Diff
 * 2. 支持同楼层普通触发去重合并与 Swipe / 重生成平行分叉图谱建模
 * 3. 构建跨轮记忆因果有向无环图 (buildTraceGraph) 与记忆生命周期索引
 * 4. 提供脱敏诊断 JSON 包导出 (exportTracePackage) 与 Mermaid flowchart LR 导出 (formatTraceGraphMermaid)
 */

import { MODULE_NAME, EXTENSION_VERSION } from './config.js';
import { MAX_GENERATION_TRACES, normalizeGenerationTraces, safeClone } from './normalizers.js';
import { getState, saveCurrentState, batchUpdate, getCurrentChatId } from './store.js';

export { MAX_GENERATION_TRACES, normalizeGenerationTraces };

// 仅在当前浏览器会话保留完整注入提示词原文，防止持久化占用宿主 chatMetadata 与 localStorage 空间
const ephemeralPromptMap = new Map();

function rememberEphemeralPrompt(traceId, fullPromptBlock) {
    if (!traceId || typeof fullPromptBlock !== 'string' || !fullPromptBlock) return;
    ephemeralPromptMap.delete(traceId);
    ephemeralPromptMap.set(traceId, fullPromptBlock);
    while (ephemeralPromptMap.size > MAX_GENERATION_TRACES) {
        const oldestKey = ephemeralPromptMap.keys().next().value;
        ephemeralPromptMap.delete(oldestKey);
    }
}

function inferTier(entry) {
    if (!entry) return 'triggered';
    const reason = String(entry.reason || '');
    if (entry.fusionMethod === 'pinned' || reason.includes('常驻')) return 'pinned';
    if (reason.includes('唤醒')) return 'woken';
    if (reason.includes('缓冲')) return 'warm';
    return 'triggered';
}

function classifyReasonCode(reason) {
    const r = String(reason || '');
    if (/权限隔离|POV|不在物理现场|不在知情者|私密|acl/i.test(r)) return 'acl';
    if (/witness/i.test(r)) return 'witness';
    if (/预算|tok|上限/i.test(r)) return 'budget';
    if (/门槛|得分|相关度|未达|非检索/i.test(r)) return 'threshold';
    if (/生命周期/i.test(r)) return 'lifecycle';
    if (/归档休眠|沉睡/i.test(r)) return 'dormant';
    if (/已被替代|superseded/i.test(r)) return 'superseded';
    if (/墓碑|tombstone/i.test(r)) return 'tombstone';
    if (/章节|核对/i.test(r)) return 'chapter';
    return 'other';
}

function mapSnapshotInject(snapshot, stateScene) {
    const snap = snapshot || {};
    const recalled = (Array.isArray(snap.recalledMemories) ? snap.recalledMemories : []).slice(0, 20).map(item => ({
        id: item.id || '',
        tier: inferTier(item),
        type: item.type || 'fact',
        scope: item.scope || '',
        tokens: Math.max(0, Math.round(Number(item.tokens) || 0)),
        score: typeof item.score === 'number' ? Number(item.score.toFixed(4)) : null,
        rrf_score: typeof item.rrfScore === 'number' ? Number(item.rrfScore.toFixed(6)) : null,
        semantic_rank: Number.isInteger(item.semanticRank) ? item.semanticRank : null,
        lexical_rank: Number.isInteger(item.lexicalRank) ? item.lexicalRank : null,
        snippet: String(item.content || '').trim().slice(0, 60)
    }));

    const suppressed = (Array.isArray(snap.suppressedMemories) ? snap.suppressedMemories : []).slice(0, 25).map(item => ({
        id: item.id || item.mem?.id || '',
        type: item.type || item.mem?.type || 'fact',
        scope: item.scope || item.mem?.scope || '',
        reason_code: classifyReasonCode(item.reason),
        reason: String(item.reason || '').trim().slice(0, 120),
        snippet: String(item.content || item.mem?.content || '').trim().slice(0, 60)
    }));

    const sceneSnap = snap.sceneSnapshot || stateScene || {};
    return {
        scene_before: {
            location: String(sceneSnap.location || '').trim().slice(0, 60),
            time: String(sceneSnap.time || '').trim().slice(0, 60),
            action: String(sceneSnap.action || '').trim().slice(0, 60),
            tension: String(sceneSnap.tension || '').trim().slice(0, 60),
            unresolved: String(sceneSnap.unresolved || '').trim().slice(0, 60)
        },
        inject: {
            enabled: snap.enabled !== false,
            mode: String(snap.mode || 'async').slice(0, 20),
            template: String(snap.template || 'standard').slice(0, 20),
            fusion_method: String(snap.fusionMethod || 'linear').slice(0, 20),
            position_text: String(snap.positionText || '').slice(0, 40),
            total_tokens: Math.max(0, Math.round(Number(snap.totalInjectedTokens) || 0)),
            scene_tokens: Math.max(0, Math.round(Number(snap.sceneTokenCost) || 0)),
            budget_max: Math.max(0, Math.round(Number(snap.maxTotalTokens) || 450)),
            budget_remaining: Math.max(0, Math.round(Number(snap.budgetRemaining) || 0)),
            sync_protocol: Boolean(snap.syncProtocolIncluded),
            recalled,
            suppressed
        }
    };
}

/**
 * 获取规整后的当前会话生成痕迹数组 (只读深拷贝)
 */
export function getGenerationTraces(stateOverride = null) {
    const s = stateOverride || getState();
    return safeClone(normalizeGenerationTraces(s?.generation_traces || []));
}

/**
 * 获取当前会话内存缓存的完整注入提示词原文 (刷新页面后返回 null)
 */
export function getTraceFullPrompt(traceId) {
    if (!traceId || typeof traceId !== 'string') return null;
    return ephemeralPromptMap.get(traceId) ?? null;
}

/**
 * 清空当前会话的生成痕迹记录
 */
export function clearGenerationTraces() {
    ephemeralPromptMap.clear();
    batchUpdate(() => {
        const s = getState();
        if (s) s.generation_traces = [];
    });
    return true;
}

/**
 * 记录一次提示词注入阶段生成痕迹
 *
 * 规则：
 * - 普通触发 (normal) 若与上一条同楼层、同为 normal、仍处于 pending 且间隔 <= 2500ms，则原地合并刷新注入快照，避免同轮钩子重复建节点；
 * - Swipe / Regenerate 与同楼层首个锚点建立 `branch_of` 并共享 `parent_id`，构成平行分叉；
 * - 持久化采用静默模式 (saveCurrentState({ silent: true }))，绝不递归触发 onStateChange 注入钩子，也不推进 content_revision。
 */
export function recordInjectionTrace(snapshot, options = {}) {
    const state = getState();
    if (!state) return null;
    if (!Array.isArray(state.generation_traces)) {
        state.generation_traces = [];
    }

    const triggerType = ['normal', 'regenerate', 'swipe', 'continue', 'manual_digest', 'sync_tag'].includes(options.triggerType)
        ? options.triggerType
        : 'normal';
    const floorVal = Number(options.floor);
    const floor = Number.isFinite(floorVal) && floorVal >= 0 ? Math.floor(floorVal) : 0;
    const messageId = Number.isInteger(options.messageId) && options.messageId >= 0 ? options.messageId : null;
    const swipeId = Number.isInteger(options.swipeId) && options.swipeId >= 0 ? options.swipeId : null;
    const wokenIds = Array.isArray(options.wokenIds)
        ? Array.from(new Set(options.wokenIds.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())))
        : [];
    const persist = options.persist !== false;

    const traces = state.generation_traces;
    const prev = traces.length > 0 ? traces[traces.length - 1] : null;
    const mapped = mapSnapshotInject(snapshot, state.scene);
    const pov = String(snapshot?.generatingEntity || '未知').trim().slice(0, 40) || '未知';
    const inScene = Array.isArray(snapshot?.inSceneCharacters)
        ? snapshot.inSceneCharacters.filter(x => typeof x === 'string' && x.trim()).slice(0, 12).map(x => x.trim().slice(0, 40))
        : [];

    const nowIso = new Date().toISOString();
    const prevTs = prev ? Date.parse(prev.timestamp) : NaN;
    const canCoalesce = triggerType === 'normal'
        && prev
        && prev.floor === floor
        && prev.trigger_type === 'normal'
        && prev.digest?.status === 'pending'
        && Number.isFinite(prevTs)
        && (Date.now() - prevTs) <= 2500;

    let targetId;
    if (canCoalesce) {
        prev.timestamp = nowIso;
        if (messageId !== null) prev.message_id = messageId;
        if (swipeId !== null) prev.swipe_id = swipeId;
        prev.pov = pov;
        prev.in_scene = inScene;
        prev.scene_before = mapped.scene_before;
        prev.inject = mapped.inject;
        const mergedWoken = Array.from(new Set([...(prev.mutations?.woken || []), ...wokenIds]));
        if (!prev.mutations || typeof prev.mutations !== 'object') {
            prev.mutations = { added: [], merged: [], lifecycle: [], superseded: [], woken: mergedWoken, slept: [], scene_diff: [], rejections_count: 0, downgrades_count: 0, rejections: [], downgrades: [] };
        } else {
            prev.mutations.woken = mergedWoken;
        }
        targetId = prev.id;
    } else {
        const seq = (Number(prev?.seq) || 0) + 1;
        targetId = `tr-${seq}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

        let parentId = prev ? prev.id : null;
        let branchOf = null;
        if (triggerType === 'swipe' || triggerType === 'regenerate') {
            const sameFloorAnchor = traces.find(t => t.floor === floor);
            if (sameFloorAnchor) {
                branchOf = sameFloorAnchor.id;
                parentId = sameFloorAnchor.parent_id ?? null;
            }
        }

        const record = {
            id: targetId,
            seq,
            timestamp: nowIso,
            trigger_type: triggerType,
            floor,
            message_id: messageId,
            swipe_id: swipeId,
            parent_id: parentId,
            branch_of: branchOf,
            pov,
            in_scene: inScene,
            scene_before: mapped.scene_before,
            inject: mapped.inject,
            digest: {
                status: 'pending',
                mode: mapped.inject.mode,
                provider: null,
                model: null,
                fallback_reason: null,
                duration_ms: null,
                summary: '',
                error: null
            },
            mutations: {
                added: [],
                merged: [],
                lifecycle: [],
                superseded: [],
                woken: wokenIds,
                slept: [],
                scene_diff: [],
                rejections_count: 0,
                downgrades_count: 0,
                rejections: [],
                downgrades: []
            }
        };
        traces.push(record);
    }

    state.generation_traces = normalizeGenerationTraces(traces);
    if (snapshot?.fullPromptBlock) {
        rememberEphemeralPrompt(targetId, snapshot.fullPromptBlock);
    }

    if (persist) {
        try {
            saveCurrentState({ silent: true });
        } catch (err) {
            console.warn(`[${MODULE_NAME}] [Trace] 静默保存注入痕迹失败:`, err);
        }
    }

    return targetId;
}

/**
 * 将提炼网络执行结果与状态写回 Diff 挂载到匹配的 Trace 节点上
 */
export function attachDigestTrace(update = {}, options = {}) {
    const state = getState();
    if (!state) return null;
    if (!Array.isArray(state.generation_traces)) {
        state.generation_traces = [];
    }

    const traces = state.generation_traces;
    const floorVal = Number(options.floor);
    const hasFloor = Number.isFinite(floorVal) && floorVal >= 0;
    const floor = hasFloor ? Math.floor(floorVal) : null;
    const createIfMissing = options.createIfMissing || 'auto';

    let target = null;
    if (createIfMissing !== 'always') {
        // 先找精确同楼层的 pending 节点
        if (floor !== null) {
            for (let i = traces.length - 1; i >= 0; i--) {
                if (traces[i]?.digest?.status === 'pending' && traces[i].floor === floor) {
                    target = traces[i];
                    break;
                }
            }
        }
        // 再找 1 轮误差内的 pending 节点 (兼容消息计数与提炼轮次边界差)
        if (!target) {
            for (let i = traces.length - 1; i >= 0; i--) {
                const candidate = traces[i];
                if (candidate?.digest?.status === 'pending' && (floor === null || Math.abs((candidate.floor || 0) - floor) <= 1)) {
                    target = candidate;
                    break;
                }
            }
        }
    }

    if (!target && update.status === 'skipped') {
        return null;
    }

    if (!target) {
        const prev = traces.length > 0 ? traces[traces.length - 1] : null;
        const seq = (Number(prev?.seq) || 0) + 1;
        const id = `tr-${seq}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const resolvedTrigger = options.triggerType || (update.mode === 'sync' ? 'sync_tag' : 'manual_digest');
        target = {
            id,
            seq,
            timestamp: new Date().toISOString(),
            trigger_type: resolvedTrigger,
            floor: floor ?? (Number(state.last_digest_floor) || 0),
            message_id: null,
            swipe_id: null,
            parent_id: prev ? prev.id : null,
            branch_of: null,
            pov: '未知',
            in_scene: Array.isArray(state.scene?.in_scene_characters) ? state.scene.in_scene_characters.slice(0, 12) : [],
            scene_before: {
                location: String(state.scene?.location || '').slice(0, 60),
                time: String(state.scene?.time || '').slice(0, 60),
                action: String(state.scene?.action || '').slice(0, 60),
                tension: String(state.scene?.tension || '').slice(0, 60),
                unresolved: String(state.scene?.unresolved || '').slice(0, 60)
            },
            inject: {
                enabled: true,
                mode: String(update.mode || 'async').slice(0, 20),
                template: 'standard',
                fusion_method: 'linear',
                position_text: '',
                total_tokens: 0,
                scene_tokens: 0,
                budget_max: 450,
                budget_remaining: 0,
                sync_protocol: false,
                recalled: [],
                suppressed: []
            },
            digest: {
                status: 'pending',
                mode: String(update.mode || 'async').slice(0, 20),
                provider: null,
                model: null,
                fallback_reason: null,
                duration_ms: null,
                summary: '',
                error: null
            },
            mutations: {
                added: [],
                merged: [],
                lifecycle: [],
                superseded: [],
                woken: [],
                slept: [],
                scene_diff: [],
                rejections_count: 0,
                downgrades_count: 0,
                rejections: [],
                downgrades: []
            }
        };
        traces.push(target);
    }

    const prevDigest = target.digest || {};
    target.digest = {
        status: update.status || prevDigest.status || 'success',
        mode: update.mode !== undefined ? update.mode : (prevDigest.mode || 'async'),
        provider: update.provider !== undefined ? update.provider : (prevDigest.provider ?? null),
        model: update.model !== undefined ? update.model : (prevDigest.model ?? null),
        fallback_reason: update.fallback_reason !== undefined ? update.fallback_reason : (prevDigest.fallback_reason ?? null),
        duration_ms: update.duration_ms !== undefined ? update.duration_ms : (prevDigest.duration_ms ?? null),
        summary: update.summary !== undefined ? update.summary : (prevDigest.summary || ''),
        error: update.error !== undefined ? update.error : (prevDigest.error ?? null)
    };

    const incomingMut = (update.mutations && typeof update.mutations === 'object') ? update.mutations : {};
    const prevMut = target.mutations || {};
    const rejections = Array.isArray(incomingMut.rejections) ? incomingMut.rejections : (prevMut.rejections || []);
    const downgrades = Array.isArray(incomingMut.downgrades) ? incomingMut.downgrades : (prevMut.downgrades || []);
    const prevWoken = Array.isArray(prevMut.woken) ? prevMut.woken : [];
    const nextWoken = Array.isArray(incomingMut.woken) ? incomingMut.woken : [];

    target.mutations = {
        added: Array.isArray(incomingMut.added) ? incomingMut.added : (prevMut.added || []),
        merged: Array.isArray(incomingMut.merged) ? incomingMut.merged : (prevMut.merged || []),
        lifecycle: Array.isArray(incomingMut.lifecycle) ? incomingMut.lifecycle : (prevMut.lifecycle || []),
        superseded: Array.isArray(incomingMut.superseded) ? incomingMut.superseded : (prevMut.superseded || []),
        woken: Array.from(new Set([...prevWoken, ...nextWoken])),
        slept: Array.isArray(incomingMut.slept) ? incomingMut.slept : (prevMut.slept || []),
        scene_diff: Array.isArray(incomingMut.scene_diff) ? incomingMut.scene_diff : (prevMut.scene_diff || []),
        rejections_count: rejections.length,
        downgrades_count: downgrades.length,
        rejections,
        downgrades
    };

    const targetId = target.id;
    state.generation_traces = normalizeGenerationTraces(traces);

    if (options.persist === true) {
        try {
            saveCurrentState({ silent: true });
        } catch (err) {
            console.warn(`[${MODULE_NAME}] [Trace] 静默保存提炼痕迹失败:`, err);
        }
    }

    return targetId;
}

function classifyTraceHealth(t) {
    if (t.digest?.status === 'error') return 'error';
    const hasWarn = Boolean(
        t.digest?.fallback_reason
        || (t.mutations?.rejections_count || 0) > 0
        || (t.mutations?.downgrades_count || 0) > 0
        || (t.inject?.suppressed || []).some(s => s.reason_code === 'budget')
    );
    if (hasWarn) return 'warn';
    const hasOk = Boolean(
        t.digest?.status === 'success'
        || (t.mutations?.added?.length || 0) > 0
        || (t.mutations?.merged?.length || 0) > 0
        || (t.inject?.recalled?.length || 0) > 0
    );
    return hasOk ? 'ok' : 'idle';
}

function hasAnyMutations(t) {
    const m = t.mutations || {};
    return Boolean(
        (m.added?.length || 0)
        + (m.merged?.length || 0)
        + (m.lifecycle?.length || 0)
        + (m.superseded?.length || 0)
        + (m.woken?.length || 0)
        + (m.slept?.length || 0)
        + (m.scene_diff?.length || 0)
    );
}

/**
 * 基于生成痕迹序列构建交互有向无环图 (DAG + 跨轮记忆因果边 + 记忆演化索引)
 * 纯函数计算，零副作用
 */
export function buildTraceGraph(tracesInput = null, options = {}) {
    const allTraces = normalizeGenerationTraces(
        Array.isArray(tracesInput) ? tracesInput : (getState()?.generation_traces || [])
    );
    const traceById = new Map(allTraces.map(t => [t.id, t]));
    const filterMode = ['all', 'issues', 'branches', 'mutations'].includes(options.filterMode)
        ? options.filterMode
        : 'all';
    const focusMemoryId = (typeof options.focusMemoryId === 'string' && options.focusMemoryId.trim())
        ? options.focusMemoryId.trim()
        : null;

    // 1. 计算二维网格坐标 (col, lane) 与健康度
    const posMap = new Map();
    const colMaxLane = new Map();
    const healthMap = new Map();
    let nextCol = 0;

    for (const t of allTraces) {
        let col;
        let lane;
        if (t.branch_of && posMap.has(t.branch_of)) {
            col = posMap.get(t.branch_of).col;
            lane = (colMaxLane.get(col) ?? 0) + 1;
            colMaxLane.set(col, lane);
        } else {
            col = nextCol++;
            lane = 0;
            colMaxLane.set(col, Math.max(colMaxLane.get(col) ?? 0, 0));
        }
        posMap.set(t.id, { col, lane });
        healthMap.set(t.id, classifyTraceHealth(t));
    }

    // 2. 构建记忆跨轮索引与因果边
    const memoryIndex = {};
    const birthTrace = new Map();       // memId -> traceId
    const earliestTouchTrace = new Map(); // memId -> traceId
    const lastRecallTrace = new Map();  // memId -> traceId
    const rawEdges = [];
    const seenEdgeKeys = new Set();

    const addEdge = (edge) => {
        const key = `${edge.kind}|${edge.from}|${edge.to}|${edge.memoryId || ''}|${edge.relation || ''}`;
        if (!seenEdgeKeys.has(key)) {
            seenEdgeKeys.add(key);
            rawEdges.push({
                id: `e-${rawEdges.length + 1}`,
                ...edge
            });
        }
    };

    const touchMemoryIndex = (memId, meta, eventEntry) => {
        if (!memId) return;
        if (!memoryIndex[memId]) {
            memoryIndex[memId] = {
                id: memId,
                snippet: meta?.snippet || '',
                type: meta?.type || 'fact',
                scope: meta?.scope || '',
                events: []
            };
        } else {
            if (!memoryIndex[memId].snippet && meta?.snippet) memoryIndex[memId].snippet = meta.snippet;
            if (!memoryIndex[memId].scope && meta?.scope) memoryIndex[memId].scope = meta.scope;
        }
        memoryIndex[memId].events.push(eventEntry);
        if (!earliestTouchTrace.has(memId)) {
            earliestTouchTrace.set(memId, eventEntry.traceId);
        }
    };

    for (const t of allTraces) {
        if (t.parent_id && traceById.has(t.parent_id)) {
            addEdge({ kind: 'timeline', from: t.parent_id, to: t.id });
        }
        if (t.branch_of && traceById.has(t.branch_of)) {
            addEdge({ kind: 'branch', from: t.branch_of, to: t.id, label: t.trigger_type });
        }

        const wokenSet = new Set(t.mutations?.woken || []);
        for (const r of (t.inject?.recalled || [])) {
            const role = (r.tier === 'woken' || wokenSet.has(r.id)) ? 'woken' : 'recalled';
            const detail = role === 'woken'
                ? '从休眠中唤醒并注入'
                : `${r.tier} 注入 (${r.tokens} tok${r.score !== null ? `, 分:${r.score}` : ''})`;
            touchMemoryIndex(r.id, r, { traceId: t.id, seq: t.seq, floor: t.floor, role, detail });

            const bId = birthTrace.get(r.id);
            if (bId && bId !== t.id) {
                addEdge({ kind: 'memory_causal', from: bId, to: t.id, memoryId: r.id, relation: 'born_to_recall' });
            }
            lastRecallTrace.set(r.id, t.id);
        }

        for (const wid of wokenSet) {
            if (!(t.inject?.recalled || []).some(r => r.id === wid)) {
                touchMemoryIndex(wid, null, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'woken', detail: '休眠唤醒' });
                const bId = birthTrace.get(wid);
                if (bId && bId !== t.id) {
                    addEdge({ kind: 'memory_causal', from: bId, to: t.id, memoryId: wid, relation: 'born_to_recall' });
                }
                lastRecallTrace.set(wid, t.id);
            }
        }

        for (const s of (t.inject?.suppressed || [])) {
            touchMemoryIndex(s.id, s, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'suppressed', detail: s.reason || s.reason_code });
            const bId = birthTrace.get(s.id);
            if (bId && bId !== t.id) {
                addEdge({ kind: 'memory_causal', from: bId, to: t.id, memoryId: s.id, relation: 'born_to_suppress' });
            }
        }

        for (const a of (t.mutations?.added || [])) {
            touchMemoryIndex(a.id, a, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'added', detail: '新增沉淀入库' });
            if (!birthTrace.has(a.id)) birthTrace.set(a.id, t.id);
        }

        for (const m of (t.mutations?.merged || [])) {
            touchMemoryIndex(m.id, m, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'merged', detail: '保守融合丰富触发词' });
            const lrId = lastRecallTrace.get(m.id);
            const bId = birthTrace.get(m.id);
            if (lrId && lrId !== t.id) {
                addEdge({ kind: 'memory_causal', from: lrId, to: t.id, memoryId: m.id, relation: 'recall_to_mutate' });
            } else if (bId && bId !== t.id) {
                addEdge({ kind: 'memory_causal', from: bId, to: t.id, memoryId: m.id, relation: 'born_to_mutate' });
            }
            if (!birthTrace.has(m.id)) birthTrace.set(m.id, t.id);
        }

        for (const lc of (t.mutations?.lifecycle || [])) {
            touchMemoryIndex(lc.id, { snippet: lc.snippet }, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'lifecycle', detail: `${lc.from} -> ${lc.to}` });
            const lrId = lastRecallTrace.get(lc.id);
            const bId = birthTrace.get(lc.id);
            if (lrId && lrId !== t.id) {
                addEdge({ kind: 'memory_causal', from: lrId, to: t.id, memoryId: lc.id, relation: 'recall_to_mutate' });
            } else if (bId && bId !== t.id) {
                addEdge({ kind: 'memory_causal', from: bId, to: t.id, memoryId: lc.id, relation: 'born_to_mutate' });
            }
        }

        for (const sid of (t.mutations?.slept || [])) {
            touchMemoryIndex(sid, null, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'slept', detail: '超过沉睡阈值转入休眠' });
            const lrId = lastRecallTrace.get(sid);
            const bId = birthTrace.get(sid);
            if (lrId && lrId !== t.id) {
                addEdge({ kind: 'memory_causal', from: lrId, to: t.id, memoryId: sid, relation: 'recall_to_mutate' });
            } else if (bId && bId !== t.id) {
                addEdge({ kind: 'memory_causal', from: bId, to: t.id, memoryId: sid, relation: 'born_to_mutate' });
            }
        }

        for (const sp of (t.mutations?.superseded || [])) {
            const originId = birthTrace.get(sp.old_id) || earliestTouchTrace.get(sp.old_id);
            touchMemoryIndex(sp.old_id, null, { traceId: t.id, seq: t.seq, floor: t.floor, role: 'superseded', detail: `被 ${sp.new_id} 取代` });
            if (originId && originId !== t.id) {
                addEdge({ kind: 'memory_causal', from: originId, to: t.id, memoryId: sp.old_id, relation: 'supersede' });
            }
            if (!birthTrace.has(sp.new_id)) birthTrace.set(sp.new_id, t.id);
        }
    }

    // 3. 过滤视图与记忆因果高亮
    const branchedAnchorIds = new Set(allTraces.filter(t => t.branch_of).map(t => t.branch_of));
    const filteredTraces = allTraces.filter(t => {
        if (filterMode === 'issues') {
            const h = healthMap.get(t.id);
            return h === 'error' || h === 'warn';
        }
        if (filterMode === 'branches') {
            return Boolean(t.branch_of) || branchedAnchorIds.has(t.id);
        }
        if (filterMode === 'mutations') {
            return hasAnyMutations(t);
        }
        return true;
    });

    const visibleIdSet = new Set(filteredTraces.map(t => t.id));
    const focusedTraceIds = new Set();
    if (focusMemoryId) {
        for (const ev of (memoryIndex[focusMemoryId]?.events || [])) {
            focusedTraceIds.add(ev.traceId);
        }
        for (const e of rawEdges) {
            if (e.kind === 'memory_causal' && e.memoryId === focusMemoryId) {
                focusedTraceIds.add(e.from);
                focusedTraceIds.add(e.to);
            }
        }
    }

    const nodes = filteredTraces.map(t => {
        const pos = posMap.get(t.id) || { col: 0, lane: 0 };
        const health = healthMap.get(t.id) || 'idle';
        const isFocused = focusMemoryId ? focusedTraceIds.has(t.id) : false;
        const isDimmed = Boolean(focusMemoryId && !isFocused);
        return {
            id: t.id,
            seq: t.seq,
            floor: t.floor,
            trigger_type: t.trigger_type,
            col: pos.col,
            lane: pos.lane,
            health,
            focused: isFocused,
            dimmed: isDimmed,
            trace: t
        };
    });

    const edges = rawEdges
        .filter(e => visibleIdSet.has(e.from) && visibleIdSet.has(e.to))
        .map(e => {
            if (!focusMemoryId) {
                return { ...e, focused: false, dimmed: false };
            }
            const isCausalMatch = e.kind === 'memory_causal' && e.memoryId === focusMemoryId;
            const isLinkMatch = e.kind !== 'memory_causal' && focusedTraceIds.has(e.from) && focusedTraceIds.has(e.to);
            const focused = isCausalMatch || isLinkMatch;
            return { ...e, focused, dimmed: !focused };
        });

    // 4. 聚合统计指标
    const totalTokensSum = allTraces.reduce((sum, t) => sum + (t.inject?.total_tokens || 0), 0);
    const stats = {
        totalTraces: allTraces.length,
        branchCount: allTraces.filter(t => Boolean(t.branch_of)).length,
        issueCount: allTraces.filter(t => {
            const h = healthMap.get(t.id);
            return h === 'error' || h === 'warn';
        }).length,
        fallbackCount: allTraces.filter(t => Boolean(t.digest?.fallback_reason)).length,
        errorCount: allTraces.filter(t => t.digest?.status === 'error').length,
        avgTokens: allTraces.length > 0 ? Math.round(totalTokensSum / allTraces.length) : 0,
        totalAdded: allTraces.reduce((sum, t) => sum + (t.mutations?.added?.length || 0), 0),
        totalMerged: allTraces.reduce((sum, t) => sum + (t.mutations?.merged?.length || 0), 0),
        totalLifecycle: allTraces.reduce((sum, t) => sum + (t.mutations?.lifecycle?.length || 0), 0),
        uniqueMemoriesTouched: Object.keys(memoryIndex).length
    };

    return {
        nodes,
        edges,
        memoryIndex,
        stats,
        focusMemoryId,
        filterMode
    };
}

/**
 * 导出脱敏生成痕迹诊断数据包 (严禁包含 API Key 等敏感凭据)
 */
export function exportTracePackage(tracesInput = null, context = null) {
    const traces = normalizeGenerationTraces(
        Array.isArray(tracesInput) ? tracesInput : (getState()?.generation_traces || [])
    );
    const graph = buildTraceGraph(traces);
    const c = context || (typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null);

    return {
        plugin: MODULE_NAME,
        version: EXTENSION_VERSION,
        exported_at: new Date().toISOString(),
        chat_id: c?.chatId || getCurrentChatId(c) || '',
        character_name: c?.name2 || 'Character',
        stats: graph.stats,
        traces,
        graph: {
            nodes: graph.nodes.map(n => ({
                id: n.id,
                seq: n.seq,
                floor: n.floor,
                trigger_type: n.trigger_type,
                col: n.col,
                lane: n.lane,
                health: n.health
            })),
            edges: graph.edges
        },
        memory_index: graph.memoryIndex
    };
}

function safeMermaidLabel(str) {
    return String(str ?? '')
        .replace(/[\r\n]+/g, ' / ')
        .replace(/["`<>]/g, "'")
        .replace(/\[/g, '(')
        .replace(/\]/g, ')')
        .replace(/\{/g, '(')
        .replace(/\}/g, ')')
        .trim();
}

/**
 * 导出合法 Mermaid `flowchart LR` 图谱文本 (零 HTML 标签、严格引号与括号转义)
 */
export function formatTraceGraphMermaid(tracesInput = null, options = {}) {
    const traces = normalizeGenerationTraces(
        Array.isArray(tracesInput) ? tracesInput : (getState()?.generation_traces || [])
    );
    if (traces.length === 0) {
        return 'flowchart LR\n    empty["暂无生成痕迹记录"]';
    }

    const graph = buildTraceGraph(traces, options);
    const idToMermaid = new Map();
    const lines = ['flowchart LR'];

    for (const node of graph.nodes) {
        const t = node.trace;
        const mId = `tr_${t.seq}`;
        idToMermaid.set(t.id, mId);
        const digestState = t.digest?.fallback_reason
            ? `${t.digest.status}/fallback`
            : (t.digest?.status || 'pending');
        const label = safeMermaidLabel(`#${t.seq} F${t.floor} · ${t.trigger_type} · ${t.pov} · ${t.inject.total_tokens}T · ${digestState}`);
        lines.push(`    ${mId}["${label}"]`);
    }

    for (const e of graph.edges) {
        const fromId = idToMermaid.get(e.from);
        const toId = idToMermaid.get(e.to);
        if (!fromId || !toId) continue;

        if (e.kind === 'timeline') {
            lines.push(`    ${fromId} --> ${toId}`);
        } else if (e.kind === 'branch') {
            lines.push(`    ${fromId} -.->|"${safeMermaidLabel(e.label || 'branch')}"| ${toId}`);
        } else if (e.kind === 'memory_causal' && options.includeCausality !== false) {
            if (options.focusMemoryId && e.memoryId !== options.focusMemoryId) continue;
            lines.push(`    ${fromId} ==>|"${safeMermaidLabel(`${e.memoryId} ${e.relation}`)}"| ${toId}`);
        }
    }

    return lines.join('\n');
}
