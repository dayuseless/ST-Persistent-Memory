import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { test, testAsync, useSuite } from '../harness.mjs';
import { MODULE_NAME as K } from '../../src/config.js';
import { armChapters, inspectChapter, chapterEvidence } from '../../src/chapter-coop.js';
import { createChapterObserver, createChapterWake } from '../../src/chapter-observer.js';
import { collectEvents } from '../../src/event-projection.js';
import { filterMemoriesForDigest } from '../../src/apply.js';

useSuite('chapters');
const fact = '林墨在港口签收了包裹';
const event = '旅人把蓝色的信封交给店主';
const context = () => ({
    name1: '读者', name2: '林墨', chatId: 'A', characterId: 0,
    characters: [{ name: '林墨', avatar: 'test.png', chat: 'A' }],
    chatMetadata: { integrity: 'A', catgod_oracle: { chapters: [] } }, chat: [],
});
const chapter = content => ({ id: 'one', fromTurn: 1, toTurn: 2, content });

async function fixture(content, fn) {
    const host = window.SillyTavern, storage = globalThis.mockLocalStorage;
    const c = context(), state = { content_revision: 0, memories: [] };
    const s = { enabled: true, mode: 'async', chapterCooperation: true, chapterEpoch: webcrypto.randomUUID() };
    const ctx = { c, s, state, calls: 0, live: c, response: () => [fact] };
    const api = {
        settings: () => s, context: () => ctx.live, state: () => state,
        read: async () => [{ chat_metadata: structuredClone({ ...c.chatMetadata, [K]: state }) }],
        request: async () => { ctx.calls++; return JSON.stringify({ facts: ctx.response() }); },
        batch: work => work(), add: m => state.memories.push(m),
    };
    ctx.run = () => inspectChapter(c, api);
    const priorCrypto = globalThis.crypto;
    try {
        if (!priorCrypto) globalThis.crypto = webcrypto;
        window.SillyTavern = { getContext: api.context };
        globalThis.mockLocalStorage = {};
        armChapters(c, s);
        c.chatMetadata.catgod_oracle.chapters.push(chapter(content));
        await fn(ctx);
    } finally {
        window.SillyTavern = host;
        globalThis.mockLocalStorage = storage;
        if (!priorCrypto) delete globalThis.crypto;
    }
}

async function rejected(content, excerpt) {
    await fixture(content, async ctx => {
        ctx.response = () => [excerpt];
        assert.equal(await ctx.run(), 'retry');
        assert.equal(ctx.state.memories.length, 0);
        assert.equal(ctx.state.chapter_receipts, undefined);
    });
}

testAsync('T197: 完整姓名不匹配时拒收', async () => {
    const wrong = '林墨白在港口签收了包裹';
    await rejected(wrong + '。', wrong);
    await rejected('李林墨在港口签收了包裹。', fact);
}, 197);
testAsync('T198: 不能截掉原句前后否定', async () => {
    await rejected('并非' + fact + '。', fact);
    await rejected(fact + '的说法不实。', fact);
}, 198);
testAsync('T199: 条件、换行和逗号均不能作为断句证据', async () => {
    for (const join of ['，', ', ', '\n']) await rejected('如果天气允许' + join + fact + '。', fact);
}, 199);
testAsync('T200: 保留完整原句及否定，句号可选，重复摘录只收一次', async () => {
    const negated = '林墨并未把包裹交给店主。';
    await fixture('海风平息。' + fact + '。' + negated, async ctx => {
        ctx.response = () => [fact, fact + '。', negated];
        assert.equal(await ctx.run(), 'done');
        assert.equal(ctx.state.memories.length, 2);
        assert.ok(ctx.state.memories[1].content.endsWith(negated));
    });
}, 200);
testAsync('T201: 旧转述核对后才参与提炼，缺证据仅留档', async () => {
    await fixture('并非' + fact + '。林墨在站台收到了信件。', async ({ c }) => {
        const item = text => ({
            content: '【章节转述 1–2，未核原文】' + text, scope: 'character', character: c.name2, lifecycle: 'active',
            chapter_origin: { kind: 'catgod_oracle', id: 'one', fromTurn: 1, toTurn: 2 },
        });
        const bad = item(fact), good = item('林墨在站台收到了信件');
        const items = [bad, good], before = structuredClone(items);
        assert.deepEqual(filterMemoriesForDigest(items, { sceneParticipants: [c.name2] }), [good]);
        c.chatMetadata.catgod_oracle.chapters.length = 0;
        assert.equal(chapterEvidence(c)(good), false);
        assert.deepEqual(items, before);
    });
}, 201);

