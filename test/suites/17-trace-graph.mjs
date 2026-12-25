/**
 * 测试套件: trace —— 生成痕迹追踪 DAG 图谱、因果边、Mermaid/JSON 导出与 /trace 指令
 * 被测模块: src/trace.js + src/ui/modal-trace.js + injector/apply/commands/sdk 埋点
 * 覆盖用例: 8 项 —— T210 ~ T217
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { DEFAULT_STATE, MEMORY_LIFECYCLE, MEMORY_SCOPE, MEMORY_STATUS, MEMORY_TYPES, MODULE_NAME } from '../../src/config.js';
import { addMemory, batchUpdate, clearStateCache, getSettings, getState, loadCurrentState, onStateChange, updateSettings } from '../../src/state.js';
import { migrateLegacyState } from '../../src/migration.js';
import { buildAndInjectMemoryPrompt } from '../../src/injector.js';
import { applyExtractedData, extractAndApplySyncTag } from '../../src/apply.js';
import {
    MAX_GENERATION_TRACES,
    attachDigestTrace,
    buildTraceGraph,
    clearGenerationTraces,
    exportTracePackage,
    formatTraceGraphMermaid,
    getGenerationTraces,
    getTraceFullPrompt,
    normalizeGenerationTraces,
    recordInjectionTrace
} from '../../src/trace.js';
import { renderTraceDetailHtml, renderTraceGraphSvg } from '../../src/ui/modal-trace.js';
import { SLASH_COMMAND_DEFINITIONS, executeTraceCommand } from '../../src/commands.js';
import { getGlobalApi } from '../../src/sdk.js';

useSuite('trace');

function resetTraceTestEnv(extraContext = {}) {
    globalThis.mockLocalStorage = {};
    globalThis.mockContext = {
        this_chid: 0,
        characterId: 0,
        name1: '玩家',
        name2: '角色A',
        characters: [{ name: '角色A' }, { name: '角色B' }],
        chatId: 'chat_trace_test',
        chat: [
            { is_user: true, mes: '你好，我们去图书馆找线索。' },
            { is_user: false, name: '角色A', mes: '好的，我记得密室钥匙就在古籍后面。' }
        ],
        chatMetadata: {},
        saveMetadata: () => true,
        extensionSettings: {},
        setExtensionPrompt: (key, prompt, pos, depth) => {
            globalThis.mockContext._injectedKey = key;
            globalThis.mockContext._injectedPrompt = prompt;
            globalThis.mockContext._injectedPos = pos;
            globalThis.mockContext._injectedDepth = depth;
        },
        ...extraContext
    };
    clearStateCache();
    loadCurrentState();
}

test('T210: 生成痕迹有界环形保留 (40条)、跨重载迁移规整、且静默保存不推进 content_revision 也不重入 onStateChange', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };
    let unsub = null;

    try {
        resetTraceTestEnv();
        const state = getState();
        const startContentRev = state.content_revision || 0;
        let stateChangeCount = 0;
        unsub = onStateChange(() => { stateChangeCount++; });

        // 1. 写入超过 MAX_GENERATION_TRACES (40) 条不同楼层痕迹，断言严格裁剪为最近 40 条
        for (let i = 1; i <= 45; i++) {
            recordInjectionTrace({
                generatingEntity: '角色A',
                inSceneCharacters: ['角色A', '玩家'],
                totalInjectedTokens: 100 + i,
                fullPromptBlock: `PROMPT_${i}`,
                recalledMemories: [],
                suppressedMemories: []
            }, { triggerType: 'normal', floor: i });
        }

        const traces = getGenerationTraces();
        assert.strictEqual(traces.length, MAX_GENERATION_TRACES, '痕迹环上限必须严格控制在 40 条');
        assert.strictEqual(traces[0].floor, 6, '最旧前 5 条应被环形淘汰，从第 6 条起保留');
        assert.strictEqual(traces[traces.length - 1].floor, 45, '最新一条应为第 45 层');
        assert.strictEqual(stateChangeCount, 0, '静默记录痕迹绝不能触发 onStateChange，防止注入死循环');
        assert.strictEqual(getState().content_revision || 0, startContentRev, '痕迹记录绝不能污染 content_revision');

        // 2. 重载持久化验证 (清空内存缓存 -> 重新 loadCurrentState)
        clearStateCache();
        const reloaded = loadCurrentState();
        assert.strictEqual(reloaded.generation_traces.length, 40, '重载聊天后最近 40 条痕迹必须完整留存');

        // 3. 异常载荷与超长字段规整防御 (含 fullPromptBlock 剥离)
        const dirty = normalizeGenerationTraces([
            null,
            'bad_entry',
            { id: '' },
            {
                id: 'tr-dirty',
                floor: -3,
                trigger_type: 'unknown_hack',
                pov: 'X'.repeat(200),
                fullPromptBlock: 'SHOULD_BE_STRIPPED',
                inject: {
                    total_tokens: 99,
                    recalled: [{ id: 'm1', snippet: 'S'.repeat(200), tier: 'weird' }],
                    suppressed: [{ id: 'm2', reason: 'R'.repeat(300), reason_code: 'bad_code' }]
                },
                digest: { status: 'bogus', error: 'E'.repeat(400) },
                mutations: {
                    added: [{ id: 'a1', content: 'C'.repeat(200) }]
                }
            }
        ]);
        assert.strictEqual(dirty.length, 1);
        assert.strictEqual(dirty[0].floor, 0);
        assert.strictEqual(dirty[0].trigger_type, 'normal');
        assert.strictEqual(dirty[0].pov.length, 40);
        assert.strictEqual(dirty[0].fullPromptBlock, undefined, '规整器不得保留超长完整提示词正文');
        assert.strictEqual(dirty[0].inject.recalled[0].snippet.length, 60);
        assert.strictEqual(dirty[0].inject.recalled[0].tier, 'triggered');
        assert.strictEqual(dirty[0].inject.suppressed[0].reason.length, 120);
        assert.strictEqual(dirty[0].inject.suppressed[0].reason_code, 'other');
        assert.strictEqual(dirty[0].digest.status, 'pending');
        assert.strictEqual(dirty[0].digest.error.length, 180);

        const migrated = migrateLegacyState({ memories: [], generation_traces: dirty }, DEFAULT_STATE, globalThis.mockContext);
        assert.strictEqual(migrated.generation_traces.length, 1, 'migrateLegacyState 必须保留并规整 generation_traces');
    } finally {
        if (unsub) unsub();
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 210);

test('T211: 同楼层 normal 自动合并去重，Swipe 与 Regenerate 形成同锚点平行分叉图谱', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetTraceTestEnv();

        const id0 = recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 120,
            recalledMemories: [],
            suppressedMemories: []
        }, { triggerType: 'normal', floor: 4, messageId: 7 });
        attachDigestTrace({ status: 'success', mode: 'async', summary: '第4轮完成' }, { floor: 4, persist: true });

        // 第 5 层连续两次 normal 触发 (模拟 MESSAGE_SENT + GENERATION_AFTER_COMMANDS) -> 应原地合并
        const id1a = recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 150,
            recalledMemories: [],
            suppressedMemories: []
        }, { triggerType: 'normal', floor: 5, messageId: 8 });
        const id1b = recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 165,
            recalledMemories: [],
            suppressedMemories: []
        }, { triggerType: 'normal', floor: 5, messageId: 9 });

        assert.strictEqual(id1b, id1a, '同楼层短间隔 normal pending 注入必须原地合并，不制造重复节点');

        // 第 5 层用户先后触发 swipe 与 regenerate -> 独立分叉节点，共享 parent_id 且 branch_of 指向 id1a
        const id2 = recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 170,
            recalledMemories: [],
            suppressedMemories: []
        }, { triggerType: 'swipe', floor: 5, messageId: 9, swipeId: 1 });

        const id3 = recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 175,
            recalledMemories: [],
            suppressedMemories: []
        }, { triggerType: 'regenerate', floor: 5, messageId: 9, swipeId: 2 });

        assert.notStrictEqual(id2, id1a);
        assert.notStrictEqual(id3, id2);

        const traces = getGenerationTraces();
        assert.strictEqual(traces.length, 4, '共应有 1 条第4层 + 1 条第5层主干 + 2 条分叉');

        const tr1 = traces.find(t => t.id === id1a);
        const tr2 = traces.find(t => t.id === id2);
        const tr3 = traces.find(t => t.id === id3);
        assert.strictEqual(tr1.inject.total_tokens, 165, '原地合并应更新最新 Token 统计');
        assert.strictEqual(tr2.branch_of, id1a, 'swipe 分叉必须指向同楼层锚点');
        assert.strictEqual(tr2.parent_id, id0, 'swipe 分叉应与原轮共享父节点');
        assert.strictEqual(tr3.branch_of, id1a, 'regenerate 分叉必须指向同楼层锚点');

        const graph = buildTraceGraph(traces);
        const n1 = graph.nodes.find(n => n.id === id1a);
        const n2 = graph.nodes.find(n => n.id === id2);
        const n3 = graph.nodes.find(n => n.id === id3);
        assert.strictEqual(n1.col, n2.col, '主干与 swipe 分叉必须共享同一时间列');
        assert.strictEqual(n1.col, n3.col, '主干与 regenerate 分叉必须共享同一时间列');
        assert.strictEqual(n1.lane, 0);
        assert.strictEqual(n2.lane, 1);
        assert.strictEqual(n3.lane, 2);
        assert.strictEqual(graph.stats.branchCount, 2);
        assert.ok(graph.edges.some(e => e.kind === 'branch' && e.from === id1a && e.to === id2 && e.label === 'swipe'));
        assert.ok(graph.edges.some(e => e.kind === 'branch' && e.from === id1a && e.to === id3 && e.label === 'regenerate'));
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 211);

test('T212: 全链路四段流水线埋点 (注入召回/ACL压制/唤醒 -> 提炼通道 -> 新增/融合/取代/流转/L0 Diff)', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetTraceTestEnv({
            groupId: 'grp_trace',
            groups: [{ id: 'grp_trace', members: ['角色A', '角色B'] }],
            chat: [
                { is_user: true, mes: '检查黑曜石密室的钥匙与古籍' },
                { is_user: false, name: '角色A', mes: '黑曜石钥匙就在古籍夹层里。' },
                { is_user: true, mes: '那密信原件呢？' },
                { is_user: false, name: '角色A', mes: '密信还在，我之前在书房见过它。' }
            ]
        });
        updateSettings({
            enabled: true,
            mode: 'async',
            retrievalFusionMethod: 'linear',
            autoSleepWakeThreshold: 0.25,
            maxTotalMemoryTokens: 700,
            maxSceneTokens: 150
        });
        getState().scene.in_scene_characters = ['玩家', '角色A', '角色B'];

        // 准备多态记忆：1.常驻 2.待融合活跃 3.待唤醒休眠 4.待取代 5.他人私密(ACL拦截)
        const mPinned = addMemory({ content: '玩家持有进入图书馆的金色通行证', type: MEMORY_TYPES.FACT, scope: MEMORY_SCOPE.WORLD, status: MEMORY_STATUS.PINNED, floor: 1 });
        const mMergeTarget = addMemory({ content: '角色A和玩家约定今晚在书房会面', type: MEMORY_TYPES.STATEMENT, scope: MEMORY_SCOPE.SHARED, known_by: ['玩家', '角色A'], trigger_keys: ['书房', '会面'], floor: 1 });
        const mDormant = addMemory({ content: '黑曜石钥匙能打开古籍密室的暗格', type: MEMORY_TYPES.FACT, scope: MEMORY_SCOPE.WORLD, status: MEMORY_STATUS.ARCHIVED, trigger_keys: ['黑曜石', '钥匙'], floor: 1 });
        const mOldFact = addMemory({ content: '古籍夹层中的密信暂时去向不明', type: MEMORY_TYPES.TODO, scope: MEMORY_SCOPE.WORLD, status: MEMORY_STATUS.TRIGGERED, trigger_keys: ['密信'], floor: 1 });
        const mSecretB = addMemory({ content: '角色B在花园埋下了一把银匕首', type: MEMORY_TYPES.FACT, scope: MEMORY_SCOPE.CHARACTER, character: '角色B', status: MEMORY_STATUS.TRIGGERED, floor: 1 });

        assert.ok(mPinned && mMergeTarget && mDormant && mOldFact && mSecretB);

        // 1. 触发带 Trace 埋点的生产注入
        const promptBlock = buildAndInjectMemoryPrompt({
            recordTrace: true,
            triggerType: 'normal',
            currentTurn: 2,
            messageId: 3,
            swipeId: 0
        });
        assert.ok(promptBlock.includes('金色通行证'));

        const afterInject = getGenerationTraces();
        assert.strictEqual(afterInject.length, 1);
        const trId = afterInject[0].id;
        assert.strictEqual(afterInject[0].digest.status, 'pending');
        assert.strictEqual(afterInject[0].pov, '角色A');
        assert.ok(afterInject[0].inject.recalled.some(r => r.id === mPinned.id && r.tier === 'pinned'));
        assert.ok(afterInject[0].inject.recalled.some(r => r.id === mDormant.id && r.tier === 'woken'));
        assert.ok(afterInject[0].mutations.woken.includes(mDormant.id));
        assert.ok(afterInject[0].inject.suppressed.some(s => s.id === mSecretB.id && s.reason_code === 'acl'));
        assert.strictEqual(getTraceFullPrompt(trId), promptBlock, '当前会话应能取出完整注入原文');

        // 2. 执行提炼数据写回 (新增 + 融合 + 取代 + 生命周期流转 + 场景变更) + 挂载提炼结果
        const payload = {
            scene: { location: '二楼书房暗格前', action: '取出黑曜石钥匙准备开锁' },
            lifecycle_updates: [{ id: mOldFact.id, lifecycle: MEMORY_LIFECYCLE.COMPLETED }],
            new_memories: [
                { content: '角色A确认密信其实就锁在书房暗格的铁盒里', type: MEMORY_TYPES.FACT, scope: MEMORY_SCOPE.WORLD, supersedes: [mOldFact.id], trigger_keys: ['铁盒', '密信'] },
                { content: '角色A和玩家约定今晚在书房会面', type: MEMORY_TYPES.STATEMENT, scope: MEMORY_SCOPE.SHARED, known_by: ['玩家', '角色A'], trigger_keys: ['密码暗号'] }
            ]
        };

        batchUpdate(() => {
            const sink = { added: [], merged: [], lifecycle: [], superseded: [], scene_diff: [] };
            const summary = applyExtractedData(payload, 2, sink);
            attachDigestTrace({
                status: 'success',
                mode: 'async',
                provider: 'tavern_generateRaw',
                model: 'deepseek-chat',
                fallback_reason: 'CORS 跨域限制，自动平滑降级',
                duration_ms: 850,
                summary,
                mutations: {
                    ...sink,
                    slept: ['mem_simulated_sleep'],
                    rejections: [{ snippet: '非法跨权条目', reason: '角色C不在名单', code: 'UNAUTHORIZED_CHAR' }],
                    downgrades: [{ snippet: '路人甲目击', reason: '降级为本局共享', from: 'character' }]
                }
            }, { floor: 2, persist: false });
        });

        const finalTraces = getGenerationTraces();
        assert.strictEqual(finalTraces.length, 1);
        const tr = finalTraces[0];
        assert.strictEqual(tr.digest.status, 'success');
        assert.strictEqual(tr.digest.provider, 'tavern_generateRaw');
        assert.strictEqual(tr.digest.model, 'deepseek-chat');
        assert.ok(tr.digest.fallback_reason.includes('CORS'));
        assert.strictEqual(tr.digest.duration_ms, 850);
        assert.strictEqual(tr.mutations.added.length, 1);
        assert.strictEqual(tr.mutations.merged.length, 1);
        assert.strictEqual(tr.mutations.merged[0].id, mMergeTarget.id);
        assert.strictEqual(tr.mutations.lifecycle.length, 1);
        assert.strictEqual(tr.mutations.lifecycle[0].id, mOldFact.id);
        assert.strictEqual(tr.mutations.lifecycle[0].to, MEMORY_LIFECYCLE.COMPLETED);
        assert.strictEqual(tr.mutations.superseded.length, 1);
        assert.strictEqual(tr.mutations.superseded[0].old_id, mOldFact.id);
        assert.ok(tr.mutations.woken.includes(mDormant.id), '挂载提炼后必须保留此前注入阶段记录的 woken IDs');
        assert.deepStrictEqual(tr.mutations.slept, ['mem_simulated_sleep']);
        assert.ok(tr.mutations.scene_diff.some(d => d.field === 'location' && d.after.includes('二楼书房')));
        assert.strictEqual(tr.mutations.rejections_count, 1);
        assert.strictEqual(tr.mutations.downgrades_count, 1);
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 212);

test('T213: Sync 伴随标签正反双路径 Trace 记录与事务异常原子回滚一致性', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetTraceTestEnv();
        updateSettings({ enabled: true, mode: 'sync' });

        // 1. 合法伴随标签成功入库 -> 产生 sync_tag Trace
        const rawGood = '我明白了。\n<!--PERSISTENT_MEMORY\n{\n  "scene": { "location": "钟楼顶端", "action": "校准齿轮" },\n  "new_memories": [{ "content": "钟楼机关每逢午夜鸣响三声", "type": "fact", "scope": "world", "trigger_keys": ["钟楼", "午夜"] }],\n  "summary": "记录钟楼机关规律"\n}\n-->';
        const cleaned = extractAndApplySyncTag(rawGood);
        assert.strictEqual(cleaned, '我明白了。');

        let traces = getGenerationTraces();
        assert.strictEqual(traces.length, 1);
        assert.strictEqual(traces[0].digest.status, 'success');
        assert.strictEqual(traces[0].digest.mode, 'sync');
        assert.strictEqual(traces[0].digest.provider, 'sync_tag');
        assert.strictEqual(traces[0].mutations.added.length, 1);
        assert.ok(traces[0].mutations.scene_diff.some(d => d.field === 'location' && d.after === '钟楼顶端'));

        // 2. 畸形伴随标签失败 -> 保留原文并记入 error Trace
        const rawBad = '正文本体\n<!--PERSISTENT_MEMORY\n{invalid json!!!\n-->';
        const kept = extractAndApplySyncTag(rawBad);
        assert.strictEqual(kept, rawBad);
        traces = getGenerationTraces();
        assert.strictEqual(traces.length, 2);
        assert.strictEqual(traces[1].digest.status, 'error');
        assert.strictEqual(traces[1].digest.mode, 'sync');
        assert.ok(traces[1].digest.error.includes('JSON'));

        // 3. 事务异常回滚：batchUpdate 内挂载 Trace 后抛错，痕迹与记忆必须同步完整回滚
        const countBefore = getGenerationTraces().length;
        assert.throws(() => {
            batchUpdate(() => {
                attachDigestTrace({
                    status: 'success',
                    mode: 'sync',
                    summary: '不应留存的脏痕迹'
                }, { floor: 99, triggerType: 'sync_tag', persist: false });
                throw new Error('模拟同步事务中途中止');
            });
        }, /模拟同步事务中途中止/);

        assert.strictEqual(getGenerationTraces().length, countBefore, '事务异常回滚后不得残留未提交的 Trace');
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 213);

test('T214: 跨轮记忆因果图 (born_to_recall / recall_to_mutate / supersede) 与记忆聚焦过滤高亮', () => {
    const syntheticTraces = [
        {
            id: 't1', seq: 1, floor: 1, trigger_type: 'normal', pov: '角色A',
            inject: { total_tokens: 120, recalled: [], suppressed: [] },
            digest: { status: 'success', summary: '发现银剑' },
            mutations: {
                added: [{ id: 'mem_sword', type: 'fact', scope: 'world', snippet: '祭坛下藏着古老银剑' }],
                merged: [], lifecycle: [], superseded: []
            }
        },
        {
            id: 't2', seq: 2, floor: 2, trigger_type: 'normal', parent_id: 't1', pov: '角色A',
            inject: {
                total_tokens: 210,
                recalled: [{ id: 'mem_sword', tier: 'triggered', tokens: 24, score: 4.1, snippet: '祭坛下藏着古老银剑' }],
                suppressed: [{ id: 'mem_other', reason_code: 'budget', reason: '预算不足', snippet: '无关杂项' }]
            },
            digest: { status: 'quiet', summary: '暂无新增' },
            mutations: { added: [], merged: [], lifecycle: [], superseded: [] }
        },
        {
            id: 't3', seq: 3, floor: 3, trigger_type: 'normal', parent_id: 't2', pov: '角色B',
            inject: {
                total_tokens: 180,
                recalled: [],
                suppressed: [{ id: 'mem_sword', reason_code: 'acl', reason: '不在在场名单', snippet: '祭坛下藏着古老银剑' }]
            },
            digest: { status: 'success', summary: '角色B独自探索' },
            mutations: { added: [{ id: 'mem_side', type: 'fact', scope: 'character', snippet: '角色B拾得钥匙' }], merged: [], lifecycle: [], superseded: [] }
        },
        {
            id: 't4', seq: 4, floor: 4, trigger_type: 'normal', parent_id: 't3', pov: '角色A',
            inject: { total_tokens: 230, recalled: [], suppressed: [] },
            digest: { status: 'success', summary: '银剑已断并被新剑取代' },
            mutations: {
                added: [{ id: 'mem_new_sword', type: 'fact', scope: 'world', snippet: '玩家重铸了圣银大剑' }],
                merged: [],
                lifecycle: [{ id: 'mem_sword', from: 'active', to: 'superseded', snippet: '祭坛下藏着古老银剑' }],
                superseded: [{ old_id: 'mem_sword', new_id: 'mem_new_sword' }]
            }
        }
    ];

    const fullGraph = buildTraceGraph(syntheticTraces);
    assert.strictEqual(fullGraph.stats.totalTraces, 4);
    assert.ok(fullGraph.edges.some(e => e.kind === 'memory_causal' && e.memoryId === 'mem_sword' && e.from === 't1' && e.to === 't2' && e.relation === 'born_to_recall'));
    assert.ok(fullGraph.edges.some(e => e.kind === 'memory_causal' && e.memoryId === 'mem_sword' && e.from === 't1' && e.to === 't3' && e.relation === 'born_to_suppress'));
    assert.ok(fullGraph.edges.some(e => e.kind === 'memory_causal' && e.memoryId === 'mem_sword' && e.from === 't2' && e.to === 't4' && e.relation === 'recall_to_mutate'));
    assert.ok(fullGraph.edges.some(e => e.kind === 'memory_causal' && e.memoryId === 'mem_sword' && e.from === 't1' && e.to === 't4' && e.relation === 'supersede'));

    const swordIdx = fullGraph.memoryIndex['mem_sword'];
    assert.ok(swordIdx && swordIdx.events.length >= 4, 'memoryIndex 应完整记录诞生/召回/压制/迭代四段轨迹');

    // 因果聚焦高亮测试：聚焦 mem_side 时，仅 t3 高亮，t1/t2/t4 变暗淡
    const focused = buildTraceGraph(syntheticTraces, { focusMemoryId: 'mem_side' });
    assert.strictEqual(focused.nodes.find(n => n.id === 't3').focused, true);
    assert.strictEqual(focused.nodes.find(n => n.id === 't1').dimmed, true);
    assert.strictEqual(focused.nodes.find(n => n.id === 't2').dimmed, true);
    assert.strictEqual(focused.nodes.find(n => n.id === 't4').dimmed, true);
}, 214);

test('T215: JSON 诊断包脱敏导出 (零 API Key 泄漏) 与 Mermaid flowchart LR 合法语法生成', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetTraceTestEnv();
        updateSettings({
            customApiKey: 'sk-secret-key-do-not-leak',
            embeddingApiKey: 'sk-embed-secret-never'
        });

        const t1 = recordInjectionTrace({
            generatingEntity: '角色"甲"[测试]',
            totalInjectedTokens: 128,
            recalledMemories: [{ id: 'm1', content: '带着[秘钥]前往"塔楼"', tokens: 12, score: 3.2 }],
            suppressedMemories: []
        }, { triggerType: 'normal', floor: 1 });
        attachDigestTrace({
            status: 'success',
            mode: 'async',
            summary: '第一行摘要\n第二行<script>alert(1)</script>',
            mutations: { added: [{ id: 'm1', type: 'fact', scope: 'world', snippet: '带着[秘钥]前往"塔楼"' }] }
        }, { floor: 1, persist: true });

        const t2 = recordInjectionTrace({
            generatingEntity: '角色"甲"[测试]',
            totalInjectedTokens: 144,
            recalledMemories: [{ id: 'm1', content: '带着[秘钥]前往"塔楼"', tokens: 12, score: 4.5 }],
            suppressedMemories: []
        }, { triggerType: 'swipe', floor: 1, swipeId: 1 });
        attachDigestTrace({ status: 'quiet', mode: 'async', summary: '分叉重抽平稳' }, { floor: 1, persist: true });

        assert.ok(t1 && t2);
        const pkg = exportTracePackage();
        const rawJson = JSON.stringify(pkg);
        assert.ok(!rawJson.includes('sk-secret-key-do-not-leak'), '导出诊断包严禁包含 customApiKey');
        assert.ok(!rawJson.includes('sk-embed-secret-never'), '导出诊断包严禁包含 embeddingApiKey');
        assert.strictEqual(pkg.plugin, MODULE_NAME);
        assert.strictEqual(pkg.traces.length, 2);
        assert.ok(pkg.graph && Array.isArray(pkg.graph.nodes) && Array.isArray(pkg.graph.edges));

        const mmd = formatTraceGraphMermaid();
        assert.ok(mmd.startsWith('flowchart LR\n'), 'Mermaid 文本必须以 flowchart LR 开头');
        assert.ok(!mmd.includes('<br') && !mmd.includes('<script>'), 'Mermaid 节点标签严禁包含 HTML 标签');
        assert.ok(mmd.includes('-.->|"swipe"|'), 'Mermaid 必须包含虚线 swipe 分叉边');
        assert.ok(mmd.includes('tr_1') && mmd.includes('tr_2'));
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 215);

test('T216: 原生 SVG 图谱与四段详情 XSS 转义防御，以及 /trace 指令与注册表核验', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetTraceTestEnv();

        const xssTraces = [{
            id: 'tr_xss_1',
            seq: 1,
            floor: 2,
            trigger_type: 'normal',
            pov: '<script>alert(1)</script>',
            in_scene: ['<img src=x onerror=alert(1)>'],
            scene_before: { location: '<b onmouseover=alert(2)>密室</b>', time: '', action: '', tension: '', unresolved: '' },
            inject: {
                enabled: true, mode: 'async', template: 'standard', fusion_method: 'rrf',
                total_tokens: 99, scene_tokens: 30, budget_max: 450, budget_remaining: 351,
                recalled: [{ id: 'mem_xss', tier: 'triggered', type: 'fact', scope: 'world', tokens: 15, score: 0.8, snippet: '<img src=x onerror=alert(3)>' }],
                suppressed: [{ id: 'mem_sup', type: 'fact', scope: 'character', reason_code: 'acl', reason: '<script>steal()</script>', snippet: '秘密' }]
            },
            digest: {
                status: 'error', mode: 'async', provider: 'custom_api', model: 'm',
                summary: '<script>bad()</script>', error: '<img src=x onerror=alert(4)>'
            },
            mutations: {
                added: [{ id: 'mem_xss', type: 'fact', scope: 'world', snippet: '<img src=x onerror=alert(3)>' }],
                merged: [], lifecycle: [], superseded: [], woken: [], slept: [], scene_diff: [],
                rejections: [], downgrades: []
            }
        }];

        const graph = buildTraceGraph(xssTraces, { focusMemoryId: 'mem_xss' });
        const svg = renderTraceGraphSvg(graph, { selectedTraceId: 'tr_xss_1' });
        const detailHtml = renderTraceDetailHtml(graph.nodes[0].trace, graph);

        assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), 'SVG 渲染器必须生成完整 SVG 容器');
        for (const html of [svg, detailHtml]) {
            assert.ok(!html.includes('<script'), '渲染产物严禁出现未转义的 <script>');
            assert.ok(!html.includes('<img'), '渲染产物严禁出现未转义的 <img 标签');
            assert.ok(!html.includes('<b '), '渲染产物严禁出现未转义的 <b onmouseover 标签');
        }
        assert.ok(detailHtml.includes('&lt;script&gt;'), '恶意脚本必须被转义为 HTML 实体');
        assert.ok(detailHtml.includes('&lt;img src=x onerror=alert'), '恶意 img 标签必须被转义为 HTML 实体');

        // 核验 /trace 斜杠指令注册与子命令行为
        const traceDef = SLASH_COMMAND_DEFINITIONS.find(d => d.name === 'trace');
        assert.ok(traceDef && Array.isArray(traceDef.aliases) && traceDef.aliases.includes('pm-trace'), 'SLASH_COMMAND_DEFINITIONS 必须注册 trace 指令与 pm-trace 别名');

        recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 88,
            recalledMemories: [],
            suppressedMemories: []
        }, { triggerType: 'normal', floor: 3 });

        const mermaidOut = executeTraceCommand('mermaid');
        assert.ok(mermaidOut.startsWith('flowchart LR'), '/trace mermaid 必须返回合法 Mermaid 文本');

        const clearOut = executeTraceCommand('clear');
        assert.ok(clearOut.includes('清空'), '/trace clear 必须清空痕迹并返回确认信息');
        assert.strictEqual(getGenerationTraces().length, 0);
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 216);

testAsync('T217: 全局开放 SDK 生成痕迹契约 (零网络调用 + 深度防污染隔离)', async () => {
    let networkCallCount = 0;
    const origFetch = globalThis.fetch;
    const origXhr = globalThis.XMLHttpRequest;
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    globalThis.fetch = async (...args) => {
        networkCallCount++;
        throw new Error(`[Network Violation] SDK 痕迹读取不得发起网络请求: ${args[0]}`);
    };
    globalThis.XMLHttpRequest = class {
        open(...args) {
            networkCallCount++;
            throw new Error(`[Network Violation] SDK 痕迹读取不得发起 XHR: ${args[0]}`);
        }
    };

    try {
        resetTraceTestEnv();
        const api = getGlobalApi();

        assert.strictEqual(typeof api.getGenerationTraces, 'function');
        assert.strictEqual(typeof api.getTraceGraph, 'function');
        assert.strictEqual(typeof api.exportTracePackage, 'function');
        assert.strictEqual(typeof api.formatTraceMermaid, 'function');

        recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 156,
            recalledMemories: [{ id: 'm_sdk_1', content: 'SDK 痕迹校验条目', tokens: 18, score: 3.9 }],
            suppressedMemories: []
        }, { triggerType: 'normal', floor: 6 });

        const traces = api.getGenerationTraces();
        assert.strictEqual(traces.length, 1);
        traces[0].pov = 'HACKED_POV';
        traces[0].inject.recalled.push({ id: 'injected_fake' });
        assert.strictEqual(api.getGenerationTraces()[0].pov, '角色A', 'SDK getGenerationTraces 返回值必须深拷贝隔离');
        assert.strictEqual(api.getGenerationTraces()[0].inject.recalled.length, 1);

        const graph = api.getTraceGraph({ focusMemoryId: 'm_sdk_1' });
        assert.strictEqual(graph.nodes.length, 1);
        assert.strictEqual(graph.nodes[0].focused, true);

        const pkg = api.exportTracePackage();
        assert.strictEqual(pkg.traces.length, 1);
        const mmd = api.formatTraceMermaid();
        assert.ok(mmd.startsWith('flowchart LR'));

        assert.strictEqual(networkCallCount, 0, '全程必须严格保持 0 次网络调用');
    } finally {
        globalThis.fetch = origFetch;
        globalThis.XMLHttpRequest = origXhr;
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 217);
