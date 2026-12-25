/**
 * 测试套件: ui —— 界面组件 / 指令 / 悬浮球 / 状态栏
 * 被测模块: src/ui.js + src/ui/* + src/commands.js
 * 覆盖用例: 20 项 —— T38, T101, T102, T113, T114, T115, T116, T125, T126, T131, T132, T133, T134, T181, T225, T226, T227, T228, T229, T230
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { default as assert } from 'assert';
import { executeDigestCommand, executeForgetCommand, executeInspectCommand, executePresetCommand, executeRememberCommand, executeSceneCommand, parseCommandArgs, registerSlashCommands, SLASH_COMMAND_DEFINITIONS } from '../../src/commands.js';
import { DEFAULT_SETTINGS, MEMORY_LIFECYCLE, MEMORY_STATUS, STATUS_BAR_DOCKS, STATUS_BAR_PRESETS, STATUS_BAR_THEMES, UI_THEMES } from '../../src/config.js';
import { buildAndInjectMemoryPrompt, getLastInjectionSnapshot } from '../../src/injector.js';
import { getGlobalApi } from '../../src/sdk.js';
import { applyInactivitySleep, batchUpdate, clearStateCache, getSettings, getState, loadCurrentState, updateScene, updateSettings } from '../../src/state.js';
import { API_PRESETS, importSillyTavernApiConfig, initUI, renderMemoryCard, renderAdmissionDiagnostics, resetBubblePosition, restoreRecommendedDefaults, showAdvancedSettingsModal, showInjectionInspectorModal, showPromoteLoreModal, togglePanel, applyGameplayPreset as uiApplyGameplayPreset, executePresetCommand as uiExecutePresetCommand, executeRememberCommand as uiExecuteRememberCommand, executeSceneCommand as uiExecuteSceneCommand, GAMEPLAY_PRESETS as uiGameplayPresets, getBubbleState as uiGetBubbleState, registerSlashCommands as uiRegisterSlashCommands, setBubbleState as uiSetBubbleState } from '../../src/ui.js';
import { createFloatingButton as bubbleCreateFloatingButton, resetBubblePosition as bubbleResetBubblePosition, scheduleBubbleRest as bubbleScheduleRest, wakeBubble as bubbleWakeBubble, getBubbleState, setBubbleState } from '../../src/ui/bubble.js';
import { renderMemoryCard as cardsRenderMemoryCard } from '../../src/ui/cards.js';
import { applyGameplayPreset, API_PRESETS as commonApiPresets, estimateTokens as commonEstimateTokens, restoreRecommendedDefaults as commonRestoreDefaults, escapeHtml, GAMEPLAY_PRESETS, parseCssColorLuminance, detectHostDarkTheme, resolveEffectiveUiTheme } from '../../src/ui/common.js';
import { renderChannelStatusBanner } from '../../src/ui/panel-diagnostics.js';
import { renderMemoriesTab } from '../../src/ui/panel-memories.js';
import { renderSceneTab } from '../../src/ui/panel-scene.js';
import { renderSettingsTab } from '../../src/ui/panel-settings.js';
import { importSillyTavernApiConfig as drawerImportSillyTavernApiConfig } from '../../src/ui/drawer.js';
import { showAdvancedSettingsModal as modalShowAdvancedModal, showInjectionInspectorModal as modalShowInjectionInspectorModal, showPromoteLoreModal as modalShowPromoteLoreModal, showSyncLoreModal as modalShowSyncLoreModal } from '../../src/ui/modal.js';
import { dispatchSceneUpdate, formatSceneTemplate, registerSceneMacros, renderStatusBarHtml } from '../../src/ui/statusbar.js';

useSuite('ui');

test('T38: 世界书条目与生命周期双维复合筛选逻辑 (UI 筛选规则)', () => {
    const isTerminalOrArchived = m => m.status === MEMORY_STATUS.ARCHIVED || (m.lifecycle && m.lifecycle !== MEMORY_LIFECYCLE.ACTIVE);

    const sampleMemories = [
        { id: '1', content: '精灵之森的露水', status: 'triggered', lifecycle: 'active', lorebook_ref: { entry_name: '精灵之森' } },
        { id: '2', content: '精灵长老已交出秘符', status: 'archived', lifecycle: 'completed', lorebook_ref: { entry_name: '精灵之森' } },
        { id: '3', content: '圣剑已由湖中取出', status: 'triggered', lifecycle: 'active', lorebook_ref: { entry_name: '断钢圣剑' } },
        { id: '4', content: '普通日常对话记录', status: 'triggered', lifecycle: 'active', lorebook_ref: null },
        { id: '5', content: '旧的无关联废弃记忆', status: 'archived', lifecycle: 'superseded', lorebook_ref: null }
    ];

    const filterFn = (mems, memFilter, loreFilter) => mems.filter(m => {
        if (memFilter === 'active' && isTerminalOrArchived(m)) return false;
        if (memFilter === 'archived' && !isTerminalOrArchived(m)) return false;

        if (loreFilter === '__unlinked__') {
            if (m.lorebook_ref && m.lorebook_ref.entry_name) return false;
        } else if (loreFilter) {
            if (!m.lorebook_ref || m.lorebook_ref.entry_name !== loreFilter) return false;
        }
        return true;
    });

    // 1. 全部设定
    assert.strictEqual(filterFn(sampleMemories, 'all', '').length, 5, '全部+不限设定');
    assert.strictEqual(filterFn(sampleMemories, 'active', '').length, 3, '活跃+不限设定');
    assert.strictEqual(filterFn(sampleMemories, 'archived', '').length, 2, '归档+不限设定');

    // 2. 未关联设定
    assert.strictEqual(filterFn(sampleMemories, 'all', '__unlinked__').length, 2, '全部+未关联设定');
    assert.strictEqual(filterFn(sampleMemories, 'active', '__unlinked__').length, 1, '活跃+未关联设定');
    assert.strictEqual(filterFn(sampleMemories, 'archived', '__unlinked__').length, 1, '归档+未关联设定');

    // 3. 指定设定：精灵之森
    assert.strictEqual(filterFn(sampleMemories, 'all', '精灵之森').length, 2, '全部+精灵之森');
    assert.strictEqual(filterFn(sampleMemories, 'active', '精灵之森').length, 1, '活跃+精灵之森');
    assert.strictEqual(filterFn(sampleMemories, 'archived', '精灵之森').length, 1, '归档+精灵之森');

    // 4. 指定设定：断钢圣剑
    assert.strictEqual(filterFn(sampleMemories, 'active', '断钢圣剑').length, 1, '活跃+断钢圣剑');
    assert.strictEqual(filterFn(sampleMemories, 'archived', '断钢圣剑').length, 0, '归档+断钢圣剑');
}, 38);

test('T101: UI 组件化解耦契约与渲染一致性测试 (子模块透明重导出、XSS转义防御、卡片与模态框渲染完整性)', () => {
    // 1. UI 门面 (src/ui.js) 兼容性契约与子模块透明重导出验证
    assert.strictEqual(renderMemoryCard, cardsRenderMemoryCard, 'src/ui.js 的 renderMemoryCard 必须同源透明重导出 cards.js');
    assert.strictEqual(showPromoteLoreModal, modalShowPromoteLoreModal, 'src/ui.js 的 showPromoteLoreModal 必须同源透明重导出 modal.js');
    assert.strictEqual(API_PRESETS, commonApiPresets, 'src/ui.js 的 API_PRESETS 必须同源透明重导出 common.js');
    assert.strictEqual(resetBubblePosition, bubbleResetBubblePosition, 'src/ui.js 的 resetBubblePosition 必须同源透明重导出 bubble.js');
    assert.strictEqual(importSillyTavernApiConfig, drawerImportSillyTavernApiConfig, 'src/ui.js 的 importSillyTavernApiConfig 必须同源透明重导出 drawer.js');
    assert.strictEqual(typeof initUI, 'function', 'initUI 必须作为函数导出');
    assert.strictEqual(typeof togglePanel, 'function', 'togglePanel 必须作为函数导出');

    // 2. src/ui/common.js 基础工具契约测试
    // 2.1 escapeHtml XSS 转义防御测试
    assert.strictEqual(escapeHtml(null), '', 'escapeHtml 对 null 应返回空字符串');
    assert.strictEqual(escapeHtml(undefined), '', 'escapeHtml 对 undefined 应返回空字符串');
    assert.strictEqual(escapeHtml(123), '', 'escapeHtml 对非字符串类型应防御性返回空字符串');
    const dangerousHtml = `<script>alert('XSS & "Hack"');</script>`;
    const safeHtml = escapeHtml(dangerousHtml);
    assert.ok(!safeHtml.includes('<') && !safeHtml.includes('>'), 'escapeHtml 必须转义尖括号');
    assert.strictEqual(safeHtml, '&lt;script&gt;alert(&#039;XSS &amp; &quot;Hack&quot;&#039;);&lt;/script&gt;');

    // 2.2 estimateTokens 启发式 Token 快速估算验证
    assert.strictEqual(commonEstimateTokens(''), 0, '空字符串估算 token 必须为 0');
    assert.strictEqual(commonEstimateTokens(null), 0, 'null 估算 token 必须为 0');
    const cjkTokens = commonEstimateTokens('持续记忆插件系统'); // 8 个中文字符 -> Math.ceil(8 * 1.0 + 0 * 1.3) = 8
    assert.strictEqual(cjkTokens, 8, '8个纯CJK字符估算应为 8');
    const enTokens = commonEstimateTokens('Hello world test token'); // 4 个英文单词 -> Math.ceil(0 + 4 * 1.3) = Math.ceil(5.2) = 6
    assert.strictEqual(enTokens, 6, '4个英文单词估算应为 6');

    // 2.3 API_PRESETS 预设结构核验
    const expectedPresets = ['deepseek', 'siliconflow', 'ollama', 'openai', 'openrouter'];
    for (const pKey of expectedPresets) {
        assert.ok(API_PRESETS[pKey], `预设中必须包含 ${pKey}`);
        assert.ok(typeof API_PRESETS[pKey].url === 'string' && API_PRESETS[pKey].url.startsWith('http'), `${pKey} 必须配置合法的 url`);
        assert.ok(typeof API_PRESETS[pKey].model === 'string' && API_PRESETS[pKey].model.length > 0, `${pKey} 必须配置合法的 model`);
        assert.ok(typeof API_PRESETS[pKey].name === 'string', `${pKey} 必须配置 name`);
    }

    // 3. src/ui/cards.js 记忆卡片视图渲染器契约测试
    // 3.1 异常入参防御
    assert.strictEqual(renderMemoryCard(null), '', '无效入参返回空字符串');
    assert.strictEqual(renderMemoryCard(undefined), '', '无效入参返回空字符串');

    // 3.2 完整卡片模板结构、徽章与安全渲染核验
    const cardMem = {
        id: 'mem_card_001',
        type: 'statement',
        scope: 'shared',
        known_by: ['玩家', '角色A'],
        status: 'pinned',
        lifecycle: 'completed',
        content: '共同守护秘密水晶<script>alert(1)</script>',
        trigger_keys: ['秘密', '水晶'],
        lorebook_ref: {
            book: '魔法大陆世界书',
            entry_name: '秘密水晶',
            entry_uid: 42
        },
        synced_to_world_info: true,
        embedding: [0.1, 0.2, 0.3],
        embedding_provider: 'local'
    };

    const cardHtml = renderMemoryCard(cardMem, new Set(['mem_card_001']));
    assert.ok(cardHtml.includes('pm-card-selected'), '选中集合包含该ID时必须渲染 pm-card-selected 类名');
    assert.ok(cardHtml.includes('checked'), '选中复选框必须处于 checked 状态');
    assert.ok(cardHtml.includes('data-id="mem_card_001"'), '卡片根节点必须包含正确的 data-id');
    assert.ok(cardHtml.includes('pm-chip-pinned') && cardHtml.includes('常驻置顶'), '常驻置顶徽章必须正确渲染');
    assert.ok(cardHtml.includes('pm-type-statement') && cardHtml.includes('约定'), '约定类型徽章必须正确渲染');
    assert.ok(cardHtml.includes('pm-scope-shared') && cardHtml.includes('共享 (玩家, 角色A)'), '共享知情徽章必须正确渲染');
    assert.ok(cardHtml.includes('pm-life-completed') && cardHtml.includes('履约'), '履约生命周期徽章必须正确渲染');
    assert.ok(!cardHtml.includes('<script>alert(1)</script>'), '卡片正文中的 HTML 必须被严格转义');
    assert.ok(cardHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '卡片正文转义内容正确输出');
    assert.ok(cardHtml.includes('pm-lorebook-tag') && cardHtml.includes('秘密水晶'), '关联世界书设定标签必须正确渲染');
    assert.ok(cardHtml.includes('pm-synced') && cardHtml.includes('已入册'), '已同步状态按钮必须正确显示已入册');
    assert.ok(cardHtml.includes('pm-embedding-tag'), '具备嵌入向量的记忆必须显示语义大脑徽章');
    assert.ok(cardHtml.includes('pm-card-edit-box'), '行内即时编辑表单必须内建在卡片骨架中');

    // 3.3 类型枚举安全防御：非预定义类型或注入尝试必须安全降级为 fact
    const evilTypeMem = {
        id: 'mem_evil_type',
        type: '"><script>alert("xss")</script><div class="',
        scope: 'world',
        content: '测试恶意类型',
        status: 'active'
    };
    const evilCardHtml = renderMemoryCard(evilTypeMem);
    assert.ok(evilCardHtml.includes('pm-type-fact'), '非白名单类型必须降级为 fact');
    assert.ok(!evilCardHtml.includes('alert("xss")'), '恶意类型属性注入必须被防御');

    // 4. src/ui/modal.js 世界书交互模态框契约测试
    let modalInsertedHtml = '';
    const modalListeners = {};
    const mockModalNode = {
        remove: () => {},
        querySelector: (sel) => {
            if (sel === '#pm-sync-mark-completed') return { checked: true };
            return {
                addEventListener: (ev, cb) => {
                    modalListeners[sel] = cb;
                }
            };
        }
    };
    const origDoc = global.document;
    global.document = {
        querySelectorAll: () => [],
        getElementById: (id) => id === 'pm-lore-sync-modal' ? mockModalNode : null,
        body: {
            insertAdjacentHTML: (pos, html) => {
                modalInsertedHtml = html;
            }
        }
    };

    try {
        let syncConfirmed = false;
        modalShowSyncLoreModal({
            bookName: '世界书A',
            entryName: '圣剑',
            entryUid: 101,
            appendedText: '更新设定差量'
        }, (markCompleted) => {
            syncConfirmed = markCompleted;
        });

        assert.ok(modalInsertedHtml.includes('pm-lore-sync-modal'), '差量写回模态框必须插入 DOM');
        assert.ok(modalInsertedHtml.includes('圣剑'), '模态框必须显示目标条目名称');
        assert.ok(modalInsertedHtml.includes('更新设定差量'), '模态框必须显示待写回差量文本');

        // 触发确认回调
        if (modalListeners['#pm-lore-modal-confirm']) {
            modalListeners['#pm-lore-modal-confirm']();
            assert.strictEqual(syncConfirmed, true, '点击确认写回必须执行回调并传递 markCompleted 状态');
        }
    } finally {
        global.document = origDoc;
    }

    // 5. src/ui/bubble.js 坐标重置契约测试
    mockLocalStorage['pm_bubble_pos'] = '{"left": 100, "top": 200}';
    mockLocalStorage['pm_bubble_pos_mobile'] = '{"left": 50, "top": 100}';
    bubbleResetBubblePosition();
    assert.strictEqual(mockLocalStorage['pm_bubble_pos'], undefined, '重置气泡后桌面坐标缓存必须清除');
    assert.strictEqual(mockLocalStorage['pm_bubble_pos_mobile'], undefined, '重置气泡后手机坐标缓存必须清除');

    // 6. src/ui/drawer.js API 配置同步契约测试
    mockContext.chatCompletionSettings = {
        custom_url: 'https://api.openai.test/v1',
        custom_model: 'test-model-turbo'
    };
    const importedApi = drawerImportSillyTavernApiConfig();
    assert.strictEqual(importedApi.url, 'https://api.openai.test/v1', '从酒馆配置导入 API url 应正确解析');
    assert.strictEqual(importedApi.model, 'test-model-turbo', '从酒馆配置导入 API model 应正确解析');
    delete mockContext.chatCompletionSettings;
}, 101);

test('T102: 傻瓜式全托管运行与详细参数模态框交互契约测试 (一键恢复推荐参数且API凭据安全保留、详细设置弹窗构建与落盘)', () => {
    // 1. 同源重导出透明性契约核验
    assert.strictEqual(showAdvancedSettingsModal, modalShowAdvancedModal, 'src/ui.js 必须同源重导出 modal.js 的 showAdvancedSettingsModal');
    assert.strictEqual(restoreRecommendedDefaults, commonRestoreDefaults, 'src/ui.js 必须同源重导出 common.js 的 restoreRecommendedDefaults');

    // 2. 傻瓜式默认设想一键恢复测试 (restoreRecommendedDefaults: 重置底层参数，绝对安全保留 API 凭据)
    const origSettings = { ...getSettings() };
    try {
        // 设定用户自定义的非常规底层参数 + 自定义 API 凭据
        updateSettings({
            maxSceneTokens: 380,
            maxTotalMemoryTokens: 999,
            asyncFrequency: 9,
            semanticWeight: 0.15,
            useCustomApi: true,
            customApiUrl: 'https://my-private-model.org/v1',
            customApiKey: 'sk-my-private-key-xyz-888',
            customApiModel: 'my-custom-llm-v2',
            embeddingApiUrl: 'https://my-embedding-api.org/v1'
        });

        // 执行恢复推荐默认参数
        restoreRecommendedDefaults();

        const curSettings = getSettings();

        // 断言非 API 参数均已重置为官方推荐最佳实践默认值
        assert.strictEqual(curSettings.maxSceneTokens, DEFAULT_SETTINGS.maxSceneTokens, '现场快照预算应恢复官方默认 150');
        assert.strictEqual(curSettings.maxTotalMemoryTokens, DEFAULT_SETTINGS.maxTotalMemoryTokens, '记忆总预算应恢复官方默认 450');
        assert.strictEqual(curSettings.asyncFrequency, DEFAULT_SETTINGS.asyncFrequency, '提炼频率应恢复官方默认 3');
        assert.strictEqual(curSettings.semanticWeight, DEFAULT_SETTINGS.semanticWeight, '语义检索权重应恢复官方默认 0.60');

        // ★ 核心安全约束断言：用户的自定义 API 凭据绝不可被重置或清除！
        assert.strictEqual(curSettings.useCustomApi, true, '自定义 API 启用开关必须安全保留');
        assert.strictEqual(curSettings.customApiUrl, 'https://my-private-model.org/v1', '用户的 API Base URL 必须安全保留');
        assert.strictEqual(curSettings.customApiKey, 'sk-my-private-key-xyz-888', '用户的 API Key 必须安全保留');
        assert.strictEqual(curSettings.customApiModel, 'my-custom-llm-v2', '用户的 API Model 必须安全保留');
        assert.strictEqual(curSettings.embeddingApiUrl, 'https://my-embedding-api.org/v1', '用户的 Embedding API URL 必须安全保留');
    } finally {
        updateSettings(origSettings);
    }

    // 3. 详细参数设置模态框构建与交互测试 (showAdvancedSettingsModal)
    let insertedModalHtml = '';
    let modalClosed = false;
    let saveCallbackTriggered = false;
    const listeners = {};

    const mockInputs = {
        'input[name="pm-adv-mode"]:checked': { value: 'async' },
        '#pm-adv-freq': { value: '4' },
        '#pm-adv-slice': { value: '8' },
        '#pm-adv-adaptive-cadence': { value: '1' },
        '#pm-adv-adaptive-min-chars': { value: '80' },
        '#pm-adv-scene-tokens': { value: '200' },
        '#pm-adv-tokens': { value: '500' },
        '#pm-adv-max-pinned': { value: '6' },
        '#pm-adv-max-triggered': { value: '8' },
        '#pm-adv-inject-pos': { value: '1' },
        '#pm-adv-inject-depth': { value: '3' },
        '#pm-adv-inject-template': { value: 'xml' },
        '#pm-adv-semantic-enabled': { checked: true },
        '#pm-adv-embedding-provider': { value: 'local' },
        '#pm-adv-semantic-threshold': { value: '0.30' },
        '#pm-adv-semantic-weight': { value: '0.70' },
        '#pm-adv-embedding-url': { value: '' },
        '#pm-adv-embedding-key': { value: '' },
        '#pm-adv-embedding-model': { value: 'text-embedding-3-small' },
        '#pm-adv-auto-consolidate': { value: '1' },
        '#pm-adv-consolidate-threshold': { value: '12' },
        '#pm-adv-auto-sleep': { value: '1' },
        '#pm-adv-auto-sleep-turns': { value: '25' },
        '#pm-adv-auto-sleep-wake-threshold': { value: '0.55' },
        '#pm-adv-worldbook-enabled': { checked: true },
        '#pm-adv-worldbook-context': { checked: true },
        '#pm-adv-worldbook-boost': { value: '0.40' }
    };

    const mockAdvModalEl = {
        remove: () => { modalClosed = true; insertedModalHtml = ''; },
        addEventListener: (ev, cb) => { listeners['backdrop_' + ev] = cb; },
        querySelector: (sel) => {
            const node = mockInputs[sel] || {};
            if (!node.addEventListener) {
                node.addEventListener = (ev, cb) => {
                    listeners[sel + '_' + ev] = cb;
                };
            }
            return node;
        },
        querySelectorAll: (sel) => {
            if (sel === 'input[name="pm-adv-mode"]') {
                return [
                    { value: 'async', checked: true },
                    { value: 'sync', checked: false }
                ];
            }
            return [];
        }
    };

    const origDoc = global.document;
    global.document = {
        querySelectorAll: () => [],
        getElementById: (id) => id === 'pm-advanced-settings-modal' ? mockAdvModalEl : null,
        body: {
            insertAdjacentHTML: (pos, html) => {
                insertedModalHtml = html;
            }
        }
    };

    try {
        showAdvancedSettingsModal({
            onSave: () => { saveCallbackTriggered = true; },
            onClose: () => { modalClosed = true; }
        });

        // 验证模态框结构
        assert.ok(insertedModalHtml.includes('pm-advanced-settings-modal'), '详细设置模态框必须插入 DOM');
        assert.ok(insertedModalHtml.includes('详细与高级参数设置 (详细模式)'), '模态框标题必须醒目提示详细模式');
        assert.ok(insertedModalHtml.includes('提炼运行模式与自适应节律'), '必须包含模块1：提炼运行模式与自适应节律');
        assert.ok(insertedModalHtml.includes('Token 硬预算与配额保护'), '必须包含模块2：Token 硬预算与配额保护');
        assert.ok(insertedModalHtml.includes('提示词注入位置与格式模板'), '必须包含模块3：提示词注入位置与格式模板');
        assert.ok(insertedModalHtml.includes('语义检索与混合向量'), '必须包含模块4：语义检索与混合向量');
        assert.ok(insertedModalHtml.includes('长程演进与休眠生命周期'), '必须包含模块5：长程演进与休眠生命周期');
        assert.ok(insertedModalHtml.includes('世界书深度协同与参考'), '必须包含模块6：世界书深度协同与参考');
        assert.ok(insertedModalHtml.includes('恢复推荐默认值'), '必须提供一键恢复推荐默认值按钮');

        // 模拟触发保存按钮
        if (listeners['#pm-adv-save-btn_click']) {
            listeners['#pm-adv-save-btn_click']();
            assert.strictEqual(saveCallbackTriggered, true, '点击保存必须调用 onSave 回调');
            assert.strictEqual(modalClosed, true, '保存后模态框必须自动关闭清理');
            const s = getSettings();
            assert.strictEqual(s.maxSceneTokens, 200, '保存后设置应落盘对应数值');
            assert.strictEqual(s.injectionTemplate, 'xml', '保存后注入模板应落盘对应选项');
            assert.strictEqual(s.autoSleepWakeThreshold, 0.55, '保存后沉睡唤醒门槛应落盘对应数值');
        }
    } finally {
        global.document = origDoc;
    }
}, 102);

testAsync('T113: 即时注入透视镜 (Live Inspector) 架构与归因诊断契约测试 (同源导出、Dry-Run 无副作用快照测算、召回评分诊断、拦截归因审计与模态交互)', async () => {
    // 1. 同源导出核验
    assert.strictEqual(typeof getLastInjectionSnapshot, 'function');
    assert.strictEqual(typeof showInjectionInspectorModal, 'function');
    assert.strictEqual(showInjectionInspectorModal, modalShowInjectionInspectorModal, 'showInjectionInspectorModal 必须物理同源');

    const origCtx = { ...mockContext };
    const origSettings = { ...getSettings() };
    clearStateCache();
    const state = loadCurrentState();

    try {
        // 2. 配置准备：设定测试角色环境
        mockContext.name1 = '玩家';
        mockContext.name2 = '角色A';
        mockContext.characters = [{ name: '角色A' }, { name: '角色B' }];
        mockContext._injectedPrompt = null;
        mockContext._injectedKey = null;

        // 现场快照
        state.scene = {
            location: '王城圆桌厅堂',
            in_scene_characters: ['角色A', '角色C', '玩家'],
            key_events: ['召开远征战略会议']
        };

        // 构建多样态记忆条目，检验透视镜的召回分类与拦截归因
        state.memories = [
            // (1) 常驻公知记忆 -> 应被召回，标记常驻
            {
                id: 'mem_pinned_pub',
                type: 'fact',
                scope: 'world',
                content: '大卢恩能够修复破碎的法环。',
                status: 'pinned',
                lifecycle: 'active',
                is_pinned: true,
                trigger_keys: ['法环']
            },
            // (2) 角色A 与玩家的共享机密，现场有不知情者角色C -> 应被召回，且生成保密约束
            {
                id: 'mem_shared_secret',
                type: 'fact',
                scope: 'shared',
                known_by: ['角色A', '玩家'],
                content: '角色A暗中保留了一块禁忌的死之卢恩碎片。',
                status: 'pinned',
                lifecycle: 'active',
                is_pinned: true
            },
            // (3) 角色B 私知记忆，但当前主体为角色A -> 应被拦截，归因为 ACL 隔离
            {
                id: 'mem_private_b',
                type: 'fact',
                scope: 'character',
                character: '角色B',
                content: '角色B拥有刺杀玛莉卡的黑刀秘籍。',
                status: 'pinned',
                lifecycle: 'active',
                is_pinned: true
            },
            // (4) 沉睡记忆，但相关性极低 -> 应被拦截，归因为沉睡唤醒阈值未达到
            {
                id: 'mem_dormant_low',
                type: 'fact',
                scope: 'world',
                content: '雪山深处的冰霜巨龙陷入了长达百年的沉睡。',
                status: 'archived',
                lifecycle: 'active',
                trigger_keys: ['巨龙', '雪山']
            },
            // (5) 已归档/已完成记忆 -> 应被拦截，归因为非活跃生命周期
            {
                id: 'mem_lifecycle_done',
                type: 'fact',
                scope: 'world',
                content: '旧的历史主线任务已经全部彻底终结。',
                status: 'triggered',
                lifecycle: 'completed'
            }
        ];

        updateSettings({
            enabled: true,
            maxSceneTokens: 150,
            maxTotalMemoryTokens: 600,
            autoSleepEnabled: true,
            autoSleepWakeThreshold: 0.70
        });

        // 3. 运行 Dry-Run 注入测算
        const fullPromptResult = buildAndInjectMemoryPrompt({ dryRun: true });

        // 断言 A: Dry-Run 绝不对 SillyTavern 宿主注入实际提示词 (无副作用)
        assert.strictEqual(mockContext._injectedPrompt, null, 'Dry-Run 不得向宿主写入提示词');
        assert.ok(typeof fullPromptResult === 'string' && fullPromptResult.includes('王城圆桌厅堂'), 'Dry-Run 必须生成完整的待注入提示词文本');

        // 断言 B: 快照数据完整性检验
        const snapshot = getLastInjectionSnapshot(false);
        assert.ok(snapshot !== null, '快照必须被成功生成并缓存');
        assert.strictEqual(snapshot.dryRun, true);
        assert.strictEqual(snapshot.generatingEntity, '角色A');
        assert.strictEqual(snapshot.sceneSnapshot?.location, '王城圆桌厅堂');
        assert.ok(snapshot.totalInjectedTokens > 0, '总 Token 消耗必须大于 0');
        assert.ok(snapshot.fullPromptBlock.includes('大卢恩能够修复破碎的法环'));

        // 断言 C: 召回记忆诊断核验 (Recalled)
        assert.ok(Array.isArray(snapshot.recalledMemories), 'recalledMemories 必须为数组');
        const recalledIds = snapshot.recalledMemories.map(m => m.id);
        assert.ok(recalledIds.includes('mem_pinned_pub'), '常驻公知记忆必须在召回列表中');
        assert.ok(recalledIds.includes('mem_shared_secret'), '共享机密记忆必须在召回列表中');
        assert.ok(!recalledIds.includes('mem_private_b'), '角色B的私密记忆绝对不能被召回');

        // 验证共享机密记忆附带保密提示约束 (现场存在不知情者角色C)
        const recalledShared = snapshot.recalledMemories.find(m => m.id === 'mem_shared_secret');
        assert.ok(recalledShared.extraWarning.includes('角色C'), '现场存在不知情者角色C时必须具有保密警告');
        assert.ok(recalledShared.tokens > 0, '必须提供 Token 估算值');

        // 断言 D: 未召回与拦截归因审计核验 (Suppressed)
        assert.ok(Array.isArray(snapshot.suppressedMemories), 'suppressedMemories 必须为数组');
        const suppressedIds = snapshot.suppressedMemories.map(m => m.id);
        assert.ok(suppressedIds.includes('mem_private_b'), '角色B的私密记忆必须记录在拦截归因中');
        assert.ok(suppressedIds.includes('mem_dormant_low'), '低分沉睡记忆必须记录在拦截归因中');
        assert.ok(suppressedIds.includes('mem_lifecycle_done'), '已完成生命周期记忆必须记录在拦截归因中');

        const suppPrivB = snapshot.suppressedMemories.find(m => m.id === 'mem_private_b');
        assert.ok(suppPrivB.reason.includes('ACL') || suppPrivB.reason.includes('隔离'), `拦截归因必须明确指示 ACL: ${suppPrivB.reason}`);

        const suppDormant = snapshot.suppressedMemories.find(m => m.id === 'mem_dormant_low');
        assert.ok(suppDormant.reason.includes('沉睡') || suppDormant.reason.includes('阈值'), `拦截归因必须明确指示沉睡阈值: ${suppDormant.reason}`);

        const suppLifecycle = snapshot.suppressedMemories.find(m => m.id === 'mem_lifecycle_done');
        assert.ok(suppLifecycle.reason.includes('生命周期') || suppLifecycle.reason.includes('非活跃'), `拦截归因必须明确指示生命周期: ${suppLifecycle.reason}`);

        // 4. UI 弹窗与 Tab 切换测试
        let insertedModalHtml = '';
        let modalRemoved = false;
        const listeners = {};
        const mockTabBtns = [
            {
                attr: 'raw',
                getAttribute: () => 'raw',
                classList: {
                    toggle: () => {},
                    contains: (cls) => cls === 'pm-filter-active'
                },
                addEventListener: (ev, cb) => { listeners['tab_raw_' + ev] = cb; }
            },
            {
                attr: 'recalled',
                getAttribute: () => 'recalled',
                classList: {
                    toggle: () => {},
                    contains: () => false
                },
                addEventListener: (ev, cb) => { listeners['tab_recalled_' + ev] = cb; }
            },
            {
                attr: 'suppressed',
                getAttribute: () => 'suppressed',
                classList: {
                    toggle: () => {},
                    contains: () => false
                },
                addEventListener: (ev, cb) => { listeners['tab_suppressed_' + ev] = cb; }
            }
        ];

        const mockPanels = {
            raw: { style: { display: 'block' } },
            recalled: { style: { display: 'none' } },
            suppressed: { style: { display: 'none' } }
        };

        const mockInspectorModalEl = {
            remove: () => { modalRemoved = true; insertedModalHtml = ''; },
            addEventListener: (ev, cb) => { listeners['backdrop_' + ev] = cb; },
            querySelector: (sel) => {
                if (sel === '#pm-inspect-panel-raw') return mockPanels.raw;
                if (sel === '#pm-inspect-panel-recalled') return mockPanels.recalled;
                if (sel === '#pm-inspect-panel-suppressed') return mockPanels.suppressed;
                return {
                    addEventListener: (ev, cb) => { listeners[sel + '_' + ev] = cb; }
                };
            },
            querySelectorAll: (sel) => {
                if (sel === '[data-tab]') return mockTabBtns;
                return [];
            }
        };

        const prevDoc = global.document;
        global.document = {
            querySelectorAll: () => [],
            getElementById: (id) => id === 'pm-injection-inspector-modal' ? mockInspectorModalEl : null,
            body: {
                insertAdjacentHTML: (pos, html) => {
                    insertedModalHtml = html;
                }
            }
        };

        try {
            showInjectionInspectorModal();

            assert.ok(insertedModalHtml.includes('pm-injection-inspector-modal'), '透视镜模态框必须插入 DOM');
            assert.ok(insertedModalHtml.includes('即时注入透视镜 (Live Injection Inspector)'), '必须渲染标准标题');
            assert.ok(insertedModalHtml.includes('真实注入 Prompt'), '必须包含 Tab 1: 真实注入 Prompt');
            assert.ok(insertedModalHtml.includes('激活记忆与召回评分'), '必须包含 Tab 2: 激活记忆与召回评分');
            assert.ok(insertedModalHtml.includes('未召回与拦截归因'), '必须包含 Tab 3: 未召回与拦截归因');
            assert.ok(insertedModalHtml.includes('重新测算并刷新 (Dry-Run)'), '必须提供重新测算按钮');
            assert.ok(insertedModalHtml.includes('大卢恩能够修复破碎的法环'), 'Tab 1 中应渲染包含的提示词内容');

            // 模拟点击 Tab 2 (recalled)
            listeners['tab_recalled_click']?.();
            assert.strictEqual(mockPanels.recalled.style.display, 'block', '点击召回 Tab 后 panel 必须显示');
            assert.strictEqual(mockPanels.raw.style.display, 'none', '其他 panel 必须隐藏');

            // 模拟点击 Tab 3 (suppressed)
            listeners['tab_suppressed_click']?.();
            assert.strictEqual(mockPanels.suppressed.style.display, 'block', '点击拦截 Tab 后 panel 必须显示');
            assert.strictEqual(mockPanels.recalled.style.display, 'none', '其他 panel 必须隐藏');

            // 模拟关闭
            listeners['#pm-inspect-close-btn_click']?.();
            assert.strictEqual(modalRemoved, true, '关闭按钮必须成功移除模态框');
        } finally {
            global.document = prevDoc;
        }

    } finally {
        Object.assign(mockContext, origCtx);
        updateSettings(origSettings);
        clearStateCache();
        loadCurrentState();
    }
}, 113);

testAsync('T114: 原生斜杠指令 (Slash Commands) 与 HUD 实时搜索过滤契约测试 (指令解析、参数标志位、无界面增删改查、指令集注册与实时搜索)', async () => {
    // 1. 同源导出核验
    assert.strictEqual(typeof parseCommandArgs, 'function');
    assert.strictEqual(typeof executeRememberCommand, 'function');
    assert.strictEqual(typeof executeSceneCommand, 'function');
    assert.strictEqual(typeof executeInspectCommand, 'function');
    assert.strictEqual(typeof executeDigestCommand, 'function');
    assert.strictEqual(typeof executeForgetCommand, 'function');
    assert.strictEqual(typeof registerSlashCommands, 'function');
    assert.ok(Array.isArray(SLASH_COMMAND_DEFINITIONS) && SLASH_COMMAND_DEFINITIONS.length >= 5);
    assert.strictEqual(executeRememberCommand, uiExecuteRememberCommand, 'executeRememberCommand 必须同源重导出');
    assert.strictEqual(executeSceneCommand, uiExecuteSceneCommand, 'executeSceneCommand 必须同源重导出');
    assert.strictEqual(registerSlashCommands, uiRegisterSlashCommands, 'registerSlashCommands 必须同源重导出');

    // 2. 参数标志位解析 (parseCommandArgs)
    const parsedSimple = parseCommandArgs('艾尔登法环已经破碎');
    assert.strictEqual(parsedSimple.positional, '艾尔登法环已经破碎');
    assert.deepStrictEqual(parsedSimple.flags, {});

    const parsedFlags = parseCommandArgs('--pinned --type statement --scope character --char 角色A --keys 誓言,王城 我绝不会背叛最初的誓言');
    assert.strictEqual(parsedFlags.positional, '我绝不会背叛最初的誓言');
    assert.strictEqual(parsedFlags.flags.pinned, true);
    assert.strictEqual(parsedFlags.flags.type, 'statement');
    assert.strictEqual(parsedFlags.flags.scope, 'character');
    assert.strictEqual(parsedFlags.flags.character, '角色A');
    assert.strictEqual(parsedFlags.flags.keys, '誓言,王城');

    const parsedScene = parseCommandArgs('--location 诺克史黛拉 --action 搜寻永恒之城 --time 深夜');
    assert.strictEqual(parsedScene.flags.location, '诺克史黛拉');
    assert.strictEqual(parsedScene.flags.action, '搜寻永恒之城');
    assert.strictEqual(parsedScene.flags.time, '深夜');

    const origCtx = { ...mockContext };
    const origSettings = { ...getSettings() };
    clearStateCache();
    const state = loadCurrentState();

    try {
        mockContext.name1 = '玩家';
        mockContext.name2 = '角色A';
        mockContext.characters = [{ name: '角色A' }, { name: '角色B' }];
        state.memories = [];
        state.scene = { location: '初始之地' };

        // 3. /remember 指令执行验证
        // 3.1 空内容拦截
        const emptyRes = executeRememberCommand('');
        assert.ok(emptyRes.includes('请提供记忆内容'));
        assert.strictEqual(state.memories.length, 0);

        // 3.2 正常添加公共常驻记忆
        const addPubRes = executeRememberCommand('黄金律法不可动摇 --pinned --type fact');
        assert.ok(addPubRes.includes('黄金律法不可动摇'));
        assert.ok(addPubRes.includes('常驻'));
        assert.strictEqual(state.memories.length, 1);
        const m1 = state.memories[0];
        assert.strictEqual(m1.content, '黄金律法不可动摇');
        assert.strictEqual(m1.status, 'pinned');
        assert.strictEqual(m1.type, 'fact');
        assert.strictEqual(m1.scope, 'world');

        // 3.3 添加角色A私密言行约定
        const addPrivRes = executeRememberCommand('--type statement --scope character --char 角色A 我会在午夜赶往希芙拉河');
        assert.ok(addPrivRes.includes('我会在午夜赶往希芙拉河'));
        assert.ok(addPrivRes.includes('言行约定'));
        assert.strictEqual(state.memories.length, 2);
        const m2 = state.memories[1];
        assert.strictEqual(m2.content, '我会在午夜赶往希芙拉河');
        assert.strictEqual(m2.type, 'statement');
        assert.strictEqual(m2.scope, 'character');
        assert.strictEqual(m2.character, '角色A');

        // 4. /scene 指令执行验证
        // 4.1 纯文本快捷设置地点
        const scene1 = executeSceneCommand('风暴山丘的破屋');
        assert.ok(scene1.includes('风暴山丘的破屋'));
        assert.strictEqual(state.scene.location, '风暴山丘的破屋');

        // 4.2 组合标志位更新地点与动作
        const scene2 = executeSceneCommand('--location 史东薇尔城 --action 潜入接肢地牢 --time 破晓');
        assert.ok(scene2.includes('史东薇尔城'));
        assert.strictEqual(state.scene.location, '史东薇尔城');
        assert.strictEqual(state.scene.action, '潜入接肢地牢');
        assert.strictEqual(state.scene.time, '破晓');

        // 5. /forget 指令执行验证
        // 5.1 未命中提示
        const forgetNone = executeForgetCommand('不存在的虚假事实');
        assert.ok(forgetNone.includes('未找到匹配'));

        // 5.2 成功证伪并归档
        const forgetOk = executeForgetCommand('希芙拉河');
        assert.ok(forgetOk.includes('已证伪并归档'));
        const updatedM2 = state.memories.find(m => m.id === m2.id);
        assert.strictEqual(updatedM2.lifecycle, 'refuted');
        assert.strictEqual(updatedM2.status, 'archived');

        // 6. /inspect 与 /digest 指令调用验证
        const inspectMsg = executeInspectCommand();
        assert.ok(inspectMsg.includes('透视镜已弹出'));

        const digestMsg = executeDigestCommand();
        assert.ok(digestMsg.includes('后台发起即时提炼'));

        // 7. registerSlashCommands 注册机制契约测试
        const registeredCommands = [];
        const mockParser = {
            addCommandObject: (cmd) => {
                registeredCommands.push(cmd);
            }
        };
        const mockCommandClass = {
            fromProps: (props) => ({ ...props, _isCommand: true })
        };

        const regSuccess = await registerSlashCommands(mockParser, mockCommandClass);
        assert.strictEqual(regSuccess, true);
        assert.strictEqual(registeredCommands.length, 7);

        const cmdNames = registeredCommands.map(c => c.name);
        assert.ok(cmdNames.includes('remember'));
        assert.ok(cmdNames.includes('scene'));
        assert.ok(cmdNames.includes('inspect'));
        assert.ok(cmdNames.includes('digest'));
        assert.ok(cmdNames.includes('forget'));
        assert.ok(cmdNames.includes('pm-preset') || cmdNames.includes('preset'));
        assert.ok(cmdNames.includes('trace'));

        // 验证 remember command 的 callback 正常运转
        const rememberCmd = registeredCommands.find(c => c.name === 'remember');
        const callbackRes = rememberCmd.callback({ type: 'todo' }, ['前往日荫城寻找义手']);
        assert.ok(callbackRes.includes('前往日荫城寻找义手'));
        assert.ok(state.memories.some(m => m.content === '前往日荫城寻找义手' && m.type === 'todo'));

        // 8. 实时搜索过滤算法核验 (模拟 UI 检索逻辑)
        const searchPool = [
            { id: '1', content: '湖之利耶尼亚遍布着魔法水雾', character: '', trigger_keys: ['利耶尼亚', '水雾'] },
            { id: '2', content: '角色A私藏了解密卷轴', character: '角色A', trigger_keys: ['卷轴'] },
            { id: '3', content: '红狮子军团正在盖利德鏖战', character: '拉塔恩', trigger_keys: ['军团'] }
        ];

        const matchQuery = (item, q) => {
            const kw = q.toLowerCase();
            return (item.content && item.content.toLowerCase().includes(kw)) ||
                   (item.character && item.character.toLowerCase().includes(kw)) ||
                   (Array.isArray(item.trigger_keys) && item.trigger_keys.some(k => k.toLowerCase().includes(kw)));
        };

        // 正文搜索
        assert.strictEqual(searchPool.filter(item => matchQuery(item, '魔法水雾')).length, 1);
        // 角色名搜索
        assert.strictEqual(searchPool.filter(item => matchQuery(item, '角色A')).length, 1);
        // 触发词搜索
        assert.strictEqual(searchPool.filter(item => matchQuery(item, '军团')).length, 1);
        // 不区分大小写
        assert.strictEqual(searchPool.filter(item => matchQuery(item, 'a')).length, 1);
        // 空结果
        assert.strictEqual(searchPool.filter(item => matchQuery(item, '无缘之空')).length, 0);

    } finally {
        Object.assign(mockContext, origCtx);
        updateSettings(origSettings);
        clearStateCache();
        loadCurrentState();
    }
}, 114);

testAsync('T115: 四大玩法流派预设 (Gameplay Presets) 与悬浮球实时反馈状态契约测试 (Phase 2)', async () => {
    const origCtx = JSON.parse(JSON.stringify(mockContext));
    const origSettings = JSON.parse(JSON.stringify(getSettings()));

    try {
        // 1. 同源引用契约验证 (common.js ↔ ui.js ↔ commands.js ↔ bubble.js)
        assert.strictEqual(applyGameplayPreset, uiApplyGameplayPreset, 'applyGameplayPreset 必须在 ui.js 与 common.js 保持同源引用');
        assert.strictEqual(executePresetCommand, uiExecutePresetCommand, 'executePresetCommand 必须在 ui.js 与 commands.js 保持同源引用');
        assert.strictEqual(setBubbleState, uiSetBubbleState, 'setBubbleState 必须在 ui.js 与 bubble.js 保持同源引用');
        assert.strictEqual(getBubbleState, uiGetBubbleState, 'getBubbleState 必须在 ui.js 与 bubble.js 保持同源引用');
        assert.deepStrictEqual(GAMEPLAY_PRESETS, uiGameplayPresets, 'GAMEPLAY_PRESETS 配置字典必须全等');

        // 2. 四大流派定义与参数矩阵完备性验证
        const expectedGenres = ['romance', 'fantasy_ttrpg', 'ensemble_drama', 'mystery_detective'];
        assert.deepStrictEqual(Object.keys(GAMEPLAY_PRESETS), expectedGenres, '预设包必须严格包含四大流派');

        for (const gid of expectedGenres) {
            const g = GAMEPLAY_PRESETS[gid];
            assert.ok(g.id && g.name && g.icon && g.color && g.desc, `流派 ${gid} 必须具备完备元数据`);
            assert.ok(g.settings && typeof g.settings === 'object', `流派 ${gid} 必须具有 settings 载荷`);
            assert.ok(g.settings.maxSceneTokens > 0, `流派 ${gid} 现场预算必须合法`);
            assert.ok(g.settings.maxTotalMemoryTokens > 0, `流派 ${gid} 记忆总预算必须合法`);
            assert.ok(typeof g.settings.semanticWeight === 'number', `流派 ${gid} 语义权重必须为数值`);
        }

        // 3. 预设套用与凭据防丢失隔离性验证 (applyGameplayPreset)
        // 模拟用户预先配置了私有 API 密钥与端点
        updateSettings({
            customApiUrl: 'https://my-custom-proxy.internal/v1',
            customApiKey: 'sk-secret-do-not-overwrite-12345',
            customModel: 'deepseek-chat',
            embeddingApiUrl: 'https://my-embedding-proxy.internal/v1',
            embeddingApiKey: 'sk-emb-secret-99999',
            enabled: true,
            showFloatingBubble: true
        });

        // 3.1 套用恋爱模式 (romance)
        const resRomance = applyGameplayPreset('romance');
        assert.strictEqual(resRomance, true);
        let curSettings = getSettings();
        assert.strictEqual(curSettings.activeGameplayPreset, 'romance');
        assert.strictEqual(curSettings.asyncFrequency, 2);
        assert.strictEqual(curSettings.maxTotalMemoryTokens, 400);
        assert.strictEqual(curSettings.semanticWeight, 0.75);
        // 验证用户 API 凭据 100% 完整保留未受侵害
        assert.strictEqual(curSettings.customApiUrl, 'https://my-custom-proxy.internal/v1');
        assert.strictEqual(curSettings.customApiKey, 'sk-secret-do-not-overwrite-12345');
        assert.strictEqual(curSettings.customModel, 'deepseek-chat');
        assert.strictEqual(curSettings.embeddingApiUrl, 'https://my-embedding-proxy.internal/v1');
        assert.strictEqual(curSettings.embeddingApiKey, 'sk-emb-secret-99999');

        // 3.2 套用奇幻跑团模式 (fantasy_ttrpg)
        const resFantasy = applyGameplayPreset('fantasy_ttrpg');
        assert.strictEqual(resFantasy, true);
        curSettings = getSettings();
        assert.strictEqual(curSettings.activeGameplayPreset, 'fantasy_ttrpg');
        assert.strictEqual(curSettings.maxTotalMemoryTokens, 650);
        assert.strictEqual(curSettings.worldBookIntegrationEnabled, true);
        assert.strictEqual(curSettings.worldBookBoostScore, 0.40);
        assert.strictEqual(curSettings.customApiKey, 'sk-secret-do-not-overwrite-12345');

        // 3.3 套用群像修罗场模式 (ensemble_drama)
        const resEnsemble = applyGameplayPreset('ensemble_drama');
        assert.strictEqual(resEnsemble, true);
        curSettings = getSettings();
        assert.strictEqual(curSettings.activeGameplayPreset, 'ensemble_drama');
        assert.strictEqual(curSettings.injectionTemplate, 'xml');
        assert.strictEqual(curSettings.customApiKey, 'sk-secret-do-not-overwrite-12345');

        // 3.4 套用推理悬疑模式 (mystery_detective)
        const resMystery = applyGameplayPreset('mystery_detective');
        assert.strictEqual(resMystery, true);
        curSettings = getSettings();
        assert.strictEqual(curSettings.activeGameplayPreset, 'mystery_detective');
        assert.strictEqual(curSettings.autoConsolidate, false, '推理模式必须关闭模糊归并以保护现场物证');
        assert.strictEqual(curSettings.semanticWeight, 0.40, '推理模式必须提高词法权重准确命中物证');
        assert.strictEqual(curSettings.customApiKey, 'sk-secret-do-not-overwrite-12345');

        // 3.5 非法预设安全拦截
        assert.strictEqual(applyGameplayPreset('non_existent_preset'), false);

        // 4. /preset 斜杠指令与智能别名匹配验证 (executePresetCommand)
        // 4.1 空参数或 list 提示
        const help1 = executePresetCommand('');
        assert.ok(help1.includes('可用玩法流派预设'));
        assert.ok(help1.includes('romance'));
        const help2 = executePresetCommand('list');
        assert.ok(help2.includes('可用玩法流派预设'));

        // 4.2 别名匹配: /preset 跑团 -> fantasy_ttrpg
        const cmdRes1 = executePresetCommand('跑团');
        assert.ok(cmdRes1.includes('西幻跑团'));
        assert.strictEqual(getSettings().activeGameplayPreset, 'fantasy_ttrpg');

        // 4.3 别名匹配: /preset mystery -> mystery_detective
        const cmdRes2 = executePresetCommand('mystery');
        assert.ok(cmdRes2.includes('推理悬疑'));
        assert.strictEqual(getSettings().activeGameplayPreset, 'mystery_detective');

        // 4.4 别名匹配: /preset 纯爱 -> romance
        const cmdRes3 = executePresetCommand('纯爱');
        assert.ok(cmdRes3.includes('纯爱日常'));
        assert.strictEqual(getSettings().activeGameplayPreset, 'romance');

        // 4.5 命名参数匹配: /preset --name drama -> ensemble_drama
        const cmdRes4 = executePresetCommand('', { name: 'drama' });
        assert.ok(cmdRes4.includes('群像修罗场'));
        assert.strictEqual(getSettings().activeGameplayPreset, 'ensemble_drama');

        // 5. 悬浮球运行状态机与动效契约测试 (setBubbleState / getBubbleState)
        // 验证在 Node 环境与模拟 DOM 下状态切换稳健
        setBubbleState('idle');
        assert.strictEqual(getBubbleState(), 'idle');

        setBubbleState('digesting', { label: '提炼中...' });
        assert.strictEqual(getBubbleState(), 'digesting');

        setBubbleState('success', { label: '已同步' });
        assert.strictEqual(getBubbleState(), 'success');

        setBubbleState('error', { label: '请求异常' });
        assert.strictEqual(getBubbleState(), 'error');

        // 恢复 idle
        setBubbleState('idle');
        assert.strictEqual(getBubbleState(), 'idle');

    } finally {
        Object.assign(mockContext, origCtx);
        updateSettings(origSettings);
        clearStateCache();
        loadCurrentState();
    }
}, 115);

testAsync('T116: 沉睡休眠与刚唤醒直观视觉标记 (Visual Lifecycle) 及增强型批量操作契约测试 (Phase 3)', async () => {
    const origCtx = JSON.parse(JSON.stringify(mockContext));
    const origSettings = JSON.parse(JSON.stringify(getSettings()));

    try {
        // 1. 沉睡记忆 (Dormant) vs 结项历史记忆 (Terminal) 渲染视觉区分核验
        // 1.1 沉睡休眠条目 (status === 'archived' && lifecycle === 'active')
        const dormantMem = {
            id: 'mem_dormant_t116',
            content: '在亚坛高原古遗迹遗留的星光碎片',
            type: 'fact',
            scope: 'world',
            status: 'archived',
            lifecycle: 'active'
        };
        const dormantHtml = renderMemoryCard(dormantMem);
        assert.ok(dormantHtml.includes('pm-card-dormant'), '沉睡记忆卡片必须包含 pm-card-dormant 类名');
        assert.ok(dormantHtml.includes('pm-chip-dormant'), '沉睡记忆卡片状态药丸必须为 pm-chip-dormant');
        assert.ok(dormantHtml.includes('沉睡休眠'), '沉睡记忆必须明确标注 "沉睡休眠" 文本而非泛化归档');
        assert.ok(dormantHtml.includes('fa-moon'), '沉睡记忆必须呈现静谧月亮图标');

        // 1.2 历史结项条目 (status === 'archived' && lifecycle === 'completed')
        const terminalMem = {
            id: 'mem_terminal_t116',
            content: '已将仿身泪滴骨灰交付给菈妮',
            type: 'fact',
            scope: 'world',
            status: 'archived',
            lifecycle: 'completed'
        };
        const terminalHtml = renderMemoryCard(terminalMem);
        assert.ok(!terminalHtml.includes('pm-chip-dormant'), '结项记忆绝不能显示为沉睡药丸');
        assert.ok(terminalHtml.includes('pm-chip-archived'), '结项记忆必须显示为 pm-chip-archived');
        assert.ok(terminalHtml.includes('历史归档'), '结项记忆必须标注为 "历史归档"');
        assert.ok(terminalHtml.includes('pm-life-completed'), '结项记忆必须同时具有履约徽章');

        // 2. 刚刚唤醒 (Just Woken) 记忆金色微晕与高亮徽标核验
        const wokenMem = {
            id: 'mem_woken_t116',
            content: '永恒之城的指头刀可以斩断无上意志',
            type: 'statement',
            scope: 'world',
            status: 'triggered',
            lifecycle: 'active',
            last_woken_floor: 12
        };
        // 模拟当前轮次为 14 (在 4 轮唤醒时效窗口内)
        const wokenHtml = renderMemoryCard(wokenMem, new Set(), 14);
        assert.ok(wokenHtml.includes('pm-card-woken'), '刚刚唤醒记忆卡片根节点必须包含 pm-card-woken 类名');
        assert.ok(wokenHtml.includes('pm-wake-badge'), '刚刚唤醒记忆必须呈现 pm-wake-badge 徽章');
        assert.ok(wokenHtml.includes('刚唤醒'), '必须标注 "刚唤醒" 动态提示');
        assert.ok(wokenHtml.includes('fa-sun'), '唤醒徽标必须呈现金色太阳图标');

        // 3. 端到端沉睡到剧情唤醒生命周期流转测试 (applyInactivitySleep -> buildAndInjectMemoryPrompt)
        clearStateCache();
        const state = loadCurrentState();
        state.memories = [
            {
                id: 'mem_lifecycle_flow',
                content: '隐藏在月光祭坛的黑刀刺客首领',
                type: 'fact',
                scope: 'world',
                status: 'triggered',
                lifecycle: 'active',
                trigger_keys: ['月光祭坛', '黑刀刺客'],
                floor: 1,
                last_activated_floor: 1
            }
        ];

        // 3.1 长期未命中触发沉睡
        const sleepRes = applyInactivitySleep(25, { autoSleepEnabled: true, autoSleepTurns: 20 });
        assert.strictEqual(sleepRes.sleptCount, 1);
        const sleptMem = state.memories.find(m => m.id === 'mem_lifecycle_flow');
        assert.strictEqual(sleptMem.status, 'archived', '超期条目必须进入 archived 状态');
        assert.strictEqual(sleptMem.last_woken_floor, null, '沉睡时必须清空 last_woken_floor');

        // 3.2 剧情提及高匹配度触发自动唤醒 (currentTurn = 26)
        mockContext.chat = [
            { is_user: true, mes: '我们终于抵达了月光祭坛，附近似乎有黑刀刺客埋伏！' }
        ];
        updateSettings({
            autoSleepEnabled: true,
            autoSleepWakeThreshold: 0.30,
            semanticRetrievalEnabled: true
        });

        buildAndInjectMemoryPrompt({ currentTurn: 26, isDryRun: false });

        const reawakenedMem = state.memories.find(m => m.id === 'mem_lifecycle_flow');
        assert.strictEqual(reawakenedMem.status, 'triggered', '高匹配剧情必须将沉睡条目重新唤醒为 triggered');
        assert.strictEqual(reawakenedMem.last_woken_floor, 26, '唤醒时必须精准记录 last_woken_floor');

        // 4. 批量操作原子事务 (batchUpdate) 契约测试
        state.memories = [
            { id: 'b1', content: '批量记忆1', status: 'triggered', lifecycle: 'active' },
            { id: 'b2', content: '批量记忆2', status: 'triggered', lifecycle: 'active' },
            { id: 'b3', content: '批量记忆3', status: 'pinned', lifecycle: 'active' }
        ];

        // 4.1 批量归档/沉睡 (b1, b2)
        const selIds1 = new Set(['b1', 'b2']);
        batchUpdate(() => {
            const s = getState();
            for (const id of selIds1) {
                const t = s.memories.find(m => m.id === id);
                if (t) t.status = 'archived';
            }
        });
        assert.strictEqual(state.memories.find(m => m.id === 'b1').status, 'archived');
        assert.strictEqual(state.memories.find(m => m.id === 'b2').status, 'archived');
        assert.strictEqual(state.memories.find(m => m.id === 'b3').status, 'pinned');

        // 4.2 批量履约办结 (b1, b3)
        const selIds2 = new Set(['b1', 'b3']);
        batchUpdate(() => {
            const s = getState();
            for (const id of selIds2) {
                const t = s.memories.find(m => m.id === id);
                if (t) {
                    t.lifecycle = 'completed';
                    t.status = 'archived';
                }
            }
        });
        assert.strictEqual(state.memories.find(m => m.id === 'b1').lifecycle, 'completed');
        assert.strictEqual(state.memories.find(m => m.id === 'b3').lifecycle, 'completed');
        assert.strictEqual(state.memories.find(m => m.id === 'b3').status, 'archived');

        // 4.3 批量彻底删除 (b2)
        const selIds3 = new Set(['b2']);
        batchUpdate(() => {
            const s = getState();
            s.memories = s.memories.filter(m => !selIds3.has(m.id));
        });
        assert.strictEqual(state.memories.length, 2);
        assert.ok(!state.memories.some(m => m.id === 'b2'));

        // 5. 增强型 /forget --all 批量证伪契约测试
        state.memories = [
            { id: 'f1', content: '虚假谣言：无上意志是仁慈的', status: 'triggered', lifecycle: 'active' },
            { id: 'f2', content: '虚假谣言：黄金律法完美无缺', status: 'triggered', lifecycle: 'active' },
            { id: 'f3', content: '真实事实：黄金律法存在破绽', status: 'triggered', lifecycle: 'active' }
        ];

        // 5.1 /forget 默认单条命中
        const singleForgetRes = executeForgetCommand('破绽');
        assert.ok(singleForgetRes.includes('记忆已标记为已证伪并归档'));
        assert.strictEqual(state.memories.find(m => m.id === 'f3').lifecycle, 'refuted');

        // 5.2 /forget --all 批量命中多条
        const batchForgetRes = executeForgetCommand('--all 虚假谣言');
        assert.ok(batchForgetRes.includes('已批量将 2 条匹配记忆标记为已证伪并归档'));
        assert.strictEqual(state.memories.find(m => m.id === 'f1').lifecycle, 'refuted');
        assert.strictEqual(state.memories.find(m => m.id === 'f2').lifecycle, 'refuted');

        // 6. 多维筛选逻辑核验 (active, dormant, archived, all)
        const testPool = [
            { id: 'p1', status: 'pinned', lifecycle: 'active' },      // active
            { id: 'p2', status: 'triggered', lifecycle: 'active' },   // active
            { id: 'p3', status: 'archived', lifecycle: 'active' },    // dormant
            { id: 'p4', status: 'archived', lifecycle: 'completed' }, // terminal
            { id: 'p5', status: 'archived', lifecycle: 'refuted' }    // terminal
        ];
        const isTerminal = m => m.lifecycle && m.lifecycle !== 'active';
        const isDormant = m => m.status === 'archived' && (!m.lifecycle || m.lifecycle === 'active');
        const isTermOrArch = m => m.status === 'archived' || isTerminal(m);

        assert.strictEqual(testPool.filter(m => !isTermOrArch(m)).length, 2, '活跃项应为 2 (p1, p2)');
        assert.strictEqual(testPool.filter(isDormant).length, 1, '沉睡项应为 1 (p3)');
        assert.strictEqual(testPool.filter(isTerminal).length, 2, '结项历史应为 2 (p4, p5)');
        assert.strictEqual(testPool.length, 5, '全部项应为 5');

    } finally {
        Object.assign(mockContext, origCtx);
        updateSettings(origSettings);
        clearStateCache();
        loadCurrentState();
    }
}, 116);

test('T125: 悬浮球双端零延迟防御 (零 top-left 瞬态闪烁、脏坐标自愈纠偏、双端响应式保底重置)', () => {
    const origDoc = global.document;
    const origWin = global.window;
    const domRegistry = new Map();

    const createMockDOMElement = (tagName = 'div') => {
        const styles = {};
        const attrs = {};
        const children = [];
        let _id = '';
        const isLayer = tagName.toUpperCase() === 'PM-FLOATING-LAYER' || tagName.toUpperCase() === 'BODY';
        const el = {
            tagName: tagName.toUpperCase(),
            className: '',
            title: '',
            innerHTML: '',
            offsetWidth: isLayer ? 1920 : 46,
            offsetHeight: isLayer ? 1080 : 46,
            isConnected: false,
            children,
            setAttribute: (k, v) => { attrs[k] = String(v); },
            getAttribute: (k) => attrs[k] || null,
            contains: (node) => children.includes(node),
            appendChild: (node) => {
                if (!children.includes(node)) children.push(node);
                node.isConnected = true;
                if (node.id) domRegistry.set(node.id, node);
                return node;
            },
            removeChild: (node) => {
                const idx = children.indexOf(node);
                if (idx !== -1) children.splice(idx, 1);
                node.isConnected = false;
                if (node.id) domRegistry.delete(node.id);
                return node;
            },
            style: {
                setProperty: (k, v) => { styles[k] = String(v); },
                getPropertyValue: (k) => styles[k] || '',
                get position() { return styles['position'] || ''; },
                set position(v) { styles['position'] = v; },
                get zIndex() { return styles['z-index'] || ''; },
                set zIndex(v) { styles['z-index'] = v; },
                get background() { return styles['background'] || ''; },
                set background(v) { styles['background'] = v; },
                get color() { return styles['color'] || ''; },
                set color(v) { styles['color'] = v; },
                get border() { return styles['border'] || ''; },
                set border(v) { styles['border'] = v; },
                get left() { return styles['left'] || ''; },
                set left(v) { styles['left'] = v; },
                get top() { return styles['top'] || ''; },
                set top(v) { styles['top'] = v; },
                get right() { return styles['right'] || ''; },
                set right(v) { styles['right'] = v; },
                get bottom() { return styles['bottom'] || ''; },
                set bottom(v) { styles['bottom'] = v; },
                get display() { return styles['display'] || ''; },
                set display(v) { styles['display'] = v; },
                get transform() { return styles['transform'] || ''; },
                set transform(v) { styles['transform'] = v; },
                get cssText() { return styles['cssText'] || ''; },
                set cssText(v) { styles['cssText'] = v; }
            },
            classList: {
                add: () => {},
                remove: () => {},
                contains: () => false
            },
            addEventListener: () => {},
            removeEventListener: () => {},
            getBoundingClientRect: () => ({ left: 0, top: 0, width: el.offsetWidth || 1920, height: el.offsetHeight || 1080 })
        };
        Object.defineProperty(el, 'id', {
            get: () => _id,
            set: (v) => {
                _id = v;
                if (v) domRegistry.set(v, el);
            }
        });
        return el;
    };

    const mockBody = createMockDOMElement('body');
    mockBody.isConnected = true;
    mockBody.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 1080 });

    try {
        global.document = {
            documentElement: { clientWidth: 1920, clientHeight: 1080 },
            body: mockBody,
            getElementById: (id) => domRegistry.get(id) || null,
            createElement: (tag) => createMockDOMElement(tag)
        };

        global.window = Object.assign({}, origWin, {
            innerWidth: 1920,
            innerHeight: 1080,
            document: global.document,
            localStorage: global.localStorage,
            addEventListener: () => {},
            removeEventListener: () => {}
        });
        global.window.parent = global.window;
        global.window.top = global.window;

        // 1. 验证 PC 大屏端初次挂载：独立防裁切宿主图层与 translate3d 硬件加速右下定位
        mockLocalStorage['pm_bubble_pos'] = null;
        bubbleCreateFloatingButton();

        const layer = global.document.getElementById('pm-floating-layer');
        assert.ok(layer, '宿主图层 pm-floating-layer 必须存在且挂载在 DOM');
        assert.strictEqual(layer.getAttribute('data-swipe-ignore'), 'true', '宿主图层必须标记 data-swipe-ignore');

        const btn = global.document.getElementById('pm-floating-bubble');
        assert.ok(btn, '悬浮球必须成功加入 DOM');
        assert.ok(layer.contains(btn), '悬浮球必须挂载在独立宿主图层内');
        assert.strictEqual(btn.getAttribute('data-swipe-ignore'), 'true', '悬浮球必须包含 data-swipe-ignore 防止移动端滑动手势截流');
        assert.strictEqual(btn.style.position, 'fixed', '内联样式必须包含 fixed 定位');
        assert.strictEqual(btn.style.zIndex, '2147483647', '内联层级必须置顶');
        assert.strictEqual(btn.style.background, '#ffffff', '内联背景必须为白色');
        assert.strictEqual(btn.style.color, '#2563eb', '内联图标颜色必须为系统蓝');
        assert.ok(btn.style.border.includes('#2563eb'), '内联边框必须清晰醒目');
        assert.strictEqual(btn.style.left, '0px', 'translate3d 架构下 left 固定为 0px');
        assert.strictEqual(btn.style.top, '0px', 'translate3d 架构下 top 固定为 0px');
        assert.strictEqual(btn.style.right, 'auto', 'translate3d 架构下 right 为 auto');
        assert.strictEqual(btn.style.bottom, 'auto', 'translate3d 架构下 bottom 为 auto');
        assert.strictEqual(btn.style.transform, 'translate3d(1854px, 949px, 0)', 'PC端初始默认定位到右下安全区 (1920-46-20, 1080-46-85)');

        // 2. 验证脏坐标自愈 (旧版本误记录落在左上角死区 x<=25 && y<=60 时，自动丢弃并重置回底右，且持久化写回合法安全坐标)
        layer.removeChild(btn);
        mockLocalStorage['pm_bubble_pos'] = JSON.stringify({ x: 5, y: 10 });
        bubbleCreateFloatingButton();
        const btnHealed = global.document.getElementById('pm-floating-bubble');
        assert.strictEqual(btnHealed.style.transform, 'translate3d(1854px, 949px, 0)', '检测到左上角死区脏数据时，必须自愈恢复桌面底右安全坐标');
        const healedStorage = JSON.parse(mockLocalStorage['pm_bubble_pos']);
        assert.strictEqual(healedStorage.x, 1854, '检测到脏数据自愈后，必须将修正后的安全 X 坐标写回持久化存储');
        assert.strictEqual(healedStorage.y, 949, '检测到脏数据自愈后，必须将修正后的安全 Y 坐标写回持久化存储');
        assert.strictEqual(healedStorage.side, 'right', '检测到脏数据自愈后，必须将修正后的 side 写回持久化存储');

        // 3. 验证合法自定义拖拽坐标能正常恢复
        layer.removeChild(btnHealed);
        mockLocalStorage['pm_bubble_pos'] = JSON.stringify({ x: 450, y: 350 });
        bubbleCreateFloatingButton();
        const btnCustom = global.document.getElementById('pm-floating-bubble');
        assert.strictEqual(btnCustom.style.transform, 'translate3d(450px, 350px, 0)', '合法自定义拖拽坐标正常还原');

        // 4. 验证移动端重置与安全坐标切换 (window.innerWidth <= 768)
        global.window.innerWidth = 390;
        global.window.innerHeight = 844;
        global.document.documentElement.clientWidth = 390;
        global.document.documentElement.clientHeight = 844;
        bubbleResetBubblePosition();
        assert.strictEqual(btnCustom.style.transform, 'translate3d(328px, 678px, 0)', '手机端重置后必须靠右 16px、靠底 120px，完全避开手机输入法与底栏 (390-46-16, 844-46-120)');
        assert.strictEqual(mockLocalStorage['pm_bubble_pos'], undefined, '重置后必须清除桌面坐标缓存');
        assert.strictEqual(mockLocalStorage['pm_bubble_pos_mobile'], undefined, '重置后必须清除手机坐标缓存');
    } finally {
        global.document = origDoc;
        global.window = origWin;
    }
}, 125);

test('T126: 悬浮球智能边缘吸附与静止半隐藏契约测试 (CatGod 风格抽屉拉手模式：方向感知、唤醒拉出、延时收起与配置控制)', async () => {
    const origDoc = global.document;
    const origWin = global.window;
    const domRegistry = new Map();

    const createMockDOMElement = (tagName = 'div') => {
        const styles = {};
        const attrs = {};
        const children = [];
        const classes = new Set();
        let _id = '';
        const listeners = {};
        const el = {
            tagName: tagName.toUpperCase(),
            className: '',
            title: '',
            innerHTML: '',
            offsetWidth: 46,
            offsetHeight: 46,
            isConnected: false,
            children,
            setAttribute: (k, v) => { attrs[k] = String(v); },
            getAttribute: (k) => attrs[k] || null,
            contains: (node) => children.includes(node),
            appendChild: (node) => {
                if (!children.includes(node)) children.push(node);
                node.isConnected = true;
                if (node.id) domRegistry.set(node.id, node);
                return node;
            },
            removeChild: (node) => {
                const idx = children.indexOf(node);
                if (idx !== -1) children.splice(idx, 1);
                node.isConnected = false;
                if (node.id) domRegistry.delete(node.id);
                return node;
            },
            style: {
                setProperty: (k, v) => { styles[k] = String(v); },
                getPropertyValue: (k) => styles[k] || '',
                get position() { return styles['position'] || ''; },
                set position(v) { styles['position'] = v; },
                get zIndex() { return styles['z-index'] || ''; },
                set zIndex(v) { styles['z-index'] = v; },
                get left() { return styles['left'] || ''; },
                set left(v) { styles['left'] = v; },
                get top() { return styles['top'] || ''; },
                set top(v) { styles['top'] = v; },
                get transform() { return styles['transform'] || ''; },
                set transform(v) { styles['transform'] = v; }
            },
            classList: {
                add: (...c) => c.forEach(x => classes.add(x)),
                remove: (...c) => c.forEach(x => classes.delete(x)),
                contains: (c) => classes.has(c)
            },
            addEventListener: (type, fn) => {
                if (!listeners[type]) listeners[type] = [];
                listeners[type].push(fn);
            },
            removeEventListener: (type, fn) => {
                if (listeners[type]) {
                    const idx = listeners[type].indexOf(fn);
                    if (idx !== -1) listeners[type].splice(idx, 1);
                }
            },
            dispatch: (type, event = {}) => {
                (listeners[type] || []).forEach(fn => fn(event));
            },
            getBoundingClientRect: () => ({ left: 0, top: 0, width: el.offsetWidth || 1920, height: el.offsetHeight || 1080 })
        };
        Object.defineProperty(el, 'id', {
            get: () => _id,
            set: (v) => {
                _id = v;
                if (v) domRegistry.set(v, el);
            }
        });
        return el;
    };

    const mockBody = createMockDOMElement('body');
    mockBody.isConnected = true;
    mockBody.offsetWidth = 1920;
    mockBody.offsetHeight = 1080;

    try {
        global.document = {
            documentElement: { clientWidth: 1920, clientHeight: 1080 },
            body: mockBody,
            getElementById: (id) => domRegistry.get(id) || null,
            createElement: (tag) => {
                const el = createMockDOMElement(tag);
                if (tag.toUpperCase() === 'PM-FLOATING-LAYER') {
                    el.offsetWidth = 1920;
                    el.offsetHeight = 1080;
                }
                return el;
            }
        };

        global.window = Object.assign({}, origWin, {
            innerWidth: 1920,
            innerHeight: 1080,
            document: global.document,
            localStorage: global.localStorage,
            addEventListener: () => {},
            removeEventListener: () => {}
        });
        global.window.parent = global.window;
        global.window.top = global.window;

        // 1. 初次挂载具有默认吸附侧边
        mockLocalStorage['pm_bubble_pos'] = null;
        bubbleCreateFloatingButton();
        const btn = global.document.getElementById('pm-floating-bubble');
        assert.ok(btn, '悬浮球必须创建成功');
        assert.strictEqual(btn.getAttribute('data-side'), 'right', '默认吸附方向为右侧');

        // 2. 验证唤醒功能 (wakeBubble)
        btn.classList.add('pm-resting');
        bubbleWakeBubble(btn);
        assert.strictEqual(btn.classList.contains('pm-resting'), false, '唤醒时必须移除 pm-resting');
        assert.strictEqual(btn.classList.contains('pm-wake'), true, '唤醒时必须添加 pm-wake 标记完全展开');

        // 3. 验证延时静止半隐藏 (scheduleBubbleRest)
        bubbleScheduleRest(btn, 10);
        await new Promise(r => setTimeout(r, 35));
        assert.strictEqual(btn.classList.contains('pm-resting'), true, '倒计时结束后必须进入 pm-resting 半隐藏');
        assert.strictEqual(btn.classList.contains('pm-wake'), false, '半隐藏时必须移除 pm-wake');

        // 4. 验证禁用配置 (bubbleAutoDock: false) 时绝不半隐藏
        updateSettings({ bubbleAutoDock: false });
        bubbleWakeBubble(btn);
        bubbleScheduleRest(btn, 10);
        await new Promise(r => setTimeout(r, 35));
        assert.strictEqual(btn.classList.contains('pm-resting'), false, '禁用吸附半隐藏后，必须保持常驻不隐藏');
        updateSettings({ bubbleAutoDock: true });

        // 5. 验证触控轻点单次响应灵敏度 (杜绝 pointerup 与 click 双触发抵消与长按要求)
        let clickCallbackFired = 0;
        domRegistry.delete('pm-floating-bubble');
        mockBody.children = [];
        bubbleCreateFloatingButton(() => {
            clickCallbackFired++;
        });
        const newBtn = global.document.getElementById('pm-floating-bubble');
        assert.ok(newBtn, '新创建悬浮球必须存在');

        // 模拟极短轻触 (touchdown -> touchup < 6px 位移)
        newBtn.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 });
        newBtn.dispatch('pointerup', { pointerId: 1, clientX: 101, clientY: 100 });
        assert.strictEqual(clickCallbackFired, 0, 'pointerup 阶段绝对不得重复提前触发点击');
        newBtn.dispatch('click', { stopImmediatePropagation: () => {}, preventDefault: () => {} });
        assert.strictEqual(clickCallbackFired, 1, '手指轻触点击必须精准触发且仅触发一次');

        // 模拟拖拽后松手 (touchdown -> move > 6px -> touchup)
        newBtn.dispatch('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 100, clientY: 100 });
        newBtn.dispatch('pointermove', { pointerId: 2, clientX: 200, clientY: 100 });
        newBtn.dispatch('pointerup', { pointerId: 2 });
        newBtn.dispatch('click', { stopImmediatePropagation: () => {}, preventDefault: () => {} });
        assert.strictEqual(clickCallbackFired, 1, '拖拽松手后伴生的合成 click 必须被安全屏蔽，绝不误触控制台');
    } finally {
        global.document = origDoc;
        global.window = origWin;
    }
}, 126);

test('T131: 场景外挂状态栏模板引擎与多流派预设解析契约测试 (DIY 模板 & 占位符)', () => {
    assert.ok(STATUS_BAR_DOCKS && STATUS_BAR_DOCKS.INPUT_TOP === 'input_top');
    assert.ok(STATUS_BAR_THEMES && STATUS_BAR_THEMES.GLASS === 'glass');
    assert.ok(STATUS_BAR_PRESETS && STATUS_BAR_PRESETS.RPG);

    const fullScene = {
        location: '迷雾森林营地',
        time: '深夜微雨',
        in_scene_characters: ['艾莲娜', '罗兰', '赛恩'],
        action: '围坐在篝火旁商议对策',
        tension: '暗潮涌动',
        unresolved: '树林深处传来的怪异啼哭声'
    };

    // 1. 全变量替换
    const customTemplate = '【地点】{{location}} ⌛{{time}} 👥[{{characters}}] ⚔️{{action}} ⚡{{tension}} ❓{{unresolved}}';
    const formatted = formatSceneTemplate(customTemplate, fullScene);
    assert.strictEqual(formatted, '【地点】迷雾森林营地 ⌛深夜微雨 👥[艾莲娜, 罗兰, 赛恩] ⚔️围坐在篝火旁商议对策 ⚡暗潮涌动 ❓树林深处传来的怪异啼哭声');

    // 2. 空角色与全员离场处理
    const emptyCharScene = { location: '空荡大殿', in_scene_characters: [] };
    assert.strictEqual(formatSceneTemplate('地点: {{location}} | 角色: {{characters}}', emptyCharScene), '地点: 空荡大殿 | 角色: ');

    const clearedCharScene = { location: '废墟', in_scene_characters: null };
    assert.strictEqual(formatSceneTemplate('地点: {{location}} | 角色: {{characters}}', clearedCharScene), '地点: 废墟 | 角色: 无人在场');

    // 3. 缺省字段平滑替换为空串
    const partialScene = { location: '藏书阁' };
    const resPartial = formatSceneTemplate('📍 {{location}} ｜ 🕒 {{time}} ｜ ⚔️ {{action}}', partialScene);
    assert.strictEqual(resPartial, '📍 藏书阁 ｜ 🕒  ｜ ⚔️ ');

    // 4. 四大官方玩法预设均能正常格式化
    for (const preset of Object.values(STATUS_BAR_PRESETS)) {
        const out = formatSceneTemplate(preset.template, fullScene);
        assert.ok(out && typeof out === 'string');
        assert.ok(out.includes('迷雾森林营地'), `预设 ${preset.name} 应包含地点`);
    }
}, 131);

test('T132: 场景外挂状态栏交互式 HTML 渲染与防 XSS 安全转义测试 (行内即改标记)', () => {
    const xssScene = {
        location: '<script>alert("xss")</script>',
        time: '黄昏" onfocus="alert(1)',
        in_scene_characters: ['<img src=x onerror=alert(2)>', '角色B'],
        action: '<b>正在施法</b>',
        tension: '<style>body{display:none}</style>',
        unresolved: '未知"&<>'
    };

    const tpl = '📍 {{location}} ｜ 🕒 {{time}} ｜ 👥 {{characters}} ｜ ⚔️ {{action}} ｜ ⚡ {{tension}} ｜ ❓ {{unresolved}}';
    const html = renderStatusBarHtml(tpl, xssScene);

    // 验证 XSS 标签彻底被转义，绝不允许未经转义的原始 script 或 img 标签存在
    assert.strictEqual(html.includes('<script>'), false, '严禁原样输出 script 脚本标签');
    assert.strictEqual(html.includes('&lt;script&gt;'), true, '恶意 script 标签必须被完全 HTML 实体转义');
    assert.strictEqual(html.includes('<img src=x'), false, '严禁原样输出 img onerror 标签');
    assert.strictEqual(html.includes('&lt;img src=x'), true, 'img 标签必须被安全转义');
    assert.strictEqual(html.includes('<style>'), false, 'style 标签严禁原样输出');

    // 验证行内即改元素钩子生成完整
    assert.ok(html.includes('data-field="location"'));
    assert.ok(html.includes('data-field="time"'));
    assert.ok(html.includes('data-field="characters"'));
    assert.ok(html.includes('data-field="action"'));
    assert.ok(html.includes('data-field="tension"'));
    assert.ok(html.includes('data-field="unresolved"'));
    assert.ok(html.includes('class="pm-status-token pm-token-field'));

    // 验证空字段自动带上 fallback 占位
    const emptyHtml = renderStatusBarHtml('📍 {{location}} 🕒 {{time}}', {});
    assert.ok(emptyHtml.includes('未知场景'));
    assert.ok(emptyHtml.includes('时间未定'));
}, 132);

test('T133: 酒馆原生动态宏注册与跨组件解析契约测试 (Native Macros Registry)', () => {
    const origCtx = { ...mockContext };
    try {
        const registeredMacros = {};
        mockContext.macros = {
            register: (name, def) => {
                registeredMacros[name] = def;
            }
        };
        clearStateCache();
        loadCurrentState();

        // 设定当前场景
        updateScene({
            location: '王都大圣堂',
            time: '黎明时分',
            in_scene_characters: ['教皇', '骑士长'],
            action: '举行加冕仪式',
            tension: '庄严肃穆',
            unresolved: '潜伏在人群中的刺客'
        });

        // 执行注册
        registerSceneMacros();

        // 验证 7 大原生宏全部正确注册
        const expectedMacroNames = [
            'pm_location',
            'pm_time',
            'pm_characters',
            'pm_action',
            'pm_tension',
            'pm_unresolved',
            'pm_status_line'
        ];
        for (const macroName of expectedMacroNames) {
            assert.ok(registeredMacros[macroName], `宏 {{${macroName}}} 必须成功注册`);
            assert.strictEqual(typeof registeredMacros[macroName].handler, 'function');
        }

        // 验证宏调用返回值与当前状态完全对齐
        assert.strictEqual(registeredMacros['pm_location'].handler(), '王都大圣堂');
        assert.strictEqual(registeredMacros['pm_time'].handler(), '黎明时分');
        assert.strictEqual(registeredMacros['pm_characters'].handler(), '教皇, 骑士长');
        assert.strictEqual(registeredMacros['pm_action'].handler(), '举行加冕仪式');
        assert.strictEqual(registeredMacros['pm_tension'].handler(), '庄严肃穆');
        assert.strictEqual(registeredMacros['pm_unresolved'].handler(), '潜伏在人群中的刺客');

        const statusLine = registeredMacros['pm_status_line'].handler();
        assert.ok(statusLine.includes('王都大圣堂'));
        assert.ok(statusLine.includes('黎明时分'));
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 133);

test('T134: 场景外挂状态栏全局 SDK 开放接口与响应式事件广播测试 (Dual-Mode Ecosystem)', () => {
    const origCtx = { ...mockContext };
    try {
        clearStateCache();
        loadCurrentState();

        const api = getGlobalApi();

        // 1. 验证 getStatusBarPresets 返回不可变深拷贝
        const presets = api.getStatusBarPresets();
        assert.ok(presets && presets.DEFAULT && presets.RPG && presets.GALGAME && presets.DETECTIVE);
        presets.DEFAULT.name = '篡改测试';
        assert.notStrictEqual(api.getStatusBarPresets().DEFAULT.name, '篡改测试', '外部篡改不得污染预设');

        // 2. 验证 applyStatusBarPreset 生效
        const ok = api.applyStatusBarPreset('rpg');
        assert.strictEqual(ok, true);
        assert.strictEqual(api.getSettings().statusBarTemplate, STATUS_BAR_PRESETS.RPG.template);

        // 3. 验证 formatScene
        updateScene({ location: '星界神殿', time: '纪元之初' });
        const formatted = api.formatScene('{{location}} // {{time}}');
        assert.strictEqual(formatted, '星界神殿 // 纪元之初');

        // 4. 验证 dispatchSceneUpdate 事件广播与 detail 隔离
        let capturedDetail = null;
        global.window.dispatchEvent = (customEvent) => {
            if (customEvent && customEvent.type === 'st-pm-scene-update') {
                capturedDetail = customEvent.detail;
            }
            return true;
        };

        const sceneToDispatch = { location: '秘密基地', tension: '一触即发' };
        dispatchSceneUpdate(sceneToDispatch);
        assert.ok(capturedDetail);
        assert.strictEqual(capturedDetail.location, '秘密基地');
        // 验证深拷贝隔离
        sceneToDispatch.location = '外部篡改地点';
        assert.strictEqual(capturedDetail.location, '秘密基地', '事件广播 detail 必须为隔离深拷贝');
    } finally {
        Object.assign(mockContext, origCtx);
        clearStateCache();
        loadCurrentState();
    }
}, 134);

test('T181: 准入诊断面板可渲染——复活拦截需可见且可读，无诊断时不占位', () => {
    // 空诊断：不渲染任何占位
    assert.strictEqual(renderAdmissionDiagnostics({}), '', '没有诊断时不得输出任何 HTML');
    assert.strictEqual(renderAdmissionDiagnostics({ last_digest_rejections: [], last_digest_downgrades: [] }), '',
        '空数组同样不得占位');

    // 含复活拦截：必须出现"复活拦截"标签、理由与候选摘要
    const html = renderAdmissionDiagnostics({
        last_digest_rejections: [
            {
                code: 'RESURRECT_BLOCKED',
                reason: '与已退役记忆(superseded)「码头仓库的钥匙在李四手里」相似度 82%，疑似复活旧事实',
                snippet: '码头仓库的钥匙在李四手里，他今天又去开过门'
            },
            {
                code: 'INVALID_TYPE',
                reason: '记忆类型 "dialogue_summary" 非法，拒绝入库',
                snippet: '一段被误标类型的摘要'
            }
        ],
        last_digest_downgrades: [
            { reason: '归属角色 "日向花火" 不在授权参与者名单内，已降级为共享剧情事实', snippet: '花火独自潜入' }
        ]
    });

    assert.ok(html.includes('复活拦截'), '复活拦截必须有独立标签，不能和普通拦截混为一谈');
    assert.ok(html.includes('相似度 82%'), '必须展示相似度，用户才能判断是否误伤');
    assert.ok(html.includes('码头仓库的钥匙在李四手里，他今天又去开过门'), '必须展示候选原文摘要');
    assert.ok(html.includes('权限降级'), '降级条目也要有标签');
    assert.ok(html.includes('其中复活拦截 1 条'), '汇总行需单独点出复活拦截数量');
    assert.ok(html.includes('<details>'), '诊断应折叠展示，避免常驻占用面板空间');

    // XSS 防线：候选文本里的标签必须被转义
    const xss = renderAdmissionDiagnostics({
        last_digest_rejections: [{
            code: 'RESURRECT_BLOCKED',
            reason: '测试',
            snippet: '<img src=x onerror=alert(1)>'
        }]
    });
    assert.ok(!xss.includes('<img src=x'), '候选摘要必须转义，不得注入 HTML');
}, 181);

test('T225: 模态框堆叠层级严格高于 HUD 抽屉与悬浮球，且关闭总开关时注入快照预算同步配置', () => {
    const currentFile = fileURLToPath(import.meta.url);
    const rootDir = path.resolve(path.dirname(currentFile), '../../');
    const css = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8');

    const extractZIndex = (selectorPattern, label) => {
        const m = css.match(new RegExp(selectorPattern + String.raw`[^}]*z-index:\s*(\d+)`, 's'));
        assert.ok(m, `style.css 必须为 ${label} 定义 z-index`);
        return Number(m[1]);
    };

    const zModal = extractZIndex(String.raw`\.pm-modal-backdrop\s*\{`, '.pm-modal-backdrop');
    const zDrawer = extractZIndex(String.raw`\.pm-panel-container\s*\{`, '.pm-panel-container');
    const zBubble = extractZIndex(String.raw`\.pm-floating-bubble\s*\{`, '.pm-floating-bubble');

    assert.ok(zModal > zBubble, `模态框 z-index (${zModal}) 必须严格高于悬浮球 (${zBubble})`);
    assert.ok(zBubble > zDrawer, `悬浮球 z-index (${zBubble}) 必须严格高于 HUD 抽屉 (${zDrawer})`);

    const inspJs = fs.readFileSync(path.join(rootDir, 'src/ui/modal-inspector.js'), 'utf8');
    const settingsJs = fs.readFileSync(path.join(rootDir, 'src/ui/modal-settings.js'), 'utf8');
    assert.ok(!inspJs.includes('z-index: 9999999'), 'modal-inspector.js 不应硬编码低层级内联 z-index');
    assert.ok(!settingsJs.includes('z-index: 9999999'), 'modal-settings.js 不应硬编码低层级内联 z-index');

    const origSettings = JSON.parse(JSON.stringify(getSettings()));
    try {
        updateSettings({
            enabled: false,
            maxSceneTokens: 200,
            maxTotalMemoryTokens: 650,
            extractionMode: 'sync',
            retrievalFusionMethod: 'rrf'
        });
        buildAndInjectMemoryPrompt({ dryRun: true });
        const snap = getLastInjectionSnapshot(false);
        assert.strictEqual(snap.enabled, false);
        assert.strictEqual(snap.maxSceneTokens, 200, '总开关关闭时快照也应反映配置的现场预算 200');
        assert.strictEqual(snap.maxTotalTokens, 650, '总开关关闭时快照也应反映配置的总记忆预算 650');
        assert.strictEqual(snap.mode, 'sync');
        assert.strictEqual(snap.fusionMethod, 'rrf');
    } finally {
        updateSettings(origSettings);
    }
}, 225);

test('T226: 智能自适应主题系统 (parseCssColorLuminance / detectHostDarkTheme / resolveEffectiveUiTheme)', () => {
    assert.strictEqual(DEFAULT_SETTINGS.uiTheme, UI_THEMES.AUTO);
    assert.ok(parseCssColorLuminance('#000000') === 0);
    assert.ok(parseCssColorLuminance('#ffffff') === 1);
    assert.strictEqual(parseCssColorLuminance('rgba(0, 0, 0, 0)'), null, '全透明色不应参与亮度判定');
    assert.ok(parseCssColorLuminance('rgb(226, 232, 240)') > 0.8);

    const makeMockDoc = (vars = {}, bodyBg = '', bodyColor = '') => ({
        documentElement: { getAttribute: () => null },
        body: { style: {}, classList: { contains: () => false } },
        defaultView: {
            getComputedStyle: (el) => {
                if (el === null) return null;
                if (el.getAttribute) {
                    return { getPropertyValue: (k) => vars[k] || '' };
                }
                return { backgroundColor: bodyBg, color: bodyColor };
            }
        }
    });

    const darkHostDoc = makeMockDoc({ '--SmartThemeBodyColor': '#e2e8f0', '--SmartThemeBlurTintColor': 'rgba(15, 23, 42, 0.8)' });
    const lightHostDoc = makeMockDoc({ '--SmartThemeBodyColor': '#1e293b', '--SmartThemeBlurTintColor': 'rgba(255, 255, 255, 0.9)' });

    assert.strictEqual(detectHostDarkTheme(darkHostDoc), true);
    assert.strictEqual(detectHostDarkTheme(lightHostDoc), false);
    assert.strictEqual(resolveEffectiveUiTheme(UI_THEMES.AUTO, darkHostDoc), 'dark');
    assert.strictEqual(resolveEffectiveUiTheme(UI_THEMES.AUTO, lightHostDoc), 'light');
    assert.strictEqual(resolveEffectiveUiTheme(UI_THEMES.LIGHT, darkHostDoc), 'light');
    assert.strictEqual(resolveEffectiveUiTheme(UI_THEMES.DARK, lightHostDoc), 'dark');
}, 226);

test('T227: 记忆卡片渲染升级 (400 字上限、实时计数、witness=false 徽章与 XSS 防护)', () => {
    const htmlUnseen = renderMemoryCard({
        id: 'mem_u1',
        content: '敌人秘密藏在密室 <img src=x onerror=alert(1)>',
        type: 'fact',
        scope: 'world',
        status: 'triggered',
        lifecycle: 'active',
        witness: false,
        floor: 12,
        trigger_keys: ['密室']
    });

    assert.ok(htmlUnseen.includes('maxlength="400"'), '行内编辑框上限必须放宽至 400 字');
    assert.ok(htmlUnseen.includes('pm-edit-char-count'), '必须包含实时字数统计元素');
    assert.ok(htmlUnseen.includes('pm-edit-witness-select'), '行内编辑框必须支持调整 witness 亲历状态');
    assert.ok(htmlUnseen.includes('pm-witness-unseen') && htmlUnseen.includes('data-action="toggle-witness"'), 'witness=false 必须渲染可点击未亲历徽章');
    assert.ok(htmlUnseen.includes('第12轮'), '应展示轻量发生轮次徽标');
    assert.ok(!htmlUnseen.includes('<img src=x'), 'XSS 内容必须转义');

    const htmlSeen = renderMemoryCard({
        id: 'mem_s1',
        content: '普通亲历记忆',
        type: 'fact',
        scope: 'world',
        status: 'triggered',
        lifecycle: 'active',
        witness: true
    });
    assert.ok(!htmlSeen.includes('pm-witness-unseen'), 'witness=true 时不应显示未亲历徽章');
}, 227);

test('T228: 记忆流减负与引导 (紧凑通道条、暂停一键启用条、零状态引导与默认折叠新增表单)', () => {
    const compactCalm = renderChannelStatusBanner({
        overallHealth: 'healthy',
        digest: { status: 'healthy', providerLabel: '酒馆原生 (generateRaw)', lastTraceId: 'tr_1' },
        embedding: { status: 'healthy', providerLabel: '内置本地向量 (256D)' }
    }, { compactWhenHealthy: true });
    assert.ok(compactCalm.includes('pm-channel-compact'), '健康态 compactWhenHealthy=true 应收敛为单行条');

    const expandedDegraded = renderChannelStatusBanner({
        overallHealth: 'degraded',
        digest: { status: 'degraded', providerLabel: '酒馆原生 (generateRaw)', fallbackReason: '降级原因', canRetry: true, lastTraceId: 'tr_2' },
        embedding: { status: 'healthy', providerLabel: '内置本地向量 (256D)' }
    }, { compactWhenHealthy: true });
    assert.ok(!expandedDegraded.includes('pm-channel-compact'), '降级/异常态即使在记忆流也必须完整展开并展示重试按钮');
    assert.ok(expandedDegraded.includes('pm-btn-retry-digest'));

    const disabledHtml = renderMemoriesTab({
        c: { chat: [] },
        state: { memories: [] },
        settings: { ...DEFAULT_SETTINGS, enabled: false }
    });
    assert.ok(disabledHtml.includes('id="pm-disabled-banner"') && disabledHtml.includes('id="pm-btn-quick-enable"'), '总开关关闭时必须在顶部提供一键启用条');
    assert.ok(disabledHtml.includes('id="pm-toggle-quick-add-btn"') && !disabledHtml.includes('id="pm-add-mem-btn"'), '手动新增表单默认应折叠以减少首屏视觉噪音');

    const emptyEnabledHtml = renderMemoriesTab({
        c: { chat: [] },
        state: { memories: [] },
        settings: { ...DEFAULT_SETTINGS, enabled: true }
    });
    assert.ok(emptyEnabledHtml.includes('pm-empty-onboarding') && emptyEnabledHtml.includes('pm-empty-digest-btn'), '启用且空库时应提供可执行新手引导');
}, 228);

test('T229: HUD 顶栏标签、暗夜模式 CSS 变量与状态栏皮肤快捷键契约', () => {
    const currentFile = fileURLToPath(import.meta.url);
    const rootDir = path.resolve(path.dirname(currentFile), '../../');
    const css = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8');
    const uiJs = fs.readFileSync(path.join(rootDir, 'src/ui.js'), 'utf8');
    const statusbarJs = fs.readFileSync(path.join(rootDir, 'src/ui/statusbar.js'), 'utf8');
    const traceModalJs = fs.readFileSync(path.join(rootDir, 'src/ui/modal-trace.js'), 'utf8');

    assert.ok(css.includes('[data-pm-theme="dark"]'), 'style.css 必须包含暗夜深色模式规则');
    assert.ok(uiJs.includes('pm-theme-toggle-btn') && uiJs.includes('图谱') && uiJs.includes('透视') && uiJs.includes('提炼'), 'HUD 顶栏必须包含图谱/透视/提炼短字标签与主题切换按钮');
    assert.ok(uiJs.includes('__pmEscBound'), 'ui.js 必须注册去重的 Esc 关闭快捷键');
    assert.ok(statusbarJs.includes('pm-status-theme-btn'), '状态栏必须包含皮肤切换按钮');
    assert.ok(!traceModalJs.includes("zIndex = '9999999'"), 'modal-trace.js 不应硬编码 9999999 覆盖 CSS 堆叠层级');
}, 229);

test('T230: HUD 减负与留白重排契约（无嵌套记忆盒、默认折叠管理工具、设置单行摘要与清爽顶栏）', () => {
    const currentFile = fileURLToPath(import.meta.url);
    const rootDir = path.resolve(path.dirname(currentFile), '../../');
    const uiJs = fs.readFileSync(path.join(rootDir, 'src/ui.js'), 'utf8');

    assert.ok(!uiJs.includes('rev.<b>'), 'HUD 顶栏不应暴露内部 revision 计数');
    assert.ok(uiJs.includes('pm-count-pill'), 'HUD 顶栏应保留轻量化数量胶囊');

    const memHtml = renderMemoriesTab({
        c: { chat: [] },
        state: {
            memories: [
                { id: 'm_t230', content: '线索卡片', type: 'fact', scope: 'world', status: 'triggered', lifecycle: 'active' }
            ]
        },
        settings: { ...DEFAULT_SETTINGS, enabled: true }
    });
    assert.ok(memHtml.includes('pm-mem-section'), '记忆列表应使用无框 pm-mem-section 容器');
    assert.ok(!memHtml.includes('pm-section-card'), '记忆列表不得再包裹外层 pm-section-card 造成框中套框');
    assert.ok(memHtml.includes('id="pm-toggle-manage-btn"'), '记忆列表必须提供管理折叠按钮');
    assert.ok(memHtml.includes('id="pm-stat-token-inspect"'), '单行统计条必须保留即时注入透视入口');
    assert.ok(!memHtml.includes('pm-manage-drawer'), '管理抽屉默认应处于折叠状态');

    const settingsHtml = renderSettingsTab({
        settings: { ...DEFAULT_SETTINGS, enabled: true }
    });
    assert.ok(settingsHtml.includes('pm-param-summary'), '设置页必须提供单行参数摘要条');
    assert.ok(settingsHtml.includes('pm-gameplay-pill'), '设置页必须保留流派一键预设');
    assert.ok(settingsHtml.includes('pm-theme-seg'), '设置页必须保留 3 段式主题开关');
    assert.ok(settingsHtml.includes('id="pm-open-advanced-modal-btn"'), '设置页必须保留高级参数弹窗入口');
    assert.ok(!settingsHtml.includes('自适应节律') && !settingsHtml.includes('长期演进维护'), '设置页不应保留冗余的 4 宫格宣传卡片');

    const sceneHtml = renderSceneTab({
        scene: { location: '王城广场', in_scene_characters: ['玩家'] },
        settings: { ...DEFAULT_SETTINGS }
    });
    assert.ok(sceneHtml.includes('id="pm-scene-max-tokens"'), '现场页必须保留快照 Token 预算设置');
    assert.ok(sceneHtml.includes('id="pm-rollback-scene-btn"') && sceneHtml.includes('id="pm-toggle-scene-history-btn"'), '现场页必须保留历史回滚与时光机开关');
    assert.ok(sceneHtml.includes('id="pm-save-scene-btn"'), '现场页必须保留保存按钮');
    assert.ok(!sceneHtml.includes('border: 1px dashed #bfdbfe'), '现场页不应再使用虚线蓝框嵌套预算设置');
}, 230);
