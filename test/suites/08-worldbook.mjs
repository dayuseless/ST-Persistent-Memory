/**
 * 测试套件: worldbook —— 世界书关联 / 差量写回 / 升格
 * 被测模块: src/lorebook.js
 * 覆盖用例: 10 项 —— T33, T39, T58, T68, T69, T70, T87, T88, T89, T112
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { MEMORY_SCOPE, MODULE_NAME } from '../../src/config.js';
import { compactLorebookEntryContent as lbCompactContent, getActiveWorldBookInfo as lbGetActiveInfo, promoteMemoryToWorldInfo as lbPromote, sanitizeLorebookRef as lbSanitizeRef, syncMemoryDeltaToWorldInfo as lbSyncDelta } from '../../src/lorebook.js';
import { addMemory, batchUpdate, clearStateCache, compactLorebookEntryContent, getActiveWorldBookInfo, getState, loadCurrentState, promoteMemoryToWorldInfo, sanitizeLorebookRef, syncMemoryDeltaToWorldInfo, updateScene } from '../../src/state.js';
import { showPromoteLoreModal } from '../../src/ui.js';

useSuite('worldbook');

testAsync('T33: getActiveWorldBookInfo 正确解析当前聊天专属世界书与角色内置卡片世界书', async () => {
    // 场景 1: 当前聊天绑定了专属世界书
    mockContext.chatMetadata = { world_info: '世界书A' };
    mockContext.characters = [{ name: '角色A' }];
    mockContext.characterId = 0;
    mockContext.loadWorldInfo = async (name) => {
        if (name === '世界书A') {
            return {
                entries: {
                    '1': { uid: 1, comment: '断钢圣剑', key: ['圣剑', '断钢'], content: '插在巨石中的圣剑' },
                    '2': { uid: 2, comment: '精灵之森', key: ['精灵', '森林'], content: '封闭千年的妖精领地' }
                }
            };
        }
        return null;
    };

    const wbInfo = await getActiveWorldBookInfo();
    assert(wbInfo, '应成功解析到当前聊天的世界书');
    assert.strictEqual(wbInfo.bookName, '世界书A');
    assert.strictEqual(wbInfo.entries.length, 2);
    assert.strictEqual(wbInfo.entries[0].comment, '断钢圣剑');

    // 场景 2: 聊天未绑定，但角色卡拥有内置 character_book
    mockContext.chatMetadata = {};
    mockContext.characters = [{
        name: '角色A',
        data: {
            character_book: {
                name: '卡片内置设定集',
                entries: [
                    { uid: 10, comment: '暗黑魔核', key: ['魔核'], content: '提供无尽能量' }
                ]
            }
        }
    }];
    const wbChar = await getActiveWorldBookInfo();
    assert(wbChar, '应成功回退解析角色卡内置设定集');
    assert.strictEqual(wbChar.bookName, '卡片内置设定集');
    assert.strictEqual(wbChar.entries.length, 1);
    assert.strictEqual(wbChar.entries[0].comment, '暗黑魔核');

    // 恢复 mock
    mockContext.chatMetadata = {};
    mockContext.characters = [{ name: '角色A' }, { name: '角色B' }];
}, 33);

testAsync('T39: 世界书安全差量写回机制 (Write-Back Hook: 预览、提交、幂等防重与安全边界)', async () => {
    const state = getState();
    state.memories = [];

    // 准备 Mock 世界书数据
    const mockLoreEntries = {
        101: {
            uid: 101,
            comment: '断钢圣剑',
            key: ['圣剑', '断钢'],
            content: '湖中仙女赠予亚瑟王的绝世神兵。'
        },
        102: {
            uid: 102,
            comment: '精灵之泉',
            key: ['泉水'],
            content: '传说中拥有治愈万物之效的秘泉。'
        }
    };

    let savedLoreName = null;
    let savedLoreData = null;

    mockContext.chatMetadata = { world_info: '王国史诗世界书' };
    mockContext.loadWorldInfo = async (name) => {
        if (name === '王国史诗世界书') {
            return { entries: mockLoreEntries };
        }
        return null;
    };
    mockContext.saveWorldInfo = async (name, data, imm) => {
        savedLoreName = name;
        savedLoreData = JSON.parse(JSON.stringify(data));
        return true;
    };

    // 添加一条关联到断钢圣剑的动态记忆
    const memSword = addMemory({
        content: '在第三章战斗中圣剑断为两截',
        type: 'fact',
        scope: 'world',
        lorebook_ref: { entry_name: '断钢圣剑', entry_uid: 101 }
    });

    // 1. 无关记忆写回拦截
    const memUnlinked = addMemory({
        content: '普通对话细节',
        type: 'fact',
        scope: 'world'
    });
    const unlinkedRes = await syncMemoryDeltaToWorldInfo(memUnlinked.id);
    assert.strictEqual(unlinkedRes.success, false, '未关联世界书的记忆应被拦截');
    assert(unlinkedRes.reason.includes('未关联任何世界书'), '明确拦截原因');

    // 2. 预览模式 (Dry Run)：只出 diff，绝不修改世界书原始数据
    const dryRes = await syncMemoryDeltaToWorldInfo(memSword.id, { dryRun: true });
    assert.strictEqual(dryRes.success, true, 'Dry run 应返回成功');
    assert.strictEqual(dryRes.dryRun, true, '明确标记 dryRun');
    assert.strictEqual(dryRes.preview.entryName, '断钢圣剑');
    assert.strictEqual(dryRes.preview.entryUid, 101);
    assert(dryRes.preview.newContent.includes('在第三章战斗中圣剑断为两截'), '新内容应包含追加差量');
    assert(!mockLoreEntries[101].content.includes('在第三章战斗中圣剑断为两截'), 'Dry run 绝不修改原始条目正文');
    assert.strictEqual(savedLoreData, null, 'Dry run 绝不调用 saveWorldInfo');

    // 3. 正式提交写回 (Commit) 配合 markCompleted
    const commitRes = await syncMemoryDeltaToWorldInfo(memSword.id, { markCompleted: true });
    assert.strictEqual(commitRes.success, true, '正式写回应成功');
    assert.strictEqual(savedLoreName, '王国史诗世界书');
    assert(mockLoreEntries[101].content.includes('在第三章战斗中圣剑断为两截'), '条目正文应成功追加差量');
    assert(mockLoreEntries[101].content.includes('[持续事实更新'), '应带有持续事实更新标记');

    // 验证记忆自身的状态更新
    const updatedMem = state.memories.find(m => m.id === memSword.id);
    assert.strictEqual(updatedMem.synced_to_world_info, true, '记忆应被标记为已同步入世界书');
    assert(updatedMem.synced_at, '应记录同步时间戳');
    assert.strictEqual(updatedMem.lifecycle, 'completed', '勾选 markCompleted 应将生命周期转为 completed');

    // 4. 幂等防重检查：再次写回相同事实应被拦截，杜绝重复污染世界书
    const dupRes = await syncMemoryDeltaToWorldInfo(memSword.id);
    assert.strictEqual(dupRes.success, false, '重复写回应被幂等拦截');
    assert.strictEqual(dupRes.alreadySynced, true, '标记 alreadySynced 为 true');
    assert(dupRes.reason.includes('无需重复写入'), '明确提示已包含内容');

    // 5. 角色卡内置世界书 (Embedded Character Book) 只读安全拦截
    mockContext.chatMetadata = {}; // 清空会话世界书
    mockContext.characterId = 0;
    mockContext.characters[0].data = {
        character_book: {
            name: '角色内置只读设定集',
            entries: [{ id: 1, name: '精灵之泉', content: '只读' }]
        }
    };

    const memEmbedded = addMemory({
        content: '泉水干涸',
        type: 'fact',
        scope: 'world',
        lorebook_ref: { entry_name: '精灵之泉' }
    });
    const embedRes = await syncMemoryDeltaToWorldInfo(memEmbedded.id);
    assert.strictEqual(embedRes.success, false, '内嵌角色卡世界书应被只读拦截');
    assert(embedRes.reason.includes('只读卡片资源'), '明确提示内嵌设定属于只读');
}, 39);

testAsync('T58: 记忆一键升格为世界书独立新词条 (UID 递增、格式合规、条目双向绑定与办结流转)', async () => {
    mockContext.chatMetadata = {
        world_info: '艾泽拉斯大百科'
    };
    const mockLoreEntries = {
        "0": { uid: 0, comment: '暴风城', key: ['暴风城'], content: '人类主城' },
        "5": { uid: 5, comment: '幽暗城', key: ['幽暗城'], content: '被遗忘者主城' }
    };
    let savedLoreData = null;
    let savedLoreName = null;

    mockContext.loadWorldInfo = async (name) => {
        if (name === '艾泽拉斯大百科') {
            return { entries: mockLoreEntries };
        }
        return null;
    };
    mockContext.saveWorldInfo = async (name, data, imm) => {
        savedLoreName = name;
        savedLoreData = JSON.parse(JSON.stringify(data));
        return true;
    };

    const state = getState();
    state.memories = [];
    const mem = addMemory({
        content: '提里奥·弗丁手持灰烬使者斩断了霜之哀伤',
        type: 'fact',
        scope: 'world',
        trigger_keys: ['灰烬使者', '霜之哀伤']
    });

    // 1. 执行升格词条
    const res = await promoteMemoryToWorldInfo(mem.id, {
        entryName: '灰烬使者重铸',
        keys: ['灰烬使者', '弗丁', '霜之哀伤'],
        content: '提里奥·弗丁手持灰烬使者斩断了霜之哀伤，彻底终结了巫妖王的统御之冠。',
        markCompleted: true
    });

    assert.strictEqual(res.success, true, '升格操作必须成功');
    assert.strictEqual(res.bookName, '艾泽拉斯大百科', '目标世界书应正确绑定');
    assert.strictEqual(res.entryUid, 6, '新词条 UID 必须在现有最大 UID 5 的基础上递增分配为 6');
    assert.strictEqual(savedLoreName, '艾泽拉斯大百科', '应正确保存至指定世界书');
    assert.ok(savedLoreData.entries['6'], '世界书条目字典中应包含 UID 6');
    assert.strictEqual(savedLoreData.entries['6'].comment, '灰烬使者重铸');
    assert.deepStrictEqual(savedLoreData.entries['6'].key, ['灰烬使者', '弗丁', '霜之哀伤']);
    assert.strictEqual(savedLoreData.entries['6'].selective, true);
    assert.strictEqual(savedLoreData.entries['6'].constant, false);

    // 验证记忆自身属性反向写回与履约流转
    const updatedMem = state.memories.find(m => m.id === mem.id);
    assert.strictEqual(updatedMem.synced_to_world_info, true);
    assert.ok(updatedMem.synced_at);
    assert.strictEqual(updatedMem.lifecycle, 'completed', '勾选 markCompleted 应将记忆流转至 completed 终态');
    assert.strictEqual(updatedMem.lorebook_ref.entry_uid, 6);
    assert.strictEqual(updatedMem.lorebook_ref.entry_name, '灰烬使者重铸');
    assert.strictEqual(updatedMem.lorebook_ref.book, '艾泽拉斯大百科');

    // 2. 角色卡内置只读世界书防御拦截测试
    mockContext.chatMetadata = {};
    mockContext.characters[0].data = {
        character_book: {
            name: '只读内置设定',
            entries: [{ id: 1, name: '霜之哀伤' }]
        }
    };
    const memReadonly = addMemory({ content: '不可写记忆', type: 'fact', scope: 'world' });
    const roRes = await promoteMemoryToWorldInfo(memReadonly.id);
    assert.strictEqual(roRes.success, false, '内置只读世界书必须拦截新建词条');
    assert.ok(roRes.reason.includes('只读卡片资源'));
}, 58);

test('T68: 世界书升格安全防护：私密/现场机密记忆升格显式警示知情范围扩散，并强制二次确认', () => {
    let htmlSnippet = '';
    const listeners = {};
    let toastWarningMsg = '';

    const origToastr = global.window.toastr;
    global.window.toastr = {
        ...origToastr,
        warning: (msg) => { toastWarningMsg = msg; }
    };

    const modalEl = {
        remove: () => { htmlSnippet = ''; },
        querySelector: (sel) => {
            if (sel === '#pm-promote-acl-warning') {
                return htmlSnippet.includes('id="pm-promote-acl-warning"') ? { id: 'pm-promote-acl-warning' } : null;
            }
            if (sel === '#pm-promote-confirm-acl-escalation') {
                return mockCheckbox;
            }
            if (sel === '#pm-promote-target-book') return { value: '测试世界书' };
            if (sel === '#pm-promote-entry-name') return { value: '王室密约' };
            if (sel === '#pm-promote-entry-keys') return { value: '密约, 盟誓' };
            if (sel === '#pm-promote-entry-content') return { value: '不可告人的盟约正文' };
            if (sel === '#pm-promote-mark-completed') return { checked: true };
            if (sel === '#pm-promote-modal-confirm') {
                return {
                    addEventListener: (ev, cb) => { listeners['confirm'] = cb; }
                };
            }
            return null;
        }
    };

    const mockCheckbox = { checked: false };

    const origDocument = global.document;
    global.document = {
        querySelectorAll: () => [],
        getElementById: (id) => id === 'pm-lore-promote-modal' ? modalEl : null,
        body: {
            insertAdjacentHTML: (pos, html) => {
                htmlSnippet = html;
            }
        }
    };

    try {
        // 场景 1: 私密记忆 (scope: 'character')
        const privateMem = {
            id: 'mem_priv_1',
            content: '不可告人的盟约正文',
            scope: 'character',
            character: '角色A',
            trigger_keys: ['密约']
        };

        let confirmedPayload = null;
        showPromoteLoreModal(privateMem, '测试世界书', (payload) => {
            confirmedPayload = payload;
        });

        // 验证 HTML 注入了权限变更预警和二次确认复选框
        assert.ok(htmlSnippet.includes('权限范围变更预警'), '受限记忆应显示权限扩散预警');
        assert.ok(htmlSnippet.includes('pm-promote-confirm-acl-escalation'), '受限记忆必须包含二次确认复选框');
        assert.ok(htmlSnippet.includes('角色A'), '预警中应明确标明原始知情角色');

        // 未勾选复选框直接点击确认
        mockCheckbox.checked = false;
        toastWarningMsg = '';
        listeners['confirm']();
        assert.strictEqual(confirmedPayload, null, '未勾选知情范围扩大确认时，严禁触发升格回调');
        assert.ok(toastWarningMsg.includes('授权知情范围扩大'), '应向用户弹出安全阻断警告');

        // 勾选复选框后再次点击确认
        mockCheckbox.checked = true;
        listeners['confirm']();
        assert.ok(confirmedPayload !== null, '勾选确认后应成功触发升格');
        assert.strictEqual(confirmedPayload.entryName, '王室密约');
        assert.strictEqual(confirmedPayload.markCompleted, true);

        // 场景 2: 公共常识记忆 (scope: 'world')
        confirmedPayload = null;
        htmlSnippet = '';
        const worldMem = {
            id: 'mem_world_1',
            content: '太阳从东方升起',
            scope: 'world',
            trigger_keys: ['日出']
        };

        showPromoteLoreModal(worldMem, '测试世界书', (payload) => {
            confirmedPayload = payload;
        });

        assert.ok(!htmlSnippet.includes('pm-promote-acl-warning'), '公共常识记忆无需权限变更预警');
        assert.ok(!htmlSnippet.includes('pm-promote-confirm-acl-escalation'), '公共常识记忆无需二次权限确认');

        // 直接确认
        listeners['confirm']();
        assert.ok(confirmedPayload !== null, '公共常识记忆可直接无阻碍升格');

    } finally {
        global.document = origDocument;
        global.window.toastr = origToastr;
    }
}, 68);

testAsync('T69: 世界书升格条目全生命周期溯源追溯 (lorebook_ref 完整记录原始 scope、角色与知情者)', async () => {
    const state = getState();
    state.memories = [];

    // 构造角色私有记忆与共享机密记忆
    const privMem = {
        id: 'mem_trace_priv',
        content: '血色十字军密信原稿',
        scope: 'character',
        character: '角色A',
        trigger_keys: ['十字军密信']
    };
    const sharedMem = {
        id: 'mem_trace_shared',
        content: '刺客联盟地下暗道暗号',
        scope: 'shared',
        known_by: ['角色A', '玩家'],
        trigger_keys: ['地下暗号']
    };
    state.memories.push(privMem, sharedMem);

    let savedWorldData = null;
    mockContext.loadWorldInfo = async () => ({ entries: {} });
    mockContext.saveWorldInfo = async (name, data) => {
        savedWorldData = data;
        return true;
    };

    // 1. 升格私有记忆
    const res1 = await promoteMemoryToWorldInfo('mem_trace_priv', { bookName: '艾泽拉斯秘闻' });
    assert.strictEqual(res1.success, true);
    assert.strictEqual(privMem.lorebook_ref.promoted_from_scope, 'character');
    assert.strictEqual(privMem.lorebook_ref.original_character, '角色A');
    assert.strictEqual(privMem.lorebook_ref.book, '艾泽拉斯秘闻');
    // 验证世界书词条 comment 中携带溯源审计信息
    const entry1 = savedWorldData.entries[res1.entryUid];
    assert.ok(entry1.comment.includes('[持续记忆·私密(角色A)]'), '世界书词条必须包含原始私密归属溯源');

    // 2. 升格共享机密记忆
    const res2 = await promoteMemoryToWorldInfo('mem_trace_shared', { bookName: '艾泽拉斯秘闻' });
    assert.strictEqual(res2.success, true);
    assert.strictEqual(sharedMem.lorebook_ref.promoted_from_scope, 'shared');
    assert.deepStrictEqual(sharedMem.lorebook_ref.original_known_by, ['角色A', '玩家']);
    const entry2 = savedWorldData.entries[res2.entryUid];
    assert.ok(entry2.comment.includes('[持续记忆·机密(知情:角色A,玩家)]'), '世界书词条必须包含原始共享知情者溯源');
}, 69);

testAsync('T70: 世界书升格边界极端容错 (非数字 UID 过滤、只读内置世界书拦截、缺失内容防御)', async () => {
    const state = getState();
    state.memories = [];

    const testMem = {
        id: 'mem_err_test',
        content: '泰坦符文之语',
        scope: 'world'
    };
    state.memories.push(testMem);

    // 1. 目标世界书中存在脏键 (字符串键、非数字 UID)
    let savedData = null;
    mockContext.loadWorldInfo = async () => ({
        entries: {
            'invalid_str': { uid: 'not_a_number' },
            '15': { uid: 15 },
            'bad_obj': null
        }
    });
    mockContext.saveWorldInfo = async (name, data) => {
        savedData = data;
        return true;
    };

    const resUid = await promoteMemoryToWorldInfo('mem_err_test', { bookName: '泰坦古籍' });
    assert.strictEqual(resUid.success, true);
    assert.strictEqual(resUid.entryUid, 16, '新 UID 应基于数值 UID 最大值 15 递增为 16');

    // 2. 空内容防御
    const resEmpty = await promoteMemoryToWorldInfo('mem_err_test', { bookName: '泰坦古籍', content: '   ' });
    assert.strictEqual(resEmpty.success, false);
    assert.strictEqual(resEmpty.reason, '词条设定正文不能为空');

    // 3. 只读角色内置世界书 (Embedded Character Book) 防御
    const prevCharacters = mockContext.characters;
    const prevMetadata = mockContext.chatMetadata;
    mockContext.chatMetadata = {};
    mockContext.characterId = 0;
    mockContext.characters = [{
        name: '角色A',
        data: {
            character_book: {
                name: '只读内置设定书',
                entries: [{ uid: 1, comment: 'test' }]
            }
        }
    }];

    const embedMem = {
        id: 'mem_embed_test',
        content: '内置设定测试条目',
        scope: 'world'
    };
    state.memories.push(embedMem);

    const resEmbed = await promoteMemoryToWorldInfo('mem_embed_test', { bookName: '' });
    assert.strictEqual(resEmbed.success, false);
    assert.ok(resEmbed.reason.includes('角色卡内置设定'), '只读卡片资源应明确拦截并拒绝升格写入');

    // 恢复 mockContext
    mockContext.characters = prevCharacters;
    mockContext.chatMetadata = prevMetadata;
}, 70);

test('T87: 世界书数据结构安全与规范化单元测试 (src/lorebook.js sanitizeLorebookRef 原型防御与溯源解析)', () => {
    // 1. 非法输入与空输入安全回退
    assert.strictEqual(lbSanitizeRef(null), null);
    assert.strictEqual(lbSanitizeRef(undefined), null);
    assert.strictEqual(lbSanitizeRef('string'), null);
    assert.strictEqual(lbSanitizeRef(123), null);
    assert.strictEqual(lbSanitizeRef({}), null, '无 entry_name 且无 entry_uid 时应返回 null');

    // 2. 字段规范化与限长截断
    const longName = 'A'.repeat(120);
    const refNorm = lbSanitizeRef({
        entry_name: longName,
        entry_uid: '105',
        book: '测试世界书.json',
        file_name: '测试世界书.json'
    });
    assert.ok(refNorm);
    assert.strictEqual(refNorm.entry_name.length, 80, 'entry_name 应被截断为 80 字符');
    assert.strictEqual(refNorm.entry_uid, 105, 'entry_uid 字符串应转换为数值');
    assert.strictEqual(refNorm.book, '测试世界书.json');
    assert.strictEqual(refNorm.file_name, '测试世界书.json');

    // 3. 原型污染防御与非法字段剥离
    const maliciousObj = JSON.parse('{"entry_name":"安全词条","__proto__":{"polluted":true},"extra_junk":"foo"}');
    const cleanedRef = lbSanitizeRef(maliciousObj);
    assert.strictEqual(cleanedRef.entry_name, '安全词条');
    assert.strictEqual(Object.prototype.polluted, undefined, '原型链严禁被污染');
    assert.strictEqual(cleanedRef.extra_junk, undefined, '未定义字段应被剥离');

    // 4. 升格溯源元数据结构提取
    const provenanceObj = {
        entry_name: '神圣护符',
        entry_uid: 88,
        promoted_from_scope: 'shared',
        original_character: '角色A',
        original_known_by: ['角色A', '角色B', '', null, 123]
    };
    const provRes = lbSanitizeRef(provenanceObj);
    assert.strictEqual(provRes.promoted_from_scope, 'shared');
    assert.strictEqual(provRes.original_character, '角色A');
    assert.deepStrictEqual(provRes.original_known_by, ['角色A', '角色B'], '知情者列表应清洗并过滤非字符串');
}, 87);

testAsync('T88: 动态记忆差量写回与升格边界单元测试 (syncMemoryDeltaToWorldInfo & promoteMemoryToWorldInfo)', async () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t88_lorebook';
        mockContext.chatMetadata = {
            [MODULE_NAME]: {
                version: 3,
                memories: [{ id: 'mem_no_lb', content: '未绑定世界书的普通记忆', scope: MEMORY_SCOPE.WORLD }]
            }
        };
        clearStateCache();
        loadCurrentState();

        // 1. syncMemoryDeltaToWorldInfo 边界异常测试
        const resNonExist = await lbSyncDelta('non_existent_id');
        assert.strictEqual(resNonExist.success, false);
        assert.strictEqual(resNonExist.reason, '指定的记忆条目不存在');

        // 2. 无关联条目时的防御
        const resUnlinked = await lbSyncDelta('mem_no_lb');
        assert.strictEqual(resUnlinked.success, false);
        assert.strictEqual(resUnlinked.reason, '该记忆未关联任何世界书条目');

        // 3. promoteMemoryToWorldInfo 不存在记忆边界
        const resPromoNonExist = await lbPromote('non_existent_id_2');
        assert.strictEqual(resPromoNonExist.success, false);
        assert.strictEqual(resPromoNonExist.reason, '指定的记忆条目不存在');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 88);

test('T89: 世界书独立服务解耦与跨层重导出协同测试 (src/lorebook.js ↔ src/state.js 同源性契约)', () => {
    // 1. 验证 state.js 重导出的世界书方法与 lorebook.js 物理同源
    assert.strictEqual(sanitizeLorebookRef, lbSanitizeRef, 'sanitizeLorebookRef 重导出必须物理同源');
    assert.strictEqual(getActiveWorldBookInfo, lbGetActiveInfo, 'getActiveWorldBookInfo 重导出必须物理同源');
    assert.strictEqual(syncMemoryDeltaToWorldInfo, lbSyncDelta, 'syncMemoryDeltaToWorldInfo 重导出必须物理同源');
    assert.strictEqual(promoteMemoryToWorldInfo, lbPromote, 'promoteMemoryToWorldInfo 重导出必须物理同源');

    // 2. 验证 state 核心方法依旧稳定独立且不受世界书模块解耦影响
    assert.strictEqual(typeof getState, 'function');
    assert.strictEqual(typeof batchUpdate, 'function');
    assert.strictEqual(typeof addMemory, 'function');
    assert.strictEqual(typeof updateScene, 'function');
    assert.strictEqual(typeof loadCurrentState, 'function');
}, 89);

testAsync('T112: 世界书长程事实差量智能压缩与去重归并契约测试 (语句级去重、历史补丁段落聚合、Dry-Run 识别与写回落盘)', async () => {
    // 1. 同源导出核验
    assert.strictEqual(typeof compactLorebookEntryContent, 'function');
    assert.strictEqual(compactLorebookEntryContent, lbCompactContent, 'compactLorebookEntryContent 重导出必须物理同源');

    // 2. 独立算法单元测试：无历史更新标签时的常规格式化追加
    const emptyBase = '【初始设定】断钢圣剑插在湖中石上。';
    const emptyRes = compactLorebookEntryContent(emptyBase, '勇者拔出了圣剑。', { stamp: '2026-11-14' });
    assert.strictEqual(emptyRes.originalUpdateCount, 0);
    assert.strictEqual(emptyRes.deduplicatedCount, 0);
    assert.ok(emptyRes.compactedText.includes('[持续事实更新 2026-11-14] 勇者拔出了圣剑。'));

    // 3. 独立算法单元测试：多段历史更新与包含重复语句时的智能去重压缩
    const bloatedLore = `【圣域背景】艾尔登王城深处的黄金树。

[持续事实更新 2026-11-01]
- 黄金树是交界地生灵的信仰核心。
- 玛莉卡女王在黄金树内部被囚禁。

[持续事实更新 2026-11-05]
- 黄金树是交界地生灵的信仰核心。
- 黄金树被刺木封锁无法进入。
- 玛莉卡女王在黄金树内部被囚禁。`;

    const newDelta = `黄金树被刺木封锁无法进入。\n必须前往巨人雪山收集灰灭余火。`;

    const compactRes = compactLorebookEntryContent(bloatedLore, newDelta, { stamp: '2026-11-14' });

    // 断言：
    // A. 准确识别出历史补丁总次数为 2，合并后总版本为 3
    assert.strictEqual(compactRes.originalUpdateCount, 2);
    // B. 准确识别并消除重复事实 (黄金树是信仰核心重复、玛莉卡被囚禁重复、黄金树被刺木封锁重复)
    assert.ok(compactRes.deduplicatedCount >= 2, `重复语句必须被消除 (实际去重 ${compactRes.deduplicatedCount} 条)`);
    // C. 结果必须包含合并统一标签
    assert.ok(compactRes.compactedText.includes('[持续事实更新 2026-11-14 (已合并 3 次历史演进)]'));
    // D. 基础背景必须完整保留在顶部
    assert.ok(compactRes.compactedText.startsWith('【圣域背景】艾尔登王城深处的黄金树。'));
    // E. 所有独一无二的事实语句均被有序保留
    assert.ok(compactRes.compactedText.includes('黄金树是交界地生灵的信仰核心。'));
    assert.ok(compactRes.compactedText.includes('玛莉卡女王在黄金树内部被囚禁。'));
    assert.ok(compactRes.compactedText.includes('黄金树被刺木封锁无法进入。'));
    assert.ok(compactRes.compactedText.includes('必须前往巨人雪山收集灰灭余火。'));

    // 4. 端到端 syncMemoryDeltaToWorldInfo 集成验证
    const origCtx = { ...mockContext };
    try {
        const mockBookData = {
            entries: {
                201: {
                    uid: 201,
                    comment: '王城黄金树',
                    key: ['黄金树'],
                    content: bloatedLore
                }
            }
        };

        let savedBookName = null;
        let savedBookData = null;

        mockContext.loadWorldInfo = async (name) => {
            if (name === '王城秘典') return mockBookData;
            return null;
        };
        mockContext.saveWorldInfo = async (name, data) => {
            savedBookName = name;
            savedBookData = data;
            return true; // 宿主替身不支持直接回读，显式确认它接受的写入
        };

        const state = getState();
        const memLore = {
            id: 'mem_lore_compact_01',
            type: 'fact',
            scope: 'world',
            content: newDelta,
            status: 'active',
            lifecycle: 'active',
            lorebook_ref: {
                book: '王城秘典',
                file_name: '王城秘典',
                entry_uid: 201,
                entry_name: '王城黄金树'
            }
        };
        state.memories = [memLore];

        // A. 验证 Dry-Run 模式下正确感知历史更新段落并输出预览
        const previewRes = await syncMemoryDeltaToWorldInfo(memLore.id, { dryRun: true });
        assert.strictEqual(previewRes.success, true);
        assert.strictEqual(previewRes.preview.canCompact, true);
        assert.strictEqual(previewRes.preview.existingUpdateCount, 2);
        assert.ok(previewRes.preview.deduplicatedCount >= 2);
        assert.ok(previewRes.preview.compactedContent.includes('已合并 3 次历史演进'));

        // B. 验证正式写回 (启用 compactUpdates: true 并履约 markCompleted: true)
        const commitRes = await syncMemoryDeltaToWorldInfo(memLore.id, {
            compactUpdates: true,
            markCompleted: true
        });

        assert.strictEqual(commitRes.success, true);
        assert.strictEqual(commitRes.compacted, true);
        assert.strictEqual(savedBookName, '王城秘典');
        assert.ok(savedBookData.entries[201].content.includes('已合并 3 次历史演进'));
        assert.ok(savedBookData.entries[201].content.includes('必须前往巨人雪山收集灰灭余火。'));

        // C. 验证记忆状态履约为 completed
        const updatedMem = state.memories.find(m => m.id === memLore.id);
        assert.strictEqual(updatedMem.lifecycle, 'completed', '写回并履约后记忆生命周期应为 completed');
        assert.strictEqual(updatedMem.synced_to_world_info, true);
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 112);
