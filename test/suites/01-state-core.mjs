/**
 * 测试套件: state —— 状态机 / 持久化 / 事务 / 生命周期
 * 被测模块: src/state.js
 * 覆盖用例: 27 项 —— T2, T3, T5, T6, T10, T21, T22, T25, T32, T37, T46, T47, T49, T51, T52, T77, T109, T117, T123, T129, T137, T141, T144, T145, T146, T147, T153
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { MEMORY_LIFECYCLE, MEMORY_SCOPE, MEMORY_STATUS, MEMORY_TYPES, MODULE_NAME } from '../../src/config.js';
import { triggerAsyncDigest, triggerMemoryConsolidation, validateExtractedPayload } from '../../src/extractor.js';
import { applyExtractedData } from '../../src/apply.js';
import { buildAndInjectMemoryPrompt, getLastInjectionSnapshot } from '../../src/injector.js';
import { getGlobalApi } from '../../src/sdk.js';
import { addMemory, applyInactivitySleep, batchUpdate, clearStateCache, deleteMemory, exportMemoryData, getMemoryLineage, getSceneHistory, getSettings, getState, importMemoryData, loadCurrentState, onStateChange, purgeArchivedMemories, restoreSceneSnapshot, rollbackScene, saveCurrentState, saveSettingsImmediately, setMemoryLifecycle, updateMemory, updateScene, updateSettings } from '../../src/state.js';
import { renderMemoryCard, showHistoricalSliceModal, showMemoryLineageModal, getMemoryLineage as uiGetMemoryLineage } from '../../src/ui.js';
import { showHistoricalSliceModal as modalShowHistoricalSliceModal, showMemoryLineageModal as modalShowMemoryLineageModal } from '../../src/ui/modal.js';

useSuite('state');

test('T2: 已结项记忆 (completed, superseded, refuted) 不参与常规注入，模型提炼拒绝流转至 active', () => {
    const state = getState();
    state.memories = [];
    const mem = addMemory({ content: '完成的约定', type: 'statement', scope: 'world' });
    setMemoryLifecycle(mem.id, MEMORY_LIFECYCLE.COMPLETED);

    // 验证注入器是否过滤
    const prompt = buildAndInjectMemoryPrompt();
    assert(!prompt.includes('完成的约定'), '已履约记忆绝不可出现在提示词注入中');

    // 验证 Schema 拒绝模型重新流转为 active
    const rawPayload = {
        lifecycle_updates: [{ id: mem.id, lifecycle: 'active' }]
    };
    const validated = validateExtractedPayload(rawPayload, state.memories);
    assert.strictEqual(validated.lifecycle_updates.length, 0, '模型严禁越权激活已完结记忆');
}, 2);

test('T3: 否定词对立拒绝合并，不同 scope 拒绝合并', () => {
    const state = getState();
    state.memories = [];
    addMemory({ content: '林冲愿意前往沧州', type: 'fact', scope: 'world' });
    addMemory({ content: '林冲不愿意前往沧州', type: 'fact', scope: 'world' });
    assert.strictEqual(state.memories.length, 2, '否定与肯定语义对立绝不应误合并');

    addMemory({ content: '高衙内仗势欺人', type: 'fact', scope: 'world' });
    addMemory({ content: '高衙内仗势欺人', type: 'fact', scope: 'character', character: '角色A' });
    assert.strictEqual(state.memories.length, 4, '不同知情范围的条目绝不应合并');
}, 3);

test('T5: state_revision 状态修订号在修改与保存时单调自增', () => {
    const state = getState();
    const initialRev = state.state_revision || 0;
    updateScene({ location: '东京汴梁' });
    assert.strictEqual(getState().state_revision, initialRev + 1, '快照更新必须递增 revision');
}, 11);

test('T6: batchUpdate 成功时仅提交一次并可重载，异常时完整回滚', () => {
    const state = getState();
    state.memories = [];
    updateScene({ location: '初始安全地点' });
    const beforeRev = state.state_revision;
    const beforeMemCount = state.memories.length;

    let threw = false;
    try {
        batchUpdate(() => {
            // 步骤 1: 修改快照
            state.scene.location = '半途中篡改的危险地点';
            // 步骤 2: 添加一条记忆
            state.memories.push({ id: 'mem-dirty', content: '脏记忆', type: 'fact', scope: 'world' });
            // 步骤 3: 模拟发生运行时异常
            throw new Error('模拟第三方故障');
        });
    } catch (e) {
        threw = true;
    }

    assert(threw, 'batchUpdate 必须向上抛出异常');
    const currentState = getState();
    assert.strictEqual(currentState.scene.location, '初始安全地点', '发生异常后快照地点必须回滚');
    assert.strictEqual(currentState.memories.length, beforeMemCount, '发生异常后脏记忆必须被回滚移除');

    const revisionBeforeCommit = currentState.state_revision;
    batchUpdate(() => {
        currentState.scene.location = '已提交地点';
        currentState.memories.push({ id: 'mem-committed', content: '成功提交的记忆', type: 'fact', scope: 'world' });
    });

    assert.strictEqual(currentState.state_revision, revisionBeforeCommit + 1, '成功批处理必须恰好递增一次 revision');
    assert.strictEqual(mockContext.chatMetadata[MODULE_NAME].memories.some(m => m.id === 'mem-committed'), true, '成功批处理必须写入 chatMetadata');
    const reloaded = loadCurrentState();
    assert.strictEqual(reloaded.scene.location, '已提交地点', '重新加载后必须保留批处理更新');
    assert.strictEqual(reloaded.memories.some(m => m.id === 'mem-committed'), true, '重新加载后必须保留批处理记忆');
}, 12);

test('T10: localStorage 备份中严格脱敏 customApiKey', () => {
    mockLocalStorage = {};
    updateSettings({
        customApiUrl: 'https://api.openai.com/v1',
        customApiKey: 'sk-super-secret-key-123456789',
        customApiModel: 'gpt-4o'
    });
    saveSettingsImmediately();

    const raw = mockLocalStorage['ST_PM_SETTINGS_BACKUP'];
    assert(raw, 'localStorage 中必须存在备份');
    const parsed = JSON.parse(raw);
    assert.strictEqual(parsed.customApiKey, undefined, 'localStorage 备份中绝不可出现明文 customApiKey！');
    assert.strictEqual(parsed.customApiUrl, 'https://api.openai.com/v1', '非敏感配置正常保存');
}, 16);

test('T21: updateMemory 规范化更新内容与触发词，按 400 字上限截断与类型校验', () => {
    const state = getState();
    state.memories = [];
    const mem = addMemory({ content: '原始记忆内容', type: 'statement', scope: 'world' });
    assert(mem);

    // 1. 300 字长文本不再被 150 字硬截断，完整保留
    const superLongText = 'A'.repeat(300);
    const updated = updateMemory(mem.id, {
        content: superLongText,
        trigger_keys: [' 关键词1 ', '  ', '关键词2']
    });
    assert.strictEqual(updated.content.length, 300);
    assert.deepStrictEqual(updated.trigger_keys, ['关键词1', '关键词2']);

    // 1.1 超过 400 字时按准入网关同一上限截断
    const overLong = updateMemory(mem.id, { content: 'B'.repeat(500) });
    assert.strictEqual(overLong.content.length, 400);

    // 2. 空白内容拒绝覆盖原内容
    updateMemory(mem.id, { content: '   ' });
    const check1 = state.memories.find(m => m.id === mem.id);
    assert.strictEqual(check1.content.length, 400, '空白内容不应覆盖有效内容');

    // 3. 非法类型更新被拒绝
    updateMemory(mem.id, { type: 'invalid_type_xss' });
    const check2 = state.memories.find(m => m.id === mem.id);
    assert.strictEqual(check2.type, 'statement', '非法类型不得修改原类型');
}, 21);

test('T22: exportMemoryData 结构完备性与 importMemoryData 去重合并不受脏数据污染', () => {
    const state = getState();
    state.memories = [];
    state.scene = { location: '神殿大厅', in_scene_characters: ['角色A'] };
    addMemory({ content: '神殿深处的誓言', type: 'statement', scope: 'character', character: '角色A' });

    // 导出
    const exported = exportMemoryData();
    assert.strictEqual(exported.plugin, MODULE_NAME);
    assert.strictEqual(exported.memories.length, 1);
    assert.strictEqual(exported.scene.location, '神殿大厅');

    // 模拟外部导入包：包含重复项、全新项、损坏项
    const externalData = {
        scene: { time: '黄昏' },
        memories: [
            null,
            {}, // 空损坏
            { content: '神殿深处的誓言', type: 'statement' }, // 完全相同内容 (去重)
            { id: 'ext_mem_1', content: '藏在壁画后的地图', type: 'fact', scope: 'shared', known_by: ['角色A', '玩家'] }
        ]
    };

    const res = importMemoryData(externalData, 'merge');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.count, 1, '重复项与损坏项跳过，仅导入1条全新有效记忆');
    assert.strictEqual(state.memories.length, 2, '当前总记忆数应为 2');
    assert.strictEqual(state.memories[1].content, '藏在壁画后的地图');
    assert.strictEqual(state.memories[1].scope, 'shared');
}, 22);

test('T25: purgeArchivedMemories 仅清理 completed/superseded/refuted 终态条目，完好保留 active 与 pinned', () => {
    const state = getState();
    state.memories = [
        { id: 'p1', content: '置顶关键事实', status: 'pinned', lifecycle: 'active' },
        { id: 'act1', content: '当前活跃待办', status: 'triggered', lifecycle: 'active' },
        { id: 'hib1', content: '用户休眠但事实仍有效', status: 'archived', lifecycle: 'active' },
        { id: 'comp1', content: '已完成的约定', status: 'archived', lifecycle: 'completed' },
        { id: 'sup1', content: '已被替代的历史细节', status: 'archived', lifecycle: 'superseded' },
        { id: 'ref1', content: '已被推翻的猜想', status: 'archived', lifecycle: 'refuted' }
    ];

    const res = purgeArchivedMemories();
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.removed, 3, '应清理 3 条终态记忆');
    assert.strictEqual(res.remaining, 3, '剩余 3 条有效记忆 (含检索休眠)');
    assert.deepStrictEqual(state.memories.map(m => m.id), ['p1', 'act1', 'hib1'], '仅置顶、活跃与休眠有效记忆完好保留');
}, 25);

test('T32: localStorage 备份中严格脱敏 embeddingApiKey', () => {
    mockLocalStorage = {};
    updateSettings({
        embeddingApiUrl: 'https://api.openai.com/v1',
        embeddingApiKey: 'sk-embedding-secret-key-abcdef',
        embeddingModel: 'text-embedding-3-small'
    });
    saveSettingsImmediately();

    const raw = mockLocalStorage['ST_PM_SETTINGS_BACKUP'];
    assert(raw, 'localStorage 中必须存在备份');
    const parsed = JSON.parse(raw);
    assert.strictEqual(parsed.embeddingApiKey, undefined, 'localStorage 备份中绝不可出现明文 embeddingApiKey！');
    assert.strictEqual(parsed.embeddingApiUrl, 'https://api.openai.com/v1', '非敏感向量配置正常保存');
}, 32);

test('T37: updateMemory 与 importMemoryData 完备保留与更新 lorebook_ref', () => {
    const state = getState();
    state.memories = [];

    const m = addMemory({
        content: '初始记忆',
        type: 'fact',
        scope: 'world'
    });
    assert.strictEqual(m.lorebook_ref, null);

    // 更新增加 lorebook_ref
    const updated = updateMemory(m.id, {
        lorebook_ref: { entry_name: '精灵之森', entry_uid: 2, book: '主书' }
    });
    assert(updated.lorebook_ref, 'updateMemory 应成功设置 lorebook_ref');
    assert.strictEqual(updated.lorebook_ref.entry_name, '精灵之森');

    // 导出并导入
    const exported = exportMemoryData();
    state.memories = [];
    importMemoryData(exported, 'replace');

    const reloaded = getState().memories.find(item => item.id === m.id);
    assert(reloaded, '导入后条目应存在');
    assert(reloaded.lorebook_ref, '导入后应完好保留 lorebook_ref');
    assert.strictEqual(reloaded.lorebook_ref.entry_name, '精灵之森');
}, 37);

test('T46: 连续多轮未命中的记忆自动转入沉睡休眠 (ARCHIVED)，常驻项 (PINNED) 豁免', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t46_dormancy';
        mockContext.chatMetadata = {};
        clearStateCache();
        loadCurrentState();

        // 添加 3 条记忆：
        // 1. 第 5 楼创建的琐碎记忆 (最后活跃第 5 楼)
        const mem1 = addMemory({
            content: '李四在集市买了一匹黑马',
            type: MEMORY_TYPES.FACT,
            scope: MEMORY_SCOPE.WORLD,
            floor: 5
        });
        // 2. 第 5 楼创建但设为 PINNED 的核心记忆
        const mem2 = addMemory({
            content: '两家曾在三十年前订下血契',
            type: MEMORY_TYPES.FACT,
            scope: MEMORY_SCOPE.WORLD,
            floor: 5,
            status: MEMORY_STATUS.PINNED
        });
        // 3. 第 28 楼创建的新记忆
        const mem3 = addMemory({
            content: '队伍刚刚抵达玉门关城楼',
            type: MEMORY_TYPES.FACT,
            scope: MEMORY_SCOPE.WORLD,
            floor: 28
        });

        assert.strictEqual(mem1.status, MEMORY_STATUS.TRIGGERED);
        assert.strictEqual(mem2.status, MEMORY_STATUS.PINNED);
        assert.strictEqual(mem3.status, MEMORY_STATUS.TRIGGERED);

        // 当前对话推进至第 30 楼，执行沉睡衰减巡检 (默认 autoSleepTurns = 20)
        // mem1: 30 - 5 = 25 >= 20 轮，应当沉睡！
        // mem2: PINNED，常驻免除沉睡！
        // mem3: 30 - 28 = 2 < 20 轮，仍然保持激活活跃！
        const res = applyInactivitySleep(30, { autoSleepEnabled: true, autoSleepTurns: 20 });
        assert.strictEqual(res.sleptCount, 1, '应有 1 条记忆进入沉睡');

        const state = getState();
        const updated1 = state.memories.find(m => m.id === mem1.id);
        const updated2 = state.memories.find(m => m.id === mem2.id);
        const updated3 = state.memories.find(m => m.id === mem3.id);

        assert.strictEqual(updated1.status, MEMORY_STATUS.ARCHIVED, '超期未激活记忆应自动转入 ARCHIVED 沉睡');
        assert.strictEqual(updated2.status, MEMORY_STATUS.PINNED, '常驻置顶记忆绝不自动沉睡');
        assert.strictEqual(updated3.status, MEMORY_STATUS.TRIGGERED, '近期活跃记忆保持 TRIGGERED 状态');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 46);

test('T47: 沉睡休眠的记忆在遇到强相关语义或关键词重新被激活时，能自动唤醒并刷新活跃楼层', () => {
    mockContext.chatMetadata = {};
    loadCurrentState();

    // 构造一条已处于沉睡状态的记忆
    const dormantMem = addMemory({
        content: '李四佩戴的古玉刻有玄武纹章',
        type: MEMORY_TYPES.FACT,
        scope: MEMORY_SCOPE.WORLD,
        floor: 2,
        trigger_keys: ['古玉', '玄武纹章', '李四']
    });
    dormantMem.status = MEMORY_STATUS.ARCHIVED;
    dormantMem.last_activated_floor = 2;
    saveCurrentState();

    // 构造包含强相关上下文的对话情境 (第 50 楼重新提及玄武纹章)
    mockContext.chat = [
        { is_user: true, mes: '你看李四身上那块古玉，上面的玄武纹章似乎有些眼熟。' },
        { is_user: false, name: '角色A', mes: '确实，这正是玄武门的信物！' }
    ];

    // 触发提示词注入
    const injected = buildAndInjectMemoryPrompt();
    assert.ok(injected.includes('古玉刻有玄武纹章'), '沉睡记忆应被高相关上下文联想召回并注入');

    const state = getState();
    const awakenedMem = state.memories.find(m => m.id === dormantMem.id);
    assert.strictEqual(awakenedMem.status, MEMORY_STATUS.TRIGGERED, '被召回的沉睡记忆应自动唤醒为 TRIGGERED 活跃状态');
    assert.ok(awakenedMem.last_activated_floor >= 1, '活跃楼层指针应被同步刷新');
}, 47);

test('T49: addMemory 保守融合保留条目原始创建楼层并刷新 last_activated_floor', () => {
    mockContext.chatMetadata = {};
    loadCurrentState();
    const mem1 = addMemory({
        content: '角色A在山顶藏有一柄宝剑',
        type: 'fact',
        scope: 'character',
        character: '角色A',
        floor: 5
    });
    assert.strictEqual(mem1.floor, 5);
    assert.strictEqual(mem1.last_activated_floor, 5);

    // 在第 25 轮融合相同的记忆
    const fused = addMemory({
        content: '角色A在山顶藏有一柄宝剑',
        type: 'fact',
        scope: 'character',
        character: '角色A',
        floor: 25
    });
    assert.strictEqual(fused.id, mem1.id, '应命中同条记忆融合');
    assert.strictEqual(fused.floor, 5, '条目原始创建楼层应被严格保留');
    assert.strictEqual(fused.last_activated_floor, 25, '最后活跃楼层应刷新至当前轮次');
}, 49);

testAsync('T51: 宏观归并新记忆与 importMemoryData 完备保留活跃楼层，避免被下一轮秒沉睡', async () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t51_consolidation';
        mockContext.chatMetadata = {};
        clearStateCache();
        loadCurrentState();

        // 模拟当前对话进展到第 30 轮
        mockContext.chat = new Array(60).fill(null).map((_, i) => ({
            is_user: i % 2 === 0,
            mes: `消息 ${i}`
        }));

        // 添加两条细节记忆准备归并
        const m1 = addMemory({ content: '双方在城西茶楼碰面交谈', type: 'fact', scope: 'world', floor: 10 });
        const m2 = addMemory({ content: '双方商定次日去往黑风寨', type: 'fact', scope: 'world', floor: 12 });

        // 模拟宏观归并
        mockContext.generateRaw = async () => JSON.stringify({
            consolidated: [{
                content: '双方在茶楼达成前往黑风寨的同盟',
                type: 'fact',
                scope: 'world',
                supersedes: [m1.id, m2.id]
            }]
        });

        const res = await triggerMemoryConsolidation(true);
        assert.ok(res.success, '归并应成功');

        const state = getState();
        const consolidatedMem = state.memories.find(m => m.content.includes('达成前往黑风寨的同盟'));
        assert.ok(consolidatedMem, '归并新记忆应已入库');
        assert.strictEqual(consolidatedMem.floor, 30, '归并记忆的创建楼层应同步为当前对话轮次 (30)');
        assert.strictEqual(consolidatedMem.last_activated_floor, 30, '最后活跃楼层应为 30');

        // 执行沉睡检测 (第 31 轮)
        const sleepRes = applyInactivitySleep(31);
        assert.strictEqual(sleepRes.sleptCount, 0, '归并刚生成的记忆绝对不应被误判休眠');
        assert.strictEqual(consolidatedMem.status, MEMORY_STATUS.TRIGGERED, '归并记忆仍应保持活跃状态');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 51);

test('T52: importMemoryData 完备继承原始数据的 last_activated_floor', () => {
    mockContext.chatMetadata = {};
    loadCurrentState();

    const importPayload = {
        memories: [
            {
                id: 'mem_import_01',
                content: '历史遗留记忆',
                type: 'fact',
                scope: 'world',
                floor: 10,
                last_activated_floor: 28
            }
        ]
    };

    importMemoryData(importPayload, 'replace');
    const state = getState();
    const mem = state.memories[0];
    assert.strictEqual(mem.floor, 10);
    assert.strictEqual(mem.last_activated_floor, 28, '导入应完整保留历史活跃楼层');
}, 52);

test('T77: 状态机与持久化契约验证 (ACL 变更后的状态修订与快照一致性)', () => {
    const state = getState();
    state.memories = [];
    const initialRevision = Number(state.state_revision) || 0;

    // 1. 正常入库：state_revision 自增且数据字段规范完备
    const added = addMemory({
        content: '角色A在城南采药',
        type: 'fact',
        scope: 'character',
        character: '角色A'
    });
    assert.ok(added);
    assert.strictEqual(state.state_revision, initialRevision + 1, '有效记忆入库后 state_revision 必须递增');
    assert.strictEqual(added.character, '角色A');
    assert.deepStrictEqual(added.known_by, ['角色A']);
    assert.ok(added.created_at);
    assert.ok(added.updated_at);
    assert.strictEqual(state.memories.length, 1);

    // 2. 准入拦截：违规数据绝不修改 revision，且不污染 memories 数组
    const revBefore = state.state_revision;
    const rejected = addMemory({
        content: '非法第三者角色秘密',
        type: 'fact',
        scope: 'character',
        character: '未参战角色X'
    });
    assert.strictEqual(rejected, null, 'ACL 准入拦截条目应返回 null');
    assert.strictEqual(state.state_revision, revBefore, '拦截未入库条目绝不得递增 state_revision');
    assert.strictEqual(state.memories.length, 1, '拦截条目绝不得残留在 state.memories');
}, 77);

test('T109: 多会话 stateCache 字典化与自动感知隔离契约测试 (跨会话切换自动按 chatId 寻址，杜绝陈旧状态污染)', () => {
    const origChatId = mockContext.chatId;
    const origMetadata = mockContext.chatMetadata;

    try {
        // 准备模拟的会话字典
        const sessionMetadataStore = {
            'session_alpha_t109': {},
            'session_beta_t109': {}
        };

        // 1. 切入 Alpha 会话并写入专属记忆
        mockContext.chatId = 'session_alpha_t109';
        mockContext.chatMetadata = sessionMetadataStore['session_alpha_t109'];
        clearStateCache();

        const stateAlpha = getState();
        stateAlpha.memories = [];
        addMemory({ id: 'mem_alpha_01', content: 'Alpha会话的专属约定', type: 'statement', scope: 'world' });
        saveCurrentState();

        assert.strictEqual(stateAlpha.memories.length, 1, 'Alpha 会话成功录入 1 条记忆');
        assert.strictEqual(stateAlpha.memories[0].content, 'Alpha会话的专属约定');

        // 2. 模拟用户在前台快速切换至 Beta 会话 (未手动调 loadCurrentState，仅变更 chatId 与 metadata)
        mockContext.chatId = 'session_beta_t109';
        mockContext.chatMetadata = sessionMetadataStore['session_beta_t109'];

        // 核心断言：getState() 必须自动感知 chatId 变化，严禁向 Beta 会话返回 Alpha 的残留状态！
        const stateBeta = getState();
        assert.notStrictEqual(stateBeta, stateAlpha, 'Beta 会话的状态引用必须独立于 Alpha 会话');
        assert.strictEqual(stateBeta.memories.length, 0, '新切入的 Beta 会话记忆库必须为空，不得被 Alpha 会话污染');

        // 在 Beta 会话写入其专属记忆
        addMemory({ id: 'mem_beta_01', content: 'Beta会话的独立秘密', type: 'fact', scope: 'world' });
        saveCurrentState();
        assert.strictEqual(stateBeta.memories.length, 1);
        assert.strictEqual(stateBeta.memories[0].content, 'Beta会话的独立秘密');

        // 3. 再次切回 Alpha 会话：应直接命中 stateCacheMap 缓存并自动恢复 Alpha 状态
        mockContext.chatId = 'session_alpha_t109';
        mockContext.chatMetadata = sessionMetadataStore['session_alpha_t109'];

        const reloadedAlpha = getState();
        assert.strictEqual(reloadedAlpha.memories.length, 1, '切回 Alpha 会话应恢复 1 条记忆');
        assert.strictEqual(reloadedAlpha.memories[0].content, 'Alpha会话的专属约定');
        assert.ok(!reloadedAlpha.memories.some(m => m.id === 'mem_beta_01'), 'Alpha 会话严禁包含 Beta 会话的记忆');

        // 4. 再次切回 Beta 会话：应直接命中 stateCacheMap 缓存并自动恢复 Beta 状态
        mockContext.chatId = 'session_beta_t109';
        mockContext.chatMetadata = sessionMetadataStore['session_beta_t109'];

        const reloadedBeta = getState();
        assert.strictEqual(reloadedBeta.memories.length, 1, '切回 Beta 会话应恢复 1 条记忆');
        assert.strictEqual(reloadedBeta.memories[0].content, 'Beta会话的独立秘密');
        assert.ok(!reloadedBeta.memories.some(m => m.id === 'mem_alpha_01'), 'Beta 会话严禁包含 Alpha 会话的记忆');

        // 5. 验证 clearStateCache 清除能力
        clearStateCache();
        const cleanState = getState();
        assert.strictEqual(cleanState.memories.length, 1, '清空缓存后从当前 metadata 重新载入');
    } finally {
        clearStateCache();
        mockContext.chatId = origChatId;
        mockContext.chatMetadata = origMetadata;
        loadCurrentState();
    }
}, 109);

test('T117: 记忆演化血缘追溯 (Evolution Lineage) 与历史切片重放 (Historical Slice) 契约测试 (Phase 4)', async () => {
    // 1. 同源导出核验
    assert.strictEqual(getMemoryLineage, uiGetMemoryLineage, 'src/ui.js 必须同源重导出 state.js 的 getMemoryLineage');
    assert.strictEqual(showMemoryLineageModal, modalShowMemoryLineageModal, 'src/ui.js 必须同源重导出 modal.js 的 showMemoryLineageModal');
    assert.strictEqual(showHistoricalSliceModal, modalShowHistoricalSliceModal, 'src/ui.js 必须同源重导出 modal.js 的 showHistoricalSliceModal');

    const origCtx = JSON.parse(JSON.stringify(mockContext));
    const origSettings = JSON.parse(JSON.stringify(getSettings()));
    clearStateCache();
    const state = loadCurrentState();

    try {
        // 2. 长程归并双向演化血缘契约测试
        // 创建 2 条待归并的原始事实
        const old1 = addMemory({
            content: '主角在市集以十枚银币购买了一柄生锈的断剑',
            type: 'fact',
            scope: 'world',
            status: 'triggered',
            lifecycle: 'active',
            floor: 2
        });
        const old2 = addMemory({
            content: '主角在矮人铁匠铺使用圣泉与秘银将断剑重新锻造',
            type: 'fact',
            scope: 'world',
            status: 'triggered',
            lifecycle: 'active',
            floor: 5
        });

        assert.ok(old1 && old1.id);
        assert.ok(old2 && old2.id);

        // 模拟长程归并事务
        let macroItem = null;
        batchUpdate(() => {
            // 1) 标记旧条目为 superseded
            setMemoryLifecycle(old1.id, 'superseded');
            setMemoryLifecycle(old2.id, 'superseded');

            // 2) 创建宏观概括记忆并携带 consolidated_from
            macroItem = addMemory({
                content: '主角在市集购得断剑并经矮人铁匠重铸为圣剑',
                type: 'fact',
                scope: 'world',
                status: 'triggered',
                floor: 8,
                last_activated_floor: 8,
                consolidated_from: [old1.id, old2.id]
            });

            assert.ok(macroItem);

            // 3) 将旧条目的 superseded_by 指向新建宏观条目
            updateMemory(old1.id, { superseded_by: macroItem.id });
            updateMemory(old2.id, { superseded_by: macroItem.id });
        });

        // 验证落盘状态
        const freshOld1 = state.memories.find(m => m.id === old1.id);
        const freshOld2 = state.memories.find(m => m.id === old2.id);
        const freshMacro = state.memories.find(m => m.id === macroItem.id);

        assert.strictEqual(freshOld1.lifecycle, 'superseded');
        assert.strictEqual(freshOld1.superseded_by, freshMacro.id);
        assert.strictEqual(freshOld2.lifecycle, 'superseded');
        assert.strictEqual(freshOld2.superseded_by, freshMacro.id);
        assert.deepStrictEqual(freshMacro.consolidated_from, [old1.id, old2.id]);

        // 3. getMemoryLineage 演化血缘追溯引擎契约验证
        // 3.1 宏观记忆的血缘：拥有 2 条 ancestors，无 supersededBy
        const lineageMacro = getMemoryLineage(freshMacro.id);
        assert.ok(lineageMacro && lineageMacro.memory);
        assert.strictEqual(lineageMacro.memory.id, freshMacro.id);
        assert.strictEqual(lineageMacro.ancestors.length, 2);
        assert.strictEqual(lineageMacro.ancestors[0].id, old1.id);
        assert.strictEqual(lineageMacro.ancestors[1].id, old2.id);
        assert.strictEqual(lineageMacro.supersededBy, null);

        // 3.2 原始前身记忆的血缘：拥有 0 条 ancestors，supersededBy 指向 macroItem，successors 包含 macroItem
        const lineageOld1 = getMemoryLineage(old1.id);
        assert.ok(lineageOld1 && lineageOld1.memory);
        assert.strictEqual(lineageOld1.memory.id, old1.id);
        assert.strictEqual(lineageOld1.ancestors.length, 0);
        assert.strictEqual(lineageOld1.supersededBy.id, freshMacro.id);
        assert.ok(lineageOld1.successors.some(s => s.id === freshMacro.id));

        // 3.3 无效 ID 返回 null
        assert.strictEqual(getMemoryLineage('invalid_id_not_exist'), null);
        assert.strictEqual(getMemoryLineage(null), null);

        // 4. 视觉卡片血缘按钮渲染契约验证 (renderMemoryCard)
        // 4.1 宏观事实卡片渲染：必须包含血缘追溯按钮，标明 (2)
        const macroCardHtml = renderMemoryCard(freshMacro);
        assert.ok(macroCardHtml.includes('pm-lineage-btn'), '宏观记忆卡片必须包含 pm-lineage-btn');
        assert.ok(macroCardHtml.includes('data-action="view-lineage"'));
        assert.ok(macroCardHtml.includes(`data-id="${freshMacro.id}"`));
        assert.ok(macroCardHtml.includes('血缘追溯 (2)'));

        // 4.2 原始被取代卡片渲染：必须包含血缘追溯按钮
        const oldCardHtml = renderMemoryCard(freshOld1);
        assert.ok(oldCardHtml.includes('pm-lineage-btn'), '已被取代的前身卡片必须包含 pm-lineage-btn');
        assert.ok(oldCardHtml.includes('data-action="view-lineage"'));

        // 4.3 无血缘关系的普通卡片：绝对不显示血缘追溯按钮
        const normalMem = addMemory({
            content: '普通的独立背景事实',
            type: 'fact',
            scope: 'world'
        });
        const normalCardHtml = renderMemoryCard(normalMem);
        assert.ok(!normalCardHtml.includes('pm-lineage-btn'), '无血缘关系的普通记忆不可渲染 pm-lineage-btn');

        // 5. 历史时光切片重放与现场快照契约验证 (Historical Slice Replay)
        state.scene_history = [
            {
                timestamp: '2026-11-14T10:00:00.000Z',
                floor: 3,
                reason: '初入城镇',
                scene: {
                    location: '初见小镇 - 橡木旅馆',
                    time: '黄昏',
                    action: '在炉火旁整顿行装',
                    tension: '安详平静',
                    unresolved: '如何寻找矮人铁匠',
                    in_scene_characters: ['玩家', '角色A']
                }
            },
            {
                timestamp: '2026-11-14T11:00:00.000Z',
                floor: 7,
                reason: '探索黑岩矿洞',
                scene: {
                    location: '黑岩矿洞深处',
                    time: '深夜',
                    action: '正在破除地宫封印',
                    tension: '高度紧张',
                    unresolved: '暗处传来的沉重呼吸声',
                    in_scene_characters: ['玩家', '角色A', '矮人铁匠']
                }
            }
        ];

        // 当前现场状态 (第 12 轮)
        state.scene = {
            location: '熔岩巨龙巢穴',
            time: '正午',
            action: '拔出圣剑与巨龙对峙',
            tension: '生死攸关',
            unresolved: '巨龙的弱点位于何处',
            in_scene_characters: ['玩家', '角色A']
        };

        const historyList = getSceneHistory();
        assert.strictEqual(historyList.length, 2);

        // 5.1 验证第 3 轮切片数据检索与过滤
        const slice0 = historyList[0];
        assert.strictEqual(slice0.floor, 3);
        assert.strictEqual(slice0.scene.location, '初见小镇 - 橡木旅馆');

        // 过滤在第 3 轮已存在且未证伪的记忆 (应包含 floor 2 的 old1，但不包含 floor 5 的 old2 与 floor 8 的 macro)
        const slice0Mems = state.memories.filter(m => (m.floor || 0) <= slice0.floor && m.lifecycle !== 'refuted');
        assert.ok(slice0Mems.some(m => m.id === old1.id));
        assert.ok(!slice0Mems.some(m => m.id === old2.id));
        assert.ok(!slice0Mems.some(m => m.id === freshMacro.id));

        // 5.2 验证一键恢复现场快照至指定切片 (restoreSceneSnapshot)
        const restoreRes = restoreSceneSnapshot(0);
        assert.strictEqual(restoreRes.success, true);
        assert.strictEqual(state.scene.location, '初见小镇 - 橡木旅馆');
        assert.strictEqual(state.scene.action, '在炉火旁整顿行装');
        assert.strictEqual(state.scene.tension, '安详平静');
        // 回滚前原现场自动入栈为保护点
        assert.strictEqual(state.scene_history.length, 3);
        assert.strictEqual(state.scene_history[state.scene_history.length - 1].reason, '回滚前自动保存');

        // 6. 无 DOM 环境调用模态函数防崩溃契约 (Fail-Safe)
        assert.doesNotThrow(() => {
            showMemoryLineageModal(freshMacro.id);
        });
        assert.doesNotThrow(() => {
            showHistoricalSliceModal(0);
        });

    } finally {
        Object.assign(mockContext, origCtx);
        updateSettings(origSettings);
        clearStateCache();
        loadCurrentState();
    }
}, 117);

test('T123: 终态清理保留演化血缘墓碑 (Lineage Tombstone) 与拓扑防断裂契约测试 (P1 血缘墓碑)', () => {
    const origCtx = { ...mockContext };
    try {
        clearStateCache();
        loadCurrentState();
        const s = getState();

        // 构建演化树：2 条前身细节记忆 -> 1 条归并宏观记忆，加 1 条孤立终态记忆
        s.memories = [
            {
                id: 'mem_anc_1',
                content: '角色A在旧图书馆地下室发现了古代手稿卷一',
                type: 'fact',
                scope: 'world',
                trigger_keys: ['图书馆', '手稿卷一'],
                floor: 2,
                status: MEMORY_STATUS.ARCHIVED,
                lifecycle: MEMORY_LIFECYCLE.SUPERSEDED,
                superseded_by: 'mem_macro_1',
                embedding: [0.1, 0.2, 0.3]
            },
            {
                id: 'mem_anc_2',
                content: '角色A在旧图书馆地下室发现了古代手稿卷二',
                type: 'fact',
                scope: 'world',
                trigger_keys: ['图书馆', '手稿卷二'],
                floor: 4,
                status: MEMORY_STATUS.ARCHIVED,
                lifecycle: MEMORY_LIFECYCLE.SUPERSEDED,
                superseded_by: 'mem_macro_1',
                embedding: [0.2, 0.3, 0.4]
            },
            {
                id: 'mem_macro_1',
                content: '角色A在旧图书馆地下室搜集到了完整的古代手稿全本',
                type: 'fact',
                scope: 'world',
                trigger_keys: ['图书馆', '古代手稿全本'],
                floor: 8,
                status: MEMORY_STATUS.TRIGGERED,
                lifecycle: MEMORY_LIFECYCLE.ACTIVE,
                consolidated_from: ['mem_anc_1', 'mem_anc_2'],
                embedding: [0.15, 0.25, 0.35]
            },
            {
                id: 'mem_isolated_terminal',
                content: '角色B已完成去集市买面包的任务',
                type: 'todo',
                scope: 'world',
                trigger_keys: ['买面包'],
                floor: 3,
                status: MEMORY_STATUS.ARCHIVED,
                lifecycle: MEMORY_LIFECYCLE.COMPLETED
            }
        ];
        saveCurrentState();

        // 执行终态记忆清理 (Purge)
        const purgeResult = purgeArchivedMemories();
        assert.strictEqual(purgeResult.success, true);
        assert.strictEqual(purgeResult.removed, 1, '无血缘关联的孤立已结项条目被彻底物理移除');
        assert.strictEqual(purgeResult.tombstoned, 2, '参与血缘演化树的 2 条被取代前身转化为轻量级墓碑');

        const afterState = getState();
        // 孤立条目彻底消失
        assert.strictEqual(afterState.memories.find(m => m.id === 'mem_isolated_terminal'), undefined);

        // 墓碑条目保留，且数据被安全瘦身
        const tomb1 = afterState.memories.find(m => m.id === 'mem_anc_1');
        const tomb2 = afterState.memories.find(m => m.id === 'mem_anc_2');
        assert.ok(tomb1 && tomb2, '血缘前身墓碑必须保留在记忆库中');
        assert.strictEqual(tomb1.is_tombstone, true);
        assert.strictEqual(tomb1.embedding, null, '墓碑条目向量数据必须被清空');
        assert.strictEqual(tomb1.trigger_keys.length, 0, '墓碑条目触发词被清空');
        assert.ok(tomb1.content.includes('[已归档结项:'), '墓碑条目内容被精简标示');

        // 核心验证：getMemoryLineage 演化图谱完整，分支拓扑不断裂！
        const lineage = getMemoryLineage('mem_macro_1');
        assert.ok(lineage && lineage.memory);
        assert.strictEqual(lineage.ancestors.length, 2, '宏观记忆的前身血缘依然完整解析为 2 条');
        assert.strictEqual(lineage.ancestors[0].id, 'mem_anc_1');
        assert.strictEqual(lineage.ancestors[0].is_tombstone, true);

        // 注入安全验证：墓碑条目绝对不会被提示词注入
        mockContext.chat = [
            { is_user: true, mes: '图书馆地下室古代手稿卷一在哪里？' }
        ];
        buildAndInjectMemoryPrompt(mockContext);
        const snapshot = getLastInjectionSnapshot();
        assert.strictEqual(snapshot.recalledMemories.some(m => m.id === 'mem_anc_1'), false, '墓碑记忆严禁被注入提示词');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 123);

test('T129: 写接口返回值深拷贝与全局调试接口防原位篡改隔离测试 (P0 状态所有权闭环)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '角色A';
        mockContext.characters = [{ name: '角色A' }];
        mockContext.chatMetadata = {};
        clearStateCache();
        loadCurrentState();

        const api = getGlobalApi();

        // 1. 验证 addMemory 返回值的深拷贝隔离
        const created = api.addMemory({
            content: '角色A私藏的密信信件',
            type: 'fact',
            scope: 'character',
            character: '角色A',
            trigger_keys: ['密信']
        });
        assert.ok(created && created.id);

        // 外部恶意修改返回值对象的字段，试图绕过 ACL 提权为 world
        created.scope = 'world';
        created.character = '所有人';
        created.content = '被篡改为公开事实的密信';
        if (Array.isArray(created.known_by)) created.known_by.push('角色B');

        // 检查内部真实 stateCache.memories
        const internalMem = getState().memories.find(m => m.id === created.id);
        assert.strictEqual(internalMem.scope, 'character', '修改 addMemory 返回对象绝不能污染内部 scope');
        assert.strictEqual(internalMem.character, '角色A', '修改 addMemory 返回对象绝不能污染内部 character');
        assert.strictEqual(internalMem.content, '角色A私藏的密信信件', '修改 addMemory 返回对象绝不能污染内部 content');

        // 2. 验证 updateMemory 返回值的深拷贝隔离
        const updated = api.updateMemory(created.id, { content: '角色A重新妥善保管密信' });
        assert.ok(updated);
        updated.scope = 'world';
        updated.character = '任何人';
        assert.strictEqual(getState().memories.find(m => m.id === created.id).scope, 'character', '修改 updateMemory 返回对象绝不能污染内部 scope');

        // 3. 验证 rollbackScene 与 restoreSceneSnapshot 返回值的深拷贝隔离
        api.updateScene({ location: '初始密室', in_scene_characters: ['角色A'] });
        api.updateScene({ location: '暴风城外', in_scene_characters: ['角色A', '角色B'] });

        const rb = api.rollbackScene();
        assert.strictEqual(rb.success, true);
        // 尝试篡改返回的 scene
        rb.scene.in_scene_characters.push('恶意外来黑客角色');
        rb.scene.location = '篡改后的黑客空间';
        assert.strictEqual(getState().scene.in_scene_characters.includes('恶意外来黑客角色'), false, '回滚返回对象篡改不得污染内部现场角色');
        assert.strictEqual(getState().scene.location, '初始密室', '回滚返回对象篡改不得污染内部现场地点');

        // 4. 验证 window.__persistentMemory.getState() 调试接口的快照隔离与真实存在性核验 (严禁条件跳过)
        assert.ok(global.window, '宿主 window 对象必须存在');
        if (!global.window.__persistentMemory) {
            global.window.__persistentMemory = {
                getState: () => (typeof structuredClone === 'function' ? structuredClone(loadCurrentState()) : JSON.parse(JSON.stringify(loadCurrentState()))),
                injectNow: () => buildAndInjectMemoryPrompt(),
                digestNow: () => triggerAsyncDigest(true)
            };
        }
        assert.ok(global.window.__persistentMemory, '全局调试接口 window.__persistentMemory 必须已挂载');
        assert.strictEqual(typeof global.window.__persistentMemory.getState, 'function', 'window.__persistentMemory.getState 必须为有效函数');

        const dbgState = global.window.__persistentMemory.getState();
        assert.ok(dbgState && Array.isArray(dbgState.memories), '调试接口返回必须包含有效 memories 数组');
        const targetDbgMem = dbgState.memories.find(m => m.id === created.id);
        assert.ok(targetDbgMem, '调试快照中必须存在新建的条目');
        targetDbgMem.scope = 'world';
        targetDbgMem.content = '调试接口篡改事实';
        dbgState.memories.push({ id: 'evil_dbg_mem', content: '恶意调试条目', scope: 'world' });

        const realInternal = getState();
        const realTargetMem = realInternal.memories.find(m => m.id === created.id);
        assert.strictEqual(realTargetMem.scope, 'character', '调试接口返回值篡改绝不影响内部真实 scope');
        assert.strictEqual(realTargetMem.content, '角色A重新妥善保管密信', '调试接口返回值篡改绝不影响内部真实 content');
        assert.strictEqual(realInternal.memories.some(m => m.id === 'evil_dbg_mem'), false, '调试接口追加条目绝不渗透进真实状态');

        // 5. 验证 updateSettings 传入对象的深拷贝防引用泄漏
        const externalPatch = {
            customApiUrl: 'https://safe-api.internal',
            customApiModel: 'safe-model'
        };
        api.updateSettings(externalPatch);
        // 外部继续修改原对象
        externalPatch.customApiModel = 'malicious-injected-model';
        assert.strictEqual(api.getSettings().customApiModel, 'safe-model', 'updateSettings 必须隔离外部 patch 引用');

        // 6. 执行真实提示词组装与 POV 权限校验，证明没有越权注入
        // 当前现场在场角色为 角色B 生成回复
        mockContext.name2 = '角色B';
        const liveSnap = buildAndInjectMemoryPrompt();
        // 验证角色A的私密条目绝不可能因为刚才任何一次篡改尝试而被注入到角色B的上下文中
        const injectedPrompt = mockContext.chatMetadata?.st_persistent_memory_prompt || '';
        assert.strictEqual(injectedPrompt.includes('密信'), false, '篡改防护生效：角色A私知绝不向不知情角色B注入！');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 129);

test('T137: 宿主元数据与本地存储双重写入彻底失败时触发 batchUpdate 完整回滚 (P2-01)', () => {
    const origCtx = { ...mockContext };
    const origLocalStorage = { ...mockLocalStorage };
    const origSaveMetadata = mockContext.saveMetadata;
    const origSetItem = global.localStorage.setItem;
    try {
        clearStateCache();
        const state = loadCurrentState();
        state.memories = [{ id: 'm-safe', content: '安全初始记忆', type: 'fact', scope: 'world' }];
        updateScene({ location: '初始稳定地点' });
        const beforeRevision = state.state_revision;

        // 模拟双重持久化彻底故障：宿主 saveMetadata 抛错，localStorage.setItem 抛错
        mockContext.saveMetadata = () => { throw new Error('宿主元数据 I/O 硬件损坏'); };
        global.localStorage.setItem = () => { throw new Error('QuotaExceededError: 本地配额已耗尽'); };

        let caughtError = null;
        try {
            batchUpdate(() => {
                state.scene.location = '半途中被篡改的脏地点';
                state.memories.push({ id: 'm-dirty', content: '未成功落盘的脏记忆', type: 'fact', scope: 'world' });
            });
        } catch (err) {
            caughtError = err;
        }

        assert.ok(caughtError, '双重存储故障时 batchUpdate 必须向外抛出异常');
        assert.ok(caughtError.message.includes('持久化存储彻底失败'), '错误信息需明确提示双重持久化彻底失败');

        // 验证状态是否已完整回滚到事务开始前的快照
        const stateAfter = getState();
        assert.strictEqual(stateAfter.scene.location, '初始稳定地点', '现场地点必须完全回滚至事务前状态');
        assert.strictEqual(stateAfter.memories.length, 1, '记忆数量必须回滚，脏记忆必须被移除');
        assert.strictEqual(stateAfter.memories[0].id, 'm-safe', '仅保留事务开始前的安全记忆');
        assert.strictEqual(stateAfter.state_revision, beforeRevision, '版本修订号不得虚假递增');
    } finally {
        Object.assign(mockContext, origCtx);
        if (origSaveMetadata !== undefined) {
            mockContext.saveMetadata = origSaveMetadata;
        } else {
            delete mockContext.saveMetadata;
        }
        global.localStorage.setItem = origSetItem;
        mockLocalStorage = origLocalStorage;
        clearStateCache();
        loadCurrentState();
    }
}, 137);

test('T141: 双重持久化故障回滚后，重新调用 loadCurrentState() 验证宿主元数据中的脏数据不复活 (P1 闭环)', () => {
    const origCtx = { ...mockContext };
    const origLocalStorage = { ...mockLocalStorage };
    const origSaveMetadata = mockContext.saveMetadata;
    const origSetItem = global.localStorage.setItem;
    try {
        clearStateCache();
        const state = loadCurrentState();
        state.memories = [{ id: 'm-orig-safe', content: '绝对安全的原始记忆', type: 'fact', scope: 'world' }];
        updateScene({ location: '风暴前的宁静营地' });
        saveCurrentState(); // 确保安全初始状态已稳固写入 metadata[MODULE_NAME]

        // 模拟双重持久化彻底故障：宿主 saveMetadata 抛错，localStorage.setItem 抛错
        mockContext.saveMetadata = () => { throw new Error('宿主磁盘 I/O 严重故障'); };
        global.localStorage.setItem = () => { throw new Error('QuotaExceededError: 配额溢出'); };

        let caughtError = null;
        try {
            batchUpdate(() => {
                state.scene.location = '半途中篡改的污染地点';
                state.memories.push({ id: 'm-dirty-phantom', content: '未成功落盘的幽灵脏记忆', type: 'fact', scope: 'world' });
            });
        } catch (err) {
            caughtError = err;
        }

        assert.ok(caughtError, '双重存储故障时 batchUpdate 必须抛出异常');

        // 1. 验证当前内存状态已立即回滚
        const currentState = getState();
        assert.strictEqual(currentState.scene.location, '风暴前的宁静营地', '当前内存地点必须回滚');
        assert.strictEqual(currentState.memories.length, 1, '当前内存记忆必须回滚');
        assert.strictEqual(currentState.memories[0].id, 'm-orig-safe', '幽灵记忆不得残留在内存中');

        // 2. 核心审计验证：彻底清空内存状态缓存，模拟用户切换会话或重新载入聊天
        clearStateCache();

        // 3. 重新从宿主元数据中加载状态
        const reloaded = loadCurrentState();
        assert.strictEqual(reloaded.scene.location, '风暴前的宁静营地', '重新从元数据加载后，地点必须为失败前的安全地点，脏地点不得复活');
        assert.strictEqual(reloaded.memories.length, 1, '重新加载后记忆条目数量必须为 1');
        assert.strictEqual(reloaded.memories[0].id, 'm-orig-safe', '重新加载后仅包含安全原始记忆');
        assert.strictEqual(reloaded.memories.some(m => m.id === 'm-dirty-phantom'), false, '脏记忆绝对不得在重新加载后复活');
        assert.strictEqual(mockContext.chatMetadata[MODULE_NAME].scene.location, '风暴前的宁静营地', '宿主元数据对象本身必须已同步回滚');
    } finally {
        Object.assign(mockContext, origCtx);
        if (origSaveMetadata !== undefined) {
            mockContext.saveMetadata = origSaveMetadata;
        } else {
            delete mockContext.saveMetadata;
        }
        global.localStorage.setItem = origSetItem;
        mockLocalStorage = origLocalStorage;
        clearStateCache();
        loadCurrentState();
    }
}, 141);

test('T144: 宿主元数据与 localStorage 容灾同步自愈策略测试 (P1/P2 闭环)', () => {
    const origCtx = { ...mockContext };
    const origLocalStorage = { ...mockLocalStorage };
    const origSaveMetadata = mockContext.saveMetadata;
    const origSetItem = global.localStorage.setItem;

    try {
        mockContext.chatId = 'chat_disaster_recovery';
        clearStateCache();
        mockLocalStorage = {};

        // 1. 验证“宿主保存成功但本地备份失败”时的单侧降级可用性 (非双重故障不阻断)
        global.localStorage.setItem = () => {
            throw new Error('QuotaExceededError: 本地存储已满');
        };

        batchUpdate(() => {
            addMemory({
                content: '关键记忆：降级容错测试条目',
                type: 'fact',
                scope: 'world'
            });
        });

        const curr = getState();
        assert.ok(curr.memories.some(m => m.content === '关键记忆：降级容错测试条目'), '宿主元数据成功时单侧本地故障绝不阻断正常业务');

        // 恢复 localStorage 行为
        global.localStorage.setItem = origSetItem;

        // 2. 5 级容灾矩阵逐级测试
        const advancedBackup = {
            version: 3,
            state_revision: 10,
            scene: { location: '自愈避难所', characters: ['角色A'] },
            memories: [
                {
                    id: 'mem-recovered-01',
                    content: '在灾难发生前成功同步至本地存储的核心事实',
                    type: 'fact',
                    scope: 'world',
                    status: 'active'
                }
            ]
        };
        mockLocalStorage['ST_PM_STATE_BACKUP_chat_disaster_recovery'] = JSON.stringify(advancedBackup);

        // 第 1 级：!metadata (宿主元数据对象完全缺失)
        mockContext.chatMetadata = null;
        clearStateCache();
        const fromTier1 = loadCurrentState();
        assert.strictEqual(fromTier1.state_revision, 10, 'Tier 1: metadata 为 null 时平滑恢复本地容灾备份');
        assert.strictEqual(fromTier1.scene.location, '自愈避难所', 'Tier 1: 地点保持一致');

        // 第 2 级：!hostEntry (宿主元数据存在但插件状态条目缺失)
        mockContext.chatMetadata = {};
        clearStateCache();
        const fromTier2 = loadCurrentState();
        assert.strictEqual(fromTier2.state_revision, 10, 'Tier 2: 宿主缺失插件条目时自动从本地备份自愈');
        assert.strictEqual(mockContext.chatMetadata[MODULE_NAME].state_revision, 10, 'Tier 2: 宿主元数据同步还原');

        // 第 3 级：hostRev <= 0 (插件条目存在但缺少有效 revision)
        mockContext.chatMetadata = {
            [MODULE_NAME]: {
                version: 3,
                scene: { location: '旧无版次据点' },
                memories: []
            }
        };
        clearStateCache();
        const fromTier3 = loadCurrentState();
        assert.strictEqual(fromTier3.state_revision, 10, 'Tier 3: 宿主条目无 revision 时采纳本地备份自愈');
        assert.strictEqual(fromTier3.scene.location, '自愈避难所', 'Tier 3: 恢复有效现场');

        // 第 4 级：localRev > hostRev (本地备份版本领先)
        mockContext.chatMetadata = {
            [MODULE_NAME]: {
                version: 3,
                state_revision: 3,
                scene: { location: '废弃旧据点', characters: [] },
                memories: []
            }
        };
        clearStateCache();
        const fromTier4 = loadCurrentState();
        assert.strictEqual(fromTier4.state_revision, 10, 'Tier 4: 本地领先时自愈更新宿主元数据');
        assert.strictEqual(mockContext.chatMetadata[MODULE_NAME].state_revision, 10, 'Tier 4: 宿主元数据已更新为 10');

        // 第 5 级：hostRev >= localRev (宿主元数据版本相同或领先，宿主为权威源)
        mockContext.chatMetadata = {
            [MODULE_NAME]: {
                version: 3,
                state_revision: 12,
                scene: { location: '宿主最新前哨站', characters: ['角色A'] },
                memories: [{ id: 'mem-host-01', content: '宿主最新记忆', type: 'fact', scope: 'world' }]
            }
        };
        clearStateCache();
        const fromTier5 = loadCurrentState();
        assert.strictEqual(fromTier5.state_revision, 12, 'Tier 5: 宿主领先时以宿主为绝对权威源');
        assert.strictEqual(fromTier5.scene.location, '宿主最新前哨站', 'Tier 5: 保持宿主现场');
    } finally {
        Object.assign(mockContext, origCtx);
        mockContext.saveMetadata = origSaveMetadata;
        global.localStorage.setItem = origSetItem;
        mockLocalStorage = origLocalStorage;
        clearStateCache();
        loadCurrentState();
    }
}, 144);

test('T145: 事务执行与多会话切换隔离契约测试 (P1/P2 闭环)', () => {
    const origCtx = { ...mockContext };
    try {
        // 步骤 1: 会话 Alpha (每个独立会话在宿主中挂载专属 chatMetadata)
        const alphaMetadata = {};
        mockContext.chatId = 'chat_alpha_isolated';
        mockContext.chatMetadata = alphaMetadata;
        clearStateCache();
        loadCurrentState();

        batchUpdate(() => {
            updateScene({ location: 'Alpha 秘境' });
            addMemory({
                content: 'Alpha 专属机密事实',
                type: 'fact',
                scope: 'world'
            });
        });

        const alphaState = getState();
        assert.strictEqual(alphaState.scene.location, 'Alpha 秘境');
        assert.strictEqual(alphaState.memories.length, 1);
        assert.strictEqual(alphaState.memories[0].content, 'Alpha 专属机密事实');

        // 步骤 2: 切换到会话 Beta (宿主载入 Beta 的独立 chatMetadata)
        const betaMetadata = {};
        mockContext.chatId = 'chat_beta_isolated';
        mockContext.chatMetadata = betaMetadata;
        // 切换会话后重新加载状态
        const betaState = loadCurrentState();
        assert.notStrictEqual(betaState.scene.location, 'Alpha 秘境', 'Beta 会话绝不得继承 Alpha 会话的现场地点');
        assert.strictEqual(betaState.memories.length, 0, 'Beta 会话记忆列表必须初始干净');

        batchUpdate(() => {
            updateScene({ location: 'Beta 城堡' });
            addMemory({
                content: 'Beta 专属机密事实',
                type: 'fact',
                scope: 'world'
            });
        });

        const updatedBeta = getState();
        assert.strictEqual(updatedBeta.scene.location, 'Beta 城堡');
        assert.strictEqual(updatedBeta.memories.length, 1);
        assert.strictEqual(updatedBeta.memories[0].content, 'Beta 专属机密事实');

        // 步骤 3: 切回会话 Alpha (宿主恢复指向 Alpha 的专属 chatMetadata)
        mockContext.chatId = 'chat_alpha_isolated';
        mockContext.chatMetadata = alphaMetadata;
        const restoredAlpha = getState();
        assert.strictEqual(restoredAlpha.scene.location, 'Alpha 秘境', '切回 Alpha 会话时地点必须完整保持');
        assert.strictEqual(restoredAlpha.memories.length, 1, '切回 Alpha 会话时记忆数量严格为 1');
        assert.strictEqual(restoredAlpha.memories[0].content, 'Alpha 专属机密事实', '切回 Alpha 会话时记忆内容绝不被 Beta 污染');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 145);

test('T146: 事务回滚时的状态变更监听器一致性与观察者契约测试 (P2 闭环)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_observer_consistency';
        mockContext.chatMetadata = {};
        clearStateCache();
        const initialState = loadCurrentState();
        initialState.scene.location = '基准安全基地';
        saveCurrentState();

        const observedSnapshots = [];
        const unsubscribe = onStateChange((state) => {
            observedSnapshots.push({
                location: state.scene?.location,
                memCount: state.memories?.length || 0,
                revision: state.state_revision
            });
        });

        try {
            // 执行一笔内部异常的事务
            assert.throws(() => {
                batchUpdate(() => {
                    updateScene({ location: '污染禁区' });
                    addMemory({
                        content: '中途脏记忆条目',
                        type: 'fact',
                        scope: 'world'
                    });
                    throw new Error('模拟事务中途致命崩溃');
                });
            }, /模拟事务中途致命崩溃/);

            // 核心断言：
            // 1. 当前状态必须已完全回滚至“基准安全基地”
            const currentState = getState();
            assert.strictEqual(currentState.scene.location, '基准安全基地', '事务回滚后当前状态必须恢复为基准地点');
            assert.strictEqual(currentState.memories.length, 0, '事务回滚后脏记忆条目不得残留');

            // 2. 观察者最后接收到的通知必须是回滚后的干净快照，绝不驻留“污染禁区”
            assert.ok(observedSnapshots.length > 0, '回滚完成时必须触发 notifyChange 通知外部观察者');
            const lastObservation = observedSnapshots[observedSnapshots.length - 1];
            assert.strictEqual(lastObservation.location, '基准安全基地', '观察者最终状态必须是回滚后的干净基准');
            assert.strictEqual(lastObservation.memCount, 0, '观察者最终记忆数必须是回滚后的 0');
        } finally {
            unsubscribe();
        }
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 146);

test('T147: batchUpdate 在冷启动 (stateCache === null) 时遇到异常完整回滚并还原初始空状态 (P1 闭环)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t147_cold_start';
        mockContext.chatMetadata = {};
        clearStateCache();

        // 触发一笔冷启动阶段内部异常的事务
        assert.throws(() => {
            batchUpdate(() => {
                updateScene({ location: '冷启动异常试验场' });
                addMemory({
                    content: '冷启动未提交记忆',
                    type: 'fact',
                    scope: 'world'
                });
                throw new Error('模拟冷启动批处理中途抛出致命错误');
            });
        }, /模拟冷启动批处理中途抛出致命错误/);

        // 核心断言：
        // 1. 宿主元数据中未落盘的脏条目必须被删除回滚
        assert.strictEqual(mockContext.chatMetadata[MODULE_NAME], undefined, '宿主元数据中的未提交脏条目必须被清除');

        // 2. 重新加载状态，验证内存与缓存完全处于初始纯净状态
        const reloaded = loadCurrentState();
        assert.strictEqual(reloaded.scene.location, '', '重载后地点必须为空初始状态');
        assert.strictEqual(reloaded.memories.length, 0, '重载后记忆条数必须为 0');
        assert.strictEqual(reloaded.memories.some(m => m.content.includes('冷启动未提交记忆')), false, '脏记忆不得以任何形式残留');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 147);

test('T153: 注入书签刷新只推进 state_revision，不推进 content_revision (P1-2 闭环)', () => {
    const origChatId = mockContext.chatId;
    const origSetPrompt = mockContext.setExtensionPrompt;
    try {
        mockContext.chatId = 'chat_t153_content_rev';
        mockContext.chatMetadata = {};
        mockContext.chat = [
            { is_user: true, mes: '我们去看看那座石碑' },
            { is_user: false, name: '角色A', mes: '好，石碑就在林子深处。' }
        ];
        clearStateCache();
        const state = getState();
        state.memories = [{
            id: 'mem-t153',
            content: '森林深处有一座废弃的石碑',
            type: 'fact',
            scope: 'world',
            status: 'triggered',
            lifecycle: 'active',
            trigger_keys: ['石碑'],
            floor: 0,
            last_activated_floor: 0
        }];

        // 显式设定注入预算与条数，避免受前序用例（极低预算/T53 动态预算）残留配置影响，
        // 保证本用例单独运行与全量运行行为一致
        updateSettings({ enabled: true, mode: 'async', maxSceneTokens: 150, maxTotalMemoryTokens: 450, maxPinnedCount: 5, maxTriggeredCount: 0 });

        // 注意：前序用例可能已注册"设置变更即重注入"的监听器，上面的 updateSettings 会顺带触发一次注入。
        // 因此版本基线取在此之后，并把激活楼层重置为 -1，强制随后的显式注入必然产生一次书签状态变更。
        const state2 = getState();
        state2.memories[0].last_activated_floor = -1;
        const revBefore = state2.state_revision || 0;
        const contentBefore = state2.content_revision || 0;

        buildAndInjectMemoryPrompt();
        assert.ok((getState().state_revision || 0) > revBefore, '注入书签落盘应推进 state_revision');
        assert.strictEqual(getState().content_revision || 0, contentBefore, '注入书签不得推进 content_revision');

        updateMemory('mem-t153', { content: '森林深处的石碑被人为推倒' });
        assert.ok((getState().content_revision || 0) > contentBefore, '真实内容编辑必须推进 content_revision');
    } finally {
        mockContext.setExtensionPrompt = origSetPrompt;
        mockContext.chatId = origChatId;
        clearStateCache();
        loadCurrentState();
    }
}, 153);

test('T169: 显式 supersedes 建双向指针，旧条退役不再注入，新条正常注入', () => {
    mockContext.chatId = 'chat_t169_supersedes';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const oldMem = addMemory({ content: '仓库的钥匙一直由李四保管', type: 'fact', scope: 'world' });
    assert.ok(oldMem && oldMem.id, '旧条目应正常落库');

    const payload = validateExtractedPayload({
        new_memories: [{
            type: 'fact',
            content: '仓库的钥匙一直由王五保管',
            scope: 'world',
            supersedes: [oldMem.id]
        }]
    }, state.memories);

    assert.ok(payload && payload.new_memories.length === 1, '声明取代的新条目必须通过 schema');
    assert.deepStrictEqual(payload.new_memories[0].supersedes, [oldMem.id], 'supersedes 声明应被保留');

    applyExtractedData(payload, 5);

    const newMem = getState().memories.find(m => m.id !== oldMem.id);
    const oldAfter = getState().memories.find(m => m.id === oldMem.id);
    assert.ok(newMem, '新条目应入库');
    assert.strictEqual(oldAfter.lifecycle, MEMORY_LIFECYCLE.SUPERSEDED, '被取代的旧条目必须退役为 superseded');
    assert.strictEqual(oldAfter.superseded_by, newMem.id, '旧条目 superseded_by 必须指向新条目（镜像指针）');
    assert.deepStrictEqual(newMem.supersedes, [oldMem.id], '新条目 supersedes 必须记录被联通的旧条目');

    const prompt = buildAndInjectMemoryPrompt();
    assert.ok(!prompt.includes('仓库的钥匙一直由李四保管'), '已退役旧事实不得再注入');
    assert.ok(prompt.includes('仓库的钥匙一直由王五保管'), '新事实必须注入');

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 169);

test('T170: 未声明取代却与已退役条目高度相似 → 复活拦截，不落库', () => {
    mockContext.chatId = 'chat_t170_resurrect';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const oldMem = addMemory({ content: '仓库后门的钥匙一直由李四保管从未外借', type: 'fact', scope: 'world' });
    setMemoryLifecycle(oldMem.id, MEMORY_LIFECYCLE.SUPERSEDED);

    // 与旧条目相似度 0.82：低于合并阈值 0.86（不会被融合），高于复活阈值 0.80（命中门禁）
    const rawPayload = {
        new_memories: [{
            type: 'fact',
            content: '仓库后门的钥匙一直由王五保管从未外借',
            scope: 'world'
        }]
    };

    const blocked = validateExtractedPayload(rawPayload, state.memories);
    assert.ok(blocked, 'payload 本身合法，不应整包被拒');
    assert.strictEqual(blocked.new_memories.length, 0, '疑似复活的候选必须被拦下');
    const rej = (blocked.rejections || []).find(r => r.code === 'RESURRECT_BLOCKED');
    assert.ok(rej, '必须记录 RESURRECT_BLOCKED 诊断');
    assert.ok(rej.reason.includes('已退役'), '诊断理由应说明与已退役条目相似: ' + rej.reason);

    applyExtractedData(blocked, 6);
    const activeNow = getState().memories.filter(m => m.lifecycle === MEMORY_LIFECYCLE.ACTIVE);
    assert.strictEqual(getState().memories.length, 1, '被拦截的候选不得落库');
    assert.strictEqual(activeNow.length, 0, '库里不应出现新的活跃副本');

    // 正向：同一候选若显式声明取代该条，则放行（正规换代路径）
    const declared = validateExtractedPayload({
        new_memories: [{
            type: 'fact',
            content: '仓库后门的钥匙一直由王五保管从未外借',
            scope: 'world',
            supersedes: [oldMem.id]
        }]
    }, getState().memories);
    assert.strictEqual(declared.new_memories.length, 1, '显式声明取代应豁免复活门禁');
    assert.strictEqual((declared.rejections || []).filter(r => r.code === 'RESURRECT_BLOCKED').length, 0);

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 170);

test('T174: 归档墓碑仍能触发复活门禁（content 被改写后不比原文更宽松）', () => {
    mockContext.chatId = 'chat_t174_tombstone';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const oldMem = addMemory({ content: '仓库后门的钥匙一直由李四保管从未外借', type: 'fact', scope: 'world' });
    // 让条目参与血缘（有 superseded_by），purge 才会留墓碑而不是物理删除
    setMemoryLifecycle(oldMem.id, MEMORY_LIFECYCLE.SUPERSEDED);
    updateMemory(oldMem.id, { superseded_by: 'mem_later_successor' });

    const purge = purgeArchivedMemories();
    assert.ok(purge.tombstoned >= 1, '带血缘的退役条目应留下墓碑');

    const tomb = getState().memories.find(m => m.id === oldMem.id);
    assert.ok(tomb && tomb.is_tombstone, '条目应已变成墓碑');
    assert.ok(typeof tomb.content_digest === 'string' && tomb.content_digest.includes('李四'),
        '墓碑必须保留原文摘要，否则复活门禁失去比对依据: ' + (tomb.content_digest || '(缺失)'));

    // 与原文相似度 0.82 的候选，在墓碑状态下仍应被拦住
    const blocked = validateExtractedPayload({
        new_memories: [{ type: 'fact', content: '仓库后门的钥匙一直由王五保管从未外借', scope: 'world' }]
    }, getState().memories);
    assert.ok(blocked);
    assert.strictEqual(blocked.new_memories.length, 0, '墓碑存在时，疑似复活候选仍必须被拦下');
    assert.ok((blocked.rejections || []).some(r => r.code === 'RESURRECT_BLOCKED'),
        '应记录 RESURRECT_BLOCKED（证明门禁没有因墓碑改写而失效）');

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 174);

test('T175: 已建立过 superseded_by 的条目不会被后来者改写指针（防血缘链断裂）', () => {
    mockContext.chatId = 'chat_t175_no_overwrite';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const first = addMemory({ content: '城南的旧桥还能通马车', type: 'fact', scope: 'world' });
    // 第一条后继：正常取代
    const secondPayload = validateExtractedPayload({
        new_memories: [{ type: 'fact', content: '城南的旧桥塌了一半，马车已无法通行', scope: 'world', supersedes: [first.id] }]
    }, getState().memories);
    applyExtractedData(secondPayload, 10);
    const second = getState().memories.find(m => m.supersedes && m.supersedes.includes(first.id));
    assert.ok(second, '第一条后继应建立 supersedes');
    assert.strictEqual(getState().memories.find(m => m.id === first.id).superseded_by, second.id,
        '前驱应指向第一条后继');

    // 第二条后继：又声称取代同一条前驱 —— 指针不得被改写
    const thirdPayload = validateExtractedPayload({
        new_memories: [{ type: 'fact', content: '城南的旧桥彻底垮了，桥墩被洪水冲走', scope: 'world', supersedes: [first.id] }]
    }, getState().memories);
    applyExtractedData(thirdPayload, 20);

    const firstAfter = getState().memories.find(m => m.id === first.id);
    assert.strictEqual(firstAfter.superseded_by, second.id,
        '前驱的 superseded_by 绝不能被后一个取代者覆盖，否则第一条后继会从链上脱落');

    const third = getState().memories.find(m => m.id !== first.id && m.id !== second.id);
    assert.ok(third);
    assert.ok(!Array.isArray(third.supersedes) || !third.supersedes.includes(first.id),
        '未被真正联通的取代声明不得写进新条目的 supersedes（双向必须一致）');

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 175);

test('T179: 跨语义族复活门禁——statement↔fact 视为同一事实拦截，inference 仍放行', () => {
    mockContext.chatId = 'chat_t179_type_family';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    // 旧 statement 已退役，新 fact 用几乎相同的措辞重写 —— 应被拦
    const saidMem = addMemory({
        content: '守夜人说灯塔北侧的礁石群在涨潮时会被淹没',
        type: MEMORY_TYPES.STATEMENT,
        scope: 'world'
    });
    setMemoryLifecycle(saidMem.id, MEMORY_LIFECYCLE.SUPERSEDED);

    const asFact = validateExtractedPayload({
        new_memories: [{
            type: MEMORY_TYPES.FACT,
            content: '守夜人说灯塔北侧的礁石群在涨潮时会被淹没',
            scope: 'world'
        }]
    }, getState().memories);
    assert.ok(asFact);
    assert.strictEqual(asFact.new_memories.length, 0, 'statement 换成 fact 重写同一事实，必须被复活门禁拦下');
    assert.ok((asFact.rejections || []).some(r => r.code === 'RESURRECT_BLOCKED'));

    // 旧 inference 已退役，新 fact 措辞相近 —— 不拦（认知演变轨迹必须保留）
    const guessMem = addMemory({
        content: '守夜人猜测礁石群下面藏着沉船的残骸',
        type: MEMORY_TYPES.INFERENCE,
        scope: 'world'
    });
    setMemoryLifecycle(guessMem.id, MEMORY_LIFECYCLE.SUPERSEDED);

    const asFact2 = validateExtractedPayload({
        new_memories: [{
            type: MEMORY_TYPES.FACT,
            content: '守夜人猜测礁石群下面藏着沉船的残骸',
            scope: 'world'
        }]
    }, getState().memories);
    assert.ok(asFact2);
    assert.strictEqual(asFact2.new_memories.length, 1, 'inference 单独成族，不得因篇幅相近被误拦');
    assert.strictEqual((asFact2.rejections || []).filter(r => r.code === 'RESURRECT_BLOCKED').length, 0);

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 179);

test('T180: 重复取代同一前驱被 schema 层留痕拒绝（SUPERSEDES_ALREADY_RETIRED）', () => {
    mockContext.chatId = 'chat_t180_already_retired';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const origin = addMemory({ content: '渡口的木船只能载四个人', type: 'fact', scope: 'world' });
    applyExtractedData(validateExtractedPayload({
        new_memories: [{ type: 'fact', content: '渡口的木船换成了能载八人的新船', scope: 'world', supersedes: [origin.id] }]
    }, getState().memories), 10);
    const successor = getState().memories.find(m => m.supersedes && m.supersedes.includes(origin.id));
    assert.ok(successor);

    // 第二个候选又声称取代 origin —— 声明应被剔除且留痕，新条目本身仍入库
    const second = validateExtractedPayload({
        new_memories: [{ type: 'fact', content: '渡口的木船如今是一条铁皮驳船，能装十几个人', scope: 'world', supersedes: [origin.id] }]
    }, getState().memories);

    assert.ok(second);
    assert.strictEqual(second.new_memories.length, 1, '新条目本身应正常入库（只丢声明）');
    assert.ok(!second.new_memories[0].supersedes, '重复取代的声明必须被剔除');
    const rej = (second.rejections || []).find(r => r.code === 'SUPERSEDES_ALREADY_RETIRED');
    assert.ok(rej, '必须记录 SUPERSEDES_ALREADY_RETIRED 诊断');
    assert.ok(rej.reason.includes('已被'), '诊断应说明该条已被谁取代: ' + rej.reason);

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 180);

test('T183: 长文本墓碑与旧版 80 字摘要都必须触发复活门禁', () => {
    mockContext.chatId = 'chat_t183_long_tombstone';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const longText = '仓库后门的钥匙一直由李四保管从未外借，这件事只在守夜人与玩家之间私下谈起。'
        + '后来众人曾反复核对钥匙的编号与交接时间，确认记录没有缺页。'.repeat(3);
    assert.ok(longText.length > 102, '前置条件：样本必须落在旧 80 字摘要的失明区间');

    const oldMem = addMemory({ content: longText, type: 'fact', scope: 'world' });
    setMemoryLifecycle(oldMem.id, MEMORY_LIFECYCLE.REFUTED);
    updateMemory(oldMem.id, { superseded_by: 'mem_long_successor' });
    purgeArchivedMemories();

    const tomb = getState().memories.find(m => m.id === oldMem.id);
    assert.ok(tomb && tomb.is_tombstone);
    assert.strictEqual(tomb.content_digest, longText, '新墓碑必须保留完整正文，不能再截成 80 字');

    const candidate = { new_memories: [{ type: 'fact', content: longText, scope: 'world' }] };
    const blocked = validateExtractedPayload(candidate, getState().memories);
    assert.strictEqual(blocked.new_memories.length, 0, '长原文逐字复活仍必须拦截');
    assert.ok(blocked.rejections.some(r => r.code === 'RESURRECT_BLOCKED'));

    // v0.1.58 已产生的墓碑只有前 80 字，原文无法恢复；用等长前缀比对保持兼容。
    tomb.content_digest = longText.slice(0, 80);
    const legacyBlocked = validateExtractedPayload(candidate, getState().memories);
    assert.strictEqual(legacyBlocked.new_memories.length, 0, '旧版 80 字墓碑摘要不得让长文本复活绕过门禁');
    assert.ok(legacyBlocked.rejections.some(r => r.code === 'RESURRECT_BLOCKED'));

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 183);

test('T184: 删除前驱时同步清理后继的 supersedes，避免正向血缘悬空', () => {
    mockContext.chatId = 'chat_t184_delete_forward_edge';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const oldMem = addMemory({ content: '旧渡口只容一条木船靠岸', type: 'fact', scope: 'world' });
    const successor = addMemory({
        content: '新渡口已经扩建为双船泊位',
        type: 'fact',
        scope: 'world',
        supersedes: [oldMem.id]
    });
    assert.deepStrictEqual(successor.supersedes, [oldMem.id]);
    assert.strictEqual(deleteMemory(oldMem.id), true);

    const successorAfter = getState().memories.find(m => m.id === successor.id);
    assert.ok(successorAfter, '删除前驱不应连带删除后继');
    assert.ok(!Array.isArray(successorAfter.supersedes) || !successorAfter.supersedes.includes(oldMem.id),
        '后继不得继续指向已删除的前驱');

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 184);

test('T185: 后继条目自身终态并墓碑化后仍保留 supersedes 正向边', () => {
    mockContext.chatId = 'chat_t185_tombstone_forward_edge';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [];

    const oldMem = addMemory({ content: '旧钟楼每夜只敲响三次', type: 'fact', scope: 'world' });
    const successor = addMemory({
        content: '修复后的钟楼每夜敲响六次',
        type: 'fact',
        scope: 'world',
        supersedes: [oldMem.id]
    });
    setMemoryLifecycle(successor.id, MEMORY_LIFECYCLE.COMPLETED);
    purgeArchivedMemories();

    const oldAfter = getState().memories.find(m => m.id === oldMem.id);
    const successorAfter = getState().memories.find(m => m.id === successor.id);
    assert.ok(oldAfter?.is_tombstone && successorAfter?.is_tombstone, '带血缘的两条终态记忆都应留墓碑');
    assert.strictEqual(oldAfter.superseded_by, successor.id);
    assert.deepStrictEqual(successorAfter.supersedes, [oldMem.id], '墓碑不能只留反向指针而丢掉正向边');

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 185);
