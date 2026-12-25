/**
 * ST-Persistent-Memory - 底层通用深拷贝与数据结构规范化工具 (Normalizers, v0.1.60)
 * 职责：
 * 1. 无状态深拷贝 (safeClone)
 * 2. 世界书关联引用校验与防原型污染净化 (sanitizeLorebookRef)
 * 3. L0 现场状态与历史时光机栈规范化 (normalizeSceneState, normalizeSceneHistory)
 * 4. 生成痕迹有界环规整 (normalizeGenerationTraces, MAX_GENERATION_TRACES = 40)
 *
 * 注意：本模块严禁依赖 state/store/lorebook/scene/migration，作为零内部依赖底层保持 DAG 无环结构。
 */

export const safeClone = (o) => (o == null ? o : (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o))));

/**
 * 校验并规范化世界书关联结构 (lorebook_ref)
 * 防止对象注入、原型污染与非安全字段，记录升格溯源 (P2-01)
 */
export function sanitizeLorebookRef(rawLb) {
    if (!rawLb || typeof rawLb !== 'object') return null;
    const entryName = typeof rawLb.entry_name === 'string' ? rawLb.entry_name.trim().slice(0, 80) : '';
    const bookName = typeof rawLb.book === 'string' ? rawLb.book.trim().slice(0, 80) : '';
    let uidVal = null;
    if (Number.isInteger(rawLb.entry_uid)) {
        uidVal = rawLb.entry_uid;
    } else if (rawLb.entry_uid !== null && rawLb.entry_uid !== undefined && !isNaN(Number(rawLb.entry_uid))) {
        uidVal = Number(rawLb.entry_uid);
    }
    if (!entryName && uidVal === null) return null;

    const res = {
        book: bookName,
        entry_uid: uidVal,
        entry_name: entryName
    };
    if (rawLb.file_name && typeof rawLb.file_name === 'string') {
        res.file_name = rawLb.file_name.trim().slice(0, 80);
    }
    if (rawLb.promoted_from_scope && typeof rawLb.promoted_from_scope === 'string') {
        res.promoted_from_scope = rawLb.promoted_from_scope.trim();
    }
    if (rawLb.original_character && typeof rawLb.original_character === 'string') {
        res.original_character = rawLb.original_character.trim();
    }
    if (Array.isArray(rawLb.original_known_by)) {
        res.original_known_by = rawLb.original_known_by
            .filter(k => typeof k === 'string' && k.trim())
            .map(k => k.trim());
    }
    return res;
}

/**
 * 严格校验并规范化现场状态对象 (防外部导入或脏数据注入，P1-02)
 * @param {object} rawScene - 待校验的原始场景数据
 * @param {object|null} fallbackScene - 继承底模
 * @returns {object} 规范化后的纯净场景对象
 */
export function normalizeSceneState(rawScene, fallbackScene = null) {
    if (!rawScene || typeof rawScene !== 'object' || Array.isArray(rawScene)) {
        return fallbackScene ? safeClone(fallbackScene) : {
            scene_id: 'scene_init',
            location: '',
            time: '',
            action: '',
            tension: '',
            unresolved: '',
            in_scene_characters: undefined,
            updated_at: ''
        };
    }
    const base = fallbackScene || {};
    const cleanStr = (val, oldVal = '') => {
        if (typeof val === 'string') return val.trim();
        if (val === null || val === '') return '';
        if (val === undefined) return typeof oldVal === 'string' ? oldVal : '';
        return typeof oldVal === 'string' ? oldVal : '';
    };

    let cleanChars;
    if (Array.isArray(rawScene.in_scene_characters)) {
        cleanChars = Array.from(new Set(rawScene.in_scene_characters.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())));
    } else if (rawScene.in_scene_characters === null) {
        cleanChars = undefined; // 显式重置为未知
    } else if (rawScene.in_scene_characters === undefined) {
        cleanChars = base.in_scene_characters;
    } else {
        // P1-02 防御：外部传入非法类型 (如 string, object 等)，坚决拒绝伪装为未知放行，
        // 强制设为 [] (明确无人) 实现 Fail-Closed
        cleanChars = [];
    }

    return {
        scene_id: cleanStr(rawScene.scene_id, base.scene_id || 'scene_init'),
        location: cleanStr(rawScene.location, base.location),
        time: cleanStr(rawScene.time, base.time),
        action: cleanStr(rawScene.action, base.action),
        tension: cleanStr(rawScene.tension, base.tension),
        unresolved: cleanStr(rawScene.unresolved, base.unresolved),
        in_scene_characters: cleanChars,
        updated_at: typeof rawScene.updated_at === 'string' && rawScene.updated_at ? rawScene.updated_at : new Date().toISOString()
    };
}

