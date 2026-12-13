/**
 * 测试基座 (Test Harness)
 *
 * 职责：
 * 1. 在导入任何 src 模块之前，建立 SillyTavern 宿主 mock（localStorage / window / 上下文）。
 * 2. 提供用例注册表 test() / testAsync()，携带“全局执行序号”，保证分模块拆分后
 *    的执行序列与拆分前完全一致。
 * 3. 统一执行、统计与报告。
 *
 * 约定：mockContext / mockLocalStorage / localStorage / window 都是 globalThis 上的可变绑定，
 * 用例可继续用 `mockContext = null` 这类写法临时替换再还原（原矩阵行为保持不变）。
 */

// ── 宿主 mock ────────────────────────────────────────────────
globalThis.mockLocalStorage = {};

globalThis.localStorage = {
    getItem: (k) => (k in globalThis.mockLocalStorage ? globalThis.mockLocalStorage[k] : null),
    setItem: (k, v) => { globalThis.mockLocalStorage[k] = String(v); },
    removeItem: (k) => { delete globalThis.mockLocalStorage[k]; },
    clear: () => { globalThis.mockLocalStorage = {}; },
    key: (i) => Object.keys(globalThis.mockLocalStorage)[i] ?? null,
    get length() { return Object.keys(globalThis.mockLocalStorage).length; }
};

globalThis.mockContext = {
    this_chid: 0,
    characterId: 0,
    name1: '玩家',
    name2: '角色A',
    characters: [{ name: '角色A' }, { name: '角色B' }],
    chatId: 'chat_test_001',
    chat: [
        { is_user: true, mes: '你好！' },
        { is_user: false, name: '角色A', mes: '你好，很高兴见到你。' }
    ],
    chatMetadata: {},
    saveMetadata: () => true,
    extensionSettings: {},
    setExtensionPrompt: (key, prompt, pos, depth) => {
        globalThis.mockContext._injectedKey = key;
        globalThis.mockContext._injectedPrompt = prompt;
        globalThis.mockContext._injectedPos = pos;
        globalThis.mockContext._injectedDepth = depth;
    }
};

globalThis.window = {
    SillyTavern: {
        getContext: () => globalThis.mockContext
    },
    toastr: {
        success: () => {},
        warning: () => {},
        info: () => {},
        error: () => {}
    }
};

// ── 注册表 ────────────────────────────────────────────────────
const registry = [];
let currentSuite = 'misc';

/** 声明本文件所属套件（每个 suite 文件顶部调用一次）。 */
export function useSuite(name) {
    currentSuite = name;
}

function register(kind, title, fn, order) {
    if (typeof fn !== 'function') throw new TypeError(`用例缺少函数体: ${title}`);
    registry.push({
        kind,
        suite: currentSuite,
        title,
        fn,
        order: Number.isFinite(order) ? order : registry.length + 1
    });
}

export function test(title, fn, order) { register('sync', title, fn, order); }
export function testAsync(title, fn, order) { register('async', title, fn, order); }

/** 只读：便于外部核验用例总数与归属。 */
export function listTests() {
    return registry.map(({ order, suite, title }) => ({ order, suite, title }));
}

// ── 执行器 ────────────────────────────────────────────────────
/**
 * 单独运行某个套件前的环境归零：清空宿主元数据、本地存储与状态缓存。
 * 全量运行时绝不调用（全量序列依赖前序套件累积的会话时间线）。
 */
async function resetHost() {
    globalThis.mockLocalStorage = {};
    if (globalThis.mockContext) globalThis.mockContext.chatMetadata = {};
    const state = await import('../src/state.js');
    if (typeof state.clearStateCache === 'function') state.clearStateCache();
    if (typeof state.loadCurrentState === 'function') state.loadCurrentState();
}

export async function runAll(options = {}) {
    const { only = null, verbose = true } = options;
    const { EXTENSION_VERSION } = await import('../src/config.js');

    const all = registry.slice().sort((a, b) => a.order - b.order);
    const selected = only ? all.filter(t => t.suite === only) : all;

    if (only) await resetHost();

    if (!selected.length) {
        console.error(`没有匹配的用例（suite=${only}）。可用套件: ${[...new Set(all.map(t => t.suite))].join(', ')}`);
        process.exitCode = 1;
        return { passed: 0, failed: 0 };
    }

    console.log(`\n======================================================`);
    console.log(`  ST-Persistent-Memory (v${EXTENSION_VERSION}) 测试验证矩阵`);
    console.log(`  分模块套件 · 用例 ${selected.length} 项${only ? `（仅 ${only}）` : ''}`);
    console.log(`======================================================\n`);

    let passed = 0;
    const failed = [];
    const perSuite = new Map();

    for (const item of selected) {
        const stat = perSuite.get(item.suite) || { passed: 0, failed: 0, total: 0 };
        stat.total++;
        try {
            if (item.kind === 'async') await item.fn();
            else item.fn();
            passed++;
            stat.passed++;
            if (verbose) console.log(`\x1b[32m✔ [PASS]\x1b[0m [${item.suite}] ${item.title}`);
        } catch (e) {
            stat.failed++;
            failed.push({ ...item, error: e });
            console.error(`\x1b[31m✖ [FAIL]\x1b[0m [${item.suite}] ${item.title}`);
            console.error(e);
        }
        perSuite.set(item.suite, stat);
    }

    console.log(`\n---------------- 分模块统计 ----------------`);
    for (const [suite, stat] of [...perSuite.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const mark = stat.failed ? '\x1b[31m' : '\x1b[32m';
        console.log(`  ${mark}${suite.padEnd(12)}\x1b[0m ${String(stat.total).padStart(3)} 项 | ${stat.passed} 通过${stat.failed ? ` | ${stat.failed} 失败` : ''}`);
    }
    console.log(`-------------------------------------------`);

    console.log(`\n======================================================`);
    console.log(`  测试结果: 共 ${passed + failed.length} 项 | ${passed} 通过 | ${failed.length} 失败`);
    console.log(`======================================================\n`);

    if (failed.length) {
        process.exitCode = 1;
    }
    return { passed, failed: failed.length, perSuite };
}
