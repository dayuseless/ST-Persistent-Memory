/**
 * 混合检索与 RRF 融合打分核心模块 (v0.1.60)
 *
 * 职责：
 * 1. 构造当前上下文的现场语义查询对象 (buildQueryContext)
 * 2. 经典混合加权检索打分 (calculateHybridMemoryScore)
 * 3. 双路原始分计算 (calculateRawLexicalScore / calculateRawSemanticScore)
 * 4. 倒数排名融合算法与候选重排序 (reciprocalRankFusion / rankCandidatesWithRRF)
 */

import {
    calculateBigramLexicalScore,
    cosineSimilarity,
    generateLocalEmbedding,
    getLocalFallbackVector,
    isEmbeddingDirty,
    tokenizeCjkBigram
} from './vector.js';

function semanticSimilarity(mem, query) {
    const remote = query.external;
    if (mem.embedding_provider === 'custom_api' && remote?.key && mem.embedding_model_key === remote.key &&
        mem.embedding?.length === remote.vector?.length && !isEmbeddingDirty(mem, 'custom_api')) {
        return cosineSimilarity(remote.vector, mem.embedding);
    }
    const vec = mem.embedding_provider !== 'custom_api' && Array.isArray(mem.embedding) &&
        mem.embedding.length === query.queryVector.length ? mem.embedding : getLocalFallbackVector(mem);
    return cosineSimilarity(query.queryVector, vec);
}

/**
 * 构建当前上下文的现场语义查询对象 (Query Context)
 */
export function buildQueryContext(c, scene, settings = {}) {
    const parts = [];

    // 1. 现场快照核心要素 (地点、动作焦点、即时气氛、悬念)
    if (scene && typeof scene === 'object') {
        if (scene.location) parts.push(`地点: ${scene.location}`);
        if (scene.action) parts.push(`动作: ${scene.action}`);
        if (scene.tension) parts.push(`气氛: ${scene.tension}`);
        if (scene.unresolved) parts.push(`焦点: ${scene.unresolved}`);
    }

    // 2. 最近消息轮次 (取最后 2 轮即时对话)
    if (c && Array.isArray(c.chat)) {
        const recent = c.chat.slice(-2);
        for (const msg of recent) {
            if (msg && msg.mes) {
                const sender = msg.name || (msg.is_user ? (c.name1 || '玩家') : (c.name2 || '角色'));
                parts.push(`${sender}: ${msg.mes}`);
            }
        }
    }

    const queryText = parts.join(' | ');

    // 词法匹配语料 (取最后 5 轮对话文本小写化)
    const scanCorpus = (c && Array.isArray(c.chat))
        ? c.chat.slice(-5).map(m => m.mes || '').join('\n').toLowerCase()
        : '';

    // 生成查询向量 (目前注入流程为同步执行，默认采用本地轻量向量引擎，确保零网络卡顿与秒级响应)
    const queryVector = queryText ? generateLocalEmbedding(queryText) : null;

    return {
        queryText,
        scanCorpus,
        queryVector
    };
}

/**
 * 核心混合检索打分算法 (Hybrid Lexical + Dense Retrieval Fusion)
 *
 * @param {object} mem 记忆对象
 * @param {object} queryContext 现场查询对象
 * @param {object} settings 插件配置
 * @returns {number} 归一化综合相关度得分 (0 表示未达阈值或未命中，>0 表示激活)
 */
