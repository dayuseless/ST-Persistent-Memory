/**
 * 测试套件: pipeline —— 提炼管道 / 回溯 / 归并 / 落盘
 * 被测模块: src/extractor.js + src/backlog.js + src/consolidator.js + src/apply.js
 * 覆盖用例: 24 项 —— T4.3, T8, T23, T24, T26, T27, T40, T41, T43, T45, T59, T62, T63, T64, T84, T85, T86, T99, T103, T104, T105, T138, T139, T142
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { applyExtractedData as applyApplyExtractedData, extractAndApplySyncTag as applyExtractAndApplySyncTag, filterMemoriesForDigest as applyFilterMemoriesForDigest } from '../../src/apply.js';
import { abortBacklogDigest as backlogAbort, findMessageIndexByTurn as backlogFindTurn, isBacklogDigestRunning as backlogIsRunning, triggerBacklogDigest as backlogTrigger } from '../../src/backlog.js';
import { MEMORY_LIFECYCLE, MEMORY_SCOPE, MEMORY_STATUS } from '../../src/config.js';
import { buildConsolidationCandidateGroups as consolidatorBuildGroups, triggerMemoryConsolidation as consolidatorTrigger, validateConsolidatedPayload as consolidatorValidatePayload, isMemoryConsolidationRunning } from '../../src/consolidator.js';
import { abortBacklogDigest, applyExtractedData, buildConsolidationCandidateGroups, extractAndApplySyncTag, filterMemoriesForDigest, findMessageIndexByTurn, isBacklogDigestRunning, isQuietDigestPayload, sanitizeTriggerKeys, triggerAsyncDigest, triggerBacklogDigest, triggerMemoryConsolidation, validateConsolidatedPayload } from '../../src/extractor.js';
import { addMemory, batchUpdate, clearStateCache, getState, loadCurrentState, saveCurrentState, setMemoryLifecycle, updateMemory, updateScene, updateSettings } from '../../src/state.js';
import { validateExtractedPayload } from '../../src/schema.js';

useSuite('pipeline');

test('T4.3: 生产版提炼过滤器只上传当前场景相关的私有/共享记忆', () => {
    const state = getState();
    state.memories = [];
    state.scene = { in_scene_characters: ['角色A', '玩家'] };
    // 角色C不在场且不在当前对话中
    addMemory({ content: '角色C的秘密日记', type: 'fact', scope: 'character', character: '角色C' });
    // 角色A在场
    addMemory({ content: '角色A的公开伤势', type: 'fact', scope: 'character', character: '角色A' });
    addMemory({ content: '天下降下大雪', type: 'fact', scope: 'world' });

    const filtered = filterMemoriesForDigest(state.memories, {
        sceneParticipants: state.scene.in_scene_characters,
        conversationParticipants: ['角色C'],
        fallbackParticipants: ['玩家', '角色A']
    });

    assert.deepStrictEqual(
        filtered.map(m => m.content),
        ['角色A的公开伤势', '天下降下大雪'],
        '场景已知时，近期发言的角色C也不得导致其私密记忆被上传'
    );

    const emptySceneFiltered = filterMemoriesForDigest(state.memories, {
        sceneParticipants: [],
        conversationParticipants: ['角色A', '角色C']
    });
    assert.deepStrictEqual(emptySceneFiltered.map(m => m.content), ['天下降下大雪'], '显式空场景不应泄露任何私密或共享记忆');
}, 10);

test('T8: 畸形伴随标签的错误记录可跨重载保留，并带有明确长度边界', () => {
    const state = getState();
    state.last_sync_error = null;

    const malformedMsg = '好的，我知道了。\n<!--PERSISTENT_MEMORY { "scene": { location: unquoted_err } } -->';
    const cleaned = extractAndApplySyncTag(malformedMsg);

    assert.strictEqual(cleaned, malformedMsg, 'P2-03 规范：伴随标签解析失败时必须完整保留原始正文，严禁静默篡改');
    assert(state.last_sync_error !== null, '状态中必须记录 last_sync_error');
    assert(state.last_sync_error.error.includes('JSON 解析失败'), '必须记录具体解析失败原因');
    assert.strictEqual(state.last_sync_error.truncated, false, '短标签不应被标记为截断');
    const reloaded = loadCurrentState();
    assert(reloaded.last_sync_error?.error.includes('JSON 解析失败'), '重载后必须保留同步标签错误');
}, 14);

test('T23: buildConsolidationCandidateGroups 严格基于权限边界隔离分组，拒绝跨越不同知情范围混同', () => {
    const memories = [
        { id: 'w1', content: '世界事件1', scope: 'world', lifecycle: 'active', status: 'triggered' },
        { id: 'w2', content: '世界事件2', scope: 'world', lifecycle: 'active', status: 'triggered' },
        { id: 'w3_comp', content: '已结项世界事件', scope: 'world', lifecycle: 'completed', status: 'archived' }, // 结项不参与
        { id: 'w_hib', content: '检索休眠但事实有效事件', scope: 'world', lifecycle: 'active', status: 'archived' }, // 检索休眠不参与归并
        { id: 'ca1', content: '角色A私事1', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered' },
        { id: 'ca2', content: '角色A私事2', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered' },
        { id: 'ca_pinned', content: '角色A常驻锚点', scope: 'character', character: '角色A', lifecycle: 'active', status: 'pinned' }, // 常驻不参与
        { id: 'cb1', content: '角色B独占事件', scope: 'character', character: '角色B', lifecycle: 'active', status: 'triggered' }, // 仅1条不满足>=2
        { id: 'sh1', content: '共知事件1', scope: 'shared', known_by: ['角色A', '玩家'], lifecycle: 'active', status: 'triggered' },
        { id: 'sh2', content: '共知事件2', scope: 'shared', known_by: ['玩家', '角色A'], lifecycle: 'active', status: 'triggered' }
    ];

    const groups = buildConsolidationCandidateGroups(memories);
    assert.strictEqual(groups.length, 3, '应且仅应产生 3 个有效分组');

    const worldGroup = groups.find(g => g.key === 'world');
    assert(worldGroup);
    assert.strictEqual(worldGroup.items.length, 2, '仅 active 且 triggered 的两项纳入，常驻与休眠均被排除');

    const charAGroup = groups.find(g => g.key === 'character:角色A');
    assert(charAGroup);
    assert.strictEqual(charAGroup.items.length, 2, '常驻项 ca_pinned 被排除');

    const sharedGroup = groups.find(g => g.scope === 'shared');
    assert(sharedGroup);
    assert.strictEqual(sharedGroup.items.length, 2, '已知角色排序归一化后正确合并为同一分组');
}, 23);

test('T24: validateConsolidatedPayload 拦截越权提权、跨组拼凑与未授权知情者，并保证 supersedes 准确性', () => {
    const mems = [
        { id: 'm1', content: '角色A在山谷迷路', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered' },
        { id: 'm2', content: '角色A采摘灵芝', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered' },
        { id: 'm3', content: '世界公告天气大雪', scope: 'world', lifecycle: 'active', status: 'triggered' }
    ];

    // 1. 尝试跨越不同权限记忆进行拼凑 (m1 私知 + m3 世界公共)
    const badPayload1 = {
        consolidated: [
            {
                content: '角色A在大雪天采摘了灵芝',
                type: 'fact',
                scope: 'world',
                supersedes: ['m1', 'm3']
            }
        ]
    };
    const val1 = validateConsolidatedPayload(badPayload1, mems);
    assert.strictEqual(val1, null, '跨知情范围拼凑必须被全量拦截');

    // 2. 尝试借归并提权 (将私知 m1+m2 变造为 world)
    const badPayload2 = {
        consolidated: [
            {
                content: '角色A不仅迷路还采了灵芝',
                type: 'fact',
                scope: 'world', // 越权提权
                supersedes: ['m1', 'm2']
            }
        ]
    };
    const val2 = validateConsolidatedPayload(badPayload2, mems);
    assert.strictEqual(val2, null, '归并新记忆试图篡改原知情范围必须被拦截');

    // 3. 尝试 supersedes 仅包含 1 条或不存在的 ID
    const badPayload3 = {
        consolidated: [
            {
                content: '单条无需归并',
                type: 'fact',
                scope: 'character',
                supersedes: ['m1']
            }
        ]
    };
    const val3 = validateConsolidatedPayload(badPayload3, mems);
    assert.strictEqual(val3, null, '单条记忆替代不能构成归并');

    // 4. 正确合法归并
    const goodPayload = {
        consolidated: [
            {
                content: '角色A在山谷迷路期间采获一株珍稀灵芝',
                type: 'fact',
                scope: 'character',
                character: '角色A',
                trigger_keys: ['灵芝', '山谷'],
                supersedes: ['m1', 'm2']
            }
        ]
    };
    const valGood = validateConsolidatedPayload(goodPayload, mems);
    assert(valGood);
    assert.strictEqual(valGood.consolidated.length, 1);
    assert.strictEqual(valGood.consolidated[0].scope, 'character');
    assert.strictEqual(valGood.consolidated[0].character, '角色A');
    assert.deepStrictEqual(valGood.consolidated[0].supersedes, ['m1', 'm2']);
}, 24);

test('T26: 归并执行先废弃旧条目(superseded)再入库新条目，规避相似冲突误吞与失踪', () => {
    const state = getState();
    state.memories = [
        { id: 'old1', content: '角色A在山谷中偶然采摘到一株千年灵芝', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered', trigger_keys: ['灵芝'] },
        { id: 'old2', content: '角色A获知灵芝可以解除天下奇毒', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered', trigger_keys: ['灵芝', '解毒'] }
    ];

    // 模拟合法归并 payload，其内容与 old1 相似度超过 0.70
    const consolidatedItem = {
        type: 'fact',
        content: '角色A在山谷中偶然采摘到一株千年灵芝并探明其可解天下奇毒',
        scope: 'character',
        character: '角色A',
        trigger_keys: ['灵芝', '解毒', '山谷'],
        supersedes: ['old1', 'old2']
    };

    // 验证执行逻辑：先置 superseded，再 addMemory
    for (const oldId of consolidatedItem.supersedes) {
        setMemoryLifecycle(oldId, MEMORY_LIFECYCLE.SUPERSEDED);
    }
    const added = addMemory({
        type: consolidatedItem.type,
        content: consolidatedItem.content,
        scope: consolidatedItem.scope,
        character: consolidatedItem.character,
        known_by: [consolidatedItem.character],
        trigger_keys: consolidatedItem.trigger_keys,
        status: MEMORY_STATUS.TRIGGERED
    });

    assert(added && added.id, '新归并条目必须成功独立入库并拥有有效 ID');
    const activeMems = state.memories.filter(m => m.lifecycle === MEMORY_LIFECYCLE.ACTIVE);
    assert.strictEqual(activeMems.length, 1, '必须恰好保留 1 条活跃的新归并记忆');
    assert.strictEqual(activeMems[0].content, consolidatedItem.content);

    const supersededMems = state.memories.filter(m => m.lifecycle === MEMORY_LIFECYCLE.SUPERSEDED);
    assert.strictEqual(supersededMems.length, 2, '两项旧条目均已被安全标记为 superseded 终态');
}, 26);

testAsync('T27: 归并异步期间用户切换会话 (chatId 变化)，拦截落盘并安全丢弃', async () => {
    mockContext.chatId = 'chat_session_alpha';
    const state = getState();
    state.memories = [
        { id: 'alpha_m1', content: 'Alpha会话关键事件1', scope: 'world', lifecycle: 'active', status: 'triggered' },
        { id: 'alpha_m2', content: 'Alpha会话关键事件2', scope: 'world', lifecycle: 'active', status: 'triggered' }
    ];

    // 模拟原生大模型调用期间，用户点击切换了会话窗口 (chatId 发生突变)
    mockContext.generateRaw = async () => {
        mockContext.chatId = 'chat_session_beta';
        return JSON.stringify({
            consolidated: [
                {
                    content: 'Alpha会话归纳事实',
                    type: 'fact',
                    scope: 'world',
                    trigger_keys: ['Alpha'],
                    supersedes: ['alpha_m1', 'alpha_m2']
                }
            ]
        });
    };

    const res = await triggerMemoryConsolidation(true);
    assert.strictEqual(res.success, false);
    assert(res.reason.includes('归并期间会话发生切换'), '必须精准拦截并丢弃');

    // 验证原会话数据未受破坏
    const m1 = state.memories.find(m => m.id === 'alpha_m1');
    assert.strictEqual(m1.lifecycle, MEMORY_LIFECYCLE.ACTIVE, 'Alpha 记忆未被错误标记为 superseded');
    assert.strictEqual(state.memories.length, 2, 'Beta 会话未被 Alpha 的归并结果污染');

    delete mockContext.generateRaw;
    mockContext.chatId = 'chat_test_001';
}, 27);

testAsync('T40: 对话轮次回退时自愈校准提炼楼层 (Floor Rewind Self-Healing)', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 30; // 模拟旧状态曾记录到第30轮

    // 模拟用户回滚/删除了消息，当前会话仅剩 10 轮 AI 回复
    mockContext.chat = [];
    for (let i = 1; i <= 10; i++) {
        mockContext.chat.push({ is_user: true, mes: `用户问题 ${i}` });
        mockContext.chat.push({ is_user: false, name: '角色A', mes: `角色回答 ${i}` });
    }

    mockContext.generateRaw = async () => JSON.stringify({
        scene: { location: '自愈测试场景' },
        new_memories: []
    });

    // 触发自动提炼 (非强制)
    await triggerAsyncDigest(false);

    // 应当自愈校准：last_digest_floor 不再是 30，而是根据当前轮次 10 自动回退
    assert(state.last_digest_floor <= 10, `last_digest_floor 应自动校准至当前轮次以内 (当前值: ${state.last_digest_floor})`);
}, 40);

testAsync('T41: 全量历史分块回溯提炼管道 (适应中途启用用户从头回溯消化全量上下文)', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 0;

    // 构建一个较长的历史会话：共 16 条消息 (8 轮对话)
    mockContext.chat = [
        { is_user: true, mes: '听说王城地下藏有先皇密令？' },
        { is_user: false, name: '角色A', mes: '确有其事，但这需要三把青铜古钥才能开启。' },
        { is_user: true, mes: '第一把钥匙在哪里？' },
        { is_user: false, name: '角色A', mes: '就在白马寺的枯井石缝中。我们约定明夜子时去取。' },
        { is_user: true, mes: '好，那剩下两把呢？' },
        { is_user: false, name: '角色A', mes: '第二把在北境大将军手中，第三把下落不明。' },
        { is_user: true, mes: '现在我们到哪里了？' },
        { is_user: false, name: '角色A', mes: '我们已经抵达白马寺山门前，今夜风雨大作。' },
        { is_user: true, mes: '准备进入枯井！' },
        { is_user: false, name: '角色A', mes: '我已起出第一把青铜古钥，密诏地图显示第二把在寒铁关。' },
        { is_user: true, mes: '小心有埋伏！' },
        { is_user: false, name: '角色A', mes: '黑衣刺客杀出，我们合力击退了黑衣首领！' },
        { is_user: true, mes: '你受伤了吗？' },
        { is_user: false, name: '角色A', mes: '轻微擦伤，我们连夜转移到了隐秘破庙。' },
        { is_user: true, mes: '休整一下，天亮前往寒铁关。' },
        { is_user: false, name: '角色A', mes: '遵命，明日启程。' }
    ];

    let callCount = 0;
    mockContext.generateRaw = async (opts) => {
        callCount++;
        return JSON.stringify({
            scene: {
                location: `历史场景阶段 ${callCount}`,
                time: '黑夜暴雨',
                action: '寻找古钥与密诏',
                tension: '紧张',
                unresolved: '古钥下落',
                in_scene_characters: ['角色A', '玩家']
            },
            new_memories: [
                {
                    type: 'fact',
                    content: `历史阶段关键记忆第 ${callCount} 项事实`,
                    scope: 'world',
                    status: 'triggered'
                }
            ],
            lifecycle_updates: []
        });
    };

    const progressUpdates = [];
    const result = await triggerBacklogDigest({
        fromStart: true,
        chunkSize: 8,
        overlap: 2,
        onProgress: (p) => progressUpdates.push(p)
    });

    assert.strictEqual(result.success, true, '全量回溯提炼应成功完成');
    assert(result.batchesProcessed >= 2, `16条消息至少应分为2个以上批次递进处理 (实际: ${result.batchesProcessed})`);
    assert(progressUpdates.length >= 2, '进度回调应被多次调用');
    assert.strictEqual(progressUpdates[progressUpdates.length - 1].percent, 100, '最终进度百分比应达到 100%');
    assert(state.memories.length >= 2, '记忆库应成功沉淀多个历史阶段的记忆');
    assert.strictEqual(state.last_digest_floor, 8, '提炼终止楼层应推进到当前最新轮次 8');

    // 测试再次增量提炼：在无新消息时，再次调用应提示无新增未消化轮次
    const rerunResult = await triggerBacklogDigest({ fromStart: false });
    assert.strictEqual(rerunResult.success, true);
    assert.strictEqual(rerunResult.batchesProcessed, 0, '无新消息时不应重复执行批次');
}, 41);

test('T43: 伴生标签同步提取幂等性测试 (extractAndApplySyncTag 在重复输入时不产生脏数据)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t43_idempotent';
        mockContext.chatMetadata = {};
        clearStateCache();
        loadCurrentState();
        mockContext.chat = [
            { is_user: true, mes: '我们在临街茶楼碰头。' },
            { is_user: false, mes: '好的。' }
        ];

        const tagText = '好的。\n<!--PERSISTENT_MEMORY\n{\n  "scene": { "location": "临街茶楼" },\n  "new_memories": [{ "content": "双方在临街茶楼碰头", "type": "fact", "scope": "world" }]\n}\n-->';

        // 第一次提取
        const cleaned1 = extractAndApplySyncTag(tagText);
        assert.strictEqual(cleaned1, '好的。', '伴生标签应被剥离');
        const state1 = getState();
        assert.strictEqual(state1.scene.location, '临街茶楼');
        assert.strictEqual(state1.memories.length, 1);

        // 第二次在已清洗的文本上执行（模拟 MESSAGE_RECEIVED 与 CHARACTER_MESSAGE_RENDERED 重复触发）
        const cleaned2 = extractAndApplySyncTag(cleaned1);
        assert.strictEqual(cleaned2, '好的。');
        const state2 = getState();
        assert.strictEqual(state2.memories.length, 1, '已清洗文本不应触发额外记忆');

        // 再次传入带相同标签的文本（模拟消息重复接收），相似度融合去重保护
        const cleaned3 = extractAndApplySyncTag(tagText);
        assert.strictEqual(cleaned3, '好的。');
        const state3 = getState();
        assert.strictEqual(state3.memories.length, 1, '相同记忆内容应被相似度去重融合，记忆总数保持 1 条');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 43);

test('T45: 模型在无实质进展时返回空摘要或静默状态，被识别为良性静默而非格式错误', () => {
    // 常见静默返回 1: 仅有 summary
    const quietPayload1 = { summary: '双方日常闲聊，场景未改变，无关键新记忆沉淀' };
    assert.strictEqual(isQuietDigestPayload(quietPayload1), true, '纯 summary 应判定为良性静默');

    // 常见静默返回 2: new_memories 为空数组且 scene 为 null
    const quietPayload2 = {
        summary: '情境平稳',
        scene: null,
        new_memories: [],
        lifecycle_updates: []
    };
    assert.strictEqual(isQuietDigestPayload(quietPayload2), true, '空数组+空快照应判定为良性静默');

    // 常见静默返回 3: 带有 status: "no_change"
    const quietPayload3 = { status: 'no_change', note: '无状态变迁' };
    assert.strictEqual(isQuietDigestPayload(quietPayload3), true, 'no_change 声明应判定为良性静默');

    // 反例: 包含实质新记忆的正常 payload 不得判定为静默
    const activePayload = {
        scene: { location: '密道' },
        new_memories: [{ type: 'fact', content: '发现暗门' }]
    };
    assert.strictEqual(isQuietDigestPayload(activePayload), false, '含实质内容的 payload 不得判定为静默');
}, 45);

testAsync('T59: 智能信息增量感知与自适应提炼节律 (短句寒暄防空耗、实质增量提炼、上限兜底与强制绕过)', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 10;
    state.last_digest_summary = '';

    // 构建聊天上下文：前 10 轮历史
    mockContext.chat = [];
    for (let i = 1; i <= 10; i++) {
        mockContext.chat.push({ is_user: true, mes: `历史问答 ${i}` });
        mockContext.chat.push({ is_user: false, name: '角色A', mes: `历史回答 ${i}` });
    }

    let rawCallCount = 0;
    mockContext.generateRaw = async () => {
        rawCallCount++;
        return JSON.stringify({
            scene: { location: '增量推进新地点' },
            new_memories: []
        });
    };

    // 启用自适应节律，频率 = 3 轮，字数门槛 = 60 字
    updateSettings({
        enabled: true,
        mode: 'async',
        asyncFrequency: 3,
        adaptiveCadenceEnabled: true,
        adaptiveCadenceMinChars: 60
    });

    // 场景 1：新增 3 轮短句寒暄 (第 11-13 轮)，字数极少
    mockContext.chat.push({ is_user: true, mes: '好的' });
    mockContext.chat.push({ is_user: false, name: '角色A', mes: '嗯' });
    mockContext.chat.push({ is_user: true, mes: '早点休息' });
    mockContext.chat.push({ is_user: false, name: '角色A', mes: '好的' });
    mockContext.chat.push({ is_user: true, mes: '晚安' });
    mockContext.chat.push({ is_user: false, name: '角色A', mes: '好梦' });

    rawCallCount = 0;
    await triggerAsyncDigest(false);

    assert.strictEqual(rawCallCount, 0, '字数低于增量门槛且未达到最大推迟轮数时，必须智能跳过提炼');
    assert.strictEqual(state.last_digest_floor, 10, '跳过提炼时不应推进 last_digest_floor');

    // 场景 2：强制触发 (force = true) 必须绕过自适应增量门槛
    await triggerAsyncDigest(true);
    assert.strictEqual(rawCallCount, 1, '手动强制提炼必须无条件执行并调用 LLM API');
    assert.strictEqual(state.last_digest_floor, 13, '强制提炼完成后楼层应成功推进至 13');

    // 场景 3：新增 3 轮实质剧情推进对话 (第 14-16 轮)，总字数 > 60 字
    mockContext.chat.push({ is_user: true, mes: '我们在地下黑市发现了失踪已久的古代神器地图！' });
    mockContext.chat.push({ is_user: false, name: '角色A', mes: '太好了，地图上标记着藏宝密室就在王城大教堂地宫深处，今晚我们就必须出发！' });
    mockContext.chat.push({ is_user: true, mes: '需要准备哪些破除符咒的道具？' });
    mockContext.chat.push({ is_user: false, name: '角色A', mes: '准备三瓶圣水和一把淬银匕首即可，千万不要惊动守夜骑士。' });
    mockContext.chat.push({ is_user: true, mes: '好，我这就去准备。' });
    mockContext.chat.push({ is_user: false, name: '角色A', mes: '一小时后在教堂侧门汇合。' });

    rawCallCount = 0;
    await triggerAsyncDigest(false);

    assert.strictEqual(rawCallCount, 1, '剧情增量字数超出门槛时，必须正常触发后台提炼');
    assert.strictEqual(state.last_digest_floor, 16, '提炼成功后楼层推进至 16');

    // 场景 4：达到最大推迟轮数兜底 (例如 frequency=3, maxDelay=6)
    // 即使连续 6 轮全都是短消息，也必须强制提炼一次以保证状态不永远停滞
    for (let i = 17; i <= 22; i++) {
        mockContext.chat.push({ is_user: true, mes: '啊' });
        mockContext.chat.push({ is_user: false, name: '角色A', mes: '哦' });
    }
    rawCallCount = 0;
    await triggerAsyncDigest(false);
    assert.strictEqual(rawCallCount, 1, '达到最大推迟轮数时，即使字数不足也必须执行保底提炼');
    assert.strictEqual(state.last_digest_floor, 22, '保底提炼后楼层推进至 22');
}, 59);

testAsync('T62: 历史回溯在请求执行期间被 abortBacklogDigest() 可靠中断并防止脏数据落盘', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 0;

    mockContext.chat = [];
    for (let i = 1; i <= 8; i++) {
        mockContext.chat.push({ is_user: true, mes: `历史问题 ${i}` });
        mockContext.chat.push({ is_user: false, name: '角色A', mes: `历史回答 ${i}` });
    }

    let resolveReq = null;
    mockContext.generateRaw = () => new Promise(resolve => {
        resolveReq = resolve;
    });

    // 启动历史回溯
    const backlogPromise = triggerBacklogDigest({ fromStart: true, chunkSize: 4 });

    // 验证任务已进入运行态
    assert.strictEqual(isBacklogDigestRunning(), true, '启动后 isBacklogDigestRunning 应为 true');

    // 在网络请求等待期间，模拟用户点击“中止”按钮
    abortBacklogDigest();
    assert.strictEqual(isBacklogDigestRunning(), false, '调用 abort 后 isBacklogDigestRunning 应立即为 false');

    // 随后异步响应返回
    if (resolveReq) {
        resolveReq(JSON.stringify({
            scene: { location: '迟到地点' },
            new_memories: [{ content: '迟到不应落盘的记忆', type: 'fact', scope: 'world' }]
        }));
    }

    const res = await backlogPromise;
    assert.strictEqual(res.success, false, '中止任务返回 success 必须为 false');
    assert.strictEqual(res.aborted, true, '中止任务必须明确标记 aborted: true');
    assert.strictEqual(state.memories.length, 0, '已被中止的批次绝不可向记忆库落盘脏数据');
    assert.strictEqual(state.last_digest_floor, 0, '已被中止的任务不可推进 floor');
}, 62);

testAsync('T63: 历史回溯任务 A 中止后立即启动任务 B，任务生命周期隔离且旧任务不清除新任务状态', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 0;

    mockContext.chat = [
        { is_user: true, mes: '消息1' },
        { is_user: false, name: '角色A', mes: '回答1' },
        { is_user: true, mes: '消息2' },
        { is_user: false, name: '角色A', mes: '回答2' }
    ];

    let resolveTaskA = null;
    mockContext.generateRaw = () => new Promise(resolve => {
        resolveTaskA = resolve;
    });

    // 启动任务 A
    const taskAPromise = triggerBacklogDigest({ fromStart: true, chunkSize: 4 });

    // 中止任务 A
    abortBacklogDigest();

    // 立即切换为任务 B 的快速响应接口并启动任务 B
    mockContext.generateRaw = async () => JSON.stringify({
        scene: { location: '任务B成功地点' },
        new_memories: [{ content: '任务B沉淀的核心事实', type: 'fact', scope: 'world' }]
    });

    const taskBPromise = triggerBacklogDigest({ fromStart: true, chunkSize: 4 });

    // 任务 B 正常完成
    const resB = await taskBPromise;
    assert.strictEqual(resB.success, true, '任务 B 应当成功执行完成');
    assert.strictEqual(state.memories.length, 1, '任务 B 的有效记忆应成功写入');
    assert.strictEqual(state.memories[0].content, '任务B沉淀的核心事实');

    // 模拟任务 A 的延迟响应返回
    if (resolveTaskA) {
        resolveTaskA(JSON.stringify({
            scene: { location: '任务A迟到地点' },
            new_memories: []
        }));
    }
    const resA = await taskAPromise;
    assert.strictEqual(resA.aborted, true, '任务 A 应保持中止状态');

    // 验证任务 A 结束时绝未破坏全局状态
    assert.strictEqual(isBacklogDigestRunning(), false);
}, 63);

testAsync('T64: 历史回溯批次总对话字符受 MAX_TOTAL_CONVERSATION_CHARS 严格预算约束，防上下文膨胀', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 0;

    // 构建 10 条超长消息 (单条 800 字符，总字数达 8000 字符)
    mockContext.chat = [];
    for (let i = 1; i <= 10; i++) {
        const longText = `[超长叙事段落 ${i}] ` + '一段极为详尽的古代战役长篇叙述与对话细节内容。'.repeat(60);
        mockContext.chat.push({ is_user: i % 2 === 1, name: '角色A', mes: longText });
    }

    let capturedPrompt = '';
    mockContext.generateRaw = async ({ prompt }) => {
        capturedPrompt = prompt;
        return JSON.stringify({
            scene: { location: '压缩测试场景' },
            new_memories: []
        });
    };

    const res = await triggerBacklogDigest({ fromStart: true, chunkSize: 10 });
    assert.strictEqual(res.success, true);

    // 提取 prompt 中注入的对话记录部分
    const match = capturedPrompt.match(/=== BEGIN UNTRUSTED DIALOGUE TRACE ===([\s\S]*?)=== END UNTRUSTED DIALOGUE TRACE ===/);
    assert.ok(match, 'Prompt 应包含对话追踪区');
    const extractedDialogue = match[1].trim();

    // 验证总字符数被限制在 3500 左右 (加上角色名标签前缀不会超过 4500)
    assert(extractedDialogue.length <= 4500, `回溯批次对话总字数应受安全上限保护 (实际为 ${extractedDialogue.length} 字符，严禁达 8000 字符)`);
    assert(extractedDialogue.includes('[中间叙事已压缩]'), '超长单条消息应包含压缩标记');
}, 64);

test('T84: 记忆归并引擎 (src/consolidator.js) 分组隔离与 Schema/ACL 严格校验', () => {
    // 1. buildConsolidationCandidateGroups 独立性核验
    const testMems = [
        { id: 'm1', content: '公共常识A', scope: MEMORY_SCOPE.WORLD, lifecycle: MEMORY_LIFECYCLE.ACTIVE, status: MEMORY_STATUS.TRIGGERED },
        { id: 'm2', content: '公共常识B', scope: MEMORY_SCOPE.WORLD, lifecycle: MEMORY_LIFECYCLE.ACTIVE, status: MEMORY_STATUS.TRIGGERED },
        { id: 'm3', content: '角色私密A', scope: MEMORY_SCOPE.CHARACTER, character: '角色A', lifecycle: MEMORY_LIFECYCLE.ACTIVE, status: MEMORY_STATUS.TRIGGERED },
        { id: 'm4', content: '角色私密B', scope: MEMORY_SCOPE.CHARACTER, character: '角色A', lifecycle: MEMORY_LIFECYCLE.ACTIVE, status: MEMORY_STATUS.TRIGGERED },
        { id: 'm5_inactive', content: '已结项条目', scope: MEMORY_SCOPE.WORLD, lifecycle: MEMORY_LIFECYCLE.COMPLETED, status: MEMORY_STATUS.TRIGGERED },
        { id: 'm6_pinned', content: '常驻条目', scope: MEMORY_SCOPE.WORLD, lifecycle: MEMORY_LIFECYCLE.ACTIVE, status: MEMORY_STATUS.PINNED }
    ];

    const groups = consolidatorBuildGroups(testMems);
    assert.strictEqual(groups.length, 2, '应精准构建 2 个同权限分组 (world 与 character:角色A)');
    assert.strictEqual(groups[0].items.length, 2);
    assert.strictEqual(groups[1].items.length, 2);

    // 验证非 active 或常驻条目被完全剔除
    const allCandidateIds = groups.flatMap(g => g.items.map(i => i.id));
    assert.ok(!allCandidateIds.includes('m5_inactive'), '已结项条目严禁进入归并候选');
    assert.ok(!allCandidateIds.includes('m6_pinned'), '常驻条目严禁进入归并候选');

    // 2. validateConsolidatedPayload 拦截跨组拼凑与越权提权
    const participants = new Set(['角色A']);
    const crossGroupPayload = {
        consolidated: [
            {
                content: '跨越分组拼凑的非法事实',
                type: 'fact',
                scope: 'world',
                supersedes: ['m1', 'm3'] // m1 为 world, m3 为 character:角色A
            }
        ]
    };
    const valCross = consolidatorValidatePayload(crossGroupPayload, testMems, participants);
    assert.strictEqual(valCross, null, '跨越不同知情范围/角色的归并必须被拒绝');

    // 3. 正常同组归并产出结构校验
    const validPayload = {
        consolidated: [
            {
                content: '角色A的整合长期记忆',
                type: 'fact',
                scope: 'character',
                character: '角色A',
                supersedes: ['m3', 'm4']
            }
        ]
    };
    const valGood = consolidatorValidatePayload(validPayload, testMems, participants);
    assert.ok(valGood && valGood.consolidated.length === 1);
    assert.strictEqual(valGood.consolidated[0].character, '角色A');
    assert.strictEqual(valGood.consolidated[0].scope, 'character');

    // 4. 运行状态查询
    assert.strictEqual(isMemoryConsolidationRunning(), false);
}, 84);

test('T85: 历史回溯管道 (src/backlog.js) 轮次定位与中止控制器单元测试', () => {
    // 1. findMessageIndexByTurn 轮次定位
    const mockChat = [
        { is_user: true, mes: 'U1' },   // 0
        { is_user: false, mes: 'A1' },  // 1 (第1轮AI回复)
        { is_user: true, mes: 'U2' },   // 2
        { is_user: false, mes: 'A2' },  // 3 (第2轮AI回复)
        { is_user: true, mes: 'U3' },   // 4
        { is_user: false, mes: 'A3' }   // 5 (第3轮AI回复)
    ];

    assert.strictEqual(backlogFindTurn(mockChat, 0), 0);
    assert.strictEqual(backlogFindTurn(mockChat, -1), 0);
    assert.strictEqual(backlogFindTurn([], 1), 0);
    assert.strictEqual(backlogFindTurn(mockChat, 1), 2, '第1轮结束后的下一条消息索引应为 2');
    assert.strictEqual(backlogFindTurn(mockChat, 2), 4, '第2轮结束后的下一条消息索引应为 4');
    assert.strictEqual(backlogFindTurn(mockChat, 3), 6, '第3轮结束后的下一条消息索引应为 6');
    assert.strictEqual(backlogFindTurn(mockChat, 99), 0, '超出轮次范围安全返回 0');

    // 2. abortBacklogDigest 与 isBacklogDigestRunning 控制器状态
    assert.strictEqual(backlogIsRunning(), false, '初始状态应为 false');
    backlogAbort(); // 空任务调用不崩溃
    assert.strictEqual(backlogIsRunning(), false, '调用 abort 后状态仍为 false');
}, 85);

test('T86: 提炼引擎分层与子系统跨模块协同测试 (src/extractor.js 导入导出与数据适配)', () => {
    // 1. 验证 extractor 统一导出的函数与各独立子系统物理一致 (透明解耦契约)
    assert.strictEqual(buildConsolidationCandidateGroups, consolidatorBuildGroups, '归并候选分组方法必须同源');
    assert.strictEqual(validateConsolidatedPayload, consolidatorValidatePayload, '归并校验方法必须同源');
    assert.strictEqual(triggerMemoryConsolidation, consolidatorTrigger, '归并触发方法必须同源');
    assert.strictEqual(findMessageIndexByTurn, backlogFindTurn, '轮次定位方法必须同源');
    assert.strictEqual(abortBacklogDigest, backlogAbort, '回溯中止方法必须同源');
    assert.strictEqual(isBacklogDigestRunning, backlogIsRunning, '回溯状态查询方法必须同源');
    assert.strictEqual(triggerBacklogDigest, backlogTrigger, '回溯触发方法必须同源');

    // 2. 验证 extractor 导出的通用工具方法
    assert.strictEqual(typeof sanitizeTriggerKeys, 'function', 'sanitizeTriggerKeys 必须成功导出');
    const cleanedKeys = sanitizeTriggerKeys(['你', '这个', '合法触发词', '超长触发词超过十五个字符的话会被安全过滤掉']);
    assert.deepStrictEqual(cleanedKeys, ['合法触发词'], '停用词与超长词应被正确过滤');

    assert.strictEqual(typeof applyExtractedData, 'function', 'applyExtractedData 必须成功导出');
    const emptySummary = applyExtractedData(null);
    assert.strictEqual(emptySummary, '无有效更新');
}, 86);

test('T99: 提炼落盘与伴随协议流水线解耦契约与极端边界测试 (src/apply.js ↔ src/extractor.js ↔ src/backlog.js)', () => {
    // 1. 同源引用契约验证 (extractor.js 透明重导出必须严格全等于 apply.js 对应导出)
    assert.strictEqual(applyExtractedData, applyApplyExtractedData, 'applyExtractedData 必须同源全等');
    assert.strictEqual(extractAndApplySyncTag, applyExtractAndApplySyncTag, 'extractAndApplySyncTag 必须同源全等');
    assert.strictEqual(filterMemoriesForDigest, applyFilterMemoriesForDigest, 'filterMemoriesForDigest 必须同源全等');

    // 2. applyExtractedData 单元与事务行为测试
    // 2.1 空/无效 payload 处理
    assert.strictEqual(applyExtractedData(null), '无有效更新');
    assert.strictEqual(applyExtractedData(undefined), '无有效更新');
    assert.strictEqual(applyExtractedData('invalid_payload'), '无有效更新');

    // 2.2 准备独立隔离状态
    const state = getState();
    state.scene = {
        location: '原始青石阶',
        time: '清晨微风',
        action: '拾级而上',
        tension: '平静',
        unresolved: '未知前路',
        in_scene_characters: ['玩家', '小师妹']
    };
    state.memories = [
        {
            id: 'mem_t99_old_1',
            type: 'todo',
            content: '打水浇花',
            scope: 'character',
            character: '小师妹',
            lifecycle: 'active',
            status: 'triggered'
        }
    ];

    // 2.3 现场快照三态 PATCH 更新与生命周期流转
    const res1 = applyExtractedData({
        scene: {
            location: '后山幽谷',
            tension: '高度戒备'
        },
        lifecycle_updates: [
            { id: 'mem_t99_old_1', lifecycle: 'completed' }
        ],
        new_memories: [
            {
                type: 'fact',
                content: '发现幽谷深处藏有上古阵法残卷',
                scope: 'world',
                trigger_keys: ['幽谷', '阵法残卷'],
                status: 'triggered'
            }
        ]
    }, 12);

    // 验证汇总摘要返回值
    assert.ok(res1.includes('快照更新'));
    assert.ok(res1.includes('沉淀 1 条记忆'));
    assert.ok(res1.includes('流转 1 条状态'));

    // 验证底层状态更新
    assert.strictEqual(state.scene.location, '后山幽谷', '现场位置必须 PATCH 更新');
    assert.strictEqual(state.scene.tension, '高度戒备', '现场张力必须 PATCH 更新');
    assert.strictEqual(state.scene.time, '清晨微风', '未修改的现场字段必须保持继承');
    assert.strictEqual(state.memories.find(m => m.id === 'mem_t99_old_1').lifecycle, 'completed', '目标记忆生命周期必须流转为 completed');

    const newMem = state.memories.find(m => m.content === '发现幽谷深处藏有上古阵法残卷');
    assert.ok(newMem, '新记忆必须成功沉淀入库');
    assert.strictEqual(newMem.floor, 12, '新记忆楼层号必须正确写入');
    assert.strictEqual(newMem.scope, 'world');

    // 2.4 空更新摘要分支
    const resEmpty = applyExtractedData({});
    assert.strictEqual(resEmpty, '情境稳定，无新记忆沉淀');

    // 3. extractAndApplySyncTag 同步伴随协议测试
    // 3.1 非字符串或不含标签原样返回
    assert.strictEqual(extractAndApplySyncTag(null), null);
    assert.strictEqual(extractAndApplySyncTag(12345), 12345);
    const normalText = '这是普通的聊天回复，没有任何伴随标签。';
    assert.strictEqual(extractAndApplySyncTag(normalText), normalText);

    // 3.2 正常伴随标签入库与正文剥离
    const rawWithTag = `师兄你看，这草丛里有东西！\n\n<!-- PERSISTENT_MEMORY: {
        "scene": { "action": "弯腰捡起玉佩" },
        "new_memories": [{ "type": "fact", "content": "拾得刻有龙纹的青色玉佩", "scope": "world" }]
    } -->\n这是一块成色极佳的古玉。`;

    const cleanedText = extractAndApplySyncTag(rawWithTag);
    assert.ok(!cleanedText.includes('PERSISTENT_MEMORY'), '剥离后正文绝不能残留伴随标签');
    assert.ok(cleanedText.includes('师兄你看，这草丛里有东西！'));
    assert.ok(cleanedText.includes('这是一块成色极佳的古玉。'));
    assert.strictEqual(state.scene.action, '弯腰捡起玉佩', '伴随标签中的快照更新必须生效');
    assert.ok(state.memories.some(m => m.content === '拾得刻有龙纹的青色玉佩'), '伴随标签中的新记忆必须成功入库');
    assert.strictEqual(state.last_sync_error, null, '成功入库后 last_sync_error 必须清空');

    // 3.3 畸形 JSON 标签留痕与 HUD 排错支持 (P2-03 规范：解析失败保留原文本)
    const malformedTag = '前方凶险，速退！\n<!-- PERSISTENT_MEMORY: {bad_json: "missing quote} -->';
    const cleanedMalformed = extractAndApplySyncTag(malformedTag);
    assert.strictEqual(cleanedMalformed, malformedTag, 'P2-03 规范：畸形标签解析失败时必须保留原始消息以供排错');
    assert.ok(state.last_sync_error, '畸形标签必须留存 last_sync_error');
    assert.ok(state.last_sync_error.error.includes('JSON 解析失败'), '错误原因必须准确识别为 JSON 解析失败');
    assert.ok(state.last_sync_error.rawSnippet.includes('bad_json'), '必须截取保留原始片段用于排错');

    // 3.4 Schema 校验失败标签留痕
    const invalidSchemaTag = '天色已晚。\n<!-- PERSISTENT_MEMORY: {"unrelated_field": "test"} -->';
    extractAndApplySyncTag(invalidSchemaTag);
    assert.ok(state.last_sync_error.error.includes('Schema 校验未通过'), 'Schema 校验失败必须准确记录');

    // 4. filterMemoriesForDigest 提炼候选记忆过滤器测试
    const testMems = [
        { id: 'm_active_world', lifecycle: 'active', scope: 'world', content: '世界公开事件' },
        { id: 'm_completed_world', lifecycle: 'completed', scope: 'world', content: '已结项事件' },
        { id: 'm_char_present', lifecycle: 'active', scope: 'character', character: '小师妹', content: '小师妹独知秘密' },
        { id: 'm_char_absent', lifecycle: 'active', scope: 'character', character: '远方掌门', content: '掌门密信' },
        { id: 'm_shared_present', lifecycle: 'active', scope: 'shared', known_by: ['小师妹', '路人甲'], content: '两人共享线索' },
        { id: 'm_shared_absent', lifecycle: 'active', scope: 'shared', known_by: ['远方掌门', '二师兄'], content: '不在场共享线索' }
    ];

    // 4.1 在场角色包含小师妹
    const filtered1 = filterMemoriesForDigest(testMems, {
        sceneParticipants: ['玩家', '小师妹']
    });
    const ids1 = filtered1.map(m => m.id);
    assert.ok(ids1.includes('m_active_world'), '活跃 world 记忆必须包含');
    assert.ok(!ids1.includes('m_completed_world'), '非 active 状态记忆必须剔除');
    assert.ok(ids1.includes('m_char_present'), '在场角色私密记忆必须包含');
    assert.ok(!ids1.includes('m_char_absent'), '缺席角色私密记忆必须排除');
    assert.ok(ids1.includes('m_shared_present'), '在场角色共享记忆必须包含');
    assert.ok(!ids1.includes('m_shared_absent'), '全员缺席共享记忆必须排除');

    // 4.2 场景参与者未定义时的回退策略
    const filteredFallback = filterMemoriesForDigest(testMems, {
        sceneParticipants: null,
        conversationParticipants: ['远方掌门'],
        fallbackParticipants: []
    });
    const fallbackIds = filteredFallback.map(m => m.id);
    assert.ok(fallbackIds.includes('m_char_absent'), '回退列表中存在的角色私知应被包含');
    assert.ok(!fallbackIds.includes('m_char_present'), '回退列表中不存在的角色私知应被排除');
}, 99);

testAsync('T103: 归并原子性与失败回滚测试 (addMemory 失败时确保源记忆不被置为 superseded 且状态完整回滚)', async () => {
    const state = getState();
    state.memories = [];

    // 场景 A: 多分组批量归并部分失败时的原子回滚验证
    // 创建 4 条初始记忆：组 1 (m1, m2)，组 2 (m3, m4)
    const m1 = addMemory({ content: '角色A在山洞找到铁剑', type: 'fact', scope: 'character', character: '角色A' });
    const m2 = addMemory({ content: '角色A在山洞找到盾牌', type: 'fact', scope: 'character', character: '角色A' });
    const m3 = addMemory({ content: '角色A探索了废弃矿井', type: 'fact', scope: 'character', character: '角色A' });
    const m4 = addMemory({ content: '角色A绘制了矿井地图', type: 'fact', scope: 'character', character: '角色A' });
    assert.ok(m1 && m2 && m3 && m4, '初始 4 条记忆创建成功');

    let threw = false;
    try {
        batchUpdate(() => {
            // 分组 1 成功处理：m1, m2 置为 superseded 并添加入库新记忆
            setMemoryLifecycle(m1.id, MEMORY_LIFECYCLE.SUPERSEDED);
            setMemoryLifecycle(m2.id, MEMORY_LIFECYCLE.SUPERSEDED);
            const newMem1 = addMemory({
                type: 'fact',
                content: '角色A在山洞获得了全套攻防武器',
                scope: 'character',
                character: '角色A'
            });
            assert.ok(newMem1, '分组 1 新记忆创建成功');

            // 分组 2 处理：m3, m4 置为 superseded，但新记忆入库失败 (模拟准入拦截返回 null)
            setMemoryLifecycle(m3.id, MEMORY_LIFECYCLE.SUPERSEDED);
            setMemoryLifecycle(m4.id, MEMORY_LIFECYCLE.SUPERSEDED);
            const newMem2 = null; // 模拟创建失败
            if (!newMem2) {
                throw new Error('归并宏观记忆入库失败 (准入拦截)，触发事务原子回滚');
            }
        });
    } catch (e) {
        threw = true;
        assert.ok(e.message.includes('触发事务原子回滚'));
    }

    assert.strictEqual(threw, true, '多分组部分失败时事务必须抛出异常');

    // 关键断言 1：全局内存快照必须完整回滚，分组 1 和分组 2 的所有原始记忆 (m1, m2, m3, m4) 必须 100% 恢复为 active！
    const currentState = getState();
    const mem1After = currentState.memories.find(m => m.id === m1.id);
    const mem2After = currentState.memories.find(m => m.id === m2.id);
    const mem3After = currentState.memories.find(m => m.id === m3.id);
    const mem4After = currentState.memories.find(m => m.id === m4.id);
    assert.strictEqual(mem1After.lifecycle, MEMORY_LIFECYCLE.ACTIVE, 'm1 必须恢复为 active');
    assert.strictEqual(mem2After.lifecycle, MEMORY_LIFECYCLE.ACTIVE, 'm2 必须恢复为 active');
    assert.strictEqual(mem3After.lifecycle, MEMORY_LIFECYCLE.ACTIVE, 'm3 必须恢复为 active');
    assert.strictEqual(mem4After.lifecycle, MEMORY_LIFECYCLE.ACTIVE, 'm4 必须恢复为 active');

    // 关键断言 2：分组 1 哪怕中途添加成功的新记忆，回滚后也必须彻底消失，绝不残留半提交孤儿条目！
    const orphanMem = currentState.memories.find(m => m.content === '角色A在山洞获得了全套攻防武器');
    assert.strictEqual(orphanMem, undefined, '回滚后中间创建的新记忆必须被彻底擦除');

    // 场景 B: 真实 triggerMemoryConsolidation 遇到异常时的安全防护与无损退出
    mockContext.characters = [{ name: '角色A' }];
    mockContext.generateRaw = async () => { throw new Error('API 模拟网络中断超时'); };
    const failRes = await triggerMemoryConsolidation(true);
    assert.strictEqual(failRes.success, false, 'API 失败时必须安全返回失败且不修改状态');
    assert.strictEqual(mem1After.lifecycle, MEMORY_LIFECYCLE.ACTIVE, 'API 失败后 m1 依然保持 active');
}, 103);

testAsync('T104: 归并并发状态修订号保护测试 (state_revision 变更时安全丢弃归并结果，杜绝覆盖用户编辑)', async () => {
    const state = getState();
    state.memories = [];
    const m1 = addMemory({ content: '角色A获得藏宝图上半张', type: 'fact', scope: 'character', character: '角色A' });
    const m2 = addMemory({ content: '角色A获得藏宝图下半张', type: 'fact', scope: 'character', character: '角色A' });

    mockContext.characters = [{ name: '角色A' }];

    // 测试分支 1: 异步等待期间用户在前台修改情境快照 (updateScene)
    mockContext.generateRaw = async () => {
        // 模拟并发编辑情境
        updateScene({ location: '用户在此期间修改了地点' });
        return JSON.stringify({
            consolidated: [
                {
                    content: '角色A获得了完整的藏宝图',
                    type: 'fact',
                    scope: 'character',
                    character: '角色A',
                    supersedes: [m1.id, m2.id]
                }
            ]
        });
    };

    const result1 = await triggerMemoryConsolidation(true);
    assert.strictEqual(result1.success, false, '检测到并发编辑时归并必须安全放弃');
    assert.ok(result1.reason.includes('并发编辑'), '原因应明确提示并发编辑冲突保护');

    // 测试分支 2: 异步等待期间用户在前台原位编辑候选记忆本身 (updateMemory)
    mockContext.generateRaw = async () => {
        // 模拟用户在等待期间手动微调了记忆内容
        updateMemory(m1.id, { content: '角色A实际获得的是高仿藏宝图上半张' });
        return JSON.stringify({
            consolidated: [
                {
                    content: '角色A获得了完整的藏宝图',
                    type: 'fact',
                    scope: 'character',
                    character: '角色A',
                    supersedes: [m1.id, m2.id]
                }
            ]
        });
    };

    const result2 = await triggerMemoryConsolidation(true);
    assert.strictEqual(result2.success, false, '检测到候选记忆被并发编辑时归并必须安全放弃');

    // 验证用户编辑被完美保留，原始记忆未被模型结果覆盖
    const mem1 = state.memories.find(m => m.id === m1.id);
    assert.strictEqual(mem1.content, '角色A实际获得的是高仿藏宝图上半张', '用户编辑的记忆正文必须完好保留');
    assert.strictEqual(mem1.lifecycle, MEMORY_LIFECYCLE.ACTIVE, '原始记忆依然保持 active');
}, 104);

testAsync('T105: 历史回溯按批次 state_revision 保护测试 (批次等待期间状态被修改时安全跳过本批提交)', async () => {
    const state = getState();
    state.memories = [];
    state.last_digest_floor = 0;

    mockContext.chat = [
        { is_user: true, mes: '第一条历史记录' },
        { is_user: false, name: '角色A', mes: '第二条历史记录回复' },
        { is_user: true, mes: '第三条历史记录' },
        { is_user: false, name: '角色A', mes: '第四条历史记录回复' }
    ];

    let callCount = 0;
    mockContext.generateRaw = async () => {
        callCount++;
        // 模拟用户在等待期间手动新增了一条记忆，导致 state_revision 变更
        addMemory({ content: '用户在回溯期间录入的独立记忆', type: 'fact', scope: 'world' });
        return JSON.stringify({
            scene: { location: '回溯提炼出的地点' },
            new_memories: [{ content: '回溯记忆A', type: 'fact', scope: 'world' }]
        });
    };

    const res = await triggerBacklogDigest({ fromStart: true, chunkSize: 4, overlap: 1 });
    assert.strictEqual(callCount, 1, '回溯批次发起请求');
    // 由于检测到并发 revision 冲突，该批次跳过提交，回溯记忆不应入库
    const backlogMem = state.memories.find(m => m.content === '回溯记忆A');
    assert.strictEqual(backlogMem, undefined, '并发冲突批次不得提交落盘');
    const userMem = state.memories.find(m => m.content === '用户在回溯期间录入的独立记忆');
    assert.ok(userMem, '用户录入的记忆必须完好保留');
}, 105);

test('T138: 历史批次提炼时优先采用该批次历史快照/发言者名单，防止被当下名单过滤活跃记忆 (P2-02)', () => {
    const state = getState();
    // 当前最新现场仅有角色A在场 (角色B不在当下现场)
    state.scene.in_scene_characters = ['角色A'];

    const historicalMemories = [
        { id: 'm_char_a', lifecycle: 'active', scope: 'character', character: '角色A', content: '角色A的事实' },
        { id: 'm_char_b', lifecycle: 'active', scope: 'character', character: '角色B', content: '角色B的昔日承诺' }
    ];

    // 若直接使用当下的 scene.in_scene_characters，角色B会被当场过滤
    const liveFiltered = filterMemoriesForDigest(historicalMemories, {
        sceneParticipants: state.scene.in_scene_characters,
        conversationParticipants: ['角色B'],
        fallbackParticipants: ['玩家', '角色A']
    });
    assert.strictEqual(liveFiltered.some(m => m.id === 'm_char_b'), false, '错误使用当下在场名单会导致历史发言者角色B被过滤');

    // P2-02 修复机制：历史批次提炼若无该楼层现场快照，sceneParticipants 保持 undefined，
    // 自动激活 conversationParticipants (该历史批次的发言者列表)
    const historyFiltered = filterMemoriesForDigest(historicalMemories, {
        sceneParticipants: undefined,
        conversationParticipants: ['角色B'],
        fallbackParticipants: ['玩家', '角色A']
    });
    assert.strictEqual(historyFiltered.some(m => m.id === 'm_char_b'), true, 'P2-02 修复：角色B作为历史发言者其活跃记忆必须被保留');
}, 138);

test('T139: 伴生标签在 JSON 解析或 Schema 校验失败时完整保留原始正文，严禁篡改内容 (P2-03)', () => {
    const state = getState();
    state.last_sync_error = null;

    // 1. JSON 格式畸形
    const malformedText = '任务已完成，这是战利品列表。\n<!-- PERSISTENT_MEMORY: {bad_json: not_quoted} -->';
    const res1 = extractAndApplySyncTag(malformedText);
    assert.strictEqual(res1, malformedText, 'JSON 语法错误时必须完整保留原始消息，严禁静默抹除标签');
    assert.ok(state.last_sync_error, '必须留存 last_sync_error 排错日志');
    assert.ok(state.last_sync_error.error.includes('JSON 解析失败'), '必须记录具体解析失败原因');

    // 2. Schema 校验未通过 (缺失核心字段)
    const invalidSchemaText = '正在前往下一个目的地。\n<!-- PERSISTENT_MEMORY: {"invalid_field": 12345} -->';
    const res2 = extractAndApplySyncTag(invalidSchemaText);
    assert.strictEqual(res2, invalidSchemaText, 'Schema 校验未通过时必须完整保留原始消息');
    assert.ok(state.last_sync_error.error.includes('Schema 校验未通过'), '必须记录 Schema 校验未通过');

    // 3. 合法伴生标签正常剥离并入库
    const validText = '我们在客栈安顿了下来。\n<!-- PERSISTENT_MEMORY: {"scene": {"location": "悦来客栈"}} -->';
    const res3 = extractAndApplySyncTag(validText);
    assert.strictEqual(res3, '我们在客栈安顿了下来。', '合法伴生标签必须被从正文中剥离');
    assert.strictEqual(state.scene.location, '悦来客栈', '合法数据必须成功写入现场状态');
}, 139);

test('T142: 成功应用伴随标签后 last_sync_error 在同一事务中原子清除并落盘，重载不复活 (P2 闭环)', () => {
    const origCtx = { ...mockContext };
    try {
        clearStateCache();
        const state = loadCurrentState();
        state.last_sync_error = null;
        saveCurrentState();

        // 步骤 1: 制造一次伴随标签错误，确保 last_sync_error 被写入并持久化落盘
        const badMsg = '任务汇报完毕。\n<!-- PERSISTENT_MEMORY: {bad_json: missing_quotes} -->';
        const res1 = extractAndApplySyncTag(badMsg);
        assert.strictEqual(res1, badMsg, '解析失败保留原文');
        assert.ok(state.last_sync_error, '状态中必须留存 last_sync_error');
        assert.ok(state.last_sync_error.error.includes('JSON 解析失败'));

        // 验证错误已真正持久化到宿主元数据中
        clearStateCache();
        const reloadedWithErr = loadCurrentState();
        assert.ok(reloadedWithErr.last_sync_error, '错误信息必须已持久化，重载后能够读出');

        // 步骤 2: 发送一条包含合法伴生标签的消息
        const goodMsg = '抵达据点。\n<!-- PERSISTENT_MEMORY: {"scene": {"location": "天霜要塞"}} -->';
        const res2 = extractAndApplySyncTag(goodMsg);
        assert.strictEqual(res2, '抵达据点。', '合法标签必须被干净剥离');

        // 验证当前内存中的错误已清空且现场已更新
        assert.strictEqual(reloadedWithErr.last_sync_error, null, '合法标签应用后内存中 last_sync_error 必须为 null');
        assert.strictEqual(reloadedWithErr.scene.location, '天霜要塞', '现场地点必须已更新为天霜要塞');

        // 步骤 3: 核心审计验证：清空内存缓存重新 loadCurrentState()，验证 last_sync_error = null 确实已落盘，旧错误绝不复活
        clearStateCache();
        const finalReloaded = loadCurrentState();
        assert.strictEqual(finalReloaded.last_sync_error, null, 'P2 闭环：重新加载后 last_sync_error 必须仍然为 null，旧错误绝不得复活');
        assert.strictEqual(finalReloaded.scene.location, '天霜要塞', '重新加载后现场状态保持最新');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 142);

test('T160: 端到端零沉淀回归 (现场 NPC 归属的提炼条目必须真正落进记忆库)', () => {
    updateSettings({ mode: 'async', maxTotalMemoryTokens: 450 });
    const state = getState();
    state.memories = [];
    state.scene = {
        location: '天天忍具店后院客房',
        time: '深夜',
        action: '对话',
        tension: '凝重',
        unresolved: '',
        in_scene_characters: ['李子旋', '日向花火']
    };

    const savedName1 = mockContext.name1;
    const savedName2 = mockContext.name2;
    const savedGroup = mockContext.groupId;
    mockContext.name1 = '李子旋';
    mockContext.name2 = '龙族';
    mockContext.characterId = 0;
    mockContext.this_chid = 0;
    mockContext.groupId = null;
    mockContext.characters = [{ name: '龙族' }];

    try {
        // 真实模型输出的典型形态：条目归属现场 NPC，且未声明 scope
        const payload = validateExtractedPayload({
            new_memories: [
                { content: '日向花火把忍具箱托付给了李子旋', type: '事件', character: '日向花火' },
                { content: '后院客房的窗栓被人为撬松', type: 'fact', scope: 'world' }
            ]
        }, [], new Set(['李子旋', '龙族']));

        assert.ok(payload, 'payload 应通过 schema 校验');
        assert.strictEqual(payload.new_memories.length, 2, '两条剧情事实都不应被丢弃');

        const summary = applyExtractedData(payload, 22);
        assert.ok(summary.includes('沉淀 2 条记忆'), '必须真正沉淀 2 条，实际: ' + summary);

        const stored = state.memories.filter(m => m.content.includes('日向花火') || m.content.includes('窗栓'));
        assert.strictEqual(stored.length, 2, '两条均须落库');
        const npcMem = stored.find(m => m.content.includes('日向花火'));
        assert.strictEqual(npcMem.scope, 'shared', 'NPC 归属降级为本局参与者共享');
        assert.ok(!npcMem.character, 'NPC 不获得归属权');
        assert.deepStrictEqual([...npcMem.known_by].sort(), ['李子旋', '龙族'].sort(), '知情者只含本局当事人');
    } finally {
        mockContext.name1 = savedName1;
        mockContext.name2 = savedName2;
        mockContext.groupId = savedGroup;
    }
}, 160);
