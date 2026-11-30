/**
 * 测试套件: semantic —— 向量检索 / 融合打分 / 分词
 * 被测模块: src/semantic.js
 * 覆盖用例: 9 项 —— T28, T29, T31, T111, T121, T122, T127, T128, T155
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { DEFAULT_SETTINGS } from '../../src/config.js';
import { buildQueryContext, calculateBigramLexicalScore, calculateHybridMemoryScore, calculateRawSemanticScore, cosineSimilarity, DEFAULT_BATCH_THROTTLE_MS, DEFAULT_EMBEDDING_MAX_RETRIES, fetchApiEmbedding, generateLocalEmbedding, isEmbeddingDirty, LOCAL_VECTOR_DIM, rankCandidatesWithRRF, reciprocalRankFusion, reindexMemories, tokenizeCjkBigram } from '../../src/semantic.js';
import { addMemory, clearStateCache, getSettings, getState, loadCurrentState, reindexAllMemories, updateMemory } from '../../src/state.js';

useSuite('semantic');

test('T28: 向量余弦相似度边界防护与本地 256 维嵌入确定性', () => {
    // 1. 余弦相似度边界
    assert.strictEqual(cosineSimilarity(null, [1, 2]), 0);
    assert.strictEqual(cosineSimilarity([0, 0], [0, 0]), 0);
    const v1 = [1, 0, 0];
    const v2 = [1, 0, 0];
    assert(Math.abs(cosineSimilarity(v1, v2) - 1.0) < 1e-5, '相同向量相似度应为 1.0');
    const vOrtho = [0, 1, 0];
    assert.strictEqual(cosineSimilarity(v1, vOrtho), 0, '正交向量相似度应为 0');

    // 2. 本地嵌入生成与确定性
    const emb1 = generateLocalEmbedding('山谷深处的千年灵芝能解奇毒');
    const emb2 = generateLocalEmbedding('山谷深处的千年灵芝能解奇毒');
    assert.strictEqual(emb1.length, LOCAL_VECTOR_DIM);
    assert.deepStrictEqual(emb1, emb2, '相同文本的本地向量必须绝对一致 (确定性)');

    // 3. 语义相近 vs 语义无关
    const embSimilar = generateLocalEmbedding('深山采摘灵芝草药解天下剧毒');
    const embIrrelevant = generateLocalEmbedding('世界金融股市剧烈波动下跌');

    const simHigh = cosineSimilarity(emb1, embSimilar);
    const simLow = cosineSimilarity(emb1, embIrrelevant);
    assert(simHigh > 0.20, `同义表达相似度应较高 (当前: ${simHigh.toFixed(3)})`);
    assert(simLow < 0.15, `无关表达相似度应极低 (当前: ${simLow.toFixed(3)})`);
    assert(simHigh > simLow, '语义相关相似度应显著高于无关文本');
}, 28);

test('T29: calculateHybridMemoryScore 在无字面关键词命中时，依据高语义相似度成功激活记忆', () => {
    const mem = {
        id: 'mem_sea',
        content: '海啸爆发摧毁了沿海渔村',
        type: 'fact',
        scope: 'world',
        trigger_keys: ['海啸', '渔村'], // 触发词严格为海啸与渔村
        embedding: generateLocalEmbedding('海啸爆发摧毁了沿海渔村 海啸 渔村')
    };

    // 对话上下文：使用近义与同义词，但完全不出现“海啸”与“渔村”
    const queryContext = {
        queryText: '地点: 海岸 | 玩家: 巨大的海浪疯狂席卷陆地，水势凶猛吞没了一切村落与房屋！',
        scanCorpus: '巨大的海浪疯狂席卷陆地，水势凶猛吞没了一切村落与房屋！',
        queryVector: generateLocalEmbedding('地点: 海岸 | 玩家: 巨大的海浪疯狂席卷陆地，水势凶猛吞没了一切村落与房屋！')
    };

    // 1. 关闭语义检索 (纯关键词): 词法未命中 -> 返回 0
    const lexicalOnlyScore = calculateHybridMemoryScore(mem, queryContext, { semanticRetrievalEnabled: false });
    assert.strictEqual(lexicalOnlyScore, 0, '纯词法匹配在无关键词命中时不得激活');

    // 2. 开启语义检索 (混合打分): 语义相似度达标 -> 成功激活
    const hybridScore = calculateHybridMemoryScore(mem, queryContext, {
        semanticRetrievalEnabled: true,
        semanticThreshold: 0.10,
        semanticWeight: 0.60
    });
    assert(hybridScore > 0, `混合检索应在无关键词命中时通过语义相似度成功激活 (得分: ${hybridScore})`);

    // 3. 对完全无关内容拒绝激活
    const irrelevantMem = {
        id: 'mem_book',
        content: '图书馆古籍记载了古代帝王谱系',
        trigger_keys: ['帝王', '谱系'],
        embedding: generateLocalEmbedding('图书馆古籍记载了古代帝王谱系 帝王 谱系')
    };
    const irrevScore = calculateHybridMemoryScore(irrelevantMem, queryContext, {
        semanticRetrievalEnabled: true,
        semanticThreshold: 0.20,
        semanticWeight: 0.60
    });
    assert.strictEqual(irrevScore, 0, '语义完全无关的记忆即便开启混合检索也必须被坚决拦截');
}, 29);

testAsync('T31: 修改记忆内容使 embedding 缓存失效，reindexAllMemories 成功重新建立索引', async () => {
    const state = getState();
    state.memories = [];
    const mem = addMemory({
        content: '原始记忆文本',
        type: 'fact',
        scope: 'world'
    });
    assert(Array.isArray(mem.embedding), '新建记忆应同步产生本地向量');
    assert.strictEqual(isEmbeddingDirty(mem, 'local'), false, '新建记忆向量应为有效最新状态');

    // 修改记忆文本
    updateMemory(mem.id, { content: '更新后的全新剧情记忆' });
    const updatedMem = state.memories.find(m => m.id === mem.id);
    assert.strictEqual(isEmbeddingDirty(updatedMem, 'local'), false, 'updateMemory 后向量指纹同步刷新');

    // 人工使向量失效
    updatedMem.embedding = null;
    assert.strictEqual(isEmbeddingDirty(updatedMem, 'local'), true, '清空向量后应被标记为 dirty');

    const reindexRes = await reindexAllMemories(false);
    assert.strictEqual(reindexRes.updated, 1, '应有 1 条记忆被重新索引');
    assert(Array.isArray(updatedMem.embedding), '重新索引后向量恢复');
}, 31);

testAsync('T111: 外部 Embedding 批量计算与速率控制契约测试 (429 指数退避重试、Retry-After 遵循、分批节流与优雅降级)', async () => {
    const origFetch = global.fetch;

    try {
        // 0. 验证配置默认值
        assert.strictEqual(DEFAULT_SETTINGS.embeddingBatchThrottleMs, 50, '默认分批节流延迟必须为 50ms');
        assert.strictEqual(DEFAULT_EMBEDDING_MAX_RETRIES, 2, '默认最大重试次数应为 2');
        assert.strictEqual(DEFAULT_BATCH_THROTTLE_MS, 50);

        // 1. 验证 429 速率限制遭遇时的指数退避与 Retry-After 自愈恢复
        let callCount429 = 0;
        global.fetch = async (url, opts) => {
            callCount429++;
            if (callCount429 === 1) {
                return {
                    ok: false,
                    status: 429,
                    headers: new Map([['retry-after', '0.02']]),
                    text: async () => 'Rate limit exceeded: please slow down'
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Map(),
                json: async () => ({
                    data: [
                        { index: 0, embedding: [0.12, 0.34, 0.56] }
                    ]
                })
            };
        };

        const recoveredVectors = await fetchApiEmbedding(['测试文本 A'], {
            apiUrl: 'https://api.mock.test/v1',
            apiKey: 'test_key',
            model: 'text-embedding-3-small',
            maxRetries: 2,
            initialDelayMs: 10
        });

        assert.strictEqual(callCount429, 2, '遇到 429 且未超上限时必须自动触发第 2 次重试');
        assert.strictEqual(recoveredVectors.length, 1);
        assert.deepStrictEqual(recoveredVectors[0], [0.12, 0.34, 0.56], '重试成功后应完整返回解析的向量');

        // 2. 验证持续 429 达到重试上限后的安全熔断抛错 (Fail-Closed)
        let callCountExhaust = 0;
        global.fetch = async () => {
            callCountExhaust++;
            return {
                ok: false,
                status: 429,
                headers: new Map(),
                text: async () => 'Rate limit exceeded'
            };
        };

        await assert.rejects(
            fetchApiEmbedding(['测试文本 B'], {
                apiUrl: 'https://api.mock.test/v1',
                maxRetries: 2,
                initialDelayMs: 10
            }),
            /HTTP 429/
        );
        assert.strictEqual(callCountExhaust, 3, '重试次数用尽时必须总共执行 3 次 (1 初始 + 2 重试)');

        // 3. 验证 reindexMemories 批量分块 (BATCH_SIZE=16) 与批次间节流保护
        const mockMemories = [];
        for (let i = 0; i < 35; i++) {
            mockMemories.push({
                id: `mem_rate_${i}`,
                content: `测试记忆条目内容 ${i}`,
                type: 'fact',
                status: 'active',
                lifecycle: 'active',
                trigger_keys: [`key_${i}`]
            });
        }

        let batchCallCount = 0;
        const batchSizes = [];
        global.fetch = async (url, opts) => {
            batchCallCount++;
            const body = JSON.parse(opts.body);
            batchSizes.push(body.input.length);
            return {
                ok: true,
                status: 200,
                headers: new Map(),
                json: async () => ({
                    data: body.input.map((t, idx) => ({
                        index: idx,
                        embedding: [0.1, 0.2, idx * 0.01]
                    }))
                })
            };
        };

        const reindexRes = await reindexMemories(mockMemories, {
            embeddingProvider: 'custom_api',
            embeddingApiUrl: 'https://api.mock.test/v1',
            embeddingApiKey: 'key_batch',
            embeddingBatchThrottleMs: 15,
            embeddingMaxRetries: 1,
            embeddingInitialDelayMs: 5
        });

        assert.strictEqual(batchCallCount, 3, '35 条记忆按 16 条分批应触发 3 次批次请求 (16 + 16 + 3)');
        assert.deepStrictEqual(batchSizes, [16, 16, 3], '各分批尺寸必须精准吻合分块逻辑');
        assert.strictEqual(reindexRes.updated, 35, '所有 35 条记忆均应成功建立向量索引');
        assert.strictEqual(mockMemories[0].embedding_provider, 'custom_api');
        assert.ok(Array.isArray(mockMemories[34].embedding));

        // 4. 验证当外部 API 无法连接/完全宕机时，批量构建平滑自动降级为本地向量 (Graceful Fallback)
        const fallbackMemories = [
            { id: 'mem_fail_1', content: '宕机降级条目 1', type: 'fact', status: 'active', lifecycle: 'active' },
            { id: 'mem_fail_2', content: '宕机降级条目 2', type: 'fact', status: 'active', lifecycle: 'active' }
        ];

        global.fetch = async () => {
            const err = new TypeError('fetch failed: connection refused');
            throw err;
        };

        const fallbackRes = await reindexMemories(fallbackMemories, {
            embeddingProvider: 'custom_api',
            embeddingApiUrl: 'https://api.mock.test/v1',
            embeddingMaxRetries: 0
        });

        assert.strictEqual(fallbackRes.updated, 2, '外部宕机时必须降级完成 2 条本地向量');
        assert.strictEqual(fallbackMemories[0].embedding_provider, 'local', '应平滑降级为 local');
        assert.strictEqual(fallbackMemories[0].embedding.length, LOCAL_VECTOR_DIM, '降级向量维度应为本地标准 256 维');
    } finally {
        global.fetch = origFetch;
    }
}, 111);

test('T121: 向量余弦相似度严格维度一致性与非有限数值拒止数学边界契约测试 (P1 数学边界防御)', () => {
    // 1. 维度不一致测试 (历史遗留缺陷: Math.min 导致截断误判，现必须严格拒止返回 0)
    const dimMismatch1 = cosineSimilarity([1, 0], [1, 0, 100]);
    assert.strictEqual(dimMismatch1, 0, '不同维度的向量必须严格返回 0，严禁截断比较');

    const dimMismatch2 = cosineSimilarity([1, 2, 3, 4], [1, 2, 3]);
    assert.strictEqual(dimMismatch2, 0, '长短不一的向量必须返回 0');

    // 2. 非有限数值拒止测试 (NaN, Infinity, -Infinity 必须直接拒止返回 0)
    assert.strictEqual(cosineSimilarity([NaN, 1], [1, 2]), 0, '包含 NaN 的向量必须返回 0');
    assert.strictEqual(cosineSimilarity([1, 2], [Infinity, 1]), 0, '包含 Infinity 的向量必须返回 0');
    assert.strictEqual(cosineSimilarity([-Infinity, 1], [1, 2]), 0, '包含 -Infinity 的向量必须返回 0');

    // 3. 空与非法参数边界
    assert.strictEqual(cosineSimilarity([], []), 0, '空向量必须返回 0');
    assert.strictEqual(cosineSimilarity(null, [1, 2]), 0, 'null 参数必须返回 0');
    assert.strictEqual(cosineSimilarity([1, 2], undefined), 0, 'undefined 参数必须返回 0');
    assert.strictEqual(cosineSimilarity([0, 0], [0, 0]), 0, '零模长向量必须返回 0');

    // 4. 正常合法向量计算测试
    const identical = cosineSimilarity([1, 0, 0], [1, 0, 0]);
    assert.strictEqual(identical, 1, '同一非零向量余弦相似度必须严格为 1');

    const orthogonal = cosineSimilarity([1, 0], [0, 1]);
    assert.strictEqual(orthogonal, 0, '正交向量余弦相似度必须为 0');

    const parallel = cosineSimilarity([1, 2, 3], [2, 4, 6]);
    assert.ok(Math.abs(parallel - 1.0) < 1e-6, '平行同向向量相似度必须接近 1');
}, 121);

test('T122: RRF 实体身份防碰撞与双通道零分杂音候选过滤契约测试 (P1 算法抗噪加固)', () => {
    // 1. reciprocalRankFusion 实体身份严格校验：缺失合规 ID 时严禁使用榜单位置 String(rank) 兜底
    const malformedRankings = [
        [
            { content: '没有ID的实体A' },
            { id: '', content: '空ID实体' },
            { id: '   ', content: '空白字符ID实体' },
            { id: 'valid_alpha', content: '合规实体Alpha' }
        ],
        [
            { content: '没有ID的实体B' },
            { id: 'valid_alpha', content: '合规实体Alpha' },
            { id: 'valid_beta', content: '合规实体Beta' }
        ]
    ];

    const fused = reciprocalRankFusion(malformedRankings, 60);
    // 必须剔除全部无合法 ID 实体，仅保留 valid_alpha 和 valid_beta
    assert.strictEqual(fused.length, 2, 'RRF 必须严格拒绝无 ID 或空 ID 实体');
    assert.strictEqual(fused[0].id, 'valid_alpha', '双通道命中的 valid_alpha 必须排在首位');
    assert.strictEqual(fused[1].id, 'valid_beta');
    assert.ok(!fused.some(f => f.id === '0' || f.id === '1' || f.id === '2'), '严禁用位置索引 String(rank) 充当实体身份');

    // 2. rankCandidatesWithRRF 双通道零分杂音候选过滤测试
    const candidates = [
        {
            id: 'cand_active',
            content: '王城守卫在城门发现神秘黑刀刺客',
            trigger_keys: ['王城', '黑刀', '刺客'],
            type: 'fact',
            scope: 'world'
        },
        {
            id: 'cand_sem_relevant',
            content: '夜幕降临，王宫四周布满了森严戒备的哨兵',
            trigger_keys: ['哨兵', '戒备'],
            type: 'fact',
            scope: 'world'
        },
        {
            id: 'cand_zero_noise',
            content: '阳光灿烂的日子农夫耕种番茄',
            trigger_keys: ['番茄', '农夫'],
            type: 'fact',
            scope: 'world'
        }
    ];

    const queryContext = {
        queryText: '王城刺客携黑刀出现，守卫火速警戒',
        scanCorpus: '王城刺客携黑刀出现，守卫火速警戒',
        queryVector: generateLocalEmbedding('王城刺客携黑刀出现，守卫火速警戒')
    };

    // 2.1 默认模式：双通道零分杂音条目必须被剔除
    const filteredRanked = rankCandidatesWithRRF(candidates, queryContext, getSettings(), 60);
    assert.strictEqual(filteredRanked.length, 2, '零分杂音条目必须被候选门禁过滤');
    assert.strictEqual(filteredRanked[0].id, 'cand_active');
    assert.strictEqual(filteredRanked.find(c => c.id === 'cand_zero_noise'), undefined, '无关噪音条目不得进入融合结果');

    // 2.2 显式包含模式：includeZeroScores: true 时保留并排在末尾
    const allRanked = rankCandidatesWithRRF(candidates, queryContext, { ...getSettings(), includeZeroScores: true }, 60);
    assert.strictEqual(allRanked.length, 3, '显式全量模式下保留所有条目');
    assert.strictEqual(allRanked[2].id, 'cand_zero_noise', '无关条目在全量模式下排在最末位');
}, 122);

test('T127: RRF 同榜单重复 ID 去重与数学排名不变性契约测试 (P1 检索抗噪加固)', () => {
    // 1. 单榜单内部重复实体去重核验
    // 榜单：A, A, B。A 不得重复计算 1/61 + 1/62，只计一次 1/61；B 位次为 2 (1/62)
    const dupList = [
        { id: 'docA', content: '条目A第一次出现' },
        { id: 'docA', content: '条目A第二次重复出现' },
        { id: 'docB', content: '条目B正常出现' }
    ];

    const rrfRes = reciprocalRankFusion([dupList], 60);
    assert.strictEqual(rrfRes.length, 2, '同榜单内重复 ID 必须合并去重，结果长度严格为 2');
    assert.strictEqual(rrfRes[0].id, 'docA');
    assert.strictEqual(rrfRes[1].id, 'docB');

    const scoreA = Number((1.0 / 61).toFixed(6));
    const scoreB = Number((1.0 / 62).toFixed(6));
    assert.strictEqual(rrfRes[0].rrfScore, scoreA, '重复条目 A 严禁重复累计加分');
    assert.strictEqual(rrfRes[1].rrfScore, scoreB, '条目 B 紧随其后作为第 2 位获得准确打分');
    assert.strictEqual(rrfRes[0].ranks[0], 1, '条目 A 位次严格为 1');
    assert.strictEqual(rrfRes[1].ranks[0], 2, '条目 B 位次严格为 2');

    // 2. 双通道多路正规融合验证 (通道 1 有 A, B; 通道 2 有 A, C)
    const channel1 = [{ id: 'docA' }, { id: 'docB' }];
    const channel2 = [{ id: 'docA' }, { id: 'docC' }];
    const fused = reciprocalRankFusion([channel1, channel2], 60);
    assert.strictEqual(fused.length, 3);
    assert.strictEqual(fused[0].id, 'docA');
    assert.strictEqual(fused[0].rrfScore, Number((1/61 + 1/61).toFixed(6)), '跨通道正常相加');

    // 3. rankCandidatesWithRRF 输入候选池 ID 去重验证
    const dupCandidates = [
        { id: 'm1', content: '王城地下深处藏有密道', trigger_keys: ['王城', '密道'] },
        { id: 'm1', content: '王城地下深处藏有密道 (意外重复项)', trigger_keys: ['王城'] },
        { id: 'm2', content: '白金之子正在寻求圣树秘密', trigger_keys: ['圣树'] }
    ];
    const qCtx = {
        queryText: '王城密道',
        scanCorpus: '王城密道',
        queryVector: [0.1, 0.2]
    };
    const ranked = rankCandidatesWithRRF(dupCandidates, qCtx, { filterZeroScores: false }, 60);
    assert.strictEqual(ranked.length, 2, '候选池重复 ID 必须在 RRF 排序前严格去重');
    const ids = ranked.map(r => r.id);
    assert.ok(ids.includes('m1') && ids.includes('m2'));
}, 127);

test('T128: Unicode CJK 补充平面汉字 (Ext B~I)、韩文 Jamo 与日文长音符码点级 Bigram 分词测试 (P2 语言学边界加固)', () => {
    // 1. CJK 扩展 B 区汉字 "𠮷" (U+20BB7) 码点级 Bigram 提取
    const extBText = '在𠮷野家品尝招牌牛肉饭';
    const extBTokens = tokenizeCjkBigram(extBText);
    // 验证原子码点二元组正确拼装，绝不产生 UTF-16 孤立代理对 (Broken Surrogates)
    assert.ok(extBTokens.includes('𠮷野'), '必须成功提取包含 CJK Ext-B 汉字的 Bigram "𠮷野"');
    assert.ok(extBTokens.includes('野家'), '必须成功提取相邻 Bigram "野家"');
    assert.ok(extBTokens.includes('𠮷'), '必须提取单字 "𠮷"');
    // 严禁代理对碎片泄漏为独立 token
    assert.ok(!extBTokens.some(t => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t)), '严禁出现任何未配对的 UTF-16 孤立代理对');

    // 2. 覆盖 CJK 扩展 C~I 全区间代表性罕见字码点
    // Ext C: \u{2A700} (𪜀), Ext D: \u{2B740} (𫝀), Ext E: \u{2B820} (𫠠), Ext F: \u{2CEB0} (𬺰)
    // Ext G: \u{30000} (𰀀), Ext H: \u{31350} (𱍐), Ext I: \u{2EBF0} (𮯰)
    const extAllText = '古文\u{2A700}\u{2B740}\u{2B820}\u{2CEB0}\u{30000}\u{31350}\u{2EBF0}秘卷';
    const extAllTokens = tokenizeCjkBigram(extAllText);
    assert.ok(extAllTokens.includes('\u{2A700}\u{2B740}'), '必须提取 Ext C 与 Ext D 码点构成的 Bigram');
    assert.ok(extAllTokens.includes('\u{2B740}\u{2B820}'), '必须提取 Ext D 与 Ext E 码点构成的 Bigram');
    assert.ok(extAllTokens.includes('\u{2B820}\u{2CEB0}'), '必须提取 Ext E 与 Ext F 码点构成的 Bigram');
    assert.ok(extAllTokens.includes('\u{30000}\u{31350}'), '必须提取 Ext G 与 Ext H 码点构成的 Bigram');
    assert.ok(extAllTokens.includes('\u{31350}\u{2EBF0}'), '必须提取 Ext H 与 Ext I 码点构成的 Bigram');
    assert.ok(!extAllTokens.some(t => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t)), 'Ext C~I 提取严禁产生任何孤立代理对碎片');

    // 3. 日文片假名含长音符 "ー" (U+30FC)
    const jpnText = '特制ラーメン非常美味';
    const jpnTokens = tokenizeCjkBigram(jpnText);
    assert.ok(jpnTokens.includes('ラー'), '必须成功提取 "ラー"');
    assert.ok(jpnTokens.includes('ーメ'), '长音符与后随假名必须连贯构成 Bigram "ーメ"');
    assert.ok(jpnTokens.includes('メン'), '必须成功提取 "メン"');

    // 4. 韩文音节与真实谚文字母 (Hangul Syllables & Jamo Sequences)
    // 包含标准谚文字母初声/中声/终声组合 (\u1100\u1161\u11A8) 与兼容字母 (\u3131\u314F)
    const korText = '맛있는 김치 찌개 초성\u3131\u314F자모\u1100\u1161\u11A8 좋아';
    const korTokens = tokenizeCjkBigram(korText);
    assert.ok(korTokens.includes('김치'), '韩文音节 Bigram "김치" 必须被提取');
    assert.ok(korTokens.includes('찌개'), '韩文音节 Bigram "찌개" 必须被提取');
    assert.ok(korTokens.includes('맛있'), '相邻韩文 Bigram "맛있" 必须被提取');
    assert.ok(korTokens.includes('\u3131\u314F'), '必须成功提取兼容 Jamo 序列 Bigram (ㄱ+ㅏ)');
    assert.ok(korTokens.includes('\u1100\u1161'), '必须成功提取标准 Jamo 序列初声与中声 Bigram (ᄀ+ᅡ)');
    assert.ok(korTokens.includes('\u1161\u11A8'), '必须成功提取标准 Jamo 序列中声与终声 Bigram (ᅡ+ᆨ)');

    // 5. 多语言混合句子词法打分验证
    const score = calculateBigramLexicalScore('𠮷野家牛肉饭', '午餐在𠮷野家吃了美味的盖饭');
    assert.ok(score >= 0.30, `补充平面汉字词法命中得分必须显著大于 0 (实际: ${score})`);
}, 128);

test('T155: 外部 1536 维向量与本地 256 维查询不一致时回退本地向量，语义分不再归零 (P1-3 闭环)', () => {
    const origChatId = mockContext.chatId;
    try {
        mockContext.chatId = 'chat_t155_embed_dim';
        mockContext.chatMetadata = {};
        mockContext.chat = [
            { is_user: true, mes: '树林里那座石碑还在吗' },
            { is_user: false, name: '角色A', mes: '石碑被藤蔓盖住了。' }
        ];
        clearStateCache();
        const state = getState();
        state.scene = { location: '林地', in_scene_characters: ['角色A', '玩家'] };
        const mem = {
            id: 'mem-t155',
            content: '森林深处有一座废弃的石碑',
            type: 'fact',
            scope: 'world',
            status: 'triggered',
            lifecycle: 'active',
            trigger_keys: ['石碑'],
            embedding: new Array(1536).fill(0.01)
        };
        state.memories = [mem];

        const qCtx = buildQueryContext(mockContext, state.scene, getSettings());
        const semanticScore = calculateRawSemanticScore(mem, qCtx);
        assert.ok(semanticScore > 0, '维度不一致时必须回退本地向量空间并给出正语义分，而不是直接归零');
    } finally {
        mockContext.chatId = origChatId;
        clearStateCache();
        loadCurrentState();
    }
}, 155);
