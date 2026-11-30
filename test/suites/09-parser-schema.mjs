/**
 * 测试套件: parser —— 文本清洗 / JSON 容错 / Schema 准入
 * 被测模块: src/parser.js + src/schema.js
 * 覆盖用例: 8 项 —— T34, T44, T48, T53, T56, T96, T97, T107
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { normalizeAndValidateMemory, validateMemoryAcl } from '../../src/acl.js';
import { MEMORY_LIFECYCLE, MEMORY_STATUS } from '../../src/config.js';
import { validateConsolidatedPayload as consolidatorValidatePayload } from '../../src/consolidator.js';
import { cleanAndParseJson, isQuietDigestPayload, MODEL_ALLOWED_LIFECYCLES, repairTruncatedJson, sanitizeTriggerKeys, stripThinkingTags, unwrapJsonPayload, validateConsolidatedPayload, validateExtractedPayload } from '../../src/extractor.js';
import { cleanAndParseJson as parserCleanAndParseJson, isQuietDigestPayload as parserIsQuietDigestPayload, repairTruncatedJson as parserRepairTruncatedJson, stripThinkingTags as parserStripThinkingTags, unwrapJsonPayload as parserUnwrapJsonPayload } from '../../src/parser.js';
import { MODEL_ALLOWED_LIFECYCLES as schemaModelAllowedLifecycles, sanitizeTriggerKeys as schemaSanitizeTriggerKeys, validateConsolidatedPayload as schemaValidateConsolidatedPayload, validateExtractedPayload as schemaValidateExtractedPayload } from '../../src/schema.js';
import { updateSettings } from '../../src/state.js';

useSuite('parser');

test('T34: validateExtractedPayload 严格校验并净化 lorebook_ref (过滤原型污染与非法字段)', () => {
    const rawPayload = {
        scene: { location: '阿瓦隆' },
        new_memories: [
            {
                type: 'fact',
                content: '主角拔出了断钢圣剑',
                trigger_keys: ['圣剑'],
                scope: 'world',
                lorebook_ref: {
                    entry_uid: 1,
                    entry_name: '断钢圣剑',
                    book: '世界书A',
                    __proto__: { evil: true }
                }
            },
            {
                type: 'fact',
                content: '普通对话琐事',
                trigger_keys: ['天气'],
                scope: 'world',
                lorebook_ref: null
            },
            {
                type: 'fact',
                content: '带畸形关联的记忆',
                trigger_keys: ['测试'],
                scope: 'world',
                lorebook_ref: {
                    entry_uid: 'invalid_not_number',
                    entry_name: '   '
                }
            }
        ]
    };

    const validated = validateExtractedPayload(rawPayload, [], new Set(['User', '角色A']));
    assert(validated, '校验应成功通过');
    assert.strictEqual(validated.new_memories.length, 3);

    const m1 = validated.new_memories[0];
    assert(m1.lorebook_ref, '合法条目保留 lorebook_ref');
    assert.strictEqual(m1.lorebook_ref.entry_uid, 1);
    assert.strictEqual(m1.lorebook_ref.entry_name, '断钢圣剑');
    assert.strictEqual(m1.lorebook_ref.book, '世界书A');
    assert.strictEqual(m1.lorebook_ref.evil, undefined, '严禁原型污染');

    const m2 = validated.new_memories[1];
    assert.strictEqual(m2.lorebook_ref, null, '未提供关联的应为 null');

    const m3 = validated.new_memories[2];
    assert.strictEqual(m3.lorebook_ref, null, '畸形或空条目关联应被清洗为 null');
}, 34);

test('T44: cleanAndParseJson 与 repairTruncatedJson 能自愈因 Token 耗尽被腰斩截断的 JSON 并成功解包', () => {
    // 场景 1: 在字符串中间因 Token 耗尽被腰斩
    const truncatedString = '{"scene": {"location": "破庙遗迹"}, "new_memories": [{"type": "fact", "content": "张三在二十年前曾受过重伤';
    const repaired1 = cleanAndParseJson(truncatedString);
    assert.ok(repaired1, '应成功修复并解析截断字符串');
    assert.strictEqual(repaired1.scene.location, '破庙遗迹');
    assert.strictEqual(repaired1.new_memories[0].content, '张三在二十年前曾受过重伤');

    // 场景 2: 在数组或对象键处被腰斩 (悬空逗号与键名)
    const truncatedKey = '{"scene": {"location": "古道"}, "new_memories": [{"type": "fact", "content": "队伍已出发", "trigger_';
    const repaired2 = cleanAndParseJson(truncatedKey);
    assert.ok(repaired2, '应成功修复带悬空键名的截断 JSON');
    assert.strictEqual(repaired2.scene.location, '古道');
    assert.strictEqual(repaired2.new_memories[0].content, '队伍已出发');

    // 场景 3: 外层被 API 包装加壳 (如 { data: { ... } })
    const wrappedJson = {
        data: {
            scene: { location: '王府正厅' },
            new_memories: [{ type: 'fact', content: '王爷下达了封城令', scope: 'world' }]
        }
    };
    const unwrapped = unwrapJsonPayload(wrappedJson);
    assert.strictEqual(unwrapped.scene.location, '王府正厅');
    const validated = validateExtractedPayload(wrappedJson, [], new Set());
    assert.ok(validated, 'validateExtractedPayload 应能自动解包外层 data');
    assert.strictEqual(validated.scene.location, '王府正厅');
    assert.strictEqual(validated.new_memories[0].content, '王爷下达了封城令');
}, 44);

test('T48: repairTruncatedJson 能正确修复首属性截断 (无前置逗号) 的残缺 JSON', () => {
    const testCases = [
        '{"loc',
        '{"scene": {"loc',
        '{"scene": {"location": "客栈"}, "new_memories": [{"cont',
        '{"scene": {"location": "客栈"}, "new_memories": [{"content": "测试", "type": "fact"}, {"con'
    ];
    for (const tc of testCases) {
        const repaired = repairTruncatedJson(tc);
        assert.ok(repaired, `应返回修复后的 JSON: ${tc}`);
        let parsed = null;
        assert.doesNotThrow(() => {
            parsed = JSON.parse(repaired);
        }, `修复后的 JSON 必须能被标准 JSON.parse 解析: ${repaired}`);
        assert.ok(parsed && typeof parsed === 'object');
    }
}, 48);

test('T53: validateExtractedPayload 遵循用户配置的 maxSceneTokens 与 maxTotalMemoryTokens 动态放宽长度截断', () => {
    // 配置较高的预算
    updateSettings({ maxSceneTokens: 400, maxTotalMemoryTokens: 1200 });

    const longAction = '两人在暴雨中的驿站内相对而坐，烛火随狂风剧烈摇曳。角色A缓缓放下手中满是裂痕的青瓷茶盏，眼神中满是警惕与试探，而角色B则不动声色地将左手按在腰间暗藏的短匕之上，窗外的惊雷骤然撕裂夜空，气氛紧绷到了极点。';
    const longContent = '在暴雨之夜的青石驿站中，角色A与角色B达成了暂时休战的约定，承诺在天亮前互不拔刀，但双方依然各自防备。';

    const raw = {
        scene: {
            location: '青石山下的荒僻驿站内堂',
            time: '子夜暴雨',
            action: longAction,
            tension: '表面平和，杀机暗涌',
            unresolved: '茶水中是否被下了蒙汗药'
        },
        new_memories: [
            {
                type: 'statement',
                content: longContent,
                trigger_keys: ['休战', '驿站'],
                scope: 'world'
            }
        ]
    };

    const res = validateExtractedPayload(raw, []);
    assert.ok(res, '应解析通过');
    assert.strictEqual(res.scene.action, longAction, '400 Token 预算下长动作描述不应被 150 字符硬截断');
    assert.strictEqual(res.new_memories[0].content, longContent, '1200 Token 预算下长记忆正文不应被 100 字符硬截断');

    // 还原默认设置
    updateSettings({ maxSceneTokens: 150, maxTotalMemoryTokens: 450 });
}, 53);

test('T56: 思考型模型 (<think>) 深度清洗、未闭合思考标签自愈与多类型思维链免疫', () => {
    // 场景 1: 标准完整闭合思考链 <think>...</think>
    const r1Output = `
<think>
用户想要从对话中提取关键情境。
当前发生的事件是：双方在聚宝阁进行了灵石交割。
地点：聚宝阁内堂。
动作：李四将储物袋递给张三。
</think>
\`\`\`json
{
  "scene": {
"location": "聚宝阁内堂",
"action": "李四将装有五千灵石的储物袋递给张三"
  },
  "new_memories": [
{
  "type": "fact",
  "content": "李四在聚宝阁向张三交付了五千灵石",
  "scope": "world"
}
  ]
}
\`\`\`
`;
    const p1 = cleanAndParseJson(r1Output);
    assert.ok(p1, '闭合的 <think> 思维链应被干净剥离并成功解析 JSON');
    assert.strictEqual(p1.scene.location, '聚宝阁内堂');
    assert.strictEqual(p1.new_memories[0].content, '李四在聚宝阁向张三交付了五千灵石');

    // 场景 2: 未闭合的 <think> 标签（因 Token 紧张或截断未输出 </think>，但已输出了 JSON 起始）
    const unclosedThinkOutput = `
<think>
正在分析对话...
这里需要更新现场快照和新增事实。
{
  "scene": {
"location": "落日森林外围",
"action": "三人背靠背警惕着周围林中的异响"
  }
}
`;
    const p2 = cleanAndParseJson(unclosedThinkOutput);
    assert.ok(p2, '未闭合的 <think> 标签应智能定位 JSON 起始，绝不吞没后续合法数据');
    assert.strictEqual(p2.scene.location, '落日森林外围');

    // 场景 3: 包含 [Thinking Process: ...] 与 \`\`\`thought ... \`\`\` 的变种
    const variantOutput = `
[Thinking Process: Step 1 extract entities. Step 2 format JSON.]
\`\`\`thought
Intermediate analysis details...
\`\`\`
{
  "scene": {
"action": "双方在城门前依依惜别"
  }
}
`;
    const p3 = cleanAndParseJson(variantOutput);
    assert.ok(p3, '多变种思考标记应被完全过滤');
    assert.strictEqual(p3.scene.action, '双方在城门前依依惜别');
}, 56);

test('T96: 文本清洗与容错 JSON 解析解耦契约与容错极限测试 (src/parser.js ↔ src/extractor.js)', () => {
    // 1. 同源引用契约验证 (extractor.js 透明重导出必须严格全等于 parser.js 对应导出)
    assert.strictEqual(cleanAndParseJson, parserCleanAndParseJson, 'cleanAndParseJson 必须同源全等');
    assert.strictEqual(stripThinkingTags, parserStripThinkingTags, 'stripThinkingTags 必须同源全等');
    assert.strictEqual(repairTruncatedJson, parserRepairTruncatedJson, 'repairTruncatedJson 必须同源全等');
    assert.strictEqual(unwrapJsonPayload, parserUnwrapJsonPayload, 'unwrapJsonPayload 必须同源全等');
    assert.strictEqual(isQuietDigestPayload, parserIsQuietDigestPayload, 'isQuietDigestPayload 必须同源全等');

    // 2. 思维链深度清洗器极限边界测试 (stripThinkingTags)
    // 2.1 标准闭合标签清洗
    const thought1 = '<think>\nHere is the complex thought process\nStep 1... Step 2...\n</think>```json\n{"scene": {"location": "密室"}}\n```';
    assert.ok(!parserStripThinkingTags(thought1).includes('<think>'), 'stripThinkingTags 必须剥离 <think> 标签');
    assert.ok(!parserStripThinkingTags(thought1).includes('complex thought process'), 'stripThinkingTags 必须剥离思考内容');
    assert.ok(parserStripThinkingTags(thought1).includes('```json'), 'stripThinkingTags 必须保留代码块');

    // 2.2 多种标签变体 (<thought>, <thinking>, [Thinking Process: ...], ```thought ... ```)
    const thoughtVariants = [
        '<thought>internal monologue</thought>{"key":"val"}',
        '<thinking>analyzing current situation</thinking>{"key":"val"}',
        '```thought\nplanning next moves\n```\n{"key":"val"}',
        '[Thinking Process: 评估历史与在场人物] {"key":"val"}'
    ];
    for (const variant of thoughtVariants) {
        const stripped = parserStripThinkingTags(variant);
        assert.ok(!stripped.includes('internal') && !stripped.includes('analyzing') && !stripped.includes('planning') && !stripped.includes('评估历史'), '必须剥除变体思考内容');
        assert.ok(stripped.includes('{"key":"val"}') || stripped.includes('{"key": "val"}'), '必须保留有效主体');
    }

    // 2.3 未闭合思考标签但后接合法 JSON / 代码块
    const unclosedWithJson = '<think>\nThinking and token ran low but starts outputting:\n```json\n{"scene": {"location": "后花园"}}\n```';
    const strippedUnclosed = parserStripThinkingTags(unclosedWithJson);
    assert.ok(!strippedUnclosed.includes('<think>'), '未闭合思考标签必须被截断剥除');
    assert.ok(strippedUnclosed.startsWith('```json'), '未闭合思考后必须精准定位 JSON 起始');

    // 2.4 未闭合且完全没有有效 JSON 起始
    const unclosedNoJson = '<think>\nJust rambling thoughts without any json following...';
    assert.strictEqual(parserStripThinkingTags(unclosedNoJson), '', '无有效 JSON 的未闭合思考标签应整体剥除');

    // 3. 断尾截断逆序栈修复引擎 (repairTruncatedJson)
    // 3.1 键名未输入完毕截断
    const cutKey = '{"scene": {"location": "汴京御街", "incom';
    const repairedKey = parserRepairTruncatedJson(cutKey);
    assert.doesNotThrow(() => JSON.parse(repairedKey), '修补后的 JSON 必须可被标准 JSON.parse 解析');
    const parsedKeyObj = JSON.parse(repairedKey);
    assert.strictEqual(parsedKeyObj.scene.location, '汴京御街');

    // 3.2 字符串值截断
    const cutString = '{"scene": {"location": "醉仙楼", "action": "独自倚';
    const repairedStr = parserRepairTruncatedJson(cutString);
    const parsedStrObj = JSON.parse(repairedStr);
    assert.strictEqual(parsedStrObj.scene.location, '醉仙楼');
    assert.strictEqual(parsedStrObj.scene.action, '独自倚');

    // 3.3 数组与对象多层嵌套末尾截断 (带悬空逗号与不完整对象)
    // 场景 A: 第二个对象已有部分有效属性，结尾悬空逗号 -> 成功挽回第二个对象的已有属性
    const cutArrayA = '{"new_memories": [{"type": "fact", "content": "城门已关"}, {"type": "todo", ';
    const repairedArrA = parserRepairTruncatedJson(cutArrayA);
    const parsedArrObjA = JSON.parse(repairedArrA);
    assert.strictEqual(parsedArrObjA.new_memories.length, 2);
    assert.strictEqual(parsedArrObjA.new_memories[0].content, '城门已关');
    assert.strictEqual(parsedArrObjA.new_memories[1].type, 'todo');

    // 场景 B: 第二个对象仅输入了残缺首键 -> 安全剔除残缺首键，保留前序完整元素与安全闭合对象
    const cutArrayB = '{"new_memories": [{"type": "fact", "content": "城门已关"}, {"incom';
    const repairedArrB = parserRepairTruncatedJson(cutArrayB);
    const parsedArrObjB = JSON.parse(repairedArrB);
    assert.strictEqual(parsedArrObjB.new_memories.length, 2);
    assert.strictEqual(parsedArrObjB.new_memories[0].content, '城门已关');
    assert.deepStrictEqual(parsedArrObjB.new_memories[1], {});

    // 4. 顶层包装解包器 (unwrapJsonPayload)
    assert.strictEqual(parserUnwrapJsonPayload(null), null);
    assert.strictEqual(parserUnwrapJsonPayload('string'), 'string');
    const wrapped1 = { data: { scene: { location: '江夏' } } };
    assert.strictEqual(parserUnwrapJsonPayload(wrapped1).scene.location, '江夏');
    const wrapped2 = { response: { new_memories: [{ id: 'm1' }] } };
    assert.strictEqual(parserUnwrapJsonPayload(wrapped2).new_memories[0].id, 'm1');
    const unwrappedDirect = { scene: { location: '汉口' } };
    assert.strictEqual(parserUnwrapJsonPayload(unwrappedDirect), unwrappedDirect);

    // 5. 静默提炼判定 (isQuietDigestPayload)
    assert.strictEqual(parserIsQuietDigestPayload(null), false);
    assert.strictEqual(parserIsQuietDigestPayload({ summary: '闲聊平稳，无新事实沉淀', new_memories: [] }), true);
    assert.strictEqual(parserIsQuietDigestPayload({ status: 'no_change' }), true);
    assert.strictEqual(parserIsQuietDigestPayload({ no_change: true }), true);
    assert.strictEqual(parserIsQuietDigestPayload({ scene: null, new_memories: [] }), true);
    assert.strictEqual(parserIsQuietDigestPayload({ new_memories: [{ content: '发生了大事' }] }), false);

    // 6. 端到端 cleanAndParseJson 全链路容错集成测试
    const rawDeepSeekOutput = `
<think>
分析本轮对话：
- 角色A与玩家在演武场切磋完毕
- 暂时没有新的世界事实更新
</think>
\`\`\`json
{
"scene": {
    "location": "城东演武场",
    "action": "收剑入鞘，互致敬意"
},
"summary": "演武比试和平收场",
"new_memories": [
    {
        "type": "fact",
        "scope": "character",
        "character": "角色A",
        "content": "与玩家在城东演武场进行了剑术切磋",
        "significance": 2,
    },
]
}
\`\`\`
`;
    const parsed = parserCleanAndParseJson(rawDeepSeekOutput);
    assert(parsed, 'cleanAndParseJson 必须能成功解析带思维链与末尾尾随逗号的 JSON');
    assert.strictEqual(parsed.scene.location, '城东演武场');
    assert.strictEqual(parsed.new_memories.length, 1);
    assert.strictEqual(parsed.new_memories[0].content, '与玩家在城东演武场进行了剑术切磋');
}, 96);

test('T97: 数据模式校验与防线准入网关解耦契约与极端边界测试 (src/schema.js ↔ src/extractor.js ↔ src/consolidator.js)', () => {
    // 1. 同源引用契约验证 (extractor.js 与 consolidator.js 透明重导出必须严格全等于 schema.js 对应导出)
    assert.strictEqual(validateExtractedPayload, schemaValidateExtractedPayload, 'validateExtractedPayload 必须同源全等');
    assert.strictEqual(validateConsolidatedPayload, schemaValidateConsolidatedPayload, 'validateConsolidatedPayload (extractor) 必须同源全等');
    assert.strictEqual(consolidatorValidatePayload, schemaValidateConsolidatedPayload, 'validateConsolidatedPayload (consolidator) 必须同源全等');
    assert.strictEqual(sanitizeTriggerKeys, schemaSanitizeTriggerKeys, 'sanitizeTriggerKeys 必须同源全等');
    assert.strictEqual(MODEL_ALLOWED_LIFECYCLES, schemaModelAllowedLifecycles, 'MODEL_ALLOWED_LIFECYCLES 必须同源全等');

    // 2. validateExtractedPayload 拒绝型门禁极限测试
    // 2.1 根节点非对象拒绝
    assert.strictEqual(schemaValidateExtractedPayload(null), null);
    assert.strictEqual(schemaValidateExtractedPayload('not an object'), null);
    assert.strictEqual(schemaValidateExtractedPayload([1, 2, 3]), null);

    // 2.2 缺少三大核心字段整包拒绝
    assert.strictEqual(schemaValidateExtractedPayload({ other_field: 'nothing' }), null);

    // 2.3 非纯字符串字段防御 (防止隐式 toString 导致 [object Object])
    const rawWithEvilObject = {
        scene: {
            location: { evil: 'object' },
            action: '正常动作描述',
            in_scene_characters: ['角色A', 123, null, '角色B']
        }
    };
    const sanitizedEvil = schemaValidateExtractedPayload(rawWithEvilObject);
    assert(sanitizedEvil, '包含有效 action 的 payload 必须被接收');
    assert.strictEqual(sanitizedEvil.scene.location, undefined, '非字符串 location 必须被剔除防 [object Object]');
    assert.strictEqual(sanitizedEvil.scene.action, '正常动作描述');
    assert.deepStrictEqual(sanitizedEvil.scene.in_scene_characters, ['角色A', '角色B'], '非字符串角色必须被过滤');

    // 2.4 清空语义支持 (空串与空数组保留，null 角色保留)
    const clearPayload = {
        scene: {
            location: '主城',
            action: '',
            tension: '',
            unresolved: '',
            in_scene_characters: []
        }
    };
    const sanitizedClear = schemaValidateExtractedPayload(clearPayload);
    assert.strictEqual(sanitizedClear.scene.action, '');
    assert.strictEqual(sanitizedClear.scene.tension, '');
    assert.deepStrictEqual(sanitizedClear.scene.in_scene_characters, []);

    // 2.5 lifecycle_updates 拦截模型激活 active 与不存在的 ID
    const fakeMemories = [{ id: 'mem-001', lifecycle: 'active' }];
    const updatePayload = {
        lifecycle_updates: [
            { id: 'mem-001', lifecycle: 'active' }, // 企图激活 -> 必须被拒绝
            { id: 'mem-001', lifecycle: 'completed' }, // 合法终态 -> 必须被采纳
            { id: 'mem-not-exist', lifecycle: 'superseded' } // 不存在 ID -> 必须丢弃
        ]
    };
    const sanitizedUpdates = schemaValidateExtractedPayload(updatePayload, fakeMemories);
    assert.strictEqual(sanitizedUpdates.lifecycle_updates.length, 1);
    assert.strictEqual(sanitizedUpdates.lifecycle_updates[0].id, 'mem-001');
    assert.strictEqual(sanitizedUpdates.lifecycle_updates[0].lifecycle, 'completed');

    // 3. validateConsolidatedPayload 归并边界守卫测试
    const sourceMems = [
        { id: 'm1', type: 'fact', scope: 'character', character: '角色A', known_by: [], lifecycle: 'active', status: 'triggered' },
        { id: 'm2', type: 'fact', scope: 'character', character: '角色A', known_by: [], lifecycle: 'active', status: 'triggered' },
        { id: 'm3_other', type: 'fact', scope: 'character', character: '角色B', known_by: [], lifecycle: 'active', status: 'triggered' }
    ];

    // 3.1 跨角色拼凑归并尝试 -> 必须坚决拦截
    const crossCharPayload = {
        consolidated: [
            {
                content: '跨角色试图归并',
                type: 'fact',
                scope: 'character',
                supersedes: ['m1', 'm3_other']
            }
        ]
    };
    assert.strictEqual(schemaValidateConsolidatedPayload(crossCharPayload, sourceMems), null, '跨角色拼凑归并必须返回 null');

    // 3.2 归并少于 2 条 -> 必须拦截
    const singleSupersede = {
        consolidated: [
            {
                content: '只替代1条记忆',
                type: 'fact',
                scope: 'character',
                supersedes: ['m1']
            }
        ]
    };
    assert.strictEqual(schemaValidateConsolidatedPayload(singleSupersede, sourceMems), null);

    // 3.3 正常归并 -> 必须成功生成有效条目
    const goodConsolidated = {
        consolidated: [
            {
                content: '角色A在多次探索中掌握了秘术全篇',
                type: 'fact',
                scope: 'character',
                trigger_keys: ['秘术', '你', '探索'],
                supersedes: ['m1', 'm2']
            }
        ]
    };
    const goodRes = schemaValidateConsolidatedPayload(goodConsolidated, sourceMems, new Set(['玩家', '角色A']));
    assert(goodRes, '合法归并必须校验通过');
    assert.strictEqual(goodRes.consolidated.length, 1);
    assert.strictEqual(goodRes.consolidated[0].character, '角色A');
    assert.deepStrictEqual(goodRes.consolidated[0].supersedes, ['m1', 'm2']);
    assert.ok(!goodRes.consolidated[0].trigger_keys.includes('你'), '触发词停用词必须被自动清洗');

    // 4. sanitizeTriggerKeys 过滤边界测试
    assert.deepStrictEqual(schemaSanitizeTriggerKeys(null), []);
    assert.deepStrictEqual(schemaSanitizeTriggerKeys('not an array'), []);
    const testKeys = ['你', '我', '一个词汇太长了超过十五个字符将被丢弃', 'a', '有效词汇一', '有效词汇二', '超长词汇超过十五个字符将被无情剔除', '有效词汇三', '有效词汇四', '有效词汇五', '有效词汇六'];
    const sanitized = schemaSanitizeTriggerKeys(testKeys);
    assert.ok(!sanitized.includes('你') && !sanitized.includes('我'));
    assert.ok(!sanitized.includes('a'));
    assert.ok(!sanitized.includes('一个词汇太长了超过十五个字符将被丢弃'));
    assert.ok(sanitized.length <= 5, '最多保留 5 个有效触发词');
    assert.strictEqual(sanitized[0], '有效词汇一');
}, 97);

test('T107: 统一 Schema 拒绝策略与数据准入安全测试 (非法归并类型拒绝、缺失参与者受限归并拒绝、非法生命周期/状态拒绝)', () => {
    // 1. 归并类型非法时直接丢弃，严禁静默降级为 fact
    const m1 = { id: 'm-01', content: '记忆1', type: 'fact', scope: 'world', lifecycle: 'active', status: 'triggered' };
    const m2 = { id: 'm-02', content: '记忆2', type: 'fact', scope: 'world', lifecycle: 'active', status: 'triggered' };
    const badTypePayload = {
        consolidated: [
            {
                content: '非法类型的归并记忆',
                type: 'unrecognized_magic_type', // 非法类型
                scope: 'world',
                supersedes: ['m-01', 'm-02']
            }
        ]
    };
    const validatedBadType = validateConsolidatedPayload(badTypePayload, [m1, m2], ['角色A']);
    assert.strictEqual(validatedBadType, null, '非法类型的归并条目必须被整条拦截丢弃，严禁降级为 fact');

    // 2. 缺失可信参与者名单时，受限范围 (character/shared) 归并必须 Fail-Closed 拒绝
    const charM1 = { id: 'cm-01', content: '私密1', type: 'fact', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered' };
    const charM2 = { id: 'cm-02', content: '私密2', type: 'fact', scope: 'character', character: '角色A', lifecycle: 'active', status: 'triggered' };
    const charConsolidatePayload = {
        consolidated: [
            {
                content: '归并后的私密记忆',
                type: 'fact',
                scope: 'character',
                character: '角色A',
                supersedes: ['cm-01', 'cm-02']
            }
        ]
    };
    // 传入 null 参与者名单且上下文无有效参与者时
    const origCtx = mockContext;
    mockContext = null;
    try {
        const noPartRes = validateConsolidatedPayload(charConsolidatePayload, [charM1, charM2], null);
        assert.strictEqual(noPartRes, null, '无法取得权威参与者名单时，受限记忆归并必须被 Fail-Closed 拦截');
    } finally {
        mockContext = origCtx;
    }

    // 3. validateMemoryAcl 底层网关在完全缺失参与者时对受限范围的 Fail-Closed 拦截
    const aclNoPartPriv = validateMemoryAcl({ scope: 'character', character: '角色A' }, null, { context: null });
    assert.strictEqual(aclNoPartPriv.allowed, false, '缺失参与者名单时私密记忆必须被 ACL 坚决拦截');
    assert.strictEqual(aclNoPartPriv.code, 'MISSING_PARTICIPANTS');

    const aclNoPartShared = validateMemoryAcl({ scope: 'shared', known_by: ['角色A'] }, null, { context: null });
    assert.strictEqual(aclNoPartShared.allowed, false, '缺失参与者名单时共享记忆必须被 ACL 坚决拦截');
    assert.strictEqual(aclNoPartShared.code, 'MISSING_PARTICIPANTS');

    const aclNoPartWorld = validateMemoryAcl({ scope: 'world' }, null, { context: null });
    assert.strictEqual(aclNoPartWorld.allowed, true, '全域世界常识即便缺失参与者名单也允许准入');

    // 4. normalizeAndValidateMemory 对显式非法 lifecycle 与 status 的拒绝性验证
    const badLifecycleRes = normalizeAndValidateMemory({
        content: '测试非法生命周期',
        type: 'fact',
        scope: 'world',
        lifecycle: 'totally_invalid_lifecycle'
    });
    assert.strictEqual(badLifecycleRes.valid, false, '显式提供非法 lifecycle 必须拒绝入库');
    assert.ok(badLifecycleRes.reason.includes('生命周期') && badLifecycleRes.reason.includes('非法'));

    const badStatusRes = normalizeAndValidateMemory({
        content: '测试非法状态',
        type: 'fact',
        scope: 'world',
        status: 'unsupported_status_xxx'
    });
    assert.strictEqual(badStatusRes.valid, false, '显式提供非法 status 必须拒绝入库');
    assert.ok(badStatusRes.reason.includes('状态') && badStatusRes.reason.includes('非法'));

    // 5. 缺省字段时正确赋予规范化默认值
    const defaultNormRes = normalizeAndValidateMemory({
        content: '测试缺省字段规范化',
        type: 'fact',
        scope: 'world'
    });
    assert.strictEqual(defaultNormRes.valid, true, '缺省字段时应成功准入');
    assert.strictEqual(defaultNormRes.memory.lifecycle, MEMORY_LIFECYCLE.ACTIVE, '缺省 lifecycle 应默认赋值为 active');
    assert.strictEqual(defaultNormRes.memory.status, MEMORY_STATUS.TRIGGERED, '缺省 status 应默认赋值为 triggered');
}, 107);