/**
 * 校验并规范化现场快照历史时光机栈
 * @param {Array} rawHistory - 待校验的原始历史数组
 * @returns {Array} 规范化后的历史栈 (FIFO 限制最多 10 条)
 */
export function normalizeSceneHistory(rawHistory) {
    if (!Array.isArray(rawHistory)) return [];
    return rawHistory
        .filter(h => h && typeof h === 'object' && h.scene && typeof h.scene === 'object')
        .slice(-10)
        .map(h => ({
            timestamp: typeof h.timestamp === 'string' && h.timestamp ? h.timestamp : new Date().toISOString(),
            floor: Number(h.floor) || 0,
            reason: String(h.reason || '历史快照'),
            scene: normalizeSceneState(h.scene)
        }));
}

export const MAX_GENERATION_TRACES = 40;

const TRACE_TRIGGERS = new Set(['normal', 'regenerate', 'swipe', 'continue', 'manual_digest', 'sync_tag']);
const TRACE_TIERS = new Set(['pinned', 'triggered', 'warm', 'woken']);
const TRACE_REASON_CODES = new Set(['acl', 'witness', 'budget', 'threshold', 'lifecycle', 'dormant', 'superseded', 'tombstone', 'chapter', 'other']);
const TRACE_DIGEST_STATUSES = new Set(['pending', 'success', 'quiet', 'skipped', 'error']);

function clampStr(val, maxLen, fallback = '') {
    if (typeof val !== 'string') return fallback;
    const trimmed = val.trim();
    if (!trimmed) return fallback;
    return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampNullableStr(val, maxLen) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function toFiniteNumberOr(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
}

function toNullableFiniteNumber(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

function toIdList(arr, maxItems) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const v of arr) {
        const s = clampStr(typeof v === 'string' ? v : (v?.id || ''), 64);
        if (s && !seen.has(s)) {
            seen.add(s);
            out.push(s);
            if (out.length >= maxItems) break;
        }
    }
    return out;
}

function normalizeTraceMemoryRefs(arr, maxItems) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const id = clampStr(item.id, 64);
        if (!id) continue;
        out.push({
            id,
            type: clampStr(item.type, 20, 'fact'),
            scope: clampStr(item.scope, 20, ''),
            snippet: clampStr(item.snippet || item.content, 60)
        });
        if (out.length >= maxItems) break;
    }
    return out;
}

/**
 * 校验并规整生成痕迹数组 (有界保留最近 MAX_GENERATION_TRACES = 40 轮，防元数据膨胀与原型污染)
 * @param {Array} rawTraces
 * @returns {Array}
 */
