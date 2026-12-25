/**
 * 本地向量化与 CJK 词法基建模块 (v0.1.60)
 *
 * 职责：
 * 1. 字符串非加密哈希与余弦相似度计算
 * 2. 本地 256 维多尺度 N-gram + Feature Hashing 密集特征向量生成
 * 3. CJK (含扩展区与假名/谚文) Bigram 分词与加权词法重合度打分
 * 4. 记忆向量嵌入指纹校验与本地回退向量缓存
 */

export const LOCAL_VECTOR_DIM = 256;

const STOPWORDS = new Set([
    '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那', '与', '及', '把', '被', '向', '从', '给', '但', '而', '或者', '如果', '因为', '所以', '地点', '玩家', '角色', '动作', '气氛', '焦点'
]);

const PUNCT_REGEX = /[\s,，.。!！?？;；:：'"`“”‘’()（）[\]【】{}《》\/\\|#*~_\-+]+/;

/**
 * 快速字符串非加密哈希 (djb2 变种)
 */
export function hashString(str) {
    if (!str || typeof str !== 'string') return '0';
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) + hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return (hash >>> 0).toString(16);
}

/**
 * 计算两个向量之间的余弦相似度 (Cosine Similarity)
 * 包含严密的空值、零模长与边界截断保护，返回 [0, 1] 范围的相似度值
 */
export function cosineSimilarity(vecA, vecB) {
    if (!Array.isArray(vecA) || !Array.isArray(vecB)) return 0;
    // 严格维度校验：严禁异构维度对比 (防止截断导致不同模型向量被错误比较)
    if (vecA.length !== vecB.length || vecA.length === 0) return 0;
    const len = vecA.length;
    let dot = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < len; i++) {
        const a = Number(vecA[i]);
        const b = Number(vecB[i]);
        // 有限数值守门：拦截 NaN 与 Infinity
        if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;

        dot += a * b;
        normA += a * a;
        normB += b * b;
    }

    if (normA <= 0 || normB <= 0) return 0;

    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
    if (denominator <= 0 || !Number.isFinite(denominator)) return 0;

    const sim = dot / denominator;
    // 浮点数误差与非负截断保护
    return Math.max(0, Math.min(1, sim));
}

/**
 * 本地多尺度 N-gram 密集特征向量生成器
 * 将自然语言映射为 256 维单位球面向量
 */
export function generateLocalEmbedding(text) {
    if (!text || typeof text !== 'string') {
        return new Array(LOCAL_VECTOR_DIM).fill(0);
    }

    const clean = text.toLowerCase().trim();
    if (!clean) {
        return new Array(LOCAL_VECTOR_DIM).fill(0);
    }

    const vec = new Float32Array(LOCAL_VECTOR_DIM);
    const tokens = [];

    // 1. 词级切分 (过滤停用词与标点)
    const words = clean.split(PUNCT_REGEX).filter(Boolean);
    for (const w of words) {
        if (!STOPWORDS.has(w)) {
            tokens.push({ term: w, weight: w.length >= 2 ? 2.5 : 1.0 });
        }
    }

    // 2. 字符级 N-gram (涵盖 1-gram, 2-gram, 3-gram，对 CJK 复合词与前缀后缀极为敏锐)
    for (let i = 0; i < clean.length; i++) {
        const c1 = clean[i];
        if (c1 > ' ' && !PUNCT_REGEX.test(c1) && !STOPWORDS.has(c1)) {
            tokens.push({ term: c1, weight: 0.6 });
        }
        if (i + 1 < clean.length) {
            const c2 = clean.slice(i, i + 2);
            if (!PUNCT_REGEX.test(c2) && !STOPWORDS.has(c2)) {
                tokens.push({ term: c2, weight: 1.6 });
            }
        }
        if (i + 2 < clean.length) {
            const c3 = clean.slice(i, i + 3);
            if (!PUNCT_REGEX.test(c3) && !STOPWORDS.has(c3)) {
                tokens.push({ term: c3, weight: 2.0 });
            }
        }
    }

    // 3. 双散列符号投射 (Hash Trick)
    for (const item of tokens) {
        let h1 = 2166136261;
        let h2 = 16777619;
        for (let j = 0; j < item.term.length; j++) {
            const code = item.term.charCodeAt(j);
            h1 = Math.imul(h1 ^ code, 16777619);
            h2 = Math.imul(h2 ^ code, 2166136261);
        }

        const index = Math.abs(h1) % LOCAL_VECTOR_DIM;
        const sign = (h2 & 1) === 0 ? 1 : -1;
        vec[index] += sign * item.weight;
    }

    // 4. L2 模长归一化
    let sumSq = 0;
    for (let i = 0; i < LOCAL_VECTOR_DIM; i++) {
        sumSq += vec[i] * vec[i];
    }

    const norm = Math.sqrt(sumSq);
    if (norm > 0) {
        for (let i = 0; i < LOCAL_VECTOR_DIM; i++) {
            vec[i] /= norm;
        }
    }

    return Array.from(vec);
}

