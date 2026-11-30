/**
 * 测试套件: migration —— 迁移载入 / 导入导出 / 备份兼容
 * 被测模块: src/migration.js ↔ src/state.js
 * 覆盖用例: 10 项 —— T1, T18, T19, T20, T65, T66, T67, T93, T94, T135
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { normalizeAndValidateMemory } from '../../src/acl.js';
import { DEFAULT_STATE, EXTENSION_VERSION, MEMORY_LIFECYCLE, MEMORY_SCOPE, MEMORY_TYPES, MODULE_NAME } from '../../src/config.js';
import { exportMemoryDataPackage as migExportPackage, importMemoryDataPackage as migImportPackage, migrateMemoryItems as migMigrateItems, migrateLegacyState as migMigrateState, sanitizeMemoryId as migSanitizeId } from '../../src/migration.js';
import { addMemory, batchUpdate, clearStateCache, exportMemoryData, getState, importMemoryData, loadCurrentState, purgeArchivedMemories, setMemoryLifecycle, updateMemory } from '../../src/state.js';
import { renderMemoryCard } from '../../src/ui.js';

useSuite('migration');

test('T1: 旧版本记忆无知情范围与角色时保守升级为当前角色的 private (CHARACTER)，防止未授权扩大至两方 shared', () => {
    mockContext.chatMetadata = {
        [MODULE_NAME]: {
            version: 1, // 旧版无 version: 3
            memories: [
                { id: 'old_1', content: '十年前的古老旧约定', type: 'statement' }
            ]
        }
    };
    const state = loadCurrentState();
    assert.strictEqual(state.memories.length, 1);
    const m = state.memories[0];
    assert.strictEqual(m.scope, MEMORY_SCOPE.CHARACTER);
    assert.strictEqual(m.character, '角色A');
    assert.deepStrictEqual(m.known_by, ['角色A']);
    assert.strictEqual(m.lifecycle, MEMORY_LIFECYCLE.ACTIVE);
}, 1);

test('T18: 恶意构造的 type (如带引号与事件注入) 在迁移载入与卡片渲染时被严格白名单净化', () => {
    mockContext.chatMetadata = {
        [MODULE_NAME]: {
            version: 3,
            memories: [
                {
                    id: 'xss_1',
                    content: '正常事实内容',
                    type: 'fact" onclick="alert(1)" bad_attr="test',
                    scope: 'world'
                }
            ]
        }
    };
    const state = loadCurrentState();
    const loadedMem = state.memories[0];
    assert.strictEqual(loadedMem.type, 'fact', 'state.js 载入时必须将非法类型规范化为合法枚举 (fact)');

    // 进一步验证 ui.js renderMemoryCard 输出
    const html = renderMemoryCard({
        id: 'xss_card',
        content: '测试防注入卡片',
        type: 'fact" onclick="alert(1)"',
        scope: 'world',
        lifecycle: 'active'
    });
    assert(!html.includes('onclick="alert(1)"'), 'HTML 渲染必须杜绝属性注入');
    assert(html.includes('pm-type-fact'), '类型徽章应渲染为合法的 pm-type-fact');
}, 18);

test('T19: 旧版本无 scope 且无角色归属数据保守继承为 character 范围，严禁膨胀为两方共享', () => {
    mockContext.chatMetadata = {
        [MODULE_NAME]: {
            version: 2,
            memories: [
                { id: 'legacy_unassigned', content: '旧记忆未分配归属', type: 'fact' },
                { id: 'legacy_with_char', content: '角色专属旧记忆', type: 'statement', character: '角色B' }
            ]
        }
    };
    const state = loadCurrentState();
    assert.strictEqual(state.memories.length, 2);
    const mem1 = state.memories.find(m => m.id === 'legacy_unassigned');
    assert.strictEqual(mem1.scope, MEMORY_SCOPE.CHARACTER);
    assert.strictEqual(mem1.character, '角色A');
    assert.deepStrictEqual(mem1.known_by, ['角色A']);

    const mem2 = state.memories.find(m => m.id === 'legacy_with_char');
    assert.strictEqual(mem2.scope, MEMORY_SCOPE.CHARACTER);
    assert.strictEqual(mem2.character, '角色B');
    assert.deepStrictEqual(mem2.known_by, ['角色B']);
}, 19);

test('T20: 聊天元数据中存在 null、undefined、非对象或缺失 content 的损坏条目时，迁移平滑自愈不崩溃', () => {
    mockContext.chatMetadata = {
        [MODULE_NAME]: {
            version: 2,
            memories: [
                null,
                undefined,
                "invalid-string-memory",
                12345,
                {}, // 缺失 content
                { id: 'corrupt_empty', content: '   ' }, // 空白 content
                { id: 'valid_mem', content: '正常完好的记忆', type: 'fact', scope: 'world' }
            ]
        }
    };
    assert.doesNotThrow(() => {
        const state = loadCurrentState();
        assert.strictEqual(state.memories.length, 1, '损坏条目过滤后仅保留完好记忆');
        assert.strictEqual(state.memories[0].id, 'valid_mem');
        assert.strictEqual(state.memories[0].content, '正常完好的记忆');
    });
}, 20);

test('T65: 备份导入严格校验单聊可信参与者名单 (排除未参战角色的私密记忆，禁止越权入库)', () => {
    const state = getState();
    state.memories = [];

    // 当前单聊环境：仅 '玩家' 与 '角色A'
    mockContext.groupId = null;
    mockContext.groups = [];
    mockContext.name1 = '玩家';
    mockContext.name2 = '角色A';

    const backupData = {
        memories: [
            // 合法 1: 角色A 的私密记忆 (合法参战者)
            { id: 'mem_a_ok', content: '角色A私藏的宝石钥匙', scope: 'character', character: '角色A' },
            // 合法 2: 公共常识 (world 范围无论角色均可导入)
            { id: 'mem_w_ok', content: '暴风城建立于数百年前', scope: 'world' },
            // 越权 1: 角色库中存在但并未参与本会话的角色B (越权跨会话私密记忆)
            { id: 'mem_b_bad', content: '角色B秘密谋划政变', scope: 'character', character: '角色B' },
            // 越权 2: 外部完全未知角色 (越权入侵记忆)
            { id: 'mem_c_bad', content: '刺客C在暗处窥伺', scope: 'character', character: '刺客C' }
        ]
    };

    const res = importMemoryData(backupData, 'merge');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.imported, 2, '仅导入2条当前会话合法条目');
    assert.strictEqual(res.aclRejected, 2, '2条越权私密记忆应被 ACL 严格拦截');
    assert.strictEqual(state.memories.length, 2);

    const contents = state.memories.map(m => m.content);
    assert.ok(contents.includes('角色A私藏的宝石钥匙'));
    assert.ok(contents.includes('暴风城建立于数百年前'));
    assert.ok(!contents.includes('角色B秘密谋划政变'), '未参战角色B的私密记忆严禁入库');
    assert.ok(!contents.includes('刺客C在暗处窥伺'), '未知角色C的私密记忆严禁入库');
}, 65);

test('T66: 备份导入共享记忆知情者白名单安全核验 (排除未参战角色跨会话渗入)', () => {
    const state = getState();
    state.memories = [];

    mockContext.groupId = null;
    mockContext.groups = [];
    mockContext.name1 = '玩家';
    mockContext.name2 = '角色A';

    const backupData = {
        memories: [
            // 合法: 仅包含当前参战双方
            { id: 'sh_ok', content: '枯井下藏着羊皮纸卷轴', scope: 'shared', known_by: ['角色A', '玩家'] },
            // 越权: 包含未参战的角色B
            { id: 'sh_leak_b', content: '密诏原件藏在书房壁炉暗格', scope: 'shared', known_by: ['角色A', '角色B'] },
            // 越权: 包含完全外部角色
            { id: 'sh_leak_c', content: '城防布防图秘密', scope: 'shared', known_by: ['角色A', '间谍X'] },
            // 越权: 空知情者 (Fail-Closed)
            { id: 'sh_empty', content: '不知是谁留下的纸条', scope: 'shared', known_by: [] }
        ]
    };

    const res = importMemoryData(backupData, 'merge');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.imported, 1, '仅导入1条合法共享记忆');
    assert.strictEqual(res.aclRejected, 3, '3条知情者越权或空知情者共享记忆被全部拦截');
    assert.strictEqual(state.memories.length, 1);
    assert.strictEqual(state.memories[0].content, '枯井下藏着羊皮纸卷轴');
}, 66);

test('T67: 备份导入模式安全等价性 (replace 与 merge 执行同等强度的 ACL 约束，防全量替换绕过)', () => {
    const state = getState();

    mockContext.groupId = null;
    mockContext.name1 = '玩家';
    mockContext.name2 = '角色A';

    const mixedData = {
        memories: [
            { id: 'm_ok', content: '角色A的真实身份是王族后裔', scope: 'character', character: '角色A' },
            { id: 'm_bad1', content: '角色B谋杀先王的证词', scope: 'character', character: '角色B' },
            { id: 'm_bad2', content: '暗月马戏团集会暗号', scope: 'shared', known_by: ['角色B', '角色C'] }
        ]
    };

    // 1. replace 模式
    state.memories = [{ id: 'old_1', content: '旧记忆条目', scope: 'character', character: '角色A' }];
    const resReplace = importMemoryData(mixedData, 'replace');
    assert.strictEqual(resReplace.success, true);
    assert.strictEqual(resReplace.imported, 1);
    assert.strictEqual(resReplace.aclRejected, 2);
    assert.strictEqual(state.memories.length, 1);
    assert.strictEqual(state.memories[0].content, '角色A的真实身份是王族后裔');

    // 2. merge 模式
    state.memories = [{ id: 'old_1', content: '旧记忆条目', scope: 'character', character: '角色A' }];
    const resMerge = importMemoryData(mixedData, 'merge');
    assert.strictEqual(resMerge.success, true);
    assert.strictEqual(resMerge.imported, 1);
    assert.strictEqual(resMerge.aclRejected, 2);
    assert.strictEqual(state.memories.length, 2); // old_1 + m_ok
}, 67);

test('T93: 数据迁移与导入导出模块解耦与同源重导出契约测试 (src/migration.js ↔ src/state.js)', () => {
    // 1. 同源导出函数存在性核验
    assert.strictEqual(typeof migSanitizeId, 'function');
    assert.strictEqual(typeof migMigrateItems, 'function');
    assert.strictEqual(typeof migMigrateState, 'function');
    assert.strictEqual(typeof migExportPackage, 'function');
    assert.strictEqual(typeof migImportPackage, 'function');

    // 2. sanitizeMemoryId 规则核验
    assert.strictEqual(migSanitizeId('valid-id_123.test'), 'valid-id_123.test');
    assert.strictEqual(migSanitizeId('  trim-me  '), 'trim-me');
    assert.ok(migSanitizeId('invalid space id').startsWith('mem-'), '非法字符 ID 自动重生成');
    assert.ok(migSanitizeId(null).startsWith('mem-'), 'null ID 自动重生成');

    // 3. migMigrateItems 纯函数过滤与归一化测试
    const dummyRaw = [
        null,
        { invalid: true },
        { id: 'custom-1', content: '测试记忆内容', type: 'unknown_type', scope: 'invalid_scope' }
    ];
    const res = migMigrateItems(dummyRaw, mockContext);
    assert.strictEqual(res.stats.total, 1, '损坏与无效项被安全剔除');
    assert.strictEqual(res.stats.upgraded, 1, '旧版无效 scope 保守升格为 character');
    assert.strictEqual(res.migratedMemories[0].id, 'custom-1');
    assert.strictEqual(res.migratedMemories[0].type, MEMORY_TYPES.FACT, '无效 type 默认回退为 FACT');
    assert.strictEqual(res.migratedMemories[0].scope, MEMORY_SCOPE.CHARACTER);
    assert.deepStrictEqual(res.migratedMemories[0].known_by, ['角色A'], '保守升级归属于当前对话角色');
}, 93);

test('T94: 跨版本状态平滑升级与备份导入导出同源性端到端测试', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t94_migration';
        clearStateCache();

        // 1. 模拟旧版 v2 缺失三态场景与旧记忆格式
        const legacyStored = {
            version: 2,
            scene: {
                location: '旧版客栈',
                time: '子夜'
            },
            memories: [
                { id: 'leg-1', content: '客栈地窖藏有火药', scope: 'character', character: '角色A' },
                { id: 'leg-2', content: '天下大势分久必合', scope: 'world' }
            ]
        };

        const migratedState = migMigrateState(legacyStored, DEFAULT_STATE, mockContext);
        assert.strictEqual(migratedState.version, 3, '版本成功平滑升级至 3');
        assert.strictEqual(migratedState.scene.location, '旧版客栈');
        assert.strictEqual(migratedState.scene.scene_id, 'scene_init');
        assert.strictEqual(migratedState.memories.length, 2);
        assert.strictEqual(migratedState.memories[0].lifecycle, MEMORY_LIFECYCLE.ACTIVE);

        // 2. 导出数据包结构规范性
        const exportedPkg = migExportPackage(migratedState, mockContext);
        assert.strictEqual(exportedPkg.plugin, MODULE_NAME);
        assert.strictEqual(exportedPkg.version, EXTENSION_VERSION);
        assert.strictEqual(exportedPkg.character_name, '角色A');
        assert.strictEqual(exportedPkg.memories.length, 2);

        // 3. state.js 代理导出与 migration.js 导出的一致性
        mockContext.chatMetadata = { [MODULE_NAME]: legacyStored };
        loadCurrentState();
        const stateExported = exportMemoryData();
        assert.strictEqual(stateExported.memories.length, exportedPkg.memories.length);
        assert.strictEqual(stateExported.character_name, exportedPkg.character_name);

        // 4. importMemoryData 代理调用验证
        const newBackup = {
            plugin: MODULE_NAME,
            version: '0.1.35',
            memories: [
                { id: 'new-mem-99', content: '全新引入的公共历史', scope: 'world', type: 'fact' }
            ]
        };
        const importRes = importMemoryData(newBackup, 'merge');
        assert.strictEqual(importRes.success, true);
        assert.strictEqual(importRes.imported, 1);
        assert.ok(getState().memories.some(m => m.content === '全新引入的公共历史'));
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 94);

test('T135: 备份导入缺少知情范围与角色字段时保守默认归属 CHARACTER，绝不擅自提权至 WORLD (P1-01)', () => {
    const origCtx = { ...mockContext };
    try {
        clearStateCache();
        const state = loadCurrentState();

        // 1. normalizeAndValidateMemory 在 backup_import 来源下缺失 scope 时保守赋予 CHARACTER
        const rawIncomplete = {
            content: '这是一条没有任何知情范围声明的机密记忆',
            type: 'fact'
        };
        const norm = normalizeAndValidateMemory(rawIncomplete, {
            source: 'backup_import',
            context: mockContext,
            participants: new Set(['玩家', '角色A', '角色B'])
        });
        assert.strictEqual(norm.valid, true, '备份导入条目在补齐知情范围后应合法');
        assert.strictEqual(norm.memory.scope, MEMORY_SCOPE.CHARACTER, '缺失 scope 时必须保守默认归属 CHARACTER');
        assert.strictEqual(norm.memory.character, '角色A', '必须默认归属于当前主角色');
        assert.notStrictEqual(norm.memory.scope, MEMORY_SCOPE.WORLD, '严禁提权至 WORLD 泄露给全员');

        // 2. importMemoryDataPackage 全量覆盖 (replace) 导入旧版未标注记忆
        const testPkgReplace = {
            plugin: MODULE_NAME,
            version: '0.1.0',
            memories: [
                { content: '旧记忆A，无scope' },
                { content: '旧记忆B，显式世界', scope: 'world' }
            ]
        };
        migImportPackage(testPkgReplace, 'replace', state, batchUpdate, mockContext);
        const importedA = state.memories.find(m => m.content === '旧记忆A，无scope');
        assert.ok(importedA, '旧记忆A必须成功导入');
        assert.strictEqual(importedA.scope, MEMORY_SCOPE.CHARACTER, '旧版缺失 scope 记忆在 replace 下必须升级为 CHARACTER');
        assert.strictEqual(importedA.character, '角色A', '必须归属于当前角色');

        // 3. importMemoryDataPackage 合并去重 (merge) 导入
        const testPkgMerge = {
            plugin: MODULE_NAME,
            version: '0.1.0',
            memories: [
                { content: '合并新记忆C，无scope' }
            ]
        };
        migImportPackage(testPkgMerge, 'merge', state, batchUpdate, mockContext);
        const importedC = state.memories.find(m => m.content === '合并新记忆C，无scope');
        assert.ok(importedC, '合并新记忆C必须成功导入');
        assert.strictEqual(importedC.scope, MEMORY_SCOPE.CHARACTER, '旧版缺失 scope 记忆在 merge 下必须升级为 CHARACTER');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 135);

test('T178: 备份导入后清理悬空血缘指针（指向不存在条目的 superseded_by / supersedes / consolidated_from）', () => {
    mockContext.chatId = 'chat_t178_dangling';
    mockContext.chatMetadata = {};
    clearStateCache();

    const state = getState();
    state.memories = [];

    const result = importMemoryData({
        memories: [
            {
                id: 'mem_dangling_1',
                content: '旧灯塔的守夜人已经换过三任',
                type: 'fact',
                scope: 'world',
                lifecycle: MEMORY_LIFECYCLE.SUPERSEDED,
                // 后继条目不在导入包里 —— 典型的"只导出了前驱"
                superseded_by: 'mem_not_in_package'
            },
            {
                id: 'mem_dangling_2',
                content: '灯塔北侧的礁石群在涨潮时会被淹没',
                type: 'fact',
                scope: 'world',
                lifecycle: MEMORY_LIFECYCLE.ACTIVE,
                supersedes: ['mem_also_missing'],
                consolidated_from: ['mem_gone_too']
            }
        ]
    }, 'replace');

    assert.ok(result && result.success, '导入应成功');

    const after1 = getState().memories.find(m => m.id === 'mem_dangling_1');
    const after2 = getState().memories.find(m => m.id === 'mem_dangling_2');
    assert.ok(after1 && after2, '两条记忆都应导入');
    assert.ok(!after1.superseded_by, '悬空的 superseded_by 必须被清空，否则注入器会误判"已被替代"');
    assert.ok(!Array.isArray(after2.supersedes) || after2.supersedes.length === 0, '悬空的 supersedes 必须被清空');
    assert.ok(!Array.isArray(after2.consolidated_from) || after2.consolidated_from.length === 0, '悬空的 consolidated_from 必须被清空');

    getState().memories = [];
    clearStateCache();
    loadCurrentState();
}, 178);

test('T182: 归档墓碑经备份往返后仍保留 is_tombstone 与 content_digest（防标题层层嵌套、防门禁失明）', () => {
    mockContext.chatId = 'chat_t182_tombstone_roundtrip';
    mockContext.chatMetadata = {};
    clearStateCache();

    const state = getState();
    state.memories = [];

    // 先造一条带完整血缘（前驱 + 真实后继）的退役条目，再 purge 成墓碑
    const oldMem = addMemory({ content: '旧码头的吊机早已锈死，无法再吊起货柜', type: 'fact', scope: 'world' });
    const successor = addMemory({ content: '新码头换上了电动龙门吊，可以吊起冷链货柜', type: 'fact', scope: 'world' });
    setMemoryLifecycle(oldMem.id, MEMORY_LIFECYCLE.SUPERSEDED);
    updateMemory(oldMem.id, { superseded_by: successor.id });
    purgeArchivedMemories();

    const tombBefore = getState().memories.find(m => m.id === oldMem.id);
    assert.ok(tombBefore && tombBefore.is_tombstone, '前置条件：应为墓碑');
    const digestBefore = tombBefore.content_digest;
    assert.ok(typeof digestBefore === 'string' && digestBefore.length > 0, '前置条件：墓碑应有原文摘要');

    // 导出 → 导入（replace）→ 检查墓碑属性没有被白名单洗掉
    const exported = exportMemoryData();
    importMemoryData(exported, 'replace');

    const tombAfter = getState().memories.find(m => m.id === oldMem.id);
    assert.ok(tombAfter, '墓碑应仍在库中');
    assert.strictEqual(tombAfter.is_tombstone, true, 'is_tombstone 必须在白名单里透传，否则下次 purge 会二次套壳');
    assert.strictEqual(tombAfter.content_digest, digestBefore, 'content_digest 必须原样保留，否则复活门禁对已归档条目失明');

    // 再 purge 一次，content 不得出现"[已归档结项: [已归档结项:"的嵌套
    purgeArchivedMemories();
    const tombTwice = getState().memories.find(m => m.id === oldMem.id);
    assert.ok(tombTwice, '二次 purge 后墓碑仍应存在');
    assert.ok(!tombTwice.content.includes('[已归档结项: [已归档结项:'), '墓碑标题绝不能被层层包裹: ' + tombTwice.content);

    getState().memories = [];
    clearStateCache();
    loadCurrentState();
}, 182);

test('T186: 合并导入遇 ID 冲突改号时同步重映射包内血缘，绝不接到现有同 ID 无关条目', () => {
    mockContext.chatId = 'chat_t186_import_id_remap';
    mockContext.chatMetadata = {};
    clearStateCache();
    const state = getState();
    state.memories = [{
        id: 'old',
        content: '当前会话中同ID但完全无关的条目',
        type: 'fact',
        scope: 'world',
        known_by: [],
        status: 'triggered',
        lifecycle: 'active'
    }];

    const result = importMemoryData({
        memories: [
            {
                id: 'old',
                content: '导入包里的旧事实',
                type: 'fact',
                scope: 'world',
                status: 'archived',
                lifecycle: 'superseded',
                superseded_by: 'new'
            },
            {
                id: 'new',
                content: '导入包里的新事实',
                type: 'fact',
                scope: 'world',
                status: 'triggered',
                lifecycle: 'active',
                supersedes: ['old'],
                consolidated_from: ['old']
            }
        ]
    }, 'merge');
    assert.ok(result.success);
    assert.strictEqual(result.imported, 2);

    const unrelated = getState().memories.find(m => m.id === 'old');
    const importedOld = getState().memories.find(m => m.content === '导入包里的旧事实');
    const importedNew = getState().memories.find(m => m.id === 'new');
    assert.ok(importedOld && importedOld.id !== 'old', '冲突的前驱必须获得新 ID');
    assert.strictEqual(importedOld.superseded_by, 'new');
    assert.deepStrictEqual(importedNew.supersedes, [importedOld.id], 'supersedes 必须跟随前驱改号');
    assert.deepStrictEqual(importedNew.consolidated_from, [importedOld.id], 'consolidated_from 也必须跟随前驱改号');
    assert.ok(!unrelated.superseded_by && !unrelated.supersedes, '当前会话的同 ID 无关条目不得被血缘错接');

    state.memories = [];
    clearStateCache();
    loadCurrentState();
}, 186);
