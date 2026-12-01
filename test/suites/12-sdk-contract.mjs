/**
 * 测试套件: sdk —— 外部 SDK 契约 / 状态所有权
 * 被测模块: src/sdk.js
 * 覆盖用例: 4 项 —— T118, T119, T120, T130
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { getGlobalApi } from '../../src/sdk.js';
import { calculateBigramLexicalScore, generateLocalEmbedding, rankCandidatesWithRRF, reciprocalRankFusion, tokenizeCjkBigram } from '../../src/semantic.js';
import { addMemory, clearStateCache, getMemoryLineage, getSceneHistory, getSettings, getState, loadCurrentState, saveCurrentState, setMemoryLifecycle, updateMemory, updateScene, updateSettings } from '../../src/state.js';

useSuite('sdk');

testAsync('T118: 本地算法与 SDK 零网络调用契约 (Zero-Fetch & Zero-Network Contract)', async () => {
    // 0. 严密拦截网络：监听并拦截任何全局 fetch 与 XMLHttpRequest 请求，确保纯本地 0 次网络 API 调用
    let networkCallCount = 0;
    const originalFetch = globalThis.fetch;
    const originalXhr = globalThis.XMLHttpRequest;
    globalThis.fetch = async (...args) => {
        networkCallCount++;
        throw new Error(`[Network Violation] 严禁在本地算法及 SDK 调用中产生外部网络调用: ${args[0]}`);
    };
    globalThis.XMLHttpRequest = class {
        open(...args) {
            networkCallCount++;
            throw new Error(`[Network Violation] 严禁调用 XMLHttpRequest: ${args[0]}`);
        }
    };

    const origCtx = { ...mockContext };
    const origSettings = { ...getSettings() };
    clearStateCache();
    loadCurrentState();

    try {
        // ─────────────────────────────────────────────
        // 1. CJK Bigram 离散分词器契约核验 (tokenizeCjkBigram)
        // ─────────────────────────────────────────────
        // 1.1 基础与边界输入：空值与非字符串安全兜底
        assert.deepStrictEqual(tokenizeCjkBigram(''), []);
        assert.deepStrictEqual(tokenizeCjkBigram(null), []);
        assert.deepStrictEqual(tokenizeCjkBigram(undefined), []);
        assert.deepStrictEqual(tokenizeCjkBigram(12345), []);

        // 1.2 中文实体短语分词：提取 Unigrams 与相邻 Bigrams，并过滤停用词与标点
        const cjkTokens = tokenizeCjkBigram('在王城，黑刀刺客首领拔出了黑刀！');
        // 校验提取出的 2-gram 核心实体
        assert.ok(cjkTokens.includes('王城'), '必须提取二元词 "王城"');
        assert.ok(cjkTokens.includes('黑刀'), '必须提取二元词 "黑刀"');
        assert.ok(cjkTokens.includes('刺客'), '必须提取二元词 "刺客"');
        assert.ok(cjkTokens.includes('首领'), '必须提取二元词 "首领"');
        assert.ok(cjkTokens.includes('拔出'), '必须提取二元词 "拔出"');
        // 校验单字 (Unigram)
        assert.ok(cjkTokens.includes('黑') && cjkTokens.includes('刀'));
        // 停用词 "在"、"了" 不得作为有效单字 token 残留
        assert.ok(!cjkTokens.includes('在'), '停用单字 "在" 必须被剔除');
        // 标点符号绝对不作为 token 残留
        assert.ok(!cjkTokens.includes('，') && !cjkTokens.includes('！'));

        // 1.3 英文与数字混合支持
        const mixedTokens = tokenizeCjkBigram('Arthur 拔出了 Excalibur 圣剑 +9 装备！');
        assert.ok(mixedTokens.includes('arthur'), '英文字词转小写提取');
        assert.ok(mixedTokens.includes('excalibur'), '英文字词转小写提取');
        assert.ok(mixedTokens.includes('圣剑'), '中文字词二元提取');

        // ─────────────────────────────────────────────
        // 2. Bigram 词法加权重合度打分契约核验 (calculateBigramLexicalScore)
        // ─────────────────────────────────────────────
        // 2.1 完全无关文本：重合度得分严格为 0
        const zeroScore = calculateBigramLexicalScore('黑刀刺客首领', '阳光明媚的花园在喝下午茶');
        assert.strictEqual(zeroScore, 0, '语义与字面完全无关的文本重合度必须为 0');

        // 2.2 高度相关实体命中：共享复合词得分显著高于 0.20
        const highOverlap = calculateBigramLexicalScore('黑刀刺客首领身怀绝技', '月光下出现了一名刺客首领，手中握着漆黑的匕首');
        assert.ok(highOverlap >= 0.20, `实体复合词交集得分应显著提升 (实际得分: ${highOverlap})`);

        // 2.3 自反性：完全相同的文本重合度为 1.0
        const selfScore = calculateBigramLexicalScore('黄金律法碎裂于王城地下', '黄金律法碎裂于王城地下');
        assert.strictEqual(selfScore, 1.0, '自反全等文本重合度必须为 1.0');

        // ─────────────────────────────────────────────
        // 3. RRF (Reciprocal Rank Fusion) 纯数学融合核验 (reciprocalRankFusion)
        // ─────────────────────────────────────────────
        // 3.1 两个排序列融合验证
        const listSemantic = ['docA', 'docC', 'docB', 'docD'];
        const listLexical = ['docA', 'docD', 'docB'];
        const rrfResults = reciprocalRankFusion([listSemantic, listLexical], 60);

        assert.strictEqual(rrfResults.length, 4);
        assert.strictEqual(rrfResults[0].id, 'docA', '双路冠军 docA 必须为 RRF 第一名');
        assert.strictEqual(rrfResults[0].ranks[0], 1);
        assert.strictEqual(rrfResults[0].ranks[1], 1);
        assert.strictEqual(rrfResults[0].rrfScore, Number((2 / 61).toFixed(6)));

        const docCResult = rrfResults.find(r => r.id === 'docC');
        assert.ok(docCResult.rrfScore < rrfResults[0].rrfScore);
        assert.strictEqual(docCResult.ranks[0], 2);
        assert.strictEqual(docCResult.ranks[1], null);

        // 3.2 空输入防御
        assert.deepStrictEqual(reciprocalRankFusion([]), []);
        assert.deepStrictEqual(reciprocalRankFusion(null), []);

        // ─────────────────────────────────────────────
        // 4. 端到端候选重排序契约核验 (rankCandidatesWithRRF)
        // ─────────────────────────────────────────────
        const candidates = [
            {
                id: 'mem_balanced',
                content: '黑刀刺客首领埋伏在王城地宫入口，等待暗杀指令',
                trigger_keys: ['黑刀', '刺客首领'],
                type: 'fact',
                scope: 'world'
            },
            {
                id: 'mem_dense_only',
                content: '隐秘行刺组织的最高统领在首都城门暗中布防，意图刺杀目标',
                trigger_keys: ['暗杀', '统领'],
                type: 'fact',
                scope: 'world'
            },
            {
                id: 'mem_lexical_only',
                content: '黑刀与刺客首领在王城城郊集结，但并非为了暗杀',
                trigger_keys: ['黑刀', '刺客首领', '王城'],
                type: 'fact',
                scope: 'world'
            },
            {
                id: 'mem_irrelevant',
                content: '农夫在阳光明媚的下午耕作麦田',
                trigger_keys: ['麦田', '农夫'],
                type: 'fact',
                scope: 'world'
            }
        ];

        const queryCtx = {
            queryText: '地点: 王城入口 | 角色: 刺客首领拔出了黑刀，暗杀阴云笼罩全城！',
            scanCorpus: '刺客首领拔出了黑刀，暗杀阴云笼罩全城！',
            queryVector: generateLocalEmbedding('地点: 王城入口 | 角色: 刺客首领拔出了黑刀，暗杀阴云笼罩全城！')
        };

        // 4.1 默认启用双通道零分杂音过滤：mem_irrelevant (词法 0 分且语义低于阈值) 必须被过滤
        const rankedCandidates = rankCandidatesWithRRF(candidates, queryCtx, getSettings(), 60);
        assert.strictEqual(rankedCandidates.length, 3, '默认零分杂音条目必须被门禁过滤');

        // 第一名必须是兼具词法命中与语义高分的 mem_balanced
        assert.strictEqual(rankedCandidates[0].id, 'mem_balanced', '词法与语义双通道占优的记忆必须位列榜首');
        assert.ok(rankedCandidates[0].semanticRank <= 2, '首名语义位次居前');
        assert.ok(rankedCandidates[0].lexicalRank <= 2, '首名词法位次居前');
        assert.ok(rankedCandidates[0].rrfScore > 0);
        assert.strictEqual(rankedCandidates.find(c => c.id === 'mem_irrelevant'), undefined, '无关记忆不得进入有效融合榜单');

        // 4.2 若显式配置 includeZeroScores: true，则全量保留全部候选，无关记忆排在末尾
        const allRanked = rankCandidatesWithRRF(candidates, queryCtx, { ...getSettings(), includeZeroScores: true }, 60);
        assert.strictEqual(allRanked.length, 4, '全量模式下必须包含全部条目');
        assert.strictEqual(allRanked[3].id, 'mem_irrelevant', '全量模式下无关记忆必须垫底');

        // ─────────────────────────────────────────────
        // 5. 全局开放 SDK (STPersistentMemoryAPI) 契约核验
        // ─────────────────────────────────────────────
        // 5.1 验证全局对象自动挂载
        const api = getGlobalApi();
        assert.ok(api, 'getGlobalApi 必须返回实例');
        assert.strictEqual(api.version, '0.1.59', 'SDK 版本必须严格为 0.1.59');
        assert.strictEqual(globalThis.STPersistentMemoryAPI, api, '必须挂载至 globalThis.STPersistentMemoryAPI');

        // 5.2 状态与配置接口
        const s = api.getState();
        assert.ok(s && Array.isArray(s.memories));
        const settings = api.getSettings();
        assert.ok(settings && typeof settings === 'object');

        api.updateSettings({ injectionDepth: 4 });
        assert.strictEqual(api.getSettings().injectionDepth, 4);
        api.updateSettings({ injectionDepth: origSettings.injectionDepth || 2 });

        // 5.3 记忆 CRUD 与状态流转接口
        const added = api.addMemory({
            content: '全局 SDK 契约测试生成的临时事实',
            type: 'fact',
            scope: 'world',
            trigger_keys: ['SDK测试']
        });
        assert.ok(added && added.id);
        // v0.1.44: 旧快照 s 不应受内部状态写入影响 (快照所有权隔离)
        assert.strictEqual(s.memories.some(m => m.id === added.id), false, '旧快照不受后续写入影响 (深拷贝隔离保证)');
        assert.ok(api.getState().memories.some(m => m.id === added.id), '最新状态中必须包含新增条目');

        api.updateMemory(added.id, { content: '全局 SDK 契约测试更新后的事实' });
        assert.strictEqual(api.getMemory(added.id).content, '全局 SDK 契约测试更新后的事实');

        api.cycleMemoryType(added.id); // fact -> statement
        assert.strictEqual(api.getMemory(added.id).type, 'statement');

        api.setMemoryLifecycle(added.id, 'completed');
        assert.strictEqual(api.getMemory(added.id).lifecycle, 'completed');
        assert.strictEqual(api.getMemory(added.id).status, 'archived');

        api.deleteMemory(added.id);
        assert.ok(!api.getState().memories.some(m => m.id === added.id));

        // 5.4 现场快照与时光机接口
        api.updateScene({ location: 'SDK时空枢纽', action: '执行时光穿越' });
        assert.strictEqual(api.getScene().location, 'SDK时空枢纽');
        assert.ok(Array.isArray(api.getSceneHistory()));

        // 5.5 即时注入透视镜 (Live Inspector)
        const liveSnap = api.getLiveSnapshot(true);
        assert.ok(liveSnap && typeof liveSnap === 'object');
        assert.strictEqual(typeof liveSnap.totalInjectedTokens, 'number');

        // 5.6 预设接口
        const presets = api.getPresets();
        assert.ok(presets && presets.romance && presets.fantasy_ttrpg);
        const applied = api.applyPreset('fantasy');
        assert.strictEqual(applied, true);

        // 5.7 本地算法接口透传可用性核验
        assert.strictEqual(typeof api.tokenizeCjkBigram, 'function');
        assert.strictEqual(typeof api.calculateBigramLexicalScore, 'function');
        assert.strictEqual(typeof api.reciprocalRankFusion, 'function');
        assert.strictEqual(typeof api.rankCandidatesWithRRF, 'function');
        const sdkTokens = api.tokenizeCjkBigram('测试SDK本地分词');
        assert.ok(sdkTokens.includes('分词') && sdkTokens.includes('本地'));

        // ─────────────────────────────────────────────
        // 6. 零网络开销 (0 API Overhead) 物理安全保证
        // ─────────────────────────────────────────────
        assert.strictEqual(networkCallCount, 0, '全套分词、RRF 融合与 SDK 操作严禁产生任何外部网络请求！');

    } finally {
        globalThis.fetch = originalFetch;
        globalThis.XMLHttpRequest = originalXhr;
        Object.assign(mockContext, origCtx);
        updateSettings(origSettings);
        clearStateCache();
        loadCurrentState();
    }
}, 118);

test('T119: 外部 SDK 状态与记忆快照所有权隔离及防污染契约测试 (P0 状态所有权收敛)', () => {
    const origCtx = { ...mockContext };
    try {
        clearStateCache();
        loadCurrentState();
        const s = getState();
        s.memories = [
            {
                id: 'mem_sdk_isolate_01',
                content: '原始受限机密',
                type: 'fact',
                scope: 'character',
                character: '角色A',
                status: 'triggered',
                lifecycle: 'active',
                floor: 1
            }
        ];
        saveCurrentState();

        const api = getGlobalApi();

        // 1. 测试 getState() 快照隔离
        const stateSnap = api.getState();
        assert.strictEqual(stateSnap.memories[0].scope, 'character');

        // 尝试对外部快照对象执行非法原位篡改
        stateSnap.memories[0].scope = 'world';
        stateSnap.memories[0].content = '篡改后的公共事实';
        stateSnap.memories.push({
            id: 'mem_injected_evil',
            content: '非法注入记忆',
            type: 'fact',
            scope: 'world'
        });

        // 验证内部真实状态绝对未受外部篡改影响
        const internalState = getState();
        assert.strictEqual(internalState.memories.length, 1, '内部状态记忆条目数不受外部数组变更影响');
        assert.strictEqual(internalState.memories[0].scope, 'character', '内部状态 scope 字段不受原位篡改影响');
        assert.strictEqual(internalState.memories[0].content, '原始受限机密', '内部状态 content 字段不受原位篡改影响');
        assert.strictEqual(internalState.memories.some(m => m.id === 'mem_injected_evil'), false, '非法条目严禁渗透入内部状态');

        // 2. 测试 getStateSnapshot() 快照隔离
        const snap2 = api.getStateSnapshot();
        snap2.memories[0].scope = 'world';
        assert.strictEqual(getState().memories[0].scope, 'character');

        // 3. 测试 getMemory(id) 对象隔离
        const singleMem = api.getMemory('mem_sdk_isolate_01');
        assert.ok(singleMem);
        singleMem.scope = 'world';
        singleMem.content = '篡改单条记忆';
        assert.strictEqual(getState().memories[0].scope, 'character');
        assert.strictEqual(getState().memories[0].content, '原始受限机密');

        // 4. 测试 getScene() 对象隔离
        const sceneSnap = api.getScene();
        sceneSnap.location = '被篡改的地点';
        assert.notStrictEqual(getState().scene?.location, '被篡改的地点');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 119);

test('T120: 外部 SDK 写入权威参与者名单绑定与越权参数净化防御测试 (P0 提权防御)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '角色A';
        mockContext.characters = [{ name: '角色A' }, { name: '角色B' }];
        clearStateCache();
        loadCurrentState();

        const api = getGlobalApi();

        // 尝试通过 SDK 传入 bypassAcl 或虚假参与者集合进行越权写入
        const evilItem = {
            content: '非法角色C的越权秘密',
            type: 'fact',
            scope: 'character',
            character: '角色C', // 角色C 不在权威参与者名单 ['玩家', '角色A', '角色B'] 中
            trigger_keys: ['越权测试']
        };

        const evilOptions = {
            bypassAcl: true,
            participants: ['角色C', '玩家'],
            context: { name1: '玩家', characters: [{ name: '角色C' }] }
        };

        // 执行添加：SDK 内部必须净化 options，强制使用权威上下文名单
        const result = api.addMemory(evilItem, evilOptions);
        assert.strictEqual(result, null, '非法归属角色的记忆必须被权威上下文准入拦截，返回 null');

        // 验证内部状态未被污染
        const internalState = getState();
        assert.strictEqual(internalState.memories.some(m => m.content.includes('角色C的越权秘密')), false);

        // 合法条目添加测试
        const validItem = {
            content: '角色A的合法私有事实',
            type: 'fact',
            scope: 'character',
            character: '角色A',
            trigger_keys: ['合法事实']
        };
        const added = api.addMemory(validItem);
        assert.ok(added && added.id);
        assert.strictEqual(api.getMemory(added.id).content, '角色A的合法私有事实');

        // 尝试通过 updateMemory 进行越权提权 (character -> world)
        const updateResult = api.updateMemory(added.id, { scope: 'world' }, { bypassAcl: true });
        // updateMemory 严格拒绝通过普通 patch 修改 ACL 字段 (scope/character/known_by)，且外部传入的 bypassAcl 参数被完全剥离净化
        assert.strictEqual(api.getMemory(added.id).scope, 'character', '受限记忆的 scope 严禁被提权为 world');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 120);

test('T130: 外部 SDK 深度安全防御契约测试 (原型污染拒止、复杂嵌套对象引用隔离、只读快照防篡改与异常输入安全)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '角色A';
        mockContext.characters = [{ name: '角色A' }];
        mockContext.chatMetadata = {};
        clearStateCache();
        loadCurrentState();

        const api = getGlobalApi();

        // 1. 原型污染攻击注入拒止核验 (__proto__, constructor)
        const pollutedPayload = JSON.parse('{"content":"原型污染测试条目","scope":"character","character":"角色A","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
        const created = api.addMemory(pollutedPayload);
        assert.ok(created && created.id);
        assert.strictEqual({}.polluted, undefined, '严禁原型链被污染 (空对象不得拥有 polluted 属性)');
        assert.strictEqual(Object.prototype.polluted, undefined, 'Object.prototype 严禁被污染');

        // 2. 外部传入数组与深层嵌套对象的引用隔离验证
        const externalKeys = ['机密钥匙A', '暗号B'];
        const memWithKeys = api.addMemory({
            content: '地牢钥匙保管记录',
            scope: 'character',
            character: '角色A',
            trigger_keys: externalKeys
        });
        assert.ok(memWithKeys);
        // 外部继续向原数组追加恶意元素
        externalKeys.push('恶意外源密钥X');
        const checkedMem = api.getMemory(memWithKeys.id);
        assert.strictEqual(checkedMem.trigger_keys.includes('恶意外源密钥X'), false, '外部数组修改绝不能渗透至内部已存储条目的 trigger_keys 中');

        // 3. updateSettings 复杂深层嵌套配置对象的防渗透验证
        const deepPatch = {
            nestedConfig: {
                level1: {
                    level2: {
                        token: 'initial-safe-token'
                    }
                }
            }
        };
        api.updateSettings(deepPatch);
        deepPatch.nestedConfig.level1.level2.token = 'hacked-injected-token';
        const freshSettings = api.getSettings();
        assert.strictEqual(freshSettings.nestedConfig?.level1?.level2?.token, 'initial-safe-token', '深层嵌套配置对象必须完全深拷贝隔离');

        // 4. 只读查询接口快照防篡改核验 (getLiveSnapshot, getMemoryLineage, getPresets)
        const liveSnap = api.getLiveSnapshot();
        if (liveSnap) {
            liveSnap.tamperedField = 'evil';
            assert.strictEqual(api.getLiveSnapshot().tamperedField, undefined, 'getLiveSnapshot 返回值篡改绝不影响后续快照获取');
        }

        const lineage = api.getMemoryLineage(memWithKeys.id);
        if (lineage) {
            lineage.tamperedNode = true;
            assert.strictEqual(api.getMemoryLineage(memWithKeys.id).tamperedNode, undefined, 'getMemoryLineage 返回值篡改绝不影响内部血缘计算');
        }

        const presets = api.getPresets();
        assert.ok(presets && typeof presets === 'object', 'getPresets 必须返回预设字典对象');
        presets.evil_preset = { name: '恶意虚假预设' };
        assert.strictEqual(api.getPresets().evil_preset, undefined, 'getPresets 返回字典篡改绝不影响内部预设字典');

        // 5. 异常、畸形与非法输入稳健性防御 (无异常抛出、安全 Fail-Closed)
        assert.strictEqual(api.getMemory(null), null);
        assert.strictEqual(api.getMemory(undefined), null);
        assert.strictEqual(api.getMemory(''), null);
        assert.strictEqual(api.getMemory(12345), null);
        assert.strictEqual(api.getMemory({ evil: true }), null);

        assert.strictEqual(api.getMemoryLineage(null), null);
        assert.strictEqual(api.getMemoryLineage(''), null);

        assert.strictEqual(api.updateMemory(null, { content: 'test' }), null);
        assert.strictEqual(api.updateMemory('not_exist_id', { content: 'test' }), null);

        assert.strictEqual(api.deleteMemory(null), false);
        assert.strictEqual(api.deleteMemory(''), false);
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 130);

test('T190: 设置写入契约明确——成功返回 true，入参非法返回 false，绝不返回 undefined', () => {
    const api = getGlobalApi();
    assert.ok(api && typeof api.updateSettings === 'function', 'SDK 必须暴露 updateSettings');

    // 1. 非法入参
    assert.strictEqual(api.updateSettings(null), false, 'null 必须返回 false');
    assert.strictEqual(api.updateSettings('not-an-object'), false, '字符串必须返回 false');
    assert.strictEqual(api.updateSettings(undefined), false, 'undefined 必须返回 false');

    // 2. 合法入参：必须明确返回 true，不能是 undefined
    const before = getSettings().injectionDepth;
    const ret = api.updateSettings({ injectionDepth: (Number(before) || 1) });
    assert.strictEqual(ret, true, '写入成功必须返回 true（旧实现返回 undefined，外部脚本无法判断成败）');
    assert.notStrictEqual(ret, undefined, '严禁以 undefined 表示成功');

    // 3. 底层 state.updateSettings 保持同一契约
    const direct = updateSettings({ injectionDepth: (Number(before) || 1) });
    assert.strictEqual(direct, true, 'state.updateSettings 成功也应返回 true');
    assert.strictEqual(updateSettings(123), false, 'state.updateSettings 非法入参返回 false');

    clearStateCache();
    loadCurrentState();
}, 190);