async function excerpt(mes, expected = false, text = event) {
    const c = context();
    c.chat.push({ mes, is_user: false, send_date: 'test' });
    const settings = { enabled: true, autoHideCovered: true, keepRecentFloors: 2 };
    const row = { index: 0, complete: true, events: [text] };
    const priorCrypto = globalThis.crypto;
    try {
        if (!priorCrypto) globalThis.crypto = webcrypto;
        const result = await collectEvents(c, settings, { start: 0, end: 1 }, { floor_events: [row] });
        assert.equal(result.length, expected ? 1 : 0, mes);
    } finally {
        if (!priorCrypto) delete globalThis.crypto;
    }
}
testAsync('T202: 假设、猜测不当作既成事实', async () => {
    for (const prefix of ['这是一个假设：', '假如雨停之后', '或许风平息之后', '想象海浪平息之后']) {
        await excerpt(prefix + event + '。');
    }
}, 202);
testAsync('T203: 保留数量、时间和日期，兼容空间用语', async () => {
    for (const prefix of ['当日共三十人出发之后', '四周的等待之后', '贰拾天之后', '2026年之后', '两年之后']) {
        await excerpt(prefix + event + '。');
    }
    await excerpt('四周的风慢慢停下来之后' + event + '。', true);
}, 203);
testAsync('T204: 疑问标点和语气不能因分句消失', async () => {
    for (const end of ['？', '?', '吗。']) await excerpt('大雨逐渐停下之后' + event + end);
}, 204);
testAsync('T205: 切回原档后复用已验证结果，模型和回执各一次', async () => {
    await fixture(fact, async ctx => {
        ctx.response = () => { ctx.live = { ...ctx.c, chatId: 'B' }; return [fact]; };
        assert.equal(await ctx.run(), 'changed');
        assert.equal(ctx.state.memories.length, 0);
        ctx.live = ctx.c;
        assert.equal(await ctx.run(), 'done');
        assert.equal(await ctx.run(), 'idle');
        assert.equal(ctx.calls, 1);
        assert.equal(ctx.state.chapter_receipts.length, 1);
        assert.equal(ctx.state.memories.length, 1);
    });
}, 205);
testAsync('T206: 改章、改模型、内容修订后不复用旧响应', async () => {
    for (const change of [
        ctx => { ctx.c.chatMetadata.catgod_oracle.chapters[0].content = '风停了。' + fact; },
        ctx => { ctx.s.useCustomApi = true; },
        ctx => { ctx.state.content_revision++; },
    ]) {
        await fixture(fact, async ctx => {
            ctx.response = () => { ctx.live = { ...ctx.c, chatId: 'B' }; return [fact]; };
            assert.equal(await ctx.run(), 'changed');
            ctx.live = ctx.c;
            change(ctx);
            ctx.response = () => [];
            assert.equal(await ctx.run(), 'done');
            assert.equal(ctx.calls, 2);
            assert.equal(ctx.state.memories.length, 0);
        });
    }
}, 206);
testAsync('T207: 复用时仍核对新档中的角色全名', async () => {
    const ambiguous = '林墨向阳在港口签收了包裹';
    await fixture(ambiguous, async ctx => {
        ctx.response = () => { ctx.live = { ...ctx.c, chatId: 'B' }; return [ambiguous]; };
        assert.equal(await ctx.run(), 'changed');
        ctx.live = ctx.c;
        ctx.c.characters.push({ name: '林墨向阳' });
        assert.equal(await ctx.run(), 'retry');
        assert.equal(ctx.state.memories.length, 0);
    });
}, 207);
test('T208: 真实 Node 定时器不阻止进程自行退出', () => {
    const timers = [];
    const setTimer = (fn, ms) => { const handle = setTimeout(fn, ms); timers.push(handle); return handle; };
    const wake = createChapterWake({ setTimer, sample: () => null });
    const observer = createChapterObserver({ setTimer, valid: () => false });
    try {
        wake.start();
        observer.start({ key: 'test' });
        assert.deepEqual(timers.map(t => t.hasRef()), [false, false]);
    } finally {
        wake.stop();
        observer.stop();
    }
}, 208);
