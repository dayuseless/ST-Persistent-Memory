/**
 * 测试套件: scene —— 现场快照 / 时光机 / 回滚
 * 被测模块: src/scene.js
 * 覆盖用例: 6 项 —— T55, T90, T91, T92, T95, T136
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { canRecipientAccessMemory } from '../../src/acl.js';
import { DEFAULT_STATE, MEMORY_SCOPE, MODULE_NAME } from '../../src/config.js';
import { importMemoryDataPackage as migImportPackage } from '../../src/migration.js';
import { normalizeSceneState, getSceneHistory as scnGetHistory, pushSceneSnapshot as scnPushSnapshot, restoreSceneSnapshot as scnRestoreSnapshot, rollbackScene as scnRollback, updateScene as scnUpdateScene } from '../../src/scene.js';
import { batchUpdate, clearStateCache, getSceneHistory, getSettings, getState, loadCurrentState, pushSceneSnapshot, restoreSceneSnapshot, rollbackScene, saveSettingsImmediately, updateScene, updateSettings } from '../../src/state.js';

useSuite('scene');

test('T55: 现场快照时光机历史栈入栈、去重、一键回滚与指定历史版本恢复', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t55_history';
        mockContext.chatMetadata = {
            [MODULE_NAME]: JSON.parse(JSON.stringify(DEFAULT_STATE))
        };
        clearStateCache();
        loadCurrentState();

        const s = getState();
        // 初始快照
        updateScene({
            location: '清幽竹林',
            time: '清晨',
            action: '两人漫步在竹林小径上'
        }, '初始设定');

        assert.strictEqual(s.scene.location, '清幽竹林');
        assert.strictEqual(s.scene_history.length, 0, '初始第一次快照尚未发生变更，历史栈为空');

        // 第二次快照变更（触发第一次历史入栈）
        updateScene({
            location: '荒废破庙',
            time: '午后阴雨',
            action: '两人推开破庙大门躲雨'
        }, '手动保存');

        assert.strictEqual(s.scene.location, '荒废破庙');
        assert.strictEqual(s.scene_history.length, 1, '发生实质变更后，先前的快照应入栈历史');
        assert.strictEqual(s.scene_history[0].scene.location, '清幽竹林');

        // 重复相同内容，不应入栈
        updateScene({
            location: '荒废破庙',
            time: '午后阴雨',
            action: '两人推开破庙大门躲雨'
        }, '重复保存');
        assert.strictEqual(s.scene_history.length, 1, '无实质变更的更新绝不重复入栈历史栈');

        // 第三次变更（模拟模型提炼）
        updateScene({
            action: '在佛像后发现了刻着文字的暗格'
        }, '模型提炼');
        assert.strictEqual(s.scene.action, '在佛像后发现了刻着文字的暗格');
        assert.strictEqual(s.scene_history.length, 2);
        assert.strictEqual(s.scene_history[1].scene.action, '两人推开破庙大门躲雨');

        // 执行一键撤销回滚 (Rollback)
        const rollRes = rollbackScene();
        assert.ok(rollRes.success, '回滚应成功');
        assert.strictEqual(s.scene.action, '两人推开破庙大门躲雨', '回滚后动作应恢复为上一版本');
        assert.strictEqual(s.scene_history.length, 1, '回滚后历史栈顶应被弹出');

        // 测试指定版本恢复 (Restore)
        const restRes = restoreSceneSnapshot(0);
        assert.ok(restRes.success, '恢复指定索引应成功');
        assert.strictEqual(s.scene.location, '清幽竹林', '应成功恢复为最初的竹林快照');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 55);

test('T90: 场景状态管理解耦与同源重导出一致性测试 (src/scene.js ↔ src/state.js 同源性契约)', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t90_scene';
        mockContext.chatMetadata = { [MODULE_NAME]: { version: 3, scene: { location: '神策军大营', time: '黄昏', action: '点兵' } } };
        clearStateCache();
        loadCurrentState();

        // 1. 验证 state.js 重导出的场景时光机方法与 scene.js 物理同源
        assert.strictEqual(pushSceneSnapshot, scnPushSnapshot, 'pushSceneSnapshot 重导出必须物理同源');
        assert.strictEqual(rollbackScene, scnRollback, 'rollbackScene 重导出必须物理同源');
        assert.strictEqual(restoreSceneSnapshot, scnRestoreSnapshot, 'restoreSceneSnapshot 重导出必须物理同源');
        assert.strictEqual(getSceneHistory, scnGetHistory, 'getSceneHistory 重导出必须物理同源');
        assert.strictEqual(updateScene, scnUpdateScene, 'updateScene 重导出必须物理同源');

        // 2. 验证三态 PATCH 语义
        // 继承 (undefined): 保持原有 location
        scnUpdateScene({ time: '夜半' });
        let s = getState();
        assert.strictEqual(s.scene.location, '神策军大营', '未提供字段严格继承旧值');
        assert.strictEqual(s.scene.time, '夜半', '有效字符串覆盖旧值');

        // 显式清空 (null 或 ""):
        scnUpdateScene({ action: null });
        s = getState();
        assert.strictEqual(s.scene.action, '', 'null 显式清空 action');

        // 防污染：非字符串对象被拒绝
        scnUpdateScene({ location: { invalid: 'object' } });
        s = getState();
        assert.strictEqual(s.scene.location, '神策军大营', '非字符串对象拒绝覆盖');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 90);

test('T91: 现场快照时光机栈保护与容量上限淘汰测试 (防空对象、防重复入栈、10次容量上限)', () => {
    const s = {
        scene: { location: '', time: '', action: '', tension: '', unresolved: '', in_scene_characters: [] },
        scene_history: []
    };

    // 1. 空内容快照拒绝入栈
    scnPushSnapshot(s, '空内容测试');
    assert.strictEqual(s.scene_history.length, 0, '空内容快照严禁入栈');

    // 2. 有效快照入栈
    s.scene.location = '长安朱雀门';
    scnPushSnapshot(s, '第一次真实变更');
    assert.strictEqual(s.scene_history.length, 1);
    assert.strictEqual(s.scene_history[0].scene.location, '长安朱雀门');

    // 3. 连续相同内容拒绝重复入栈
    scnPushSnapshot(s, '重复变更');
    assert.strictEqual(s.scene_history.length, 1, '连续完全相同快照拒绝重复入栈');

    // 4. 容量上限测试 (最多保留 10 次，FIFO 淘汰)
    for (let i = 2; i <= 15; i++) {
        s.scene.location = `地点_${i}`;
        scnPushSnapshot(s, `变更_${i}`);
    }
    assert.strictEqual(s.scene_history.length, 10, '时光机栈深严格限制为 10');
    assert.strictEqual(s.scene_history[s.scene_history.length - 1].scene.location, '地点_15', '栈顶为最新快照');
    assert.strictEqual(s.scene_history[0].scene.location, '地点_6', '最老快照已被淘汰为地点_6');
}, 91);

test('T92: 现场回滚 (rollbackScene) 与快照恢复 (restoreSceneSnapshot) 契约与异常边界', () => {
    const origCtx = { ...mockContext };
    try {
        mockContext.chatId = 'chat_t92_rollback';
        mockContext.chatMetadata = { [MODULE_NAME]: { version: 3, scene: { location: '初始密室' }, scene_history: [] } };
        clearStateCache();
        loadCurrentState();

        // 1. 空历史时回滚优雅防御
        const rollEmpty = scnRollback();
        assert.strictEqual(rollEmpty.success, false);
        assert.strictEqual(rollEmpty.message, '暂无可回滚的历史快照');

        // 2. 越界恢复索引防御
        const restInvalid = scnRestoreSnapshot(99);
        assert.strictEqual(restInvalid.success, false);
        assert.strictEqual(restInvalid.message, '指定的历史快照索引无效');

        // 3. 执行变更并回滚
        scnUpdateScene({ location: '暴风雨中的灯塔' });
        assert.strictEqual(getState().scene.location, '暴风雨中的灯塔');
        assert.strictEqual(scnGetHistory().length, 1);

        const rollOk = scnRollback();
        assert.strictEqual(rollOk.success, true);
        assert.strictEqual(getState().scene.location, '初始密室', '回滚后地点成功恢复为初始密室');

        // 4. 多次变更后的指定索引恢复
        scnUpdateScene({ location: '地点A' });
        scnUpdateScene({ location: '地点B' });
        scnUpdateScene({ location: '地点C' });

        const history = scnGetHistory();
        assert.ok(history.length >= 2);
        const restOk = scnRestoreSnapshot(0);
        assert.strictEqual(restOk.success, true);
        assert.strictEqual(getState().scene.location, history[0].scene.location, '指定索引恢复成功');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 92);

test('T95: 现场快照上限与记忆 Token 预算即时持久化与防回滚恢复测试', () => {
    // 1. 模拟用户通过 HUD 或原生抽屉修改快照上限与总 Token 预算
    updateSettings({
        maxSceneTokens: 280,
        maxTotalMemoryTokens: 850
    });
    const saveOk = saveSettingsImmediately();
    assert.strictEqual(saveOk, true, '立即持久化保存必须成功返回');

    // 2. 检查内存与运行期配置缓存是否即时生效
    const currentSettings = getSettings();
    assert.strictEqual(currentSettings.maxSceneTokens, 280, 'maxSceneTokens 必须即时生效为 280');
    assert.strictEqual(currentSettings.maxTotalMemoryTokens, 850, 'maxTotalMemoryTokens 必须即时生效为 850');

    // 3. 检查 localStorage 备份中是否包含修改后的 Token 预算
    const rawBackup = mockLocalStorage['ST_PM_SETTINGS_BACKUP'];
    assert(rawBackup, 'localStorage 中必须存在 ST_PM_SETTINGS_BACKUP 备份');
    const parsedBackup = JSON.parse(rawBackup);
    assert.strictEqual(parsedBackup.maxSceneTokens, 280, 'localStorage 中快照上限必须更新为 280');
    assert.strictEqual(parsedBackup.maxTotalMemoryTokens, 850, 'localStorage 中总预算必须更新为 850');

    // 4. 模拟页面刷新或宿主重启时，宿主 extensionSettings 仅载入了旧默认配置的情景 (防覆盖恢复)
    mockContext.extensionSettings[MODULE_NAME] = {
        maxSceneTokens: 150,
        maxTotalMemoryTokens: 450
    };
    // 重新调用 getSettings()，必须自动触发防御机制，从 localStorage 备份中恢复用户自定义的 280 与 850
    const restoredSettings = getSettings();
    assert.strictEqual(restoredSettings.maxSceneTokens, 280, '面对宿主旧默认值时，必须优先以 localStorage 自定义快照上限恢复');
    assert.strictEqual(restoredSettings.maxTotalMemoryTokens, 850, '面对宿主旧默认值时，必须优先以 localStorage 自定义总预算恢复');

    // 5. 现场快照内容修改与持久化验证
    updateScene({
        location: '汴京御街樊楼三层雅间',
        time: '宣和五年上元夜，华灯初上',
        action: '凭栏远眺千门灯火，暗记内廷防卫换防时辰',
        tension: '暗潮汹涌，各怀机心',
        unresolved: '接头人留下的半块玉佩尚未验看真伪'
    }, '测试现场更新');
    const s = getState();
    assert.strictEqual(s.scene.location, '汴京御街樊楼三层雅间');
    assert.strictEqual(s.scene.tension, '暗潮汹涌，各怀机心');
    assert(s.state_revision >= 1, '现场状态保存必须自增 state_revision');

    // 清理现场以便后续测试
    updateSettings({ maxSceneTokens: 150, maxTotalMemoryTokens: 450 });
    saveSettingsImmediately();
}, 95);

test('T136: 现场在场角色名单格式非法时 Fail-Closed 拒绝访问，normalizeSceneState 规范化清洗非法类型 (P1-02)', () => {
    // 1. normalizeSceneState 针对非法类型的清洗过滤
    const dirtySceneStr = { in_scene_characters: 'everyone_bypass', location: '地下避难所' };
    const cleanScene1 = normalizeSceneState(dirtySceneStr);
    assert.deepStrictEqual(cleanScene1.in_scene_characters, [], '非法非数组字符串名单必须清洗为 [] 明确无人，严禁伪装为未知放行');

    const dirtySceneObj = { in_scene_characters: { hacker: true } };
    const cleanScene2 = normalizeSceneState(dirtySceneObj);
    assert.deepStrictEqual(cleanScene2.in_scene_characters, [], '非法对象名单必须清洗为 []');

    const validScene = { in_scene_characters: ['角色A', ' 角色B ', '', 123] };
    const cleanScene3 = normalizeSceneState(validScene);
    assert.deepStrictEqual(cleanScene3.in_scene_characters, ['角色A', '角色B'], '合法数组需清洗非字符串并去除空白');

    const nullScene = { in_scene_characters: null };
    const cleanScene4 = normalizeSceneState(nullScene);
    assert.strictEqual(cleanScene4.in_scene_characters, undefined, '显式 null 必须重置为 undefined 未知');

    // 2. canRecipientAccessMemory 面对非法非数组类型时的 Fail-Closed 拒绝
    const secretMem = { id: 'm-secret', content: '机密行动', scope: MEMORY_SCOPE.CHARACTER, character: '角色A' };
    const checkStr = canRecipientAccessMemory(secretMem, '角色A', 'malicious_bypass_string');
    assert.strictEqual(checkStr.allowed, false, '在场名单为非法字符串时必须 Fail-Closed 拒绝访问');
    assert.ok(checkStr.reason.includes('Fail-Closed'), '拦截原因必须明确声明 Fail-Closed');

    const checkObj = canRecipientAccessMemory(secretMem, '角色A', { injected: true });
    assert.strictEqual(checkObj.allowed, false, '在场名单为非法对象时必须 Fail-Closed 拒绝访问');

    // 3. 导入数据包中注入恶意场景名单
    const state = getState();
    const dirtyPkg = {
        plugin: MODULE_NAME,
        memories: [],
        scene: { in_scene_characters: 'all_characters_injected' }
    };
    migImportPackage(dirtyPkg, 'replace', state, batchUpdate, mockContext);
    assert.deepStrictEqual(state.scene.in_scene_characters, [], '导入恶意现场名单后必须清洗为 [] 明确无人');
}, 136);
