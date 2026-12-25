/**
 * ST-Persistent-Memory - 底层通用深拷贝与数据结构规范化工具 (Normalizers, v0.1.60)
 * 职责：
 * 1. 无状态深拷贝 (safeClone)
 * 2. 世界书关联引用校验与防原型污染净化 (sanitizeLorebookRef)
 * 3. L0 现场状态与历史时光机栈规范化 (normalizeSceneState, normalizeSceneHistory)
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