export function calculateHybridMemoryScore(mem, queryContext, settings = {}) {
    if (!mem || !mem.content) return 0;

    const enabled = settings.semanticRetrievalEnabled !== false;
    const scanCorpus = queryContext?.scanCorpus || '';
    const queryVector = queryContext?.queryVector || null;

    // ─────────────────────────────────────────────
    // 1. 词法/关键词打分 (Lexical Matching)
    // ─────────────────────────────────────────────
    const keys = Array.isArray(mem.trigger_keys) ? mem.trigger_keys : [];
    let lexicalHits = 0;

    for (const k of keys) {
        if (!k) continue;
        const kStr = String(k).toLowerCase();
        if (scanCorpus.includes(kStr)) {
            lexicalHits += 2;
        } else if (kStr.length >= 2) {
            // Bigram 细粒度容错匹配 (仅针对 2 字及以上复合词，杜绝单字虚假触发)
            const keyTokens = tokenizeCjkBigram(kStr).filter(t => t.length >= 2);
            if (keyTokens.length > 0) {
                const hitCount = keyTokens.filter(t => scanCorpus.includes(t)).length;
                if (hitCount > 0) {
                    lexicalHits += Number((1.5 * (hitCount / keyTokens.length)).toFixed(2));
                }
            }
        }
    }

    // 若正文片段在对话中有明确子串吻合，额外累加词法分
    const memContentLower = mem.content.toLowerCase();
    if (scanCorpus && memContentLower.length >= 6) {
        const headPiece = memContentLower.slice(0, 12);
        if (scanCorpus.includes(headPiece)) {
            lexicalHits += 1.5;
        }
    }

    // 准则：对于未配置特定触发词的记忆 (keys 为空)，赋予基础保底词法分 1.0 (保持系统既有保底激活设计)
    const hasKeys = keys.length > 0;
    if (!hasKeys) {
        lexicalHits = Math.max(lexicalHits, 1.0);
    }

    // 世界书条目关联加权 (若记忆关联了世界书条目，且该条目名称在当前会话语料中出现)
    if (settings.worldBookIntegrationEnabled !== false && mem.lorebook_ref && typeof mem.lorebook_ref === 'object' && mem.lorebook_ref.entry_name) {
        const lbNameLower = String(mem.lorebook_ref.entry_name).toLowerCase();
        if (scanCorpus && scanCorpus.includes(lbNameLower)) {
            const boost = Number(settings.worldBookBoostScore !== undefined ? settings.worldBookBoostScore : 0.35);
            lexicalHits += 2.0 + boost;
        }
    }

    // 若未启用语义检索或缺乏查询向量，严格保持历史纯词法逻辑
    if (!enabled || !queryVector) {
        return lexicalHits;
    }

    // ─────────────────────────────────────────────
    // 2. 向量语义打分 (Dense Semantic Cosine Similarity)
    // ─────────────────────────────────────────────
    const semanticScore = semanticSimilarity(mem, queryContext);

    const threshold = typeof settings.semanticThreshold === 'number'
        ? settings.semanticThreshold
        : 0.35;
    const semanticWeight = typeof settings.semanticWeight === 'number'
        ? settings.semanticWeight
        : 0.60;

    // 词法得分归一化到 [0, 1]
    const normLexical = Math.min(1.0, lexicalHits / 4.0);

    // ─────────────────────────────────────────────
    // 3. 激活与截断门槛裁决 (Activation Decision)
    // ─────────────────────────────────────────────
    // 准则：只要关键词命中 (lexicalHits > 0) 或者语义余弦达到激活门槛 (semanticScore >= threshold)
    if (lexicalHits === 0 && semanticScore < threshold) {
        return 0; // 双重落选，不予激活
    }

    // 综合加权融合
    const fusedScore = (semanticWeight * semanticScore) + ((1.0 - semanticWeight) * normLexical);

    // 放大至兼容基准分
    return Math.max(0.1, Number((fusedScore * 5).toFixed(3)));
}

/**
 * 计算记忆条目相对于现场查询语料的原始词法匹配得分
 *
 * @param {object} mem 记忆对象
 * @param {object} queryContext 现场查询上下文
 * @param {object} [settings={}] 插件配置
 * @returns {number} 原始词法打分
 */