/**
 * 规范化构造用于计算向量的文本
 */
export function getMemoryEmbeddingText(mem) {
    if (!mem) return '';
    const content = typeof mem.content === 'string' ? mem.content.trim() : '';
    const keys = Array.isArray(mem.trigger_keys) ? mem.trigger_keys.filter(Boolean).join(' ') : '';
    const typeLabel = mem.type ? `[${mem.type}] ` : '';
    const loreLabel = (mem.lorebook_ref && typeof mem.lorebook_ref === 'object' && mem.lorebook_ref.entry_name)
        ? `[世界书:${mem.lorebook_ref.entry_name}] `
        : '';
    return `${typeLabel}${loreLabel}${content} ${keys}`.trim();
}

/**
 * 计算记忆条目的嵌入指纹
 */
export function computeMemoryEmbeddingHash(mem) {
    return hashString(getMemoryEmbeddingText(mem));
}

/**
 * 校验记忆对象的向量缓存是否过期或缺失
 */
export function isEmbeddingDirty(mem, targetProvider = 'local') {
    if (!mem) return false;
    if (!Array.isArray(mem.embedding) || mem.embedding.length === 0) return true;
    if (!mem.embedding_hash) return true;
    if (mem.embedding_provider && mem.embedding_provider !== targetProvider) return true;
    return mem.embedding_hash !== computeMemoryEmbeddingHash(mem);
}

/**
 * 确保单条记忆的向量嵌入已更新（带优雅降级）
 */
export function syncEnsureLocalEmbedding(mem) {
    if (!mem) return false;
    const currentHash = computeMemoryEmbeddingHash(mem);
    if (mem.embedding && mem.embedding_hash === currentHash && mem.embedding_provider === 'local') {
        return false; // 已是最新，无需更新
    }
    const text = getMemoryEmbeddingText(mem);
    mem.embedding = generateLocalEmbedding(text);
    mem.embedding_hash = currentHash;
    mem.embedding_provider = 'local';
    delete mem.embedding_model_key;
    return true;
}

/**
 * 计算外部 Embedding 模型配置的唯一缓存键
 */
export function embeddingModelKey(settings) {
    return hashString(JSON.stringify([settings.embeddingApiUrl || settings.customApiUrl,
        settings.embeddingModel || 'text-embedding-3-small']));
}

/**
 * CJK 与字母数字混合离散 Bigram 分词器 (纯本地、零外部依赖、高吞吐)
 *
 * 规则：
 * 1. 过滤标点、控制字符及常见通用停用词。
 * 2. 针对 CJK (中日韩汉字/假名/谚文) 片段：
 *    - 提取单字 (Unigram)，过滤单字停用词；
 *    - 提取相邻双字 (Bigram)，例如 "黑刀刺客" -> ["黑刀", "刀刺", "刺客"]，极大强化实体与地名人名组合词判别力。
 * 3. 针对英文字母/数字词汇：提取单词级 Token (如 "excalibur")。
 *
 * @param {string} text 输入文本
 * @returns {string[]} 去重后的 Token 词元数组
 */
