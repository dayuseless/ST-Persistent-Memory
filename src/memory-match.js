/**
 * 记忆文本匹配、否定对立检测、复活门禁与取代链接模块 (Memory Match, v0.1.60)
 *
 * 职责：
 * 1. 字符 Bigram Dice 文本相似度计算 (calculateTextSimilarity)
 * 2. 中英文否定立场对立检测 (hasNegationWord) 与知情集合等价判定 (areSetsEqual)
 * 3. 已退役条目复活门禁检测与墓碑摘要前缀兼容 (findDormantResurrectCandidate)
 * 4. 取代关系双向指针建立与冲突保护 (linkSupersedes)
 */

import { MEMORY_LIFECYCLE, MEMORY_TYPES, MEMORY_SCOPE } from './config.js';

/**
 * 归一化双文本相似度 [0.0, 1.0]
 */
export function calculateTextSimilarity(str1, str2) {
    if (!str1 || !str2) return 0;
    if (str1 === str2) return 1.0;
    const s1 = String(str1).toLowerCase().replace(/\s+/g, '');
    const s2 = String(str2).toLowerCase().replace(/\s+/g, '');
    if (s1 === s2) return 1.0;

    // 包含关系加权 (严格夹紧在 1.0 以内)
    if (s1.includes(s2) || s2.includes(s1)) {
        const ratio = Math.min(s1.length, s2.length) / Math.max(s1.length, s2.length);
        return Math.min(1.0, ratio * 0.7 + 0.25);
    }

    const set1 = new Set();
    for (let i = 0; i < s1.length - 1; i++) set1.add(s1.slice(i, i + 2));
    const set2 = new Set();
    for (let i = 0; i < s2.length - 1; i++) set2.add(s2.slice(i, i + 2));

    if (set1.size === 0 || set2.size === 0) return 0;

    let intersection = 0;
    for (const item of set1) {
        if (set2.has(item)) intersection++;
    }

    const dice = (2 * intersection) / (set1.size + set2.size);
    return Math.max(0.0, Math.min(1.0, dice));
}

export function hasNegationWord(text) {
    if (!text || typeof text !== 'string') return false;
    const s = text.toLowerCase();
    // P2 改进：英文单词边界精准匹配 (避免 notable, nobody, normal 等误判)
    if (/\b(not|never|no|deny|denies|denied|refuse|refuses|refused|cannot|can't|won't|don't|didn't|isn't|aren't)\b/i.test(s)) {
        return true;
    }
    // 中文：排除常见非否定虚词“不仅”、“不只”、“不断”等，匹配真正否定动词/形容词组合
    const cleanedZh = s.replace(/不仅|不只|不单|不断|不愧|不懈|无微不至|无所不在|无论/g, '');
    const zhNegationRegex = /(?:[不没未非别无莫弗])[\u4e00-\u9fa5]/;
    return zhNegationRegex.test(cleanedZh);
}

export function areSetsEqual(arr1, arr2) {
    const s1 = new Set(Array.isArray(arr1) ? arr1 : []);
    const s2 = new Set(Array.isArray(arr2) ? arr2 : []);
    if (s1.size !== s2.size) return false;
    for (const item of s1) {
        if (!s2.has(item)) return false;
    }
    return true;
}

/**
 * 复活阻断阈值：候选与已退役旧条目的相似度达到它，且候选未声明取代该条时，
 * 视为"把退役事实换个说法又塞回来"，不得以新的 active 条目入库。
 */
const RESURRECT_SIMILARITY = 0.80;
const RESURRECT_BLOCKING_LIFECYCLES = new Set([
    MEMORY_LIFECYCLE.SUPERSEDED,
    MEMORY_LIFECYCLE.REFUTED
]);

/**
 * 复活比对时的类型族（内部使用）。
 *
 * fact 与 statement 描述的都是"已经发生过的事"，区别只在于它是叙述还是某人亲口说的，
 * 因此同一个事实在这两者之间改写时仍算同一件事 —— 否则模型把旧 statement 换成
 * fact 重写一遍，就能绕开复活门禁（合并也会因"类型不一致"跳过，两边都不管）。
 * inference（主观推测）单独成族，保护认知演变轨迹；todo 同理。
 */
const RESURRECT_TYPE_FAMILY = new Map([
    [MEMORY_TYPES.FACT, 'assertion'],
    [MEMORY_TYPES.STATEMENT, 'assertion']
]);