export function normalizeGenerationTraces(rawTraces) {
    if (!Array.isArray(rawTraces)) return [];
    const valid = [];
    for (const raw of rawTraces) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const id = clampStr(raw.id, 64);
        if (!id) continue;

        const rawSceneBefore = (raw.scene_before && typeof raw.scene_before === 'object' && !Array.isArray(raw.scene_before))
            ? raw.scene_before
            : {};
        const rawInject = (raw.inject && typeof raw.inject === 'object' && !Array.isArray(raw.inject))
            ? raw.inject
            : {};
        const rawDigest = (raw.digest && typeof raw.digest === 'object' && !Array.isArray(raw.digest))
            ? raw.digest
            : {};
        const rawMut = (raw.mutations && typeof raw.mutations === 'object' && !Array.isArray(raw.mutations))
            ? raw.mutations
            : {};

        const recalled = [];
        if (Array.isArray(rawInject.recalled)) {
            for (const r of rawInject.recalled) {
                if (!r || typeof r !== 'object') continue;
                const rid = clampStr(r.id, 64);
                if (!rid) continue;
                const tier = TRACE_TIERS.has(r.tier) ? r.tier : 'triggered';
                recalled.push({
                    id: rid,
                    tier,
                    type: clampStr(r.type, 20, 'fact'),
                    scope: clampStr(r.scope, 20, ''),
                    tokens: Math.max(0, Math.round(toFiniteNumberOr(r.tokens, 0))),
                    score: toNullableFiniteNumber(r.score),
                    rrf_score: toNullableFiniteNumber(r.rrf_score),
                    semantic_rank: toNullableFiniteNumber(r.semantic_rank),
                    lexical_rank: toNullableFiniteNumber(r.lexical_rank),
                    snippet: clampStr(r.snippet || r.content, 60)
                });
                if (recalled.length >= 20) break;
            }
        }

        const suppressed = [];
        if (Array.isArray(rawInject.suppressed)) {
            for (const s of rawInject.suppressed) {
                if (!s || typeof s !== 'object') continue;
                const sid = clampStr(s.id, 64);
                if (!sid) continue;
                const reasonCode = TRACE_REASON_CODES.has(s.reason_code) ? s.reason_code : 'other';
                suppressed.push({
                    id: sid,
                    type: clampStr(s.type, 20, 'fact'),
                    scope: clampStr(s.scope, 20, ''),
                    reason_code: reasonCode,
                    reason: clampStr(s.reason, 120),
                    snippet: clampStr(s.snippet || s.content, 60)
                });
                if (suppressed.length >= 25) break;
            }
        }

        const lifecycle = [];
        if (Array.isArray(rawMut.lifecycle)) {
            for (const lc of rawMut.lifecycle) {
                if (!lc || typeof lc !== 'object') continue;
                const lid = clampStr(lc.id, 64);
                if (!lid) continue;
                lifecycle.push({
                    id: lid,
                    from: clampStr(lc.from, 20, 'active'),
                    to: clampStr(lc.to, 20, ''),
                    snippet: clampStr(lc.snippet, 60)
                });
                if (lifecycle.length >= 12) break;
            }
        }

        const superseded = [];
        if (Array.isArray(rawMut.superseded)) {
            for (const sp of rawMut.superseded) {
                if (!sp || typeof sp !== 'object') continue;
                const oldId = clampStr(sp.old_id, 64);
                const newId = clampStr(sp.new_id, 64);
                if (!oldId || !newId) continue;
                superseded.push({ old_id: oldId, new_id: newId });
                if (superseded.length >= 12) break;
            }
        }

        const sceneDiff = [];
        if (Array.isArray(rawMut.scene_diff)) {
            for (const sd of rawMut.scene_diff) {
                if (!sd || typeof sd !== 'object') continue;
                const field = clampStr(sd.field, 30);
                if (!field) continue;
                sceneDiff.push({
                    field,
                    before: clampStr(sd.before, 60),
                    after: clampStr(sd.after, 60)
                });
                if (sceneDiff.length >= 8) break;
            }
        }

        const rejections = [];
        if (Array.isArray(rawMut.rejections)) {
            for (const rj of rawMut.rejections) {
                if (!rj || typeof rj !== 'object') continue;
                rejections.push({
                    content: clampStr(rj.snippet || rj.content, 60),
                    reason: clampStr(rj.reason, 120),
                    scope: clampStr(rj.scope || rj.code, 40)
                });
                if (rejections.length >= 8) break;
            }
        }

        const downgrades = [];
        if (Array.isArray(rawMut.downgrades)) {
            for (const dg of rawMut.downgrades) {
                if (!dg || typeof dg !== 'object') continue;
                downgrades.push({
                    content: clampStr(dg.snippet || dg.content, 60),
                    reason: clampStr(dg.reason, 120),
                    from: clampStr(dg.from, 20),
                    to: clampStr(dg.to, 20)
                });
                if (downgrades.length >= 8) break;
            }
        }

        const rawInScene = Array.isArray(raw.in_scene)
            ? raw.in_scene.filter(x => typeof x === 'string' && x.trim()).slice(0, 12).map(x => clampStr(x, 40))
            : [];

        const seqVal = Number(raw.seq);
        const floorVal = Number(raw.floor);
        const msgIdVal = raw.message_id === null || raw.message_id === undefined ? null : Number(raw.message_id);
        const swipeIdVal = raw.swipe_id === null || raw.swipe_id === undefined ? null : Number(raw.swipe_id);

        valid.push({
            id,
            seq: Number.isSafeInteger(seqVal) && seqVal > 0 ? seqVal : (valid.length + 1),
            timestamp: clampStr(raw.timestamp, 40, new Date().toISOString()),
            trigger_type: TRACE_TRIGGERS.has(raw.trigger_type) ? raw.trigger_type : 'normal',
            floor: Number.isFinite(floorVal) && floorVal >= 0 ? Math.floor(floorVal) : 0,
            message_id: Number.isInteger(msgIdVal) && msgIdVal >= 0 ? msgIdVal : null,
            swipe_id: Number.isInteger(swipeIdVal) && swipeIdVal >= 0 ? swipeIdVal : null,
            parent_id: clampNullableStr(raw.parent_id, 64),
            branch_of: clampNullableStr(raw.branch_of, 64),
            pov: clampStr(raw.pov, 40, '未知'),
            in_scene: rawInScene,
            scene_before: {
                location: clampStr(rawSceneBefore.location, 60),
                time: clampStr(rawSceneBefore.time, 60),
                action: clampStr(rawSceneBefore.action, 60),
                tension: clampStr(rawSceneBefore.tension, 60),
                unresolved: clampStr(rawSceneBefore.unresolved, 60)
            },
            inject: {
                enabled: rawInject.enabled !== false,
                mode: clampStr(rawInject.mode, 20, 'async'),
                template: clampStr(rawInject.template, 20, 'standard'),
                fusion_method: clampStr(rawInject.fusion_method, 20, 'linear'),
                position_text: clampStr(rawInject.position_text, 40),
                total_tokens: Math.max(0, Math.round(toFiniteNumberOr(rawInject.total_tokens, 0))),
                scene_tokens: Math.max(0, Math.round(toFiniteNumberOr(rawInject.scene_tokens, 0))),
                budget_max: Math.max(0, Math.round(toFiniteNumberOr(rawInject.budget_max, 450))),
                budget_remaining: Math.max(0, Math.round(toFiniteNumberOr(rawInject.budget_remaining, 0))),
                sync_protocol: Boolean(rawInject.sync_protocol),
                recalled,
                suppressed
            },
            digest: {
                status: TRACE_DIGEST_STATUSES.has(rawDigest.status) ? rawDigest.status : 'pending',
                mode: clampStr(rawDigest.mode, 20),
                provider: clampNullableStr(rawDigest.provider, 40),
                model: clampNullableStr(rawDigest.model, 80),
                fallback_reason: clampNullableStr(rawDigest.fallback_reason, 120),
                duration_ms: toNullableFiniteNumber(rawDigest.duration_ms),
                summary: clampStr(rawDigest.summary, 160),
                error: clampNullableStr(rawDigest.error, 180)
            },
            mutations: {
                added: normalizeTraceMemoryRefs(rawMut.added, 12),
                merged: normalizeTraceMemoryRefs(rawMut.merged, 12),
                lifecycle,
                superseded,
                woken: toIdList(rawMut.woken, 20),
                slept: toIdList(rawMut.slept, 20),
                scene_diff: sceneDiff,
                rejections_count: Math.max(rejections.length, Math.round(toFiniteNumberOr(rawMut.rejections_count, rejections.length))),
                downgrades_count: Math.max(downgrades.length, Math.round(toFiniteNumberOr(rawMut.downgrades_count, downgrades.length))),
                rejections,
                downgrades
            }
        });
    }
    return valid.slice(-MAX_GENERATION_TRACES);
}
