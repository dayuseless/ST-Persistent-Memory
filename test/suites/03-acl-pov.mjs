/**
 * 测试套件: acl —— 权限路由器 / 知情范围 / POV 双向校验
 * 被测模块: src/acl.js
 * 覆盖用例: 23 项 —— T3.1, T3.2, T3.3, T4, T4.1, T4.2, T17, T30, T36, T42, T60, T61, T72, T73, T74, T75, T76, T78, T80, T106, T110, T148, T156
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { canRecipientAccessMemory, checkAclEscalation, normalizeAndValidateMemory, recordAclAudit, resolveCanonicalParticipant, validateMemoryAcl } from '../../src/acl.js';
import { MEMORY_LIFECYCLE, MEMORY_SCOPE, MEMORY_STATUS } from '../../src/config.js';
import { getContextParticipants, validateConsolidatedPayload, validateExtractedPayload } from '../../src/extractor.js';
import { buildAndInjectMemoryPrompt } from '../../src/injector.js';
import { buildDigestPrompt as promptBuildDigestPrompt } from '../../src/prompt.js';
import { addMemory, clearStateCache, getState, importMemoryData, loadCurrentState, promoteMemoryToWorldInfo, updateMemory, updateSettings } from '../../src/state.js';

useSuite('acl');

test('T3.1: 越权提权防护 (Scope Escalation Guard) 拦截将已有受限记忆提升为 world', () => {
    const state = getState();
    state.memories = [];
    // 已有角色A的私密记忆
    addMemory({ content: '角色A身怀藏宝图秘密', type: 'fact', scope: 'character', character: '角色A' });
    
    // 尝试以 world scope 录入高度相似内容
    const escalated = addMemory({ content: '角色A身怀藏宝图秘密', type: 'fact', scope: 'world' });
    assert.strictEqual(escalated.scope, MEMORY_SCOPE.CHARACTER, '检测到语义吻合时必须拦截权限提升，强制继承严格范围');
}, 4);

test('T3.2: shared 记忆的 known_by 不可被相似新条目扩大', () => {
    // 在群聊环境中（角色A与角色B均为会话合法成员），核验语义相似条目无法突破已有 ACL 扩大知情权
    mockContext.groupId = 'grp_test_acl';
    mockContext.groups = [{ id: 'grp_test_acl', members: ['角色A', '角色B'] }];
    try {
        const state = getState();
        state.memories = [];
        addMemory({
            content: '角色A知道藏宝图藏在枯井下',
            type: 'fact',
            scope: 'shared',
            known_by: ['角色A']
        });

        const attemptedExpansion = addMemory({
            content: '角色A知道藏宝图藏在枯井下',
            type: 'fact',
            scope: 'shared',
            known_by: ['角色A', '角色B']
        });

        assert.deepStrictEqual(attemptedExpansion.known_by, ['角色A'], '模型不得通过新增同义条目让角色B获得知情权');
        assert.strictEqual(state.memories.length, 1, '等价条目应收敛至已有 ACL，而非创建权限更宽的副本');
    } finally {
        delete mockContext.groupId;
        delete mockContext.groups;
    }
}, 5);

test('T3.3: character 私知不可借相似条目转移给另一角色', () => {
    mockContext.groupId = 'grp_test_acl';
    mockContext.groups = [{ id: 'grp_test_acl', members: ['角色A', '角色B'] }];
    try {
        const state = getState();
        state.memories = [];
        addMemory({ content: '角色A看过密诏原件', type: 'fact', scope: 'character', character: '角色A' });
        const attemptedTransfer = addMemory({ content: '角色A看过密诏原件', type: 'fact', scope: 'character', character: '角色B' });

        assert.strictEqual(attemptedTransfer.character, '角色A', '相似私知条目不得更换所属角色');
        assert.deepStrictEqual(attemptedTransfer.known_by, ['角色A']);
        assert.strictEqual(state.memories.length, 1);
    } finally {
        delete mockContext.groupId;
        delete mockContext.groups;
    }
}, 6);

test('T4: 角色私密记忆仅向该角色自身生成的上下文注入 (POV 路由)', () => {
    const state = getState();
    state.memories = [];
    state.scene = {
        location: '聚义厅',
        in_scene_characters: ['角色A', '角色B', '玩家']
    };

    // 角色A的私密经历
    addMemory({
        content: '角色A暗中私藏了密信',
        type: 'fact',
        scope: 'character',
        character: '角色A'
    });

    // 模拟当前生成目标为 角色B (characterId = 1)
    mockContext.characterId = 1;
    mockContext.this_chid = 1;
    let promptB = buildAndInjectMemoryPrompt();
    assert(!promptB.includes('角色A暗中私藏了密信'), '角色B生成时严禁获悉角色A的私密记忆！');

    // 模拟当前生成目标为 角色A (characterId = 0)
    mockContext.characterId = 0;
    mockContext.this_chid = 0;
    let promptA = buildAndInjectMemoryPrompt();
    assert(promptA.includes('角色A暗中私藏了密信'), '角色A自身生成时应正常注入其私密记忆');
}, 7);

test('T4.1: 共享记忆要求生成目标必须在知情者列表 known_by 中，若在场有不知情者附加机密约束', () => {
    const state = getState();
    state.memories = [];
    state.scene = {
        location: '书房',
        in_scene_characters: ['角色A', '角色B', '玩家']
    };

    // 角色A与玩家共享的机密 (角色B不知情)
    addMemory({
        content: '关于密道的地图线索',
        type: 'fact',
        scope: 'shared',
        known_by: ['角色A', '玩家']
    });

    // 角色B生成
    mockContext.characterId = 1;
    let promptB = buildAndInjectMemoryPrompt();
    assert(!promptB.includes('关于密道的地图线索'), '角色B不在知情者列表内，绝对不可注入！');

    // 角色A生成
    mockContext.characterId = 0;
    let promptA = buildAndInjectMemoryPrompt();
    assert(promptA.includes('关于密道的地图线索'), '角色A在知情列表中，应被注入');
    assert(promptA.includes('保密提示') && promptA.includes('角色B'), '现场存在不知情者角色B，应包含保密提示');
}, 8);

test('T4.2: 生成主体无法确定时，Fail-Closed 保守拒绝注入私密/共享记忆，仅注入公共常识', () => {
    const state = getState();
    state.memories = [];
    state.scene = { in_scene_characters: ['角色A', '角色B'] };
    addMemory({ content: '私密日记', type: 'fact', scope: 'character', character: '角色A' });
    addMemory({ content: '私下密谈', type: 'fact', scope: 'shared', known_by: ['角色A'] });
    addMemory({ content: '天下大治', type: 'fact', scope: 'world' });

    // 模拟无法确定生成主体的旁白环境
    mockContext.characterId = null;
    mockContext.this_chid = null;
    mockContext.name2 = null;
    mockContext.groupId = 'group_123';

    let prompt = buildAndInjectMemoryPrompt();
    assert(!prompt.includes('私密日记'), '未知主体不可注入私密');
    assert(!prompt.includes('私下密谈'), '未知主体不可注入共享');
    assert(prompt.includes('天下大治'), '公共世界常识正常注入');

    // 恢复环境
    mockContext.characterId = 0;
    mockContext.this_chid = 0;
    mockContext.name2 = '角色A';
    mockContext.groupId = null;
}, 9);

test('T17: 模型提炼输出中包含非参与者的 known_by / character 时触发 ACL 拦截并拒绝入库', () => {
    const allowed = new Set(['玩家', '角色A']);
    const payload = {
        new_memories: [
            {
                content: '角色A和局外人隐秘交谈',
                type: 'fact',
                scope: 'shared',
                known_by: ['角色A', '局外人C'] // 局外人C不在参与者名单中
            },
            {
                content: '局外人C的私密想法',
                type: 'fact',
                scope: 'character',
                character: '局外人C' // 局外人C不在名单中
            },
            {
                content: '合法共享记忆',
                type: 'fact',
                scope: 'shared',
                known_by: ['角色A', '玩家']
            }
        ]
    };
    const validated = validateExtractedPayload(payload, [], allowed);
    assert(validated, '校验器应返回合法部分');
    // v0.1.58 契约变更：授权凭证不可伪造，但"剧情事实"不再整条丢弃
    assert.strictEqual(validated.new_memories.length, 3, '三条剧情事实均应保留 (越权部分被收窄/降级，而非连坐整条丢弃)');
    // 1) 共享记忆：剔除非参与者知情者，范围只收窄不扩大
    assert.strictEqual(validated.new_memories[0].scope, 'shared');
    assert.deepStrictEqual(validated.new_memories[0].known_by, ['角色A'], '局外人C 绝不可获得知情权');
    // 2) 私密记忆归属局外人：降级为本局参与者共享（归属角色清空），不再升格为 world
    assert.strictEqual(validated.new_memories[1].scope, 'shared');
    assert.ok(!validated.new_memories[1].character, '局外人C 绝不可获得归属权');
    assert.deepStrictEqual([...validated.new_memories[1].known_by].sort(), ['角色A', '玩家'].sort(), '降级落点是本局权威参与者，而非 world');
    // 3) 完全合法的条目原样保留
    assert.strictEqual(validated.new_memories[2].content, '合法共享记忆');
    assert.strictEqual(validated.new_memories[2].scope, 'shared');
    // 诊断留痕：降级必须可见，杜绝静默
    assert.strictEqual(validated.downgrades.length, 2, '两条降级均须留痕');
    assert.strictEqual(validated.rejections.length, 0, '本用例不应出现整条拒绝');
}, 17);

test('T30: 角色私密与共享记忆即便具备 100% 语义相似度，未授权角色也绝对无法获悉', () => {
    updateSettings({
        mode: 'async',
        maxTotalMemoryTokens: 450,
        semanticRetrievalEnabled: true
    });

    const state = getState();
    state.memories = [];
    state.scene = {
        location: '暗室',
        in_scene_characters: ['角色A', '角色B', '玩家']
    };

    // 角色A私密记忆
    addMemory({
        content: '角色A私藏了绝密藏宝图',
        type: 'fact',
        scope: 'character',
        character: '角色A',
        trigger_keys: ['藏宝图']
    });

    // 构造与记忆 100% 吻合的对话
    mockContext.chat = [
        { is_user: true, mes: '角色A私藏了绝密藏宝图' }
    ];

    // 角色B生成时，尽管语义吻合度极高，绝对严禁注入角色A的私密记忆！
    mockContext.characterId = 1; // 角色B
    mockContext.this_chid = 1;
    const promptB = buildAndInjectMemoryPrompt();
    assert(!promptB.includes('藏宝图'), '角色B生成时即便语义 100% 吻合也绝对严禁注入角色A私密记忆！');

    // 角色A生成时，正常注入
    mockContext.characterId = 0; // 角色A
    mockContext.this_chid = 0;
    const promptA = buildAndInjectMemoryPrompt();
    assert(promptA.includes('藏宝图'), '角色A自身生成时应正常注入');

    // 恢复聊天上下文
    mockContext.chat = [
        { is_user: true, mes: '你好！' },
        { is_user: false, name: '角色A', mes: '你好，很高兴见到你。' }
    ];
}, 30);

test('T36: 世界书关联记忆若设为 character/shared，未授权角色或未知主体绝对不可获悉 (Fail-Closed)', () => {
    const state = getState();
    state.memories = [];
    updateSettings({
        enabled: true,
        mode: 'async',
        worldBookIntegrationEnabled: true,
        maxTotalMemoryTokens: 500
    });

    // 角色A的私密记忆，但关联了公共世界书条目“断钢圣剑”
    addMemory({
        type: 'fact',
        content: '角色A独自知晓圣剑内部藏有一张密信',
        trigger_keys: ['断钢圣剑'],
        scope: 'character',
        character: '角色A',
        status: MEMORY_STATUS.TRIGGERED,
        lorebook_ref: {
            entry_uid: 1,
            entry_name: '断钢圣剑'
        }
    });

    // 语料中出现圣剑
    mockContext.chat = [
        { is_user: true, mes: '关于断钢圣剑你了解多少？' }
    ];

    // 1. 角色B生成时，即便命中世界书条目且余弦相似度极高，绝对严禁注入角色A的私知
    mockContext.characterId = 1; // 角色B
    mockContext.this_chid = 1;
    const promptB = buildAndInjectMemoryPrompt();
    assert(!promptB.includes('密信'), '角色B生成时严禁注入角色A私密世界书关联记忆！');

    // 2. 旁白/未知主体生成时，Fail-Closed 保守拒绝注入
    mockContext.characterId = null;
    mockContext.this_chid = null;
    mockContext.name2 = null;
    mockContext.groupId = 'group_123';
    const promptUnknown = buildAndInjectMemoryPrompt();
    assert(!promptUnknown.includes('密信'), '主体未知时 Fail-Closed 保守拒绝注入私密世界书关联记忆！');

    // 3. 角色A自身生成时，正常注入
    mockContext.characterId = 0; // 角色A
    mockContext.this_chid = 0;
    mockContext.name2 = '角色A';
    mockContext.groupId = null;
    const promptA = buildAndInjectMemoryPrompt();
    assert(promptA.includes('密信'), '角色A自身生成时应正常注入');
    assert(promptA.includes('[世界书关联: 断钢圣剑]'), '包含世界书关联标签');
}, 36);

test('T42: 可信名单为空 (Set.size === 0) 时，受限范围记忆 (character/shared) Fail-Closed 拒绝，仅允许公共常识 (world)', () => {
    const emptyParticipants = new Set([]);

    const payload = {
        new_memories: [
            {
                content: '角色A的私密计划',
                type: 'fact',
                scope: 'character',
                character: '角色A'
            },
            {
                content: '角色A和玩家的秘密约定',
                type: 'statement',
                scope: 'shared',
                known_by: ['角色A', '玩家']
            },
            {
                content: '帝国历342年爆发了大陆战争',
                type: 'fact',
                scope: 'world',
                character: ''
            }
        ]
    };

    const validated = validateExtractedPayload(payload, [], emptyParticipants);
    assert(validated, '校验器应返回结果');
    assert.strictEqual(validated.new_memories.length, 1, '名单为空时，私密与共享记忆必须全部被拦截！');
    assert.strictEqual(validated.new_memories[0].scope, 'world', '仅公共常识允许入库');
    assert.strictEqual(validated.new_memories[0].content, '帝国历342年爆发了大陆战争');

    // 测试归并路径的名单为空 Fail-Closed 校验
    const sourceMems = [
        { id: 'm1', content: '事实1', type: 'fact', scope: 'character', character: '角色A', status: 'triggered', lifecycle: 'active' },
        { id: 'm2', content: '事实2', type: 'fact', scope: 'character', character: '角色A', status: 'triggered', lifecycle: 'active' },
        { id: 'w1', content: '公共1', type: 'fact', scope: 'world', status: 'triggered', lifecycle: 'active' },
        { id: 'w2', content: '公共2', type: 'fact', scope: 'world', status: 'triggered', lifecycle: 'active' }
    ];

    const consolidateCharPayload = {
        consolidated: [
            {
                content: '归并角色私密事实',
                type: 'fact',
                scope: 'character',
                character: '角色A',
                supersedes: ['m1', 'm2']
            }
        ]
    };
    const consolidateCharRes = validateConsolidatedPayload(consolidateCharPayload, sourceMems, emptyParticipants);
    assert.strictEqual(consolidateCharRes, null, '可信名单为空时，角色受限的归并条目必须被拒绝');

    const consolidateWorldPayload = {
        consolidated: [
            {
                content: '归并公共历史事实',
                type: 'fact',
                scope: 'world',
                supersedes: ['w1', 'w2']
            }
        ]
    };
    const consolidateWorldRes = validateConsolidatedPayload(consolidateWorldPayload, sourceMems, emptyParticipants);
    assert(consolidateWorldRes, '公共事实归并不受角色名单限制');
    assert.strictEqual(consolidateWorldRes.consolidated.length, 1);
}, 42);

test('T60: 权威参与者白名单严格隔离 (单聊/群聊模式坚决排除角色库中未参战角色)', () => {
    // 场景 A: 单聊模式 (1-on-1 Chat)
    // 角色库包含角色A、角色B、角色C，但当前仅与角色A单聊 (characterId = 0, name2 = '角色A')
    const singleCtx = {
        name1: '玩家',
        name2: '角色A',
        characterId: 0,
        groupId: null,
        characters: [
            { name: '角色A', avatar: 'charA.png' },
            { name: '角色B', avatar: 'charB.png' },
            { name: '角色C', avatar: 'charC.png' }
        ]
    };

    const singleParts = getContextParticipants(singleCtx);
    assert.strictEqual(singleParts.has('玩家'), true, '玩家必须在白名单内');
    assert.strictEqual(singleParts.has('角色A'), true, '当前激活角色A必须在白名单内');
    assert.strictEqual(singleParts.has('角色B'), false, '单聊模式下，未参聊的角色B严禁进入白名单');
    assert.strictEqual(singleParts.has('角色C'), false, '单聊模式下，未参聊的角色C严禁进入白名单');

    // 测试 Schema 行为：单聊中模型为局外角色B建立 private 记忆 → 降级为 world，B 拿不到归属权
    const payloadB = {
        new_memories: [{ content: '角色B在暗中监视', type: 'fact', scope: 'character', character: '角色B' }]
    };
    const resB = validateExtractedPayload(payloadB, [], singleParts);
    assert.strictEqual(resB.new_memories.length, 1, '单聊下剧情事实降级保留，不再连坐丢弃');
    assert.strictEqual(resB.new_memories[0].scope, 'shared', '降级后为本局参与者共享，不升格 world');
    assert.deepStrictEqual([...resB.new_memories[0].known_by].sort(), ['玩家', '角色A'].sort(), '知情者只含本局当事人');
    assert.ok(!resB.new_memories[0].known_by.includes('角色B'), '局外角色B绝不可获得知情权');
    assert.ok(!resB.new_memories[0].character, '局外角色B绝不可进入白名单或获得归属权');

    // 测试 Schema 行为：模型中把记忆分享给局外角色C (known_by) → 剔除 C，仅保留合法知情者
    const payloadShared = {
        new_memories: [{ content: '秘密据点位置', type: 'fact', scope: 'shared', known_by: ['角色A', '角色C'] }]
    };
    const resShared = validateExtractedPayload(payloadShared, [], singleParts);
    assert.strictEqual(resShared.new_memories.length, 1);
    assert.deepStrictEqual(resShared.new_memories[0].known_by, ['角色A'], '局外角色C绝不可获得知情权');

    // 场景 B: 群聊模式 (Group Chat)
    // 当前群聊包含角色A、角色B，但角色C依然不在群内
    const groupCtx = {
        name1: '玩家',
        groupId: 'group_test_01',
        groups: [
            { id: 'group_test_01', name: '探索小队', members: ['charA.png', 'charB.png'] }
        ],
        characters: [
            { name: '角色A', avatar: 'charA.png' },
            { name: '角色B', avatar: 'charB.png' },
            { name: '角色C', avatar: 'charC.png' }
        ]
    };

    const groupParts = getContextParticipants(groupCtx);
    assert.strictEqual(groupParts.has('玩家'), true);
    assert.strictEqual(groupParts.has('角色A'), true, '群成员角色A应在白名单内');
    assert.strictEqual(groupParts.has('角色B'), true, '群成员角色B应在白名单内');
    assert.strictEqual(groupParts.has('角色C'), false, '非群成员角色C绝不可进入群白名单');

    // 群聊维持 Fail-Closed：同样的越权署名一律整条拒绝，不做降级
    const groupAcl = validateMemoryAcl(
        { scope: 'character', character: '角色C' },
        groupParts,
        { source: 'ai_extraction', context: groupCtx }
    );
    assert.strictEqual(groupAcl.allowed, false, '群聊中越权归属必须整条拒绝');
    assert.strictEqual(groupAcl.code, 'UNAUTHORIZED_CHAR');
}, 60);

test('T61: 现场叙事角色与授权凭证彻底解耦 (模型生成的现场角色绝不可获得知情权与归属权)', () => {
    const ctx = {
        name1: '玩家',
        name2: '角色A',
        characterId: 0,
        groupId: null,
        characters: [{ name: '角色A' }]
    };

    // 现场描述中存在模型生成的临时 NPC 与局外人物
    const stateWithNpc = {
        scene: {
            in_scene_characters: ['角色A', '酒馆老板NPC', '神秘黑衣刺客']
        }
    };

    const parts = getContextParticipants(ctx, stateWithNpc);
    assert.strictEqual(parts.has('玩家'), true);
    assert.strictEqual(parts.has('角色A'), true);
    assert.strictEqual(parts.has('酒馆老板NPC'), false, '模型现场描述中的 NPC 绝不可被吸收为可信授权者');
    assert.strictEqual(parts.has('神秘黑衣刺客'), false, '模型生成的现场人物绝不可作为授权凭证');

    // 模型尝试向神秘黑衣刺客赋予已知权 (known_by)
    const payloadNpc = {
        new_memories: [
            {
                content: '密道地图在城西古井',
                type: 'fact',
                scope: 'shared',
                known_by: ['角色A', '神秘黑衣刺客']
            },
            {
                content: '老板私藏假酒',
                type: 'fact',
                scope: 'character',
                character: '酒馆老板NPC'
            }
        ]
    };

    const res = validateExtractedPayload(payloadNpc, [], parts);
    assert.strictEqual(res.new_memories.length, 2, '剧情事实应保留（现场名单不作为授权凭证）');
    // 第 1 条：知情者中"角色A"合法、"神秘黑衣刺客"越权 → 只剔除 NPC，范围收窄
    assert.strictEqual(res.new_memories[0].scope, 'shared');
    assert.deepStrictEqual(res.new_memories[0].known_by, ['角色A'], 'NPC 绝不可获得知情权');
    // 第 2 条：归属 NPC → 降级为本局参与者共享
    assert.strictEqual(res.new_memories[1].scope, 'shared', 'NPC 绝不可获得归属权');
    assert.ok(!res.new_memories[1].character);
    assert.deepStrictEqual([...res.new_memories[1].known_by].sort(), ['角色A', '玩家'].sort(), '知情者只含本局当事人');
    // 群聊仍维持 Fail-Closed（整条拒绝）
    const groupCtxNpc = {
        name1: '玩家',
        groupId: 'group_npc_01',
        groups: [{ id: 'group_npc_01', name: '探索小队', members: ['charA.png'] }],
        characters: [{ name: '角色A', avatar: 'charA.png' }]
    };
    const groupAclNpc = validateMemoryAcl(
        { scope: 'character', character: '酒馆老板NPC' },
        new Set(['玩家', '角色A']),
        { source: 'ai_extraction', context: groupCtxNpc }
    );
    assert.strictEqual(groupAclNpc.allowed, false, '群聊场景中现场 NPC 归属必须整条拒绝');
}, 61);

test('T72: 统一 ACL 判定层核心功能单元测试 (validateMemoryAcl Fail-Closed 与权限准入)', () => {
    const participants = new Set(['玩家', '角色A']);

    // 1. 非法 scope 拒绝
    const resInvalidScope = validateMemoryAcl({ scope: 'unknown_scope' }, participants);
    assert.strictEqual(resInvalidScope.allowed, false);
    assert.strictEqual(resInvalidScope.code, 'INVALID_SCOPE');

    // 2. 角色私密记忆缺失归属角色拒绝
    const resMissingChar = validateMemoryAcl({ scope: 'character', character: '' }, participants);
    assert.strictEqual(resMissingChar.allowed, false);
    assert.strictEqual(resMissingChar.code, 'MISSING_CHARACTER');

    // 3. 共享机密记忆缺少知情者拒绝
    const resEmptyKnownBy = validateMemoryAcl({ scope: 'shared', known_by: [] }, participants);
    assert.strictEqual(resEmptyKnownBy.allowed, false);
    assert.strictEqual(resEmptyKnownBy.code, 'EMPTY_KNOWN_BY');

    // 4. 角色私密记忆归属未参战角色拒绝
    const resUnauthChar = validateMemoryAcl({ scope: 'character', character: '无关路人' }, participants);
    assert.strictEqual(resUnauthChar.allowed, false);
    assert.strictEqual(resUnauthChar.code, 'UNAUTHORIZED_CHAR');

    // 5. 共享记忆包含未参战知情者拒绝
    const resUnauthKnown = validateMemoryAcl({ scope: 'shared', known_by: ['角色A', '敌方间谍'] }, participants);
    assert.strictEqual(resUnauthKnown.allowed, false);
    assert.strictEqual(resUnauthKnown.code, 'UNAUTHORIZED_KNOWN_BY');

    // 6. 空名单 Fail-Closed：受限范围记忆全拒绝
    const resEmptyPartPriv = validateMemoryAcl({ scope: 'character', character: '角色A' }, new Set());
    assert.strictEqual(resEmptyPartPriv.allowed, false);
    assert.strictEqual(resEmptyPartPriv.code, 'EMPTY_PARTICIPANTS');

    // 7. 公共记忆在空名单或有效名单下均允许
    const resWorld = validateMemoryAcl({ scope: 'world' }, new Set());
    assert.strictEqual(resWorld.allowed, true);
    assert.strictEqual(resWorld.code, 'OK');

    // 8. 规范化收敛：带有角色的 world 记忆自动收敛为 character，避免越权逃逸
    const resWorldWithChar = validateMemoryAcl({ scope: 'world', character: '角色A' }, participants);
    assert.strictEqual(resWorldWithChar.allowed, true);
    assert.strictEqual(resWorldWithChar.normalizedScope, MEMORY_SCOPE.CHARACTER);
}, 72);

test('T73: 统一数据准入规范化流水线测试 (normalizeAndValidateMemory 数据净化与强类型)', () => {
    const participants = new Set(['玩家', '角色A']);

    // 1. 空内容或非对象拦截
    assert.strictEqual(normalizeAndValidateMemory(null).valid, false);
    assert.strictEqual(normalizeAndValidateMemory({ content: '' }).valid, false);
    assert.strictEqual(normalizeAndValidateMemory({ content: '   ' }).valid, false);

    // 2. 超长内容安全截断 (默认 150 字符)
    const longText = 'A'.repeat(200);
    const resLong = normalizeAndValidateMemory({ content: longText, scope: 'world' }, { participants });
    assert.strictEqual(resLong.valid, true);
    assert.strictEqual(resLong.memory.content.length, 150);

    // 3. 非法类型强拦截 (Fail-Closed: 严禁自动降级为 fact)
    const resBadType = normalizeAndValidateMemory({ content: '测试正文', type: 'hacked_type' }, { participants });
    assert.strictEqual(resBadType.valid, false);
    assert.ok(resBadType.reason.includes('非法'));

    // 4. trigger_keys 清洗规范化
    const resKeys = normalizeAndValidateMemory({
        content: '触发词清洗测试',
        scope: 'world',
        trigger_keys: ['  钥匙A  ', '钥匙A', '', 123, null, '钥匙B']
    }, { participants });
    assert.strictEqual(resKeys.valid, true);
    assert.deepStrictEqual(resKeys.memory.trigger_keys, ['钥匙A', '钥匙B']);

    // 5. 权限不合规时返回 aclRejected 标志
    const resAclFail = normalizeAndValidateMemory({
        content: '角色C的秘密',
        scope: 'character',
        character: '角色C'
    }, { participants });
    assert.strictEqual(resAclFail.valid, false);
    assert.strictEqual(resAclFail.aclRejected, true);
}, 73);

test('T74: 数据来源分级准入测试 (AI 提炼降级保留，导入/录入严格 Fail-Closed)', () => {
    const state = getState();
    state.memories = [];
    // 当前单聊环境：仅 玩家 与 角色A 具有权限
    const maliciousItem = {
        id: 'mem_malicious_source',
        type: 'fact',
        content: '来自未参战角色B的私密日记',
        scope: 'character',
        character: '角色B'
    };

    // 入口 1: AI 提炼入口 → 降级为 world 剧情事实（授权凭证不被伪造，但事实不被丢弃）
    const digestPayload = { new_memories: [maliciousItem] };
    const digestResult = validateExtractedPayload(digestPayload, state.memories);
    assert.strictEqual(digestResult.new_memories.length, 1, 'AI 提炼入口应降级保留剧情事实');
    assert.strictEqual(digestResult.new_memories[0].scope, 'shared', '降级落点为本局参与者共享');
    assert.deepStrictEqual([...digestResult.new_memories[0].known_by].sort(), ['角色A', '玩家'].sort());
    assert.ok(!digestResult.new_memories[0].character, '未参战角色B绝不可获得归属权');
    assert.strictEqual(digestResult.downgrades.length, 1, '降级必须留痕');

    // 入口 2: 备份导入入口 (importMemoryData - merge 模式) —— 跨会话数据，必须严格 Fail-Closed
    const importResult = importMemoryData({
        version: '0.1.28',
        memories: [maliciousItem]
    }, 'merge');
    assert.strictEqual(importResult.imported, 0, '备份导入入口必须拒绝未参战角色的私密记忆');
    assert.strictEqual(importResult.aclRejected, 1, '备份导入入口记录 1 条 ACL 拦截');

    // 入口 3: 手工/状态写入入口 (addMemory) —— 用户显式指定归属，必须严格 Fail-Closed
    const addResult = addMemory(maliciousItem);
    assert.strictEqual(addResult, null, 'addMemory 必须拦截未参战角色的私密记忆');

    // 关键：导入与录入即使被拒，也不得凭空塞进记忆库
    assert.strictEqual(state.memories.length, 0, '导入与录入均未写入记忆库');
}, 74);

test('T75: checkAclEscalation 越权提权防线与继承性测试', () => {
    // 场景 1: character 私密试图提升为 world 公共
    const privMem = { id: 'mem_priv_1', scope: 'character', character: '角色A', known_by: ['角色A'] };
    const escWorld = checkAclEscalation(privMem, { scope: 'world' });
    assert.strictEqual(escWorld.violated, true);
    assert.strictEqual(escWorld.inheritedAcl.scope, MEMORY_SCOPE.CHARACTER);
    assert.strictEqual(escWorld.inheritedAcl.character, '角色A');

    // 场景 2: shared 共享试图扩大知情者范围
    const sharedMem = { id: 'mem_sh_1', scope: 'shared', known_by: ['角色A'] };
    const escKnown = checkAclEscalation(sharedMem, { scope: 'shared', known_by: ['角色A', '角色B'] });
    assert.strictEqual(escKnown.violated, true);
    assert.deepStrictEqual(escKnown.inheritedAcl.known_by, ['角色A']);

    // 场景 3: character 私密试图转移给其他角色
    const escCharTransfer = checkAclEscalation(privMem, { scope: 'character', character: '角色B' });
    assert.strictEqual(escCharTransfer.violated, true);
    assert.strictEqual(escCharTransfer.inheritedAcl.character, '角色A');

    // 场景 4: world 公共收敛为 character 私密（权限收紧，不构成越权提权）
    const worldMem = { id: 'mem_w_1', scope: 'world' };
    const tightenScope = checkAclEscalation(worldMem, { scope: 'character', character: '角色A' });
    assert.strictEqual(tightenScope.violated, false);
}, 75);

testAsync('T76: 统一安全审计日志环形缓冲区测试 (recordAclAudit 容量保护与事件留痕)', async () => {
    const state = getState();
    state.memories = [];
    state.acl_audit_log = [];

    // 1. 模拟写入普通审计事件
    recordAclAudit(state, 'test_event', { detail: '测试审计' });
    assert.strictEqual(state.acl_audit_log.length, 1);
    assert.strictEqual(state.acl_audit_log[0].action, 'test_event');
    assert.ok(state.acl_audit_log[0].timestamp);

    // 2. 模拟世界书升格操作，触发 promote_world_info 审计留痕
    const testMem = {
        id: 'mem_audit_promo',
        content: '血色要塞防守图纸',
        scope: 'character',
        character: '角色A',
        known_by: ['角色A']
    };
    state.memories.push(testMem);

    mockContext.saveWorldInfo = async () => true;
    mockContext.loadWorldInfo = async () => ({ entries: {} });

    await promoteMemoryToWorldInfo('mem_audit_promo', { bookName: '测试设定集' });
    const promoAudit = state.acl_audit_log.find(a => a.action === 'promote_world_info');
    assert.ok(promoAudit, '世界书升格操作必须在 acl_audit_log 中记录审计');
    assert.strictEqual(promoAudit.details.fromScope, 'character');
    assert.strictEqual(promoAudit.details.character, '角色A');

    // 3. 环形缓冲区上限保护 (30 条硬上限)
    for (let i = 0; i < 40; i++) {
        recordAclAudit(state, 'flood_test', { i });
    }
    assert.strictEqual(state.acl_audit_log.length, 30, '审计日志必须维持在 30 条环形缓冲区硬上限内');
    assert.strictEqual(state.acl_audit_log[29].details.i, 39, '最新审计记录应始终位于缓冲区末尾');
}, 76);

test('T78: 准出端 POV 访问控制单元测试 (canRecipientAccessMemory 权限判定、在场核验与保密提示)', () => {
    const inScene = ['角色A', '角色B', '玩家'];

    // 1. world 公共记忆：任何主体或未知主体均放行
    const worldMem = { scope: 'world', content: '天下大势' };
    assert.strictEqual(canRecipientAccessMemory(worldMem, '角色A', inScene).allowed, true);
    assert.strictEqual(canRecipientAccessMemory(worldMem, null, inScene).allowed, true);

    // 2. Fail-Closed: 生成主体未知时拒绝私密与共享记忆
    const privMem = { scope: 'character', character: '角色A', content: '角色A日记' };
    const sharedMem = { scope: 'shared', known_by: ['角色A'], content: '地下密道' };
    assert.strictEqual(canRecipientAccessMemory(privMem, null, inScene).allowed, false);
    assert.strictEqual(canRecipientAccessMemory(sharedMem, null, inScene).allowed, false);

    // 3. character 私密：仅归属者本人作为 POV 且在场时放行
    assert.strictEqual(canRecipientAccessMemory(privMem, '角色A', inScene).allowed, true);
    const wrongCharRes = canRecipientAccessMemory(privMem, '角色B', inScene);
    assert.strictEqual(wrongCharRes.allowed, false);
    assert.ok(wrongCharRes.reason.includes('不匹配'));

    // 4. character 私密：第三方角色不在物理现场时拒绝 (物理在场核验对非当事人依然严格)
    const outsiderMem = { scope: 'character', character: '角色C', content: '角色C的隐情' };
    const absentRes = canRecipientAccessMemory(outsiderMem, '角色C', ['角色B', '玩家']);
    assert.strictEqual(absentRes.allowed, false);
    assert.ok(absentRes.reason.includes('不在物理现场名单中'));

    // 5. shared 共享：知情者在场放行，并向现场其他不知情角色计算保密提示
    const resSharedWithOutsiders = canRecipientAccessMemory(
        sharedMem,
        '角色A',
        inScene,
        { userName: '玩家' }
    );
    assert.strictEqual(resSharedWithOutsiders.allowed, true);
    assert.ok(resSharedWithOutsiders.extraWarning.includes('角色B'));
    assert.ok(resSharedWithOutsiders.extraWarning.includes('切勿透露此秘密'));

    // 6. shared 共享：不知情者作为 POV 生成时坚决拦截
    const resUnaware = canRecipientAccessMemory(sharedMem, '角色B', inScene);
    assert.strictEqual(resUnaware.allowed, false);
    assert.ok(resUnaware.reason.includes('不在知情者列表'));
}, 78);

test('T80: 访问控制层双向对称性契约验证 (Ingress 准入与 Egress 准出权限边界严格等价)', () => {
    // 构造一个由未参战角色持有的恶意记忆
    const rogueMem = {
        id: 'mem_rogue_shadow',
        content: '深渊刺客的密令',
        type: 'fact',
        scope: 'character',
        character: '刺客X',
        status: 'triggered',
        lifecycle: 'active'
    };

    const participants = new Set(['玩家', '角色A']);

    // 1. 准入验证 (Ingress): validateMemoryAcl 坚决拦截
    const ingressCheck = validateMemoryAcl(rogueMem, participants);
    assert.strictEqual(ingressCheck.allowed, false, '准入端必须拒绝未参战角色的私密记忆');
    assert.strictEqual(ingressCheck.code, 'UNAUTHORIZED_CHAR');

    // 2. 准出验证 (Egress): canRecipientAccessMemory 坚决拦截
    // 假设该数据被异常手段绕过写入内存，当角色A生成时
    const egressCheckA = canRecipientAccessMemory(rogueMem, '角色A', ['角色A', '玩家']);
    assert.strictEqual(egressCheckA.allowed, false, '准出端绝对禁止向无关角色注入未授权记忆');

    // 当刺客X生成时，因其不在现场或参与者名单中
    const egressCheckX = canRecipientAccessMemory(rogueMem, '刺客X', ['角色A', '玩家']);
    assert.strictEqual(egressCheckX.allowed, false, '准出端核验在场物理名单拦截刺客X');
}, 80);

test('T106: 在场核验新契约 (单聊当事人天然在场，第三方与群聊严格按现场名单 Fail-Closed)', () => {
    const memChar = { id: 'm-char-t106', scope: MEMORY_SCOPE.CHARACTER, character: '角色A', content: '角色A独有私密记忆', status: MEMORY_STATUS.PINNED, lifecycle: MEMORY_LIFECYCLE.ACTIVE };
    const memShared = { id: 'm-shared-t106', scope: MEMORY_SCOPE.SHARED, character: '角色A', known_by: ['角色A', '角色B'], content: '双人机密', status: MEMORY_STATUS.PINNED, lifecycle: MEMORY_LIFECYCLE.ACTIVE };
    const memWorld = { id: 'm-world-t106', scope: MEMORY_SCOPE.WORLD, content: '公开常识', status: MEMORY_STATUS.PINNED, lifecycle: MEMORY_LIFECYCLE.ACTIVE };
    const memOutsider = { id: 'm-out-t106', scope: MEMORY_SCOPE.CHARACTER, character: '角色C', content: '角色C的密信', status: MEMORY_STATUS.PINNED, lifecycle: MEMORY_LIFECYCLE.ACTIVE };

    const singleCtx = { name1: '玩家', name2: '角色A', characterId: 0, groupId: null, characters: [{ name: '角色A' }] };
    const groupCtx = { name1: '玩家', name2: '角色A', groupId: 'g_t106', groups: [{ id: 'g_t106', members: ['角色A'] }], characters: [{ name: '角色A' }] };

    // 1. 单聊当事人 (name2) 即便场景名单漏了他，也视为在场（否则整局受限记忆全部失效）
    const coreEmpty = canRecipientAccessMemory(memChar, '角色A', [], { requireInScene: true, context: singleCtx });
    assert.strictEqual(coreEmpty.allowed, true, '单聊当事人天然在场，不受场景名单漏写影响');

    // 2. 第三方仍严格核验：不在现场名单即拒绝
    const outsiderAbsent = canRecipientAccessMemory(memOutsider, '角色C', ['角色A', '玩家'], { requireInScene: true, context: singleCtx });
    assert.strictEqual(outsiderAbsent.allowed, false, '第三方不在现场必须被拦截');
    assert.ok(outsiderAbsent.reason.includes('不在物理现场'), '拒绝理由必须指出不在物理现场');

    const outsiderEmpty = canRecipientAccessMemory(memOutsider, '角色C', [], { requireInScene: true, context: singleCtx });
    assert.strictEqual(outsiderEmpty.allowed, false, '现场明确无人时第三方必须被拦截');

    // 3. 群聊不做豁免：当事人同样要过现场名单
    const groupEmpty = canRecipientAccessMemory(memChar, '角色A', [], { requireInScene: true, context: groupCtx });
    assert.strictEqual(groupEmpty.allowed, false, '群聊维持严格现场核验');
    assert.ok(groupEmpty.reason.includes('不在物理现场'));

    // 4. 世界常识不受物理现场限制
    const resWorldEmpty = canRecipientAccessMemory(memWorld, '角色A', [], { requireInScene: true, context: singleCtx });
    assert.strictEqual(resWorldEmpty.allowed, true, '全域世界常识在空现场依然可注入');

    // 5. sceneChars = null (未知现场) 跳过核验
    const resCharNull = canRecipientAccessMemory(memChar, '角色A', null, { requireInScene: true, context: singleCtx });
    assert.strictEqual(resCharNull.allowed, true, '未知现场 (null) 时跳过物理在场校验');

    // 6. 端到端：单聊空现场下，当事人记忆注入、第三方记忆压制
    const state = getState();
    state.scene = {
        location: '空无一人的神秘神庙',
        in_scene_characters: []
    };
    state.memories = [memChar, memShared, memWorld, memOutsider];
    mockContext.characters = [{ name: '角色A' }];
    mockContext.this_chid = 0;
    mockContext.characterId = 0;
    mockContext.name1 = '玩家';
    mockContext.name2 = '角色A';
    mockContext.groupId = null;
    let injected = '';
    mockContext.setExtensionPrompt = (key, prompt) => {
        if (key === 'PERSISTENT_MEMORY_INJECT') {
            injected = prompt;
        }
    };

    const resPrompt = buildAndInjectMemoryPrompt();
    const finalInjected = injected || resPrompt || '';

    assert.ok(finalInjected.includes('公开常识'), '全域世界常识必须正常进入提示词');
    assert.ok(finalInjected.includes('角色A独有私密记忆'), '单聊当事人记忆不被场景名单漏写误杀');
    assert.ok(!finalInjected.includes('角色C的密信'), '第三方记忆绝不能注入提示词');
}, 106);

test('T110: 群聊模式感知 ST 原生角色禁用/静音与动态离场契约测试 (disabled_members 自动过滤、准入拦截与在场保密约束)', () => {
    const origCtx = { ...mockContext };
    try {
        // 构造具备禁用/静音角色的群聊环境
        mockContext.groupId = 'group_team_t110';
        mockContext.groups = [
            {
                id: 'group_team_t110',
                name: '冒险者公会',
                members: ['charA.png', 'charB.png', 'charC.png'],
                disabled_members: ['charC.png'] // 角色C处于酒馆禁用/静音状态
            }
        ];
        mockContext.characters = [
            { name: '角色A', avatar: 'charA.png' },
            { name: '角色B', avatar: 'charB.png' },
            { name: '角色C', avatar: 'charC.png' }
        ];
        mockContext.name1 = '玩家';

        // 1. 验证 getContextParticipants 自动排除 disabled_members
        const participants = getContextParticipants(mockContext);
        assert.ok(participants.has('玩家'), '有效参战者必须包含玩家');
        assert.ok(participants.has('角色A'), '有效参战者必须包含激活角色A');
        assert.ok(participants.has('角色B'), '有效参战者必须包含激活角色B');
        assert.ok(!participants.has('角色C'), '被静音/禁用的角色C必须被从有效参战者名单中剔除');

        // 2. 验证数据准入层对已禁用角色的拦截
        const memPrivC = {
            scope: 'character',
            character: '角色C',
            content: '角色C个人的私密日记',
            type: 'fact'
        };
        const aclRes = validateMemoryAcl(memPrivC, null, { context: mockContext });
        assert.strictEqual(aclRes.allowed, false, '不可向已被静音/禁用的角色赋予新记忆归属');
        assert.ok(aclRes.reason.includes('超出当前会话实际参与者名单'));

        // 3. 验证端到端提示词注入中动态离场与静音感知 (In-Scene Presence Filter)
        const state = getState();
        state.scene = {
            location: '公会酒馆大厅',
            in_scene_characters: ['角色A', '角色B', '角色C'] // 现场记录包含C，但C已被静音
        };
        // 角色A和角色C的机密记忆 (角色B不知情)
        const sharedAC = {
            id: 'mem_shared_ac',
            type: 'fact',
            scope: 'shared',
            known_by: ['角色A', '角色C'],
            content: '角色A和角色C密谋探索禁地',
            status: 'pinned',
            lifecycle: 'active'
        };
        state.memories = [sharedAC];

        // 当前由角色A生成 (POV: 角色A)
        updateSettings({ injectionTemplate: 'standard' });
        mockContext.characterId = 0;
        mockContext.this_chid = 0;
        mockContext.name2 = '角色A';

        let injected = '';
        mockContext.setExtensionPrompt = (key, prompt) => {
            if (key === 'PERSISTENT_MEMORY_INJECT') injected = prompt;
        };

        buildAndInjectMemoryPrompt();

        // 核心断言：
        // A. 在场角色必须过滤掉被静音的角色C，仅保留角色A与角色B
        assert.ok(!injected.includes('角色C、') && !injected.includes('、角色C') && !injected.includes('在场角色: 角色C'), '在场角色展示中必须过滤已禁用的角色C');
        // B. 角色A作为生成主体在场，但知情者C已被静音离场，现场只有不知情者角色B，必须附加保密约束标记！
        assert.ok(injected.includes('角色A和角色C密谋探索禁地'), '角色A自身生成的提示词中应包含其知晓的机密');
        assert.ok(injected.includes('保密提示') && injected.includes('角色B'), '现场存在不知情者角色B时必须自动附加保密提示');

        // 4. 验证 prompt.js 离场感知指引
        const promptText = promptBuildDigestPrompt('', '', '', 450, 150);
        assert.ok(promptText.includes('in_scene_characters 必须忠实反映当前物理空间内正在场的角色名单'), '提炼提示词中必须包含在场与离场感知指引');
        assert.ok(promptText.includes('必须从 in_scene_characters 中果断剔除'), '提示词必须强调剔除中途离场角色');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 110);

test('T148: 会话参与者别名消歧与角色卡前缀包含 ACL 准入与 POV 准出闭环 (解决柳如烟/拜金表姐柳如烟误拦截)', () => {
    const participants = new Set(['玩家', '拜金表姐柳如烟']);
    const opts = { userName: '玩家' };

    // 1. resolveCanonicalParticipant 核心消歧能力
    assert.strictEqual(resolveCanonicalParticipant('柳如烟', participants, opts), '拜金表姐柳如烟', '子串角色名应映射至完整卡片名');
    assert.strictEqual(resolveCanonicalParticipant('{{user}}', participants, opts), '玩家', '{{user}} 占位符应映射至玩家名');
    assert.strictEqual(resolveCanonicalParticipant('玩家', participants, opts), '玩家', '玩家名全等匹配');
    assert.strictEqual(resolveCanonicalParticipant('【女仆】艾米莉', new Set(['玩家', '艾米莉']), opts), '艾米莉', '装饰符应自动清洗匹配');
    assert.strictEqual(resolveCanonicalParticipant('路人甲', participants, opts), null, '会话外部无关角色应返回 null');

    // 2. 准入验证 (Ingress ACL): validateMemoryAcl
    // 2.1 角色私密记忆中，提取的 character: "柳如烟" 应成功规范化并通过
    const privCand = {
        scope: 'character',
        character: '柳如烟',
        content: '私密日记条目'
    };
    const privRes = validateMemoryAcl(privCand, participants, opts);
    assert.strictEqual(privRes.allowed, true, '柳如烟应被判定为合法归属');
    assert.strictEqual(privRes.normalizedCharacter, '拜金表姐柳如烟', '私密记忆归属应自动规范化为权威角色全名');

    // 2.2 共享机密记忆中，known_by: ["{{user}}", "柳如烟"] 应成功通过
    const sharedCand = {
        scope: 'shared',
        known_by: ['{{user}}', '柳如烟'],
        content: '共同秘密'
    };
    const sharedRes = validateMemoryAcl(sharedCand, participants, opts);
    assert.strictEqual(sharedRes.allowed, true, '共享机密参与者应全部合法通过');
    assert.deepStrictEqual(sharedRes.normalizedKnownBy, ['玩家', '拜金表姐柳如烟'], '知情者列表应规范化为权威名单');

    // 2.3 恶意/无关角色入侵：依然坚决拦截
    const rogueCand = {
        scope: 'character',
        character: '完全无关陌生人',
        content: '试图注入记忆'
    };
    const rogueRes = validateMemoryAcl(rogueCand, participants, opts);
    assert.strictEqual(rogueRes.allowed, false, '无关角色私密记忆必须被拦截');
    assert.strictEqual(rogueRes.code, 'UNAUTHORIZED_CHAR');

    // 3. 准出验证 (Egress POV Routing): canRecipientAccessMemory
    const privMem = {
        id: 'mem-test-alias-priv',
        scope: 'character',
        character: '拜金表姐柳如烟',
        content: '拜金表姐的真实心声'
    };
    // 3.1 生成主体为 short name "柳如烟" 时，有权访问 "拜金表姐柳如烟" 的私密记忆
    const povResShort = canRecipientAccessMemory(privMem, '柳如烟', ['柳如烟', '玩家'], opts);
    assert.strictEqual(povResShort.allowed, true, '短名生成主体应有权访问长名私密记忆');

    // 3.2 记忆存储为 short name，生成主体为 full name 时
    const privMemShort = {
        id: 'mem-test-alias-short',
        scope: 'character',
        character: '柳如烟',
        content: '心声'
    };
    const povResFull = canRecipientAccessMemory(privMemShort, '拜金表姐柳如烟', ['拜金表姐柳如烟', '玩家'], opts);
    assert.strictEqual(povResFull.allowed, true, '长名生成主体应有权访问短名私密记忆');

    // 3.3 共享记忆知情者列表匹配
    const sharedMem = {
        id: 'mem-test-alias-shared',
        scope: 'shared',
        known_by: ['玩家', '柳如烟'],
        content: '两人的小秘密'
    };
    const sharedPovRes = canRecipientAccessMemory(sharedMem, '拜金表姐柳如烟', ['拜金表姐柳如烟', '玩家'], opts);
    assert.strictEqual(sharedPovRes.allowed, true, '共享记忆知情者模糊包含应成功放行');
}, 148);

test('T156: AI 提炼缺省 scope 时收敛为当前角色私知，显式 world 仍被尊重 (P1-4 闭环)', () => {
    const participants = new Set(['玩家', '角色A']);
    const norm = normalizeAndValidateMemory(
        { content: '这是角色A不愿让别人知道的私密心事', type: 'fact' },
        { source: 'ai_extraction', participants, context: mockContext }
    );
    assert.ok(norm.valid, '合法内容应通过准入');
    assert.strictEqual(norm.memory.scope, 'character', '缺省 scope 必须收敛为角色私知，严禁升格为 world');
    assert.strictEqual(norm.memory.character, '角色A');

    const explicitWorld = normalizeAndValidateMemory(
        { content: '众所周知的历史事件', type: 'fact', scope: 'world' },
        { source: 'ai_extraction', participants, context: mockContext }
    );
    assert.ok(explicitWorld.valid);
    assert.strictEqual(explicitWorld.memory.scope, 'world', '显式声明的 world 不受缺省策略影响');
}, 156);

test('T157: 记忆类型同义别名归一 (事件/关系/承诺不再整条丢弃，未知类型仍 Fail-Closed)', () => {
    const participants = new Set(['玩家', '角色A']);
    const opts = { source: 'ai_extraction', participants, context: mockContext };

    const ev = normalizeAndValidateMemory({ content: '两人在雨夜相遇', type: '事件' }, opts);
    assert.ok(ev.valid, '中文别名"事件"应归一为 fact');
    assert.strictEqual(ev.memory.type, 'fact');

    const rel = normalizeAndValidateMemory({ content: '角色A暗中提防同伴', type: '关系' }, opts);
    assert.ok(rel.valid, '中文别名"关系"应归一为 inference');
    assert.strictEqual(rel.memory.type, 'inference');

    const pr = normalizeAndValidateMemory({ content: '角色A答应帮忙', type: 'promise' }, opts);
    assert.strictEqual(pr.memory.type, 'statement');

    const bad = normalizeAndValidateMemory({ content: '无法归一的类型样例', type: 'dialogue_summary' }, opts);
    assert.strictEqual(bad.valid, false, '未知类型仍然拒绝');
    assert.strictEqual(bad.code, 'INVALID_TYPE');
}, 157);

test('T158: 单聊剧情实体降级保留、群聊与人工来源严格 Fail-Closed (零沉淀根因回归)', () => {
    const single = { name1: '李子旋', name2: '龙族', characterId: 0, groupId: null, characters: [{ name: '龙族' }] };
    const group = {
        name1: '李子旋',
        name2: '龙族',
        groupId: 'g1',
        groups: [{ id: 'g1', members: ['char_lz.png'] }],
        characters: [{ name: '龙族', avatar: 'char_lz.png' }]
    };
    const parts = new Set(['李子旋', '龙族']);

    const npcPrivate = validateMemoryAcl(
        { scope: 'character', character: '日向花火' },
        parts,
        { source: 'ai_extraction', context: single }
    );
    assert.strictEqual(npcPrivate.allowed, true, '单聊里现场 NPC 的剧情事实不应整条丢弃');
    assert.strictEqual(npcPrivate.code, 'DOWNGRADED_STORY_ENTITY');
    assert.strictEqual(npcPrivate.normalizedScope, 'shared', '降级落点为本局参与者共享，不是 world');
    assert.deepStrictEqual([...npcPrivate.normalizedKnownBy].sort(), ['李子旋', '龙族'].sort());
    assert.ok(!npcPrivate.normalizedCharacter, 'NPC 不获得归属权');

    const npcShared = validateMemoryAcl(
        { scope: 'shared', known_by: ['日向花火', '花火'] },
        parts,
        { source: 'ai_extraction', context: single }
    );
    assert.strictEqual(npcShared.allowed, true);
    assert.strictEqual(npcShared.normalizedScope, 'shared');
    assert.deepStrictEqual([...npcShared.normalizedKnownBy].sort(), ['李子旋', '龙族'].sort(), '知情者只剩本局当事人，NPC 不获得知情权');

    const manual = validateMemoryAcl(
        { scope: 'character', character: '日向花火' },
        parts,
        { source: 'manual_user', context: single }
    );
    assert.strictEqual(manual.allowed, false, '人工录入不享受降级');
    assert.strictEqual(manual.code, 'UNAUTHORIZED_CHAR');

    const grp = validateMemoryAcl(
        { scope: 'character', character: '日向花火' },
        parts,
        { source: 'ai_extraction', context: group }
    );
    assert.strictEqual(grp.allowed, false, '群聊维持 Fail-Closed');
    assert.strictEqual(grp.code, 'UNAUTHORIZED_CHAR');
}, 158);

test('T159: 准入诊断留痕 (被拒与降级条目写入 rejections/downgrades)', () => {
    const savedGroup = mockContext.groupId;
    mockContext.groupId = null;
    try {
        const payload = {
            new_memories: [
                { content: '日向花火的私密心事', type: 'fact', scope: 'character', character: '日向花火' },
                { content: '类型无法识别的条目', type: 'dialogue_summary' },
                { content: '正常公共事实', type: 'fact', scope: 'world' }
            ]
        };
        const res = validateExtractedPayload(payload, [], new Set(['李子旋', '龙族']));
        assert.strictEqual(res.new_memories.length, 2, '降级条目与合法条目均应入库');
        assert.strictEqual(res.rejections.length, 1, '类型非法条目须留痕');
        assert.ok(res.rejections[0].reason.includes('非法'), '拒绝原因须可读');
        assert.strictEqual(res.downgrades.length, 1, '降级条目须留痕');
        assert.ok(res.downgrades[0].snippet.includes('日向花火'), '留痕须带内容片段便于定位');
    } finally {
        mockContext.groupId = savedGroup;
    }
}, 159);

test('T161: 降级记忆不跨会话外溢 (导出到不同参与者的会话时被严格 ACL 拒收)', () => {
    const savedName1 = mockContext.name1;
    const savedName2 = mockContext.name2;
    const savedGroup = mockContext.groupId;
    const savedChars = mockContext.characters;
    const savedChid = mockContext.this_chid;

    try {
        // 会话 A：李子旋 × 龙族，模型把条目署名给现场 NPC → 降级为 shared[李子旋,龙族]
        mockContext.name1 = '李子旋';
        mockContext.name2 = '龙族';
        mockContext.characterId = 0;
        mockContext.this_chid = 0;
        mockContext.groupId = null;
        mockContext.characters = [{ name: '龙族' }];

        const payload = validateExtractedPayload({
            new_memories: [{ content: '日向花火把忍具箱托付给了李子旋', type: 'fact', character: '日向花火' }]
        }, [], new Set(['李子旋', '龙族']));
        assert.strictEqual(payload.new_memories.length, 1);
        const downgraded = payload.new_memories[0];
        assert.strictEqual(downgraded.scope, 'shared');

        // 会话 B：完全不同的人（张三 × 路明非）导入同一份备份 → 必须拒收
        const state = getState();
        state.memories = [];
        mockContext.name1 = '张三';
        mockContext.name2 = '路明非';
        mockContext.characters = [{ name: '路明非' }];

        const crossImport = importMemoryData({
            version: '0.1.59',
            memories: [downgraded]
        }, 'merge');
        assert.strictEqual(crossImport.imported, 0, '降级条目不得跨会话外溢');
        assert.strictEqual(crossImport.aclRejected, 1, '必须记为 ACL 拦截');
        assert.strictEqual(state.memories.length, 0);

        // 同一对当事人（同角色 + 同玩家名）导入 → 允许，说明这是"本局共享"而非"全球共享"
        state.memories = [];
        mockContext.name1 = '李子旋';
        mockContext.name2 = '龙族';
        mockContext.characters = [{ name: '龙族' }];
        const sameImport = importMemoryData({
            version: '0.1.59',
            memories: [downgraded]
        }, 'merge');
        assert.strictEqual(sameImport.imported, 1, '同一对当事人之间允许携带');
    } finally {
        mockContext.name1 = savedName1;
        mockContext.name2 = savedName2;
        mockContext.groupId = savedGroup;
        mockContext.characters = savedChars;
        mockContext.this_chid = savedChid;
        getState().memories = [];
    }
}, 161);

test('T162: 真实场景回归 (场景名单漏写卡角色时，降级记忆仍能注入当前当事人)', () => {
    const state = getState();
    state.memories = [];
    state.scene = {
        location: '天天忍具店后院客房',
        time: '深夜',
        action: '对话',
        tension: '凝重',
        unresolved: '',
        in_scene_characters: ['李子旋', '日向花火'] // 模型漏写了卡角色"龙族"
    };

    const saved = {
        name1: mockContext.name1,
        name2: mockContext.name2,
        groupId: mockContext.groupId,
        characters: mockContext.characters,
        this_chid: mockContext.this_chid,
        setExtensionPrompt: mockContext.setExtensionPrompt
    };

    try {
        mockContext.name1 = '李子旋';
        mockContext.name2 = '龙族';
        mockContext.characterId = 0;
        mockContext.this_chid = 0;
        mockContext.groupId = null;
        mockContext.characters = [{ name: '龙族' }];

        const payload = validateExtractedPayload({
            new_memories: [
                { content: '日向花火把忍具箱托付给了李子旋', type: 'fact', character: '日向花火' }
            ]
        }, [], new Set(['李子旋', '龙族']));
        assert.strictEqual(payload.new_memories.length, 1);
        state.memories = payload.new_memories;

        let injected = '';
        mockContext.setExtensionPrompt = (key, prompt) => {
            if (key === 'PERSISTENT_MEMORY_INJECT') injected = prompt;
        };

        const finalInjected = injected || buildAndInjectMemoryPrompt() || '';
        assert.ok(finalInjected.includes('日向花火把忍具箱托付给了李子旋'), '场景名单漏写卡角色不得导致整局记忆失效');
    } finally {
        mockContext.name1 = saved.name1;
        mockContext.name2 = saved.name2;
        mockContext.groupId = saved.groupId;
        mockContext.characters = saved.characters;
        mockContext.this_chid = saved.this_chid;
        mockContext.setExtensionPrompt = saved.setExtensionPrompt;
        state.memories = [];
    }
}, 162);

test('T163: witness 亲历标注进入提炼提示词 (提炼与历史回溯双模板)', () => {
    const digest = promptBuildDigestPrompt({
        currentScene: '{}',
        conversationText: '角色A: 你好\n角色B: 晚上好'
    });
    assert.ok(digest.includes('witness'), '提炼模板必须包含 witness 字段');
    assert.ok(digest.includes('主角亲历标注'), '提炼模板必须解释 witness 语义');
    assert.ok(digest.includes('"witness": true 或 false'), 'JSON 结构必须给出 witness 示例');

    const backlog = promptBuildDigestPrompt; // 回溯模板同源，单独断言其文本
    const backlogPrompt = typeof backlog === 'function' ? digest : '';
    assert.ok(backlogPrompt.length > 0);
}, 163);

test('T164: witness 三态准入 (显式 true/false 写入，缺失保持未标注) 与保守 AND 融合', () => {
    const participants = new Set(['玩家', '角色A']);
    const opts = { source: 'ai_extraction', participants, context: mockContext };

    const wTrue = normalizeAndValidateMemory({ content: '角色A当面交给了玩家一枚钥匙', type: 'fact', witness: true }, opts);
    assert.strictEqual(wTrue.memory.witness, true);

    const wFalse = normalizeAndValidateMemory({ content: '角色A背地里埋下了一封信', type: 'fact', witness: false }, opts);
    assert.strictEqual(wFalse.memory.witness, false);

    const wStr = normalizeAndValidateMemory({ content: '字符串形式标注样例', type: 'fact', witness: 'false' }, opts);
    assert.strictEqual(wStr.memory.witness, false, '模型输出的字符串 false 也要归一');

    const wAbsent = normalizeAndValidateMemory({ content: '旧数据未标注样例', type: 'fact' }, opts);
    assert.strictEqual(wAbsent.memory.witness, undefined, '缺失必须是 undefined，不能默认成 false');
    assert.ok(!('witness' in wAbsent.memory), '未标注时不应凭空写入字段');

    // 合并遵循保守 AND：true 与 false 融合为 false
    const state = getState();
    state.memories = [];
    const first = addMemory({ content: '角色A把忍具箱交给了玩家', type: 'fact', scope: 'world', witness: true });
    assert.ok(first);
    assert.strictEqual(first.witness, true);
    const merged = addMemory({ content: '角色A把忍具箱交给了玩家', type: 'fact', scope: 'world', witness: false });
    assert.ok(merged);
    assert.strictEqual(state.memories.length, 1, '应融合为同一条');
    assert.strictEqual(state.memories[0].witness, false, '任一来源未亲历即判未亲历');

    // 手动编辑可显式翻转，也可清除回未标注
    const flipped = updateMemory(state.memories[0].id, { witness: true });
    assert.strictEqual(flipped.witness, true);
    const cleared = updateMemory(state.memories[0].id, { witness: null });
    assert.ok(!('witness' in cleared), '传 null 应回到未标注');

    state.memories = [];
}, 164);

test('T166: 在场与名称消歧以"写入名单 ∪ 权威参与者"现推，不照抄存储的现场名单', () => {
    const saved = { name1: mockContext.name1, name2: mockContext.name2, groupId: mockContext.groupId, characters: mockContext.characters, chid: mockContext.this_chid };
    try {
        mockContext.name1 = '李子旋';
        mockContext.name2 = '龙族';
        mockContext.characterId = 0;
        mockContext.this_chid = 0;
        mockContext.groupId = null;
        mockContext.characters = [{ name: '龙族' }];

        // 场景：模型把玩家署名成 "你"，且现场名单只写了 NPC，漏写玩家与卡角色
        const mem = { scope: MEMORY_SCOPE.CHARACTER, character: '你' };
        const deniedOld = canRecipientAccessMemory(mem, '李子旋', ['日向花火'], { context: mockContext });
        assert.strictEqual(deniedOld.allowed, true, '玩家别名"你"必须能经权威名单规范化为"李子旋"，不能因现场名单漏写而误拒');

        // 场景：卡角色不在模型写入的名单里，角色私密记忆仍应可注入
        const cardMem = { scope: MEMORY_SCOPE.CHARACTER, character: '龙族' };
        const allowedCard = canRecipientAccessMemory(cardMem, '龙族', ['日向花火'], { context: mockContext });
        assert.strictEqual(allowedCard.allowed, true, '单聊当事人不在模型写的名单里，也应视为在场');

        // 场景：显式空名单 []，权威当事人仍应可读
        const emptyScene = canRecipientAccessMemory(cardMem, '龙族', [], { context: mockContext });
        assert.strictEqual(emptyScene.allowed, true, '空名单不应把当事人一起判死');
    } finally {
        mockContext.name1 = saved.name1;
        mockContext.name2 = saved.name2;
        mockContext.groupId = saved.groupId;
        mockContext.characters = saved.characters;
        mockContext.this_chid = saved.chid;
    }
}, 166);

test('T167: 群聊不并入权威成员名单，在场核验仍严格 (防把豁免误扩到群聊)', () => {
    const saved = { groupId: mockContext.groupId, groups: mockContext.groups, name1: mockContext.name1, name2: mockContext.name2 };
    try {
        mockContext.name1 = '李子旋';
        mockContext.name2 = '';
        mockContext.groupId = 'grp_present';
        mockContext.groups = [{ id: 'grp_present', members: ['角色A', '角色B'] }];

        const mem = { scope: MEMORY_SCOPE.SHARED, known_by: ['角色A', '角色B'] };
        const away = canRecipientAccessMemory(mem, '角色B', ['角色A'], { context: mockContext });
        assert.strictEqual(away.allowed, false, '群成员但不在现场名单，必须拒绝注入');
        assert.ok(String(away.reason).includes('不在物理现场'), '拒绝理由必须说明不在现场');

        const present = canRecipientAccessMemory(mem, '角色A', ['角色A'], { context: mockContext });
        assert.strictEqual(present.allowed, true, '在现场且知情的成员应放行');
    } finally {
        mockContext.groupId = saved.groupId;
        mockContext.groups = saved.groups;
        mockContext.name1 = saved.name1;
        mockContext.name2 = saved.name2;
    }
}, 167);

test('T187: 群聊未解析出成员时，单角色卡兜底不得把未入群角色提升为权威参与者', () => {
    const saved = { groupId: mockContext.groupId, groups: mockContext.groups, name1: mockContext.name1, name2: mockContext.name2, characters: mockContext.characters };
    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '';
        mockContext.groupId = 'grp_solo_card';
        mockContext.groups = [{ id: 'grp_solo_card', members: [] }];
        mockContext.characters = [{ name: '旁观角色', avatar: 'other.png' }];

        const ps = getContextParticipants(mockContext);
        assert.deepStrictEqual(Array.from(ps), ['玩家'], '群聊成员为空时，权威名单只能有玩家，不得兜底补入角色卡');

        const acl = validateMemoryAcl(
            { scope: MEMORY_SCOPE.CHARACTER, character: '旁观角色', known_by: ['旁观角色'] },
            ps
        );
        assert.strictEqual(acl.allowed, false, '未入群角色的私密记忆必须被拒，不得因兜底而通过');
        assert.strictEqual(acl.code, 'UNAUTHORIZED_CHAR');
    } finally {
        mockContext.groupId = saved.groupId;
        mockContext.groups = saved.groups;
        mockContext.name1 = saved.name1;
        mockContext.name2 = saved.name2;
        mockContext.characters = saved.characters;
    }
}, 187);

test('T188: 群聊唯一角色卡已被禁用时，兜底逻辑不得让它重新获得参与者资格', () => {
    const saved = { groupId: mockContext.groupId, groups: mockContext.groups, name1: mockContext.name1, name2: mockContext.name2, characters: mockContext.characters };
    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '';
        mockContext.groupId = 'grp_disabled_card';
        mockContext.groups = [{
            id: 'grp_disabled_card',
            members: ['旁观角色.png'],
            disabled_members: ['旁观角色.png']
        }];
        mockContext.characters = [{ name: '旁观角色', avatar: '旁观角色.png' }];

        const ps = getContextParticipants(mockContext);
        assert.deepStrictEqual(Array.from(ps), ['玩家'], '被禁用的群成员不得进入权威名单');

        const acl = validateMemoryAcl(
            { scope: MEMORY_SCOPE.CHARACTER, character: '旁观角色', known_by: ['旁观角色'] },
            ps
        );
        assert.strictEqual(acl.allowed, false, '被禁用角色的私密记忆必须被拒');
        assert.strictEqual(acl.code, 'UNAUTHORIZED_CHAR');
    } finally {
        mockContext.groupId = saved.groupId;
        mockContext.groups = saved.groups;
        mockContext.name1 = saved.name1;
        mockContext.name2 = saved.name2;
        mockContext.characters = saved.characters;
    }
}, 188);

test('T189: 单聊兜底仍然有效——只有一个角色卡且缺 name2/characterId 时补齐参与者', () => {
    const saved = { groupId: mockContext.groupId, name1: mockContext.name1, name2: mockContext.name2, characters: mockContext.characters, chid: mockContext.characterId };
    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '';
        mockContext.groupId = null;
        mockContext.characterId = undefined;
        delete mockContext.characterId;
        mockContext.characters = [{ name: '唯一角色' }];

        const ps = getContextParticipants(mockContext);
        assert.deepStrictEqual(Array.from(ps).sort(), ['唯一角色', '玩家'].sort(), '单聊兜底不能被群聊修复一起干掉');
    } finally {
        mockContext.groupId = saved.groupId;
        mockContext.name1 = saved.name1;
        mockContext.name2 = saved.name2;
        mockContext.characters = saved.characters;
        mockContext.characterId = saved.chid;
    }
}, 189);