export function calculateRawLexicalScore(mem, queryContext, settings = {}) {
    if (!mem || !mem.content) return 0;
    const scanCorpus = queryContext?.scanCorpus || '';
    const queryText = queryContext?.queryText || '';
    const combinedCorpus = `${scanCorpus} ${queryText}`.toLowerCase().trim();
    if (!combinedCorpus) return 0;

    let score = 0;
    const keys = Array.isArray(mem.trigger_keys) ? mem.trigger_keys : [];

    // 1. 触发词命中 (精确匹配与 Bigram 细粒度容错)
    for (const k of keys) {
        if (!k) continue;
        const kStr = String(k).toLowerCase();
        if (combinedCorpus.includes(kStr)) {
            score += 2.0;
        } else if (kStr.length >= 2) {
            const keyTokens = tokenizeCjkBigram(kStr).filter(t => t.length >= 2);
            if (keyTokens.length > 0) {
                const hitCount = keyTokens.filter(t => combinedCorpus.includes(t)).length;
                if (hitCount > 0) {
                    score += 1.5 * (hitCount / keyTokens.length);
                }
            }
        }
    }

    // 2. 正文与现场语料的 Bigram 重合度
    const bigramOverlap = calculateBigramLexicalScore(mem.content, combinedCorpus);
    score += bigramOverlap * 3.0;

    // 3. 世界书关联加权
    if (settings.worldBookIntegrationEnabled !== false && mem.lorebook_ref?.entry_name) {
        const lbName = String(mem.lorebook_ref.entry_name).toLowerCase();
        if (combinedCorpus.includes(lbName)) {
            score += 2.0;
        }
    }

    return Number(score.toFixed(4));
}

/**
 * 计算记忆条目相对于现场查询向量的稠密语义相似度得分
 *
 * @param {object} mem 记忆对象
 * @param {object} queryContext 现场查询上下文
 * @returns {number} 原始语义余弦相似度 [0, 1]
 */
export function calculateRawSemanticScore(mem, queryContext) {
    if (!mem) return 0;
    const queryVector = queryContext?.queryVector;
    if (!queryVector || !Array.isArray(queryVector)) return 0;

    return Number(semanticSimilarity(mem, queryContext).toFixed(4));
}

/**
 * 倒数排名融合算法 (Reciprocal Rank Fusion, RRF)
 * 工业级混合检索标准融合算法：无量纲失真、无需经验超参微调分数比例、对极端偏斜分具有极强抗噪性
 *
 * 融合公式：RRF_Score(d) = \sum_{m \in M} \frac{1}{k + rank_m(d)}
 *
 * @param {Array<Array<object|string>>} rankedLists 各检索通道已排序的候选列表
 * @param {number} [k=60] 平滑阻尼常数 (默认工业标准 60)
 * @returns {Array<{id: string, item: any, rrfScore: number, ranks: number[]}>} 按 RRF 得分降序排序的融合结果
 */
export function reciprocalRankFusion(rankedLists, k = 60) {
    if (!Array.isArray(rankedLists) || rankedLists.length === 0) {
        return [];
    }
    const smoothingK = typeof k === 'number' && k > 0 ? k : 60;
    const scoreMap = new Map(); // id -> { id, item, rrfScore, ranks: [] }

    for (let listIdx = 0; listIdx < rankedLists.length; listIdx++) {
        const list = rankedLists[listIdx];
        if (!Array.isArray(list)) continue;

        const seenInList = new Set();
        let validRank = 0;

        for (let rank = 0; rank < list.length; rank++) {
            const entry = list[rank];
            if (!entry) continue;

            // 严格实体身份校验：严禁使用榜单位置 String(rank) 充当实体 ID 兜底以防身份碰撞
            const rawId = typeof entry === 'string'
                ? entry
                : (entry.id || entry.mem?.id || null);
            const id = (typeof rawId === 'string' && rawId.trim()) ? rawId.trim() : null;

            if (!id) {
                continue; // 拒绝无 ID、空 ID 或纯空白字符 ID 实体 (且不挤占有效实体的位次)
            }

            // 同一通道内部重复 ID 去重：只记录第一次出现的有效位次与得分，拒绝同通道重复刷分
            if (seenInList.has(id)) {
                continue;
            }
            seenInList.add(id);

            validRank++; // 严格按有效非重复实体递增位次，保证排名连续性
            const rankScore = 1.0 / (smoothingK + validRank);

            if (!scoreMap.has(id)) {
                scoreMap.set(id, {
                    id,
                    item: typeof entry === 'object' ? entry : null,
                    rrfScore: 0,
                    ranks: new Array(rankedLists.length).fill(null)
                });
            }

            const record = scoreMap.get(id);
            record.rrfScore += rankScore;
            record.ranks[listIdx] = validRank;
            if (typeof entry === 'object') {
                record.item = entry;
            }
        }
    }

    const results = Array.from(scoreMap.values());
    results.sort((a, b) => b.rrfScore - a.rrfScore);

    return results.map(r => ({
        id: r.id,
        item: r.item,
        rrfScore: Number(r.rrfScore.toFixed(6)),
        ranks: r.ranks
    }));
}

