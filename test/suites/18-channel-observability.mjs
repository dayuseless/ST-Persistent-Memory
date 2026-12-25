/**
 * 测试套件: observability —— 提炼/Embedding 通道遥测、双轨 API 诊断、HUD 状态条与开放 SDK
 * 被测模块: src/channel-status.js + src/api.js + src/embedding-client.js + src/ui/panel-diagnostics.js + src/sdk.js
 * 覆盖用例: 6 项 —— T218 ~ T222, T224
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { MEMORY_SCOPE, MEMORY_STATUS, MEMORY_TYPES } from '../../src/config.js';
import { addMemory, clearStateCache, getSettings, getState, loadCurrentState, reindexAllMemories, updateSettings } from '../../src/state.js';
import { resetLastDigestExecutionInfo, runDualTrackDiagnostics, testTavernNativeConnection } from '../../src/api.js';
import { getLastEmbeddingExecutionInfo, reindexMemories, resetLastEmbeddingExecutionInfo } from '../../src/embedding-client.js';
import { getChannelObservabilitySnapshot } from '../../src/channel-status.js';
import { renderChannelStatusBanner } from '../../src/ui/panel-diagnostics.js';
import { recordInjectionTrace } from '../../src/trace.js';
import { getGlobalApi } from '../../src/sdk.js';

useSuite('observability');

function resetObsTestEnv(extraContext = {}) {
    globalThis.mockLocalStorage = {};
    globalThis.mockContext = {
        this_chid: 0,
        characterId: 0,
        name1: '玩家',
        name2: '角色A',
        characters: [{ name: '角色A' }, { name: '角色B' }],
        chatId: 'chat_obs_test',
        chat: [
            { is_user: true, mes: '你好' },
            { is_user: false, name: '角色A', mes: '你好呀。' }
        ],
        chatMetadata: {},
        saveMetadata: () => true,
        extensionSettings: {},
        setExtensionPrompt: () => {},
        ...extraContext
    };
    resetLastDigestExecutionInfo();
    resetLastEmbeddingExecutionInfo();
    clearStateCache();
    loadCurrentState();
}

testAsync('T218: Embedding 执行通道遥测 (外部成功 vs 本地降级) 及跨重载持久化自愈', async () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };
    const origFetch = globalThis.fetch;

    try {
        resetObsTestEnv();

        // 1. 模拟外部 Embedding API 成功返回 4 维向量
        globalThis.fetch = async () => ({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
                data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }]
            })
        });

        await reindexMemories(
            [{ id: 'm_ext_1', content: '王城北门有一口古井', trigger_keys: ['王城'] }],
            { embeddingProvider: 'custom_api', embeddingApiUrl: 'https://api.example.com/v1', embeddingModel: 'text-embedding-3-large', embeddingMaxRetries: 0, embeddingBatchThrottleMs: 0 }
        );

        const okInfo = getLastEmbeddingExecutionInfo();
        assert.strictEqual(okInfo.configuredProvider, 'custom_api');
        assert.strictEqual(okInfo.actualProvider, 'custom_api');
        assert.strictEqual(okInfo.dimensions, 4);
        assert.strictEqual(okInfo.fallbackCount, 0);
        assert.strictEqual(okInfo.fallbackReason, null);

        // 2. 模拟外部 Embedding API 网络失败 -> 自动降级本地向量并在状态与重载中留痕
        updateSettings({
            embeddingProvider: 'custom_api',
            embeddingApiUrl: 'https://api.example.com/v1',
            embeddingModel: 'text-embedding-3-small',
            embeddingMaxRetries: 0,
            embeddingBatchThrottleMs: 0
        });
        addMemory({ content: '角色A手里握着一枚古老银币', type: MEMORY_TYPES.FACT, scope: MEMORY_SCOPE.WORLD, status: MEMORY_STATUS.TRIGGERED });
        addMemory({ content: '书房暗格里的账本缺少最后三页', type: MEMORY_TYPES.FACT, scope: MEMORY_SCOPE.WORLD, status: MEMORY_STATUS.TRIGGERED });

        globalThis.fetch = async () => {
            throw new TypeError('Failed to fetch: CORS blocked');
        };

        const reindexRes = await reindexAllMemories(true);
        assert.strictEqual(reindexRes.fallback, 2, '2 条记忆必须全部记录降级计数');

        const failInfo = getLastEmbeddingExecutionInfo();
        assert.strictEqual(failInfo.actualProvider, 'local_fallback');
        assert.strictEqual(failInfo.fallbackCount, 2);
        assert.ok(failInfo.fallbackReason.includes('CORS blocked'));

        const state = getState();
        assert.strictEqual(state.last_embedding_provider, 'local_fallback');
        assert.strictEqual(state.last_embedding_fallback_count, 2);
        assert.ok(state.last_embedding_fallback_reason.includes('CORS blocked'));

        // 清空缓存重载，验证 migrateLegacyState 完整保留 Embedding 降级状态
        clearStateCache();
        const reloaded = loadCurrentState();
        assert.strictEqual(reloaded.last_embedding_provider, 'local_fallback');
        assert.strictEqual(reloaded.last_embedding_fallback_count, 2);
        assert.ok(reloaded.last_embedding_fallback_reason.includes('CORS blocked'));
    } finally {
        globalThis.fetch = origFetch;
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        resetLastEmbeddingExecutionInfo();
        clearStateCache();
        loadCurrentState();
    }
}, 218);

testAsync('T219: 双轨 API 诊断 (runDualTrackDiagnostics & testTavernNativeConnection) 精准区隔独立与原生通道', async () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };
    const origFetch = globalThis.fetch;

    try {
        resetObsTestEnv();

        // 场景 A: 未启用独立 API + 酒馆原生 generateRaw 正常
        const nativeCtxA = {
            ...globalThis.mockContext,
            generateRaw: async () => 'OK'
        };
        const resA = await runDualTrackDiagnostics({ useCustomApi: false }, nativeCtxA);
        assert.strictEqual(resA.customApiEnabled, false);
        assert.strictEqual(resA.customApi.skipped, true);
        assert.strictEqual(resA.tavernNative.success, true);
        assert.strictEqual(resA.tavernNative.via, 'tavern_generateRaw');
        assert.ok(resA.recommendation.includes('酒馆原生'));

        // 场景 B: 开启独立 API 且遭遇 401 + 酒馆原生退化至 generateQuietPrompt 可用
        globalThis.fetch = async (url) => {
            if (String(url).includes('/api/backends/chat-completions/generate')) {
                return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'invalid_api_key' };
            }
            return {
                ok: false,
                status: 401,
                statusText: 'Unauthorized',
                text: async () => JSON.stringify({ error: { message: 'Authentication Fails', code: 'invalid_api_key' } })
            };
        };
        const nativeCtxB = {
            ...globalThis.mockContext,
            generateQuietPrompt: async () => 'OK'
        };
        const resB = await runDualTrackDiagnostics({
            useCustomApi: true,
            customApiUrl: 'https://api.deepseek.com/v1',
            customApiKey: 'sk-bad',
            customApiModel: 'deepseek-chat'
        }, nativeCtxB);

        assert.strictEqual(resB.customApi.success, false);
        assert.strictEqual(resB.customApi.isAuthError, true);
        assert.strictEqual(resB.tavernNative.success, true);
        assert.strictEqual(resB.tavernNative.via, 'tavern_generateQuietPrompt');
        assert.ok(resB.recommendation.includes('401') && resB.recommendation.includes('tavern_generateQuietPrompt'));

        // 场景 C: 独立 API CORS 跨域拦截 + 酒馆原生接口缺失 -> 双轨皆失败
        globalThis.fetch = async () => {
            throw new TypeError('Failed to fetch');
        };
        const resC = await runDualTrackDiagnostics({
            useCustomApi: true,
            customApiUrl: 'https://api.example.com/v1',
            customApiModel: 'gpt-4o-mini'
        }, { ...globalThis.mockContext });

        assert.strictEqual(resC.customApi.success, false);
        assert.strictEqual(resC.customApi.isCors, true);
        assert.strictEqual(resC.tavernNative.success, false);
        const directNative = await testTavernNativeConnection(null);
        assert.strictEqual(directNative.success, false);
    } finally {
        globalThis.fetch = origFetch;
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        clearStateCache();
        loadCurrentState();
    }
}, 219);

test('T220: getChannelObservabilitySnapshot 准确聚合降级/异常/向量分布与最近 Trace 关联', () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetObsTestEnv();
        const s = getState();
        s.last_digest_provider = 'tavern_generateRaw';
        s.last_digest_model = 'main_model';
        s.last_digest_fallback_reason = 'CORS 跨域受限，已降级至酒馆主模型';
        s.last_digest_time = '16:30:00';
        s.last_embedding_provider = 'local_fallback';
        s.last_embedding_model = 'text-embedding-3-small';
        s.last_embedding_fallback_count = 1;
        s.last_embedding_fallback_reason = '外部向量服务超时';
        s.memories = [
            { id: 'm1', content: 'A', embedding_provider: 'custom_api', embedding: [0.1, 0.2] },
            { id: 'm2', content: 'B', embedding_provider: 'local', embedding: [0.3, 0.4] },
            { id: 'm3', content: 'C', embedding_provider: 'local', embedding: [0.5, 0.6] },
            { id: 'm4_tomb', content: '[已归档]', is_tombstone: true, embedding_provider: 'local', embedding: [0.7] }
        ];

        const trId = recordInjectionTrace({
            generatingEntity: '角色A',
            totalInjectedTokens: 210,
            recalledMemories: [],
            suppressedMemories: []
        }, { floor: 7 });

        updateSettings({
            useCustomApi: true,
            customApiKey: 'sk-never-expose-custom',
            embeddingProvider: 'custom_api',
            embeddingApiKey: 'sk-never-expose-embed'
        });

        const degradedSnap = getChannelObservabilitySnapshot();
        assert.strictEqual(degradedSnap.overallHealth, 'degraded');
        assert.strictEqual(degradedSnap.digest.status, 'degraded');
        assert.strictEqual(degradedSnap.digest.actualProvider, 'tavern_generateRaw');
        assert.strictEqual(degradedSnap.digest.lastTraceId, trId);
        assert.strictEqual(degradedSnap.digest.canRetry, true);
        assert.strictEqual(degradedSnap.embedding.status, 'degraded');
        assert.strictEqual(degradedSnap.embedding.externalVectorCount, 1);
        assert.strictEqual(degradedSnap.embedding.localVectorCount, 2);
        assert.strictEqual(degradedSnap.embedding.totalMemories, 3);
        const serialized = JSON.stringify(degradedSnap);
        assert.ok(!serialized.includes('sk-never-expose'), '通道快照绝不得包含任何 API 密钥');

        // 报错态优先级高于降级态
        s.last_digest_error = 'HTTP 500 Internal Server Error';
        const errorSnap = getChannelObservabilitySnapshot();
        assert.strictEqual(errorSnap.overallHealth, 'error');
        assert.strictEqual(errorSnap.digest.status, 'error');
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        resetLastDigestExecutionInfo();
        resetLastEmbeddingExecutionInfo();
        clearStateCache();
        loadCurrentState();
    }
}, 220);

test('T221: renderChannelStatusBanner 渲染一键重试/追踪按钮及严格 XSS 转义防御', () => {
    const html = renderChannelStatusBanner({
        overallHealth: 'error',
        digest: {
            status: 'error',
            actualProvider: 'tavern_generateRaw',
            providerLabel: '酒馆原生 (generateRaw)',
            model: '<script>alert(1)</script>',
            fallbackReason: '<b onmouseover=alert(2)>fallback</b>',
            lastError: '<img src=x onerror=alert(3)>',
            lastTraceId: 'tr_xss_99',
            lastDurationMs: 612,
            canRetry: true
        },
        embedding: {
            status: 'degraded',
            providerLabel: '本地降级向量 (256D)',
            model: '<script>emb()</script>',
            fallbackCount: 3,
            fallbackReason: '<img src=x onerror=alert(4)>',
            externalVectorCount: 0,
            localVectorCount: 5
        }
    });

    assert.ok(html.includes('pm-btn-retry-digest'), '异常/降级态必须渲染一键重试按钮');
    assert.ok(html.includes('pm-btn-open-trace-from-diag'), '存在 Trace ID 时必须渲染追踪跳转按钮');
    assert.ok(html.includes('data-trace-id="tr_xss_99"'));
    assert.ok(html.includes('612ms'));
    assert.ok(!html.includes('<script'), '严禁未转义的 <script 标签');
    assert.ok(!html.includes('<img'), '严禁未转义的 <img 标签');
    assert.ok(!html.includes('<b '), '严禁未转义的 <b 属性标签');
    assert.ok(html.includes('&lt;script&gt;'), '恶意脚本必须被转义为 HTML 实体');
    assert.ok(html.includes('&lt;img src=x onerror=alert'), '恶意 img 标签必须被转义为 HTML 实体');
}, 221);

testAsync('T222: 全局开放 SDK 通道状态接口契约 (getChannelStatus 零网络 + 深拷贝隔离 + 无密钥)', async () => {
    let networkCallCount = 0;
    const origFetch = globalThis.fetch;
    const origXhr = globalThis.XMLHttpRequest;
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    globalThis.fetch = async (...args) => {
        networkCallCount++;
        throw new Error(`[Network Violation] SDK 通道状态不得发起网络调用: ${args[0]}`);
    };
    globalThis.XMLHttpRequest = class {
        open(...args) {
            networkCallCount++;
            throw new Error(`[Network Violation] SDK 通道状态不得调用 XHR: ${args[0]}`);
        }
    };

    try {
        resetObsTestEnv();
        updateSettings({
            customApiKey: 'sk-sdk-top-secret',
            embeddingApiKey: 'sk-sdk-embed-secret'
        });
        const s = getState();
        s.last_digest_provider = 'custom_api_proxy';
        s.last_digest_model = 'deepseek-chat';

        const api = getGlobalApi();
        assert.strictEqual(typeof api.getChannelStatus, 'function');

        const status = api.getChannelStatus();
        assert.strictEqual(status.overallHealth, 'healthy');
        assert.strictEqual(status.digest.actualProvider, 'custom_api_proxy');
        assert.strictEqual(status.digest.model, 'deepseek-chat');

        const rawJson = JSON.stringify(status);
        assert.ok(!rawJson.includes('sk-sdk-top-secret'));
        assert.ok(!rawJson.includes('sk-sdk-embed-secret'));

        // 深拷贝防篡改验证
        status.overallHealth = 'hacked';
        status.digest.model = 'hacked_model';
        const fresh = api.getChannelStatus();
        assert.strictEqual(fresh.overallHealth, 'healthy');
        assert.strictEqual(fresh.digest.model, 'deepseek-chat');
        assert.strictEqual(networkCallCount, 0, '全程必须严格保持 0 次网络请求');
    } finally {
        globalThis.fetch = origFetch;
        globalThis.XMLHttpRequest = origXhr;
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        resetLastDigestExecutionInfo();
        resetLastEmbeddingExecutionInfo();
        clearStateCache();
        loadCurrentState();
    }
}, 222);

testAsync('T224: testTavernNativeConnection 严禁伪造空回成功，并在充裕思考宿主下省略探针长度缩容', async () => {
    const origCtx = globalThis.mockContext;
    const origSettings = { ...getSettings() };

    try {
        resetObsTestEnv();

        // 1. generateRaw 返回空字符串 -> 必须失败且标记 isEmptyReply=true，严禁伪造成 "OK"
        const emptyStrRes = await testTavernNativeConnection({
            generateRaw: async () => '   '
        });
        assert.strictEqual(emptyStrRes.success, false, '空字符串响应严禁伪造成 success: true');
        assert.strictEqual(emptyStrRes.isEmptyReply, true);
        assert.ok(emptyStrRes.error.includes('返回空内容'));

        // 2. generateRaw 抛出 Candidate text empty -> isEmptyReply=true 且诊断建议给出具体排查方向
        const diagEmpty = await runDualTrackDiagnostics(
            { useCustomApi: false },
            {
                generateRaw: async () => {
                    throw new Error('Google AI Studio Candidate text empty');
                }
            }
        );
        assert.strictEqual(diagEmpty.tavernNative.success, false);
        assert.strictEqual(diagEmpty.tavernNative.isEmptyReply, true);
        assert.ok(diagEmpty.recommendation.includes('思考/推理模型') && diagEmpty.recommendation.includes('独立提炼 API'));

        // 3. makersuite + gemini-3.8-flash + 65535 -> 探针不传 responseLength，收到 OK 时正常通过
        let probeArgs = null;
        const okRes = await testTavernNativeConnection({
            chatCompletionSettings: {
                chat_completion_source: 'makersuite',
                google_model: 'gemini-3.8-flash',
                openai_max_tokens: 65535,
                reasoning_effort: ''
            },
            generateRaw: async (args) => {
                probeArgs = args;
                return 'OK';
            }
        });
        assert.strictEqual(okRes.success, true);
        assert.strictEqual(okRes.via, 'tavern_generateRaw');
        assert.strictEqual(okRes.reply, 'OK');
        assert.strictEqual('responseLength' in probeArgs, false, '思考宿主上限充裕时探针不得缩小 responseLength');
    } finally {
        updateSettings(origSettings);
        globalThis.mockContext = origCtx;
        resetLastDigestExecutionInfo();
        resetLastEmbeddingExecutionInfo();
        clearStateCache();
        loadCurrentState();
    }
}, 224);
