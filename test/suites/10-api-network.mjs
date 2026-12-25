/**
 * 测试套件: api —— 网络请求 / 降级 / 超时 / 鉴权
 * 被测模块: src/api.js
 * 覆盖用例: 9 项 —— T9, T81, T82, T83, T149, T150, T151, T152, T223
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { executeDigestRequest, getLastDigestExecutionInfo, isLikelyReasoningModel, normalizeBaseProxyUrl, normalizeChatCompletionsUrl, resolveNativeResponseLength, testCustomApiConnection } from '../../src/api.js';
import { withTimeout } from '../../src/extractor.js';

useSuite('api');

testAsync('T9: 原生提炼路径的超时包装器会丢弃迟到结果并释放等待', async () => {
    let completed = false;
    const slowRequest = () => new Promise(resolve => setTimeout(() => {
        completed = true;
        resolve('late result');
    }, 30));

    await assert.rejects(
        withTimeout(slowRequest, 5, '测试原生请求'),
        /超时/
    );
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.strictEqual(completed, true, '底层宿主请求可继续完成，但迟到结果不应提交到调用方');
}, 15);

testAsync('T81: API 端点规范化与超时/主动中止控制器单元测试 (normalizeChatCompletionsUrl & withTimeout)', async () => {
    // 1. 端点 URL 规范化
    assert.strictEqual(normalizeChatCompletionsUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
    assert.strictEqual(normalizeChatCompletionsUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions');
    assert.strictEqual(normalizeChatCompletionsUrl('https://api.openai.com/v1/chat/completions'), 'https://api.openai.com/v1/chat/completions');
    assert.strictEqual(normalizeChatCompletionsUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1/chat/completions');
    assert.strictEqual(normalizeChatCompletionsUrl(''), '');
    assert.strictEqual(normalizeChatCompletionsUrl(null), '');

    // 2. withTimeout 即时中止信号拦截
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
        withTimeout(() => Promise.resolve('ok'), 5000, '预先中止任务', preAborted.signal),
        /已被中止取消/
    );

    // 3. withTimeout 运行时信号主动中断
    const liveAbort = new AbortController();
    const slowPromise = () => new Promise((_, reject) => {
        setTimeout(() => liveAbort.abort(), 10);
    });

    await assert.rejects(
        withTimeout(slowPromise, 5000, '运行时中止任务', liveAbort.signal),
        /已被用户手动中止取消/
    );
}, 81);

testAsync('T82: 提炼网络请求分级降级调度流水线测试 (原生 generateRaw / generateQuietPrompt 降级)', async () => {
    // 场景 1: 原生 generateRaw 存在，优先以单轮纯净 Prompt 调用
    let rawCalledWith = null;
    const mockRawContext = {
        generateRaw: async (args) => {
            rawCalledWith = args;
            return '{"scene": null, "new_memories": []}';
        }
    };

    const resRaw = await executeDigestRequest(mockRawContext, 'TEST_PROMPT_1', { useCustomApi: false });
    assert.strictEqual(resRaw, '{"scene": null, "new_memories": []}');
    assert.strictEqual(rawCalledWith.prompt, 'TEST_PROMPT_1');
    assert.strictEqual(rawCalledWith.responseLength, 2048, '必须显式指定 2048 输出上限');

    // 场景 2: generateRaw 缺失，平滑降级至 generateQuietPrompt 并剔除 reasoning
    let quietCalledWith = null;
    const mockQuietContext = {
        generateQuietPrompt: async (args) => {
            quietCalledWith = args;
            return '{"scene": null, "new_memories": []}';
        }
    };

    const resQuiet = await executeDigestRequest(mockQuietContext, 'TEST_PROMPT_2', { useCustomApi: false });
    assert.strictEqual(resQuiet, '{"scene": null, "new_memories": []}');
    assert.strictEqual(quietCalledWith.quietPrompt, 'TEST_PROMPT_2');
    assert.strictEqual(quietCalledWith.removeReasoning, true, '必须显式要求剥离思维链防格式错乱');

    // 场景 3: 外部中止信号预先触发时快速熔断拒绝
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await assert.rejects(
        executeDigestRequest(mockRawContext, 'TEST_PROMPT_3', { useCustomApi: false }, abortCtrl.signal),
        /提炼请求已被主动中止/
    );

    // 场景 4: 无可用接口时友好抛错
    await assert.rejects(
        executeDigestRequest({}, 'TEST_PROMPT_4', { useCustomApi: false }),
        /未发现可用的文本生成接口/
    );
}, 82);

testAsync('T83: 独立 API 连通性探测接口测试 (testCustomApiConnection 缺少配置提示与错误自愈)', async () => {
    // 1. 缺少 URL 时的友好提示
    const resEmpty = await testCustomApiConnection({ customApiUrl: '' });
    assert.strictEqual(resEmpty.success, false);
    assert.ok(resEmpty.error.includes('请先填写 Base URL'));

    // 2. 模拟网络异常时的优雅捕获 (绝不引起未捕获崩溃，并提供详尽跨域与自愈指导)
    const resNetworkErr = await testCustomApiConnection({
        customApiUrl: 'http://127.0.0.1:99999/invalid_port',
        customApiKey: 'dummy_key'
    });
    assert.strictEqual(resNetworkErr.success, false);
    assert.ok(resNetworkErr.error);

    // 3. 验证独立提炼 API 跨域/网络故障时的自动平滑降级至酒馆主模型 (Graceful Degradation)
    let fallbackCalled = false;
    const mockFallbackContext = {
        generateRaw: async () => {
            fallbackCalled = true;
            return '降级主模型提炼成功';
        }
    };
    const digestFallbackRes = await executeDigestRequest(mockFallbackContext, '提炼提示词', {
        useCustomApi: true,
        customApiUrl: 'https://127.0.0.1:99999/invalid_host',
        customApiKey: 'invalid_key'
    });
    assert.strictEqual(fallbackCalled, true, '独立 API 跨域或网络失败时，必须自动平滑降级至酒馆原生 generateRaw 接口');
    assert.strictEqual(digestFallbackRes, '降级主模型提炼成功');
}, 83);

test('T149: URL 规范化与查询参数/片段剥离测试 (P1/P2 闭环)', () => {
    // 1. 查询参数保留与端点规范化
    const urlWithQuery = 'https://api.example.com/v1?api-version=2024-02-01';
    assert.strictEqual(
        normalizeChatCompletionsUrl(urlWithQuery),
        'https://api.example.com/v1/chat/completions?api-version=2024-02-01',
        '必须保留查询参数并将 /chat/completions 置于 path 末尾'
    );

    // 2. hash 片段剥离
    const urlWithHash = 'https://api.example.com/v1#heading-section';
    assert.strictEqual(
        normalizeChatCompletionsUrl(urlWithHash),
        'https://api.example.com/v1/chat/completions',
        '必须剥离 URL 片段 (#...)'
    );

    // 3. 已具备 /chat/completions 的 URL 幂等处理
    const urlAlreadyClean = 'https://api.deepseek.com/chat/completions';
    assert.strictEqual(
        normalizeChatCompletionsUrl(urlAlreadyClean),
        'https://api.deepseek.com/chat/completions',
        '已规范 URL 不得重复拼接'
    );

    // 4. 仅有 /chat 的 URL 自动补齐 /completions
    const urlChatOnly = 'https://api.openai.com/v1/chat';
    assert.strictEqual(
        normalizeChatCompletionsUrl(urlChatOnly),
        'https://api.openai.com/v1/chat/completions',
        '/chat 结尾应平滑补全 /completions'
    );

    // 5. normalizeBaseProxyUrl 剥离端点以供酒馆后端反代使用
    assert.strictEqual(
        normalizeBaseProxyUrl('https://api.deepseek.com/v1/chat/completions'),
        'https://api.deepseek.com/v1',
        '反代 Base URL 必须剥离 /chat/completions'
    );
    assert.strictEqual(
        normalizeBaseProxyUrl('https://api.deepseek.com/'),
        'https://api.deepseek.com',
        '反代 Base URL 必须剥离末尾多余斜杠'
    );
    assert.strictEqual(
        normalizeBaseProxyUrl('https://api.example.com/v1?test=1#frag'),
        'https://api.example.com/v1',
        '反代 Base URL 必须剥离查询参数与片段'
    );
}, 149);

testAsync('T150: withTimeout 与前台会话隔离契约测试 (超时与中止严禁调用宿主 stopGeneration)', async () => {
    let stopGenCalled = false;
    let abortGenCalled = false;

    const mockContextWithSpies = {
        stopGeneration: () => { stopGenCalled = true; },
        abortGeneration: () => { abortGenCalled = true; }
    };

    // 1. 模拟提炼超时场景
    await assert.rejects(
        withTimeout(
            () => new Promise(r => setTimeout(r, 200)),
            50,
            '测试提炼任务',
            null,
            mockContextWithSpies
        ),
        /测试提炼任务超时/
    );
    assert.strictEqual(stopGenCalled, false, '后台提炼超时绝对禁止调用全局 stopGeneration');
    assert.strictEqual(abortGenCalled, false, '后台提炼超时绝对禁止调用全局 abortGeneration');

    // 2. 模拟外部中止信号主动触发场景
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 20);

    await assert.rejects(
        withTimeout(
            () => new Promise(r => setTimeout(r, 200)),
            1000,
            '测试提炼任务',
            abortCtrl.signal,
            mockContextWithSpies
        ),
        /测试提炼任务已被用户手动中止取消/
    );
    assert.strictEqual(stopGenCalled, false, '外部信号中止后台提炼绝对禁止调用全局 stopGeneration');
    assert.strictEqual(abortGenCalled, false, '外部信号中止后台提炼绝对禁止调用全局 abortGeneration');
}, 150);

testAsync('T151: 提炼请求 401 认证失败 (DeepSeek governor 拦截) 平滑降级至酒馆主模型自愈测试 (P1 闭环)', async () => {
    const origFetch = globalThis.fetch;
    let tavernRawCalled = false;

    const mockContext = {
        generateRaw: async (args) => {
            tavernRawCalled = true;
            return '{"scene": {"location": "酒馆安全屋"}, "new_memories": []}';
        }
    };

    try {
        // 模拟 DeepSeek 返回 401 Authentication Fails (governor)
        globalThis.fetch = async () => {
            return {
                ok: false,
                status: 401,
                statusText: 'Unauthorized',
                text: async () => JSON.stringify({
                    error: {
                        message: 'Authentication Fails (governor) (request_id: test-req-id)',
                        type: 'authentication_error',
                        code: 'invalid_api_key'
                    }
                })
            };
        };

        const result = await executeDigestRequest(mockContext, '提炼提示词', {
            useCustomApi: true,
            customApiUrl: 'https://api.deepseek.com',
            customApiKey: 'invalid_test_key'
        });

        // 核心断言：
        // 1. 遇到 401 认证失败时不得崩溃抛错，必须全自动平滑降级至酒馆主模型
        assert.strictEqual(tavernRawCalled, true, '独立 API 出现 401 错误时必须自动平滑降级至酒馆 generateRaw');
        assert.strictEqual(result, '{"scene": {"location": "酒馆安全屋"}, "new_memories": []}');

        // 2. 验证降级执行通道与原因记录完整透出
        const execInfo = getLastDigestExecutionInfo();
        assert.strictEqual(execInfo.provider, 'tavern_generateRaw', '实际执行通道应标记为 tavern_generateRaw');
        assert.ok(execInfo.fallbackReason.includes('401') || execInfo.fallbackReason.includes('Authentication Fails'), '降级原因必须准确体现 401 认证错误');
    } finally {
        globalThis.fetch = origFetch;
    }
}, 151);

testAsync('T152: 独立 API 连通性测试 401 认证诊断与酒馆兜底能力透传测试 (P2 闭环)', async () => {
    const origFetch = globalThis.fetch;
    const mockContext = {
        generateRaw: async () => 'OK'
    };

    try {
        globalThis.fetch = async () => {
            return {
                ok: false,
                status: 401,
                statusText: 'Unauthorized',
                text: async () => JSON.stringify({
                    error: {
                        message: 'Authentication Fails (governor)',
                        type: 'authentication_error'
                    }
                })
            };
        };

        const res = await testCustomApiConnection({
            customApiUrl: 'https://api.deepseek.com',
            customApiKey: 'wrong_key'
        }, mockContext);

        // 断言细粒度错误识别
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.isAuthError, true, '必须准确识别 isAuthError');
        assert.strictEqual(res.tavernFallbackAvailable, true, '必须准确检测并报告酒馆主模型可用兜底');
        assert.ok(res.error.includes('API 认证失败 (HTTP 401)'), '错误提示文案应精准指出 401 认证失败');
        assert.ok(res.error.includes('关闭“启用独立提炼 API”'), '错误提示文案应引导用户直接复用主会话免输 Key');
    } finally {
        globalThis.fetch = origFetch;
    }
}, 152);

testAsync('T223: 思考/推理模型主 API 防缩容 (resolveNativeResponseLength) 与空回自愈重试恢复', async () => {
    // 1. makersuite + gemini-3.8-flash + openai_max_tokens=65535 -> 绝不缩小为 2048/16，返回 undefined
    const geminiCtx = {
        chatCompletionSettings: {
            chat_completion_source: 'makersuite',
            google_model: 'gemini-3.8-flash',
            openai_max_tokens: 65535,
            reasoning_effort: ''
        }
    };
    assert.strictEqual(isLikelyReasoningModel(geminiCtx), true);
    assert.strictEqual(resolveNativeResponseLength(geminiCtx, 2048, { isProbe: false }), undefined, '宿主上限 65535 充裕时应省略 responseLength');
    assert.strictEqual(resolveNativeResponseLength(geminiCtx, 1024, { isProbe: true }), undefined, '探针在宿主上限 65535 时亦应省略 responseLength');

    // 2. 宿主上限过小 (300) 时，思考模型保底抬高，非思考模型保持常规 2048 / 1024
    const smallGeminiCtx = {
        chatCompletionSettings: {
            chat_completion_source: 'makersuite',
            google_model: 'gemini-3.8-flash',
            openai_max_tokens: 300,
            reasoning_effort: ''
        }
    };
    assert.strictEqual(resolveNativeResponseLength(smallGeminiCtx, 2048, { isProbe: false }), 8192);
    assert.strictEqual(resolveNativeResponseLength(smallGeminiCtx, 1024, { isProbe: true }), 4096);

    const smallNonThinkingCtx = {
        chatCompletionSettings: {
            chat_completion_source: 'openai',
            openai_model: 'gpt-4o-mini',
            openai_max_tokens: 300,
            reasoning_effort: ''
        }
    };
    assert.strictEqual(isLikelyReasoningModel(smallNonThinkingCtx), false);
    assert.strictEqual(resolveNativeResponseLength(smallNonThinkingCtx, 2048, { isProbe: false }), 2048);
    assert.strictEqual(resolveNativeResponseLength(smallNonThinkingCtx, 1024, { isProbe: true }), 1024);

    // 3. 验证 65535 宿主下 executeDigestRequest 传递 trimNames: false 且不传 responseLength
    let capturedArgs = null;
    const okRes = await executeDigestRequest({
        ...geminiCtx,
        generateRaw: async (args) => {
            capturedArgs = args;
            return '{"scene": null, "new_memories": []}';
        }
    }, 'DIGEST_PROMPT', { useCustomApi: false });
    assert.strictEqual(okRes, '{"scene": null, "new_memories": []}');
    assert.strictEqual(capturedArgs.trimNames, false);
    assert.strictEqual('responseLength' in capturedArgs, false, '不应向充裕宿主下发 responseLength 触发 TempResponseLength 缩容');

    // 4. 验证空回自愈 1: 带 responseLength 时抛出 Candidate text empty -> 去掉 responseLength 重试 generateRaw 成功
    const attemptArgs = [];
    const recoveredRaw = await executeDigestRequest({
        chatCompletionSettings: {
            chat_completion_source: 'openai',
            openai_model: 'gpt-4o-mini',
            openai_max_tokens: 300
        },
        generateRaw: async (args) => {
            attemptArgs.push(args);
            if (args.responseLength !== undefined) {
                throw new Error('Google AI Studio Candidate text empty');
            }
            return '{"scene": null, "new_memories": []}';
        }
    }, 'DIGEST_PROMPT', { useCustomApi: false });
    assert.strictEqual(recoveredRaw, '{"scene": null, "new_memories": []}');
    assert.strictEqual(attemptArgs.length, 2);
    assert.strictEqual(attemptArgs[0].responseLength, 2048);
    assert.strictEqual('responseLength' in attemptArgs[1], false);

    // 5. 验证空回自愈 2: generateRaw 持续空回 -> 自动平滑回退至 generateQuietPrompt 且记录真实通道
    let quietPromptArgs = null;
    const recoveredQuiet = await executeDigestRequest({
        chatCompletionSettings: {
            chat_completion_source: 'makersuite',
            google_model: 'gemini-3.8-flash',
            openai_max_tokens: 65535
        },
        generateRaw: async () => {
            throw new Error('Google AI Studio Candidate text empty');
        },
        generateQuietPrompt: async (args) => {
            quietPromptArgs = args;
            return '{"scene": null, "new_memories": []}';
        }
    }, 'DIGEST_PROMPT', { useCustomApi: false });
    assert.strictEqual(recoveredQuiet, '{"scene": null, "new_memories": []}');
    assert.strictEqual(quietPromptArgs.removeReasoning, true);
    assert.strictEqual('responseLength' in quietPromptArgs, false);
    assert.strictEqual(getLastDigestExecutionInfo().provider, 'tavern_generateQuietPrompt');
}, 223);
