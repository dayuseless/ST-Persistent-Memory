/**
 * 语义检索与向量基建兼容门面模块 (v0.1.60)
 *
 * 已解耦拆分为三个职责单一的子模块，此文件作为物理同源重导出门面保留向后兼容：
 * - ./vector.js: 本地 256 维向量化、余弦相似度、CJK Bigram 分词与缓存指纹
 * - ./embedding-client.js: OpenAI 兼容 /embeddings 网络客户端与批量索引
 * - ./retrieval.js: 现场查询构造、Linear 混合打分与 RRF 融合排序
 */

export {
    LOCAL_VECTOR_DIM,
    hashString,
    cosineSimilarity,
    generateLocalEmbedding,
    getMemoryEmbeddingText,
    computeMemoryEmbeddingHash,
    isEmbeddingDirty,
    syncEnsureLocalEmbedding,
    embeddingModelKey,
    tokenizeCjkBigram,
    calculateBigramLexicalScore,
    getLocalFallbackVector
} from './vector.js';

export {
    EMBEDDING_TIMEOUT_MS,
    DEFAULT_EMBEDDING_MAX_RETRIES,
    DEFAULT_EMBEDDING_INITIAL_DELAY_MS,
    DEFAULT_EMBEDDING_MAX_DELAY_MS,
    DEFAULT_BATCH_THROTTLE_MS,
    fetchApiEmbedding,
    testEmbeddingApiConnection,
    fetchQueryEmbedding,
    reindexMemories,
    getLastEmbeddingExecutionInfo,
    resetLastEmbeddingExecutionInfo
} from './embedding-client.js';

export {
    buildQueryContext,
    calculateHybridMemoryScore,
    calculateRawLexicalScore,
    calculateRawSemanticScore,
    reciprocalRankFusion,
    rankCandidatesWithRRF
} from './retrieval.js';