function areResurrectComparableTypes(a, b) {
    if (a === b) return true;
    const fa = RESURRECT_TYPE_FAMILY.get(a);
    const fb = RESURRECT_TYPE_FAMILY.get(b);
    return Boolean(fa) && fa === fb;
}

/**
 * 取用于复活相似度比对的历史文本（内部使用）。
 *
 * 墓碑条目的 content 在归档清理时会被改写成 `[已归档结项: 前30字]`，
 * 直接拿它比对会把相似度系统性拉低，让门禁对已归档的旧事实失效。
 * 因此优先使用 content_digest（原文摘要），其次才是 content。
 *
 * @param {object} mem
 * @returns {string}
 */
function getResurrectComparisonText(mem) {
    if (!mem) return '';
    if (typeof mem.content_digest === 'string' && mem.content_digest.trim()) return mem.content_digest;
    return typeof mem.content === 'string' ? mem.content : '';
}

/**
 * 查找"已退役但仍与候选高度相似"的旧条目 (Dormant Resurrect Candidate)。
 *
 * 用途：在落库前挡住"被取代/被证伪的事实被重新提炼成一条全新条目"。
 * 注意这是纯文本判定，不依赖模型是否标注 supersedes；模型显式声明取代某条时，
 * 该条会被跳过（正规的换代路径）。
 *
 * @param {object} state - 记忆系统状态
 * @param {{content:string,type:string,scope:string,character?:string,known_by?:Array<string>,supersedes?:Array<string>}} candidate
 * @returns {object|null} 命中的旧条目（safeClone 前的原对象），没有则 null
 */
export function findDormantResurrectCandidate(state, candidate) {
    if (!state || !candidate || typeof candidate.content !== 'string' || !candidate.content.trim()) return null;
    const declared = new Set(
        Array.isArray(candidate.supersedes)
            ? candidate.supersedes.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim())
            : []
    );
    const scope = candidate.scope;
    const character = candidate.character || '';

    for (const existing of state.memories || []) {
        if (!existing || !RESURRECT_BLOCKING_LIFECYCLES.has(existing.lifecycle)) continue;
        if (declared.has(existing.id)) continue;                 // 正规换代：允许
        if (!areResurrectComparableTypes(existing.type, candidate.type)) continue; // 跨语义族不算同一事实
        if ((existing.scope || '') !== (scope || '')) continue;   // 跨权限范围不算复活
        if ((existing.character || '') !== character) continue;
        if (scope === MEMORY_SCOPE.SHARED && !areSetsEqual(existing.known_by, candidate.known_by || [])) continue;

        const comparisonText = getResurrectComparisonText(existing);
        let sim = calculateTextSimilarity(comparisonText, candidate.content);
        // 兼容 v0.1.58 已生成的 80 字墓碑摘要：旧数据无法还原完整原文，
        // 额外与候选的等长前缀比对，避免长原文在清理归档后再次绕过门禁。
        if (existing.is_tombstone && comparisonText && candidate.content.length > comparisonText.length) {
            sim = Math.max(sim, calculateTextSimilarity(
                comparisonText,
                candidate.content.slice(0, comparisonText.length)
            ));
        }
        if (sim >= RESURRECT_SIMILARITY) {
            return { ...existing, _resurrectSimilarity: sim };
        }
    }
    return null;
}

/**
 * 建立取代关系的双向指针（内部使用）。
 *
 * 输入：状态、新条目 ID、候选声明的旧条目 ID 列表。
 * 行为：仅当旧条目存在且不等于新条目时，写 old.superseded_by = newId 并把旧条目置为 superseded；
 *       返回真正建立成功的 ID 列表，供新条目记录 supersedes（保证双向一致）。
 * 输出：string[] 成功联通的旧条目 ID。
 */
export function linkSupersedes(s, newId, supersedes) {
    const linked = [];
    if (!newId || !Array.isArray(supersedes)) return linked;
    for (const oldId of supersedes) {
        if (typeof oldId !== 'string' || !oldId.trim() || oldId === newId) continue;
        const old = s.memories.find(m => m.id === oldId);
        if (!old) continue;
        // 已经被别的条目取代过：绝不改写指针。
        // 否则上一个后继会从这条链上脱落（它的 supersedes 还指着 old，而 old 已指向别人），
        // 血缘追溯在这里断掉，而且旧的 superseded_by 信息无法恢复。
        if (old.superseded_by && old.superseded_by !== newId) continue;
        old.superseded_by = newId;
        old.lifecycle = MEMORY_LIFECYCLE.SUPERSEDED;
        old.updated_at = new Date().toISOString();
        linked.push(oldId);
    }
    return linked;
}