export function tokenizeCjkBigram(text) {
    if (!text || typeof text !== 'string') return [];
    const clean = text.toLowerCase().trim();
    if (!clean) return [];

    const tokens = new Set();
    // 匹配英文/数字词 与 CJK 字符片段 (含中日韩常用汉字、全部扩展区汉字 Ext A~I、假名及长音符、谚文与子音字母)
    const segmentRegex = /([a-z0-9_\-]+)|([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc]+)/giu;
    let match;
    while ((match = segmentRegex.exec(clean)) !== null) {
        const enWord = match[1];
        const cjkSeg = match[2];
        if (enWord) {
            if (!STOPWORDS.has(enWord) && enWord.length > 1) {
                tokens.add(enWord);
            }
        } else if (cjkSeg) {
            // 将字符串解构为 Unicode 码点字符数组 (杜绝 UTF-16 代理对截断，完美支持 CJK 扩展区字如 𠮷)
            const chars = Array.from(cjkSeg);
            // 生成 2-gram (二元词)
            for (let i = 0; i < chars.length - 1; i++) {
                const bg = chars[i] + chars[i + 1];
                tokens.add(bg);
            }
            // 生成 1-gram (过滤停用单字)
            for (let i = 0; i < chars.length; i++) {
                const char = chars[i];
                if (!STOPWORDS.has(char)) {
                    tokens.add(char);
                }
            }
        }
    }
    return Array.from(tokens);
}

/**
 * 基于 CJK Bigram + Unigram 的纯本地加权词法重合度打分器 (Dice 系数加权变种)
 *
 * 权重分配：
 * - 2-gram 及以上复合词命中权重为 2.0 (专名、实体词强特征)
 * - 1-gram 单字命中权重为 0.5 (弱特征)
 *
 * @param {string} textA 文本 A
 * @param {string} textB 文本 B
 * @returns {number} 归一化重合度得分 [0, 1]
 */
export function calculateBigramLexicalScore(textA, textB) {
    if (!textA || !textB || typeof textA !== 'string' || typeof textB !== 'string') {
        return 0;
    }
    const tokensA = tokenizeCjkBigram(textA);
    const tokensB = tokenizeCjkBigram(textB);
    if (tokensA.length === 0 || tokensB.length === 0) {
        return 0;
    }

    const setB = new Set(tokensB);
    let intersectionWeight = 0;
    let weightA = 0;

    for (const t of tokensA) {
        const w = t.length >= 2 ? 2.0 : 0.5;
        weightA += w;
        if (setB.has(t)) {
            intersectionWeight += w;
        }
    }

    let weightB = 0;
    for (const t of tokensB) {
        weightB += (t.length >= 2 ? 2.0 : 0.5);
    }

    const totalWeight = weightA + weightB;
    if (totalWeight <= 0) return 0;

    const score = (2.0 * intersectionWeight) / totalWeight;
    return Math.max(0, Math.min(1.0, Number(score.toFixed(4))));
}

/**
 * 本地向量回退通道 (Local Fallback Vector)
 *
 * 当记忆向量来自外部 Embedding API (如 1536 维) 时，同步检索路径无法在线请求查询向量，
 * 其维度与 256 维本地查询向量不一致，余弦校验会直接返回 0，导致语义通道整体失效。
 * 此处按内容哈希缓存本地 256 维向量，命中维度不一致时回退到本地语义空间，
 * 保证检索至少在同一向量空间内工作（精度让位于可用性）。
 */
const LOCAL_FALLBACK_CACHE = new Map();

export function getLocalFallbackVector(mem) {
    const text = getMemoryEmbeddingText(mem);
    const key = `${mem?.id || ''}:${hashString(text)}`;
    const cached = LOCAL_FALLBACK_CACHE.get(key);
    if (cached) return cached;
    const vec = generateLocalEmbedding(text);
    if (LOCAL_FALLBACK_CACHE.size >= 512) LOCAL_FALLBACK_CACHE.clear();
    LOCAL_FALLBACK_CACHE.set(key, vec);
    return vec;
}