/**
 * 针对候选记忆条目执行稠密语义与离散 Bigram 双路检索并采用 RRF 倒数排名融合重排序
 *
 * @param {Array<object>} candidates 候选记忆列表 (记忆对象或带包装的对象)
 * @param {object} queryContext 现场查询上下文
 * @param {object} [settings={}] 插件配置
 * @param {number} [k=60] RRF 阻尼常数
 * @returns {Array<object>} 经 RRF 融合重排序的候选条目列表 (带详细排名归因)
 */
export function rankCandidatesWithRRF(candidates, queryContext, settings = {}, k = 60, options = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
        return [];
    }

    // 规范化候选对象统一封装并确保具备有效 ID (严厉拒绝无 ID 实体，且对相同 ID 执行首次有效保留去重)
    const validItems = [];
    const seenCandidateIds = new Set();
    for (const c of candidates) {
        const mem = (c && c.mem) ? c.mem : c;
        if (!mem) continue;
        const id = (typeof mem.id === 'string' && mem.id.trim())
            ? mem.id.trim()
            : (typeof c.id === 'string' && c.id.trim() ? c.id.trim() : null);
        if (!id) continue; // 坚决丢弃无合法 ID 实体，杜绝身份碰撞
        if (seenCandidateIds.has(id)) continue; // 候选池去重：同 ID 条目仅保留首次出现
        seenCandidateIds.add(id);
        validItems.push({
            id,
            mem,
            rawItem: c
        });
    }

    if (validItems.length === 0) return [];

    const semanticThreshold = typeof settings.semanticThreshold === 'number'
        ? settings.semanticThreshold
        : 0.20;

    const filterZeroScores = (options && typeof options.filterZeroScores === 'boolean')
        ? options.filterZeroScores
        : (settings.filterZeroScores !== false && settings.includeZeroScores !== true);

    // 1. 稠密语义通道打分与排序
    const semanticScored = settings.semanticRetrievalEnabled === false ? [] : validItems.map(item => ({
        ...item,
        score: calculateRawSemanticScore(item.mem, queryContext)
    }));

    // 2. 离散词法通道打分与排序
    const lexicalScored = validItems.map(item => ({
        ...item,
        score: calculateRawLexicalScore(item.mem, queryContext, settings)
    }));

    let rankedSemanticList;
    let rankedLexicalList;

    if (filterZeroScores) {
        // 3. 双通道零分杂音候选过滤：若记忆词法完全无命中且语义相似度低于噪音门槛，严禁进入排名榜单
        rankedSemanticList = semanticScored
            .filter(item => item.score >= semanticThreshold)
            .sort((a, b) => b.score - a.score);

        rankedLexicalList = lexicalScored
            .filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score);

        // 若双通道均无任何条目达标，返回空
        if (rankedSemanticList.length === 0 && rankedLexicalList.length === 0) {
            return [];
        }
    } else {
        rankedSemanticList = [...semanticScored].sort((a, b) => b.score - a.score);
        rankedLexicalList = [...lexicalScored].sort((a, b) => b.score - a.score);
    }

    // 4. RRF 双路榜单融合
    const fused = reciprocalRankFusion([rankedSemanticList, rankedLexicalList], k);

    // 5. 组装归因输出
    const semanticScoreMap = new Map(semanticScored.map(s => [s.id, s.score]));
    const lexicalScoreMap = new Map(lexicalScored.map(s => [s.id, s.score]));

    const originals = new Map(validItems.map(item => [item.id, item]));
    return fused.map(f => {
        const original = originals.get(f.id);
        const mem = original ? original.mem : (f.item.mem || f.item);
        return {
            id: f.id,
            mem,
            rawItem: original ? original.rawItem : f.item,
            rrfScore: f.rrfScore,
            semanticRank: f.ranks[0] || null,
            lexicalRank: f.ranks[1] || null,
            semanticScore: semanticScoreMap.get(f.id) || 0,
            lexicalScore: lexicalScoreMap.get(f.id) || 0
        };
    });
}
