/**
 * 持续记忆 API 通信客户端与网络传输层 (API Client & Transport Layer, v0.1.60)
 *
 * 核心职责：
 * 1. 领域职责解耦：将底层 HTTP 请求、酒馆后端代理、宿主 generateRaw 降级、AbortController 超时管理从提炼业务引擎中彻底剥离。
 * 2. 统一超时控制与前台隔离：对自定义端点与原生酒馆请求提供统一生命周期控制与主动中止 (withTimeout)，严禁中途调用宿主 stopGeneration 误杀前台用户对话。
 * 3. 端点格式规范化：自动规范化 Base URL，完整支持查询参数 (?api-version=...) 与片段剥离，智能兼容补齐 /chat/completions。
 * 4. 酒馆后端代理转发：优先通过酒馆后端 /api/backends/chat-completions/generate 转发请求，彻底突破商业云端 API (DeepSeek/智谱/OpenAI) 的前端 CORS 跨域封锁。
 * 5. 全场景故障自愈与透明追溯：独立 API 遭遇 CORS、401 密钥失效、网络中断或服务过载时，全自动平滑降级至酒馆主模型，杜绝记忆丢失并记录通道来源。
 * 6. 双轨连通性探测：提供专用轻量探测接口 (testCustomApiConnection)，实时计算往返延迟，精准区分 401 认证错误并给出免 Key 复用指导。
 */

import { MODULE_NAME } from './config.js';
import { getSettings } from './settings.js';

export const DIGEST_REQUEST_TIMEOUT_MS = 45000;  // 45秒提炼请求硬超时
export const TEST_CONNECTION_TIMEOUT_MS = 15000; // 15秒接口连通性测试超时

let lastDigestExecutionInfo = {
    provider: null,
    model: null,
    fallbackReason: null,
    timestamp: 0
};

/**
 * 获取最新一次提炼执行的网络通道与模型执行明细
 */
export function getLastDigestExecutionInfo() {
    return { ...lastDigestExecutionInfo };
}

/**
 * 重置提炼执行信息
 */
export function resetLastDigestExecutionInfo() {
    lastDigestExecutionInfo = {
        provider: null,
        model: null,
        fallbackReason: null,
        timestamp: 0
    };
}

/**
 * 规范化 OpenAI 兼容端点完整请求 URL
 * 智能去除片段 (#...)，保留查询参数 (?api-version=...)，并确保 pathname 严格以 /chat/completions 结尾
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeChatCompletionsUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed);
        u.hash = '';
        let pathname = u.pathname.replace(/\/+$/, '');
        if (!pathname.endsWith('/chat/completions')) {
            if (pathname.endsWith('/chat')) {
                pathname += '/completions';
            } else {
                pathname += '/chat/completions';
            }
        }
        u.pathname = pathname;
        return u.toString();
    } catch {
        // 针对相对路径或特殊非标准 URL 兜底
        let url = trimmed.split('#')[0].replace(/\/+$/, '');
        const qIdx = url.indexOf('?');
        const query = qIdx >= 0 ? url.slice(qIdx) : '';
        const base = qIdx >= 0 ? url.slice(0, qIdx) : url;
        if (!base.endsWith('/chat/completions')) {
            if (base.endsWith('/chat')) {
                return `${base}/completions${query}`;
            }
            return `${base}/chat/completions${query}`;
        }
        return `${base}${query}`;
    }
}

/**
 * 提取酒馆后端代理 (reverse_proxy) 所需的 Base URL (剥离 /chat/completions 与末尾斜杠)
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseProxyUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed);
        u.hash = '';
        u.search = '';
        let pathname = u.pathname.replace(/\/+$/, '');
        if (pathname.endsWith('/chat/completions')) {
            pathname = pathname.slice(0, -'/chat/completions'.length);
        } else if (pathname.endsWith('/completions')) {
            pathname = pathname.slice(0, -'/completions'.length);
        }
        u.pathname = pathname.replace(/\/+$/, '');
        return u.toString().replace(/\/+$/, '');
    } catch {
        let base = trimmed.split('#')[0].split('?')[0].replace(/\/+$/, '');
        if (base.endsWith('/chat/completions')) {
            base = base.slice(0, -'/chat/completions'.length);
        } else if (base.endsWith('/completions')) {
            base = base.slice(0, -'/completions'.length);
        }
        return base.replace(/\/+$/, '');
    }
}

/**
 * 包装带超时与主动中止控制的 Promise
 * 核心安全准则：后台提炼超时或主动取消时，仅自身 reject 并解除等待，
 * 严禁调用 c.stopGeneration() 或 c.abortGeneration()，杜绝误杀用户前台正在生成的聊天！
 *
 * @param {Function} startRequest - 返回 Promise 的异步任务发起函数
 * @param {number} timeoutMs - 超时毫秒数
 * @param {string} label - 错误提示标签
 * @param {AbortSignal|null} [abortSignal] - 外部主动中止信号
 * @param {object|null} [c] - 上下文引用 (严禁调用其全局中断方法)
 * @returns {Promise<any>}
 */
export function withTimeout(startRequest, timeoutMs, label, abortSignal = null, c = null) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let onAbort = null;

        const cleanup = () => {
            clearTimeout(timeoutId);
            if (onAbort && abortSignal) {
                try { abortSignal.removeEventListener('abort', onAbort); } catch {}
            }
        };

        const timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`${label}超时 (超过 ${timeoutMs / 1000} 秒未响应)`));
        }, timeoutMs);

        if (abortSignal) {
            if (abortSignal.aborted) {
                settled = true;
                cleanup();
                return reject(new Error(`${label}已被中止取消`));
            }
            onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error(`${label}已被用户手动中止取消`));
            };
            try {
                abortSignal.addEventListener('abort', onAbort, { once: true });
            } catch {}
        }

        Promise.resolve()
            .then(startRequest)
            .then(value => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            }, error => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            });
    });
}

/**
 * 尝试通过 SillyTavern 服务端代理 (/api/backends/chat-completions/generate) 发送 OpenAI 请求
 * 绕过浏览器的同源策略与 CORS 限制
 */
async function callTavernBackendProxy(c, { baseProxyUrl, apiKey, modelName, prompt, timeoutMs, abortSignal }) {
    if (typeof fetch !== 'function') {
        throw new Error('当前运行环境缺失 fetch 接口');
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let onExternalAbort = null;
    if (abortSignal) {
        onExternalAbort = () => controller.abort();
        try { abortSignal.addEventListener('abort', onExternalAbort, { once: true }); } catch {}
    }

    try {
        const headers = typeof c?.getRequestHeaders === 'function'
            ? c.getRequestHeaders()
            : { 'Content-Type': 'application/json' };

        const payload = {
            chat_completion_source: 'openai',
            reverse_proxy: baseProxyUrl,
            proxy_password: (apiKey || '').trim(),
            model: modelName,
            messages: [
                { role: 'user', content: prompt }
            ],
            temperature: 0.1,
            max_tokens: 2048,
            stream: false
        };

        const res = await fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            let parsedMsg = '';
            try {
                const j = JSON.parse(errText);
                parsedMsg = j?.error?.message || j?.message || '';
            } catch {}
            throw new Error(`酒馆后端代理响应异常 HTTP ${res.status}: ${parsedMsg || errText.slice(0, 300)}`);
        }

        const data = await res.json();
        if (data?.error) {
            throw new Error(String(data.error?.message || data.error || '酒馆后端代理返回错误'));
        }

        const content = data?.choices?.[0]?.message?.content;
        if (!content) {
            throw new Error('后端代理返回内容为空');
        }
        return { content, model: data?.model || modelName };
    } finally {
        clearTimeout(timeoutId);
        if (onExternalAbort && abortSignal) {
            try { abortSignal.removeEventListener('abort', onExternalAbort); } catch {}
        }
    }
}

/**
 * 通过浏览器/运行环境原生直接 fetch 目标端点
 */
async function callDirectCustomApi({ targetUrl, apiKey, modelName, prompt, timeoutMs, abortSignal }) {
    if (typeof fetch !== 'function') {
        throw new Error('当前运行环境缺失 fetch 接口');
    }

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
        headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let onExternalAbort = null;
    if (abortSignal) {
        onExternalAbort = () => controller.abort();
        try { abortSignal.addEventListener('abort', onExternalAbort, { once: true }); } catch {}
    }

    try {
        const res = await fetch(targetUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: modelName,
                messages: [
                    { role: 'user', content: prompt }
                ],
                max_tokens: 2048,
                temperature: 0.1
            }),
            signal: controller.signal
        });

        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            throw new Error(`独立 API 响应异常 HTTP ${res.status}: ${errBody.slice(0, 300)}`);
        }

        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        if (!content) throw new Error('独立 API 返回内容为空');
        return { content, model: data?.model || modelName };
    } finally {
        clearTimeout(timeoutId);
        if (onExternalAbort && abortSignal) {
            try { abortSignal.removeEventListener('abort', onExternalAbort); } catch {}
        }
    }
}

/**
 * 执行提炼生成请求：
 * 1. 若配置了独立 API：
 *    a. 优先走酒馆服务端代理 (/api/backends/chat-completions/generate)，彻底规避 CORS 与断网
 *    b. 若服务端代理不可用 (非酒馆环境或本地端点)，回退前端直连 fetch
 *    c. 若独立 API 发生任何异常 (CORS 拦截、401 密钥失效、网络崩溃)，绝不中断提炼，平滑降级至酒馆主模型！
 * 2. 否则默认调用酒馆 context.generateRaw 发送单轮自包含 Prompt (杜绝 DeepSeek reasoning_content 错误)
 * 3. 兜底回退至 context.generateQuietPrompt
 *
 * @param {object} c - SillyTavern 上下文对象
 * @param {string} digestPrompt - 自包含提炼提示词
 * @param {object} settings - 插件配置项
 * @param {AbortSignal|null} [abortSignal] - 主动中止信号
 * @returns {Promise<string>}
 */
export async function executeDigestRequest(c, digestPrompt, settings, abortSignal = null) {
    if (abortSignal?.aborted) {
        throw new Error('提炼请求已被主动中止');
    }

    // 方案 A: 独立 API 通道
    if (settings?.useCustomApi && !settings.customApiUrl?.trim() && settings.allowMainModelFallback === false) {
        throw new Error('仅使用独立提炼端点时必须填写地址');
    }
    if (settings?.useCustomApi && settings?.customApiUrl) {
        const targetUrl = normalizeChatCompletionsUrl(settings.customApiUrl);
        const baseProxyUrl = normalizeBaseProxyUrl(settings.customApiUrl);
        const modelName = (settings.customApiModel || 'gpt-4o-mini').trim();
        const apiKey = settings.customApiKey || '';

        console.log(`[${MODULE_NAME}] [Async] 尝试使用自定义 API 发起提炼: ${targetUrl} (模型: ${modelName})`);

        let customApiError = null;

        // 步骤 1: 优先尝试酒馆后端代理转发 (无 CORS 限制，直通云端)
        try {
            const proxyRes = await callTavernBackendProxy(c, {
                baseProxyUrl,
                apiKey,
                modelName,
                prompt: digestPrompt,
                timeoutMs: DIGEST_REQUEST_TIMEOUT_MS,
                abortSignal
            });
            lastDigestExecutionInfo = {
                provider: 'custom_api_proxy',
                model: proxyRes.model || modelName,
                fallbackReason: null,
                timestamp: Date.now()
            };
            return proxyRes.content;
        } catch (proxyErr) {
            if (abortSignal?.aborted) {
                throw new Error('提炼请求已被用户主动中止');
            }
            customApiError = proxyErr;
            console.warn(`[${MODULE_NAME}] [Async] 后端代理通道请求未达预期 (${proxyErr.message})，尝试前端直连...`);
        }

        // 步骤 2: 尝试直接 fetch 端点 (适用于本地 Ollama / LM Studio 或测试套件)
        try {
            const directRes = await callDirectCustomApi({
                targetUrl,
                apiKey,
                modelName,
                prompt: digestPrompt,
                timeoutMs: DIGEST_REQUEST_TIMEOUT_MS,
                abortSignal
            });
            lastDigestExecutionInfo = {
                provider: 'custom_api_direct',
                model: directRes.model || modelName,
                fallbackReason: null,
                timestamp: Date.now()
            };
            return directRes.content;
        } catch (directErr) {
            if (abortSignal?.aborted) {
                throw new Error('提炼请求已被用户主动中止');
            }
            customApiError = directErr;
            console.warn(`[${MODULE_NAME}] [Async] 前端直连端点失败 (${directErr.message})`);
        }

        // 步骤 3: 容灾自愈 —— 独立 API 彻底失效时平滑降级至酒馆主模型
        if (settings.allowMainModelFallback !== false && c &&
            (typeof c.generateRaw === 'function' || typeof c.generateQuietPrompt === 'function')) {
            const fallbackReason = `独立 API 故障降级: ${customApiError?.message || '网络无法连通'}`;
            console.warn(`[${MODULE_NAME}] [API 故障平滑降级] 独立 API (${targetUrl}) 请求失败 (${customApiError?.message})。正在平滑降级至酒馆主模型执行提炼，保护记忆不丢失...`);

            if (typeof c.generateRaw === 'function') {
                const res = await withTimeout(
                    () => c.generateRaw({ prompt: digestPrompt, responseLength: 2048, signal: abortSignal }),
                    DIGEST_REQUEST_TIMEOUT_MS,
                    '原生 generateRaw 提炼请求 (降级兜底)',
                    abortSignal,
                    c
                );
                lastDigestExecutionInfo = {
                    provider: 'tavern_generateRaw',
                    model: 'main_model',
                    fallbackReason,
                    timestamp: Date.now()
                };
                return res;
            }

            if (typeof c.generateQuietPrompt === 'function') {
                const res = await withTimeout(
                    () => c.generateQuietPrompt({ quietPrompt: digestPrompt, responseLength: 2048, removeReasoning: true, signal: abortSignal }),
                    DIGEST_REQUEST_TIMEOUT_MS,
                    '原生 generateQuietPrompt 提炼请求 (降级兜底)',
                    abortSignal,
                    c
                );
                lastDigestExecutionInfo = {
                    provider: 'tavern_generateQuietPrompt',
                    model: 'main_model',
                    fallbackReason,
                    timestamp: Date.now()
                };
                return res;
            }
        }

        throw customApiError || new Error(`独立 API 请求失败且无可用酒馆原生接口降级`);
    }

    // 方案 B: 默认推荐优先使用 generateRaw (单轮独立 Prompt，脱钩前端对话长度限制与历史思维链丢失)
    if (c && typeof c.generateRaw === 'function') {
        const res = await withTimeout(
            () => c.generateRaw({ prompt: digestPrompt, responseLength: 2048, signal: abortSignal }),
            DIGEST_REQUEST_TIMEOUT_MS,
            '原生 generateRaw 提炼请求',
            abortSignal,
            c
        );
        lastDigestExecutionInfo = {
            provider: 'tavern_generateRaw',
            model: 'main_model',
            fallbackReason: null,
            timestamp: Date.now()
        };
        return res;
    }

    // 方案 C: 兜底调用 generateQuietPrompt (显式剥离 reasoning 并指定输出长度)
    if (c && typeof c.generateQuietPrompt === 'function') {
        const res = await withTimeout(
            () => c.generateQuietPrompt({ quietPrompt: digestPrompt, responseLength: 2048, removeReasoning: true, signal: abortSignal }),
            DIGEST_REQUEST_TIMEOUT_MS,
            '原生 generateQuietPrompt 提炼请求',
            abortSignal,
            c
        );
        lastDigestExecutionInfo = {
            provider: 'tavern_generateQuietPrompt',
            model: 'main_model',
            fallbackReason: null,
            timestamp: Date.now()
        };
        return res;
    }

    throw new Error('当前环境未发现可用的文本生成接口 (generateRaw / generateQuietPrompt)');
}

/**
 * 测试独立 API 连通性
 * 发送轻量探针请求，评估网络往返延迟与端点可用性，提供细粒度诊断 (401 密钥失效、CORS 拦截、酒馆兜底能力)
 *
 * @param {object|null} [overrideSettings] - 可选的覆盖配置项
 * @param {object|null} [c] - 可选的上下文对象
 * @returns {Promise<{ success: boolean, via?: string, latency?: number, model?: string, error?: string, isCors?: boolean, isAuthError?: boolean, tavernFallbackAvailable?: boolean }>}
 */
export async function testCustomApiConnection(overrideSettings = null, c = null) {
    const settings = overrideSettings || getSettings();
    if (!settings?.customApiUrl) {
        return { success: false, error: '请先填写 Base URL (例如: https://api.openai.com/v1 或本地 http://localhost:11434/v1)' };
    }

    const context = c || (typeof window !== 'undefined' && window.SillyTavern?.getContext ? window.SillyTavern.getContext() : null);
    const tavernFallbackAvailable = Boolean(context && (typeof context.generateRaw === 'function' || typeof context.generateQuietPrompt === 'function'));

    const baseProxyUrl = normalizeBaseProxyUrl(settings.customApiUrl);
    const targetUrl = normalizeChatCompletionsUrl(settings.customApiUrl);
    const modelName = (settings.customApiModel || 'gpt-4o-mini').trim();
    const apiKey = (settings.customApiKey || '').trim();

    // 优先路径 1: 测试酒馆后端代理连通性 (若在酒馆前端环境中)
    if (typeof window !== 'undefined' && typeof fetch === 'function') {
        const startProxy = Date.now();
        try {
            const proxyRes = await callTavernBackendProxy(context, {
                baseProxyUrl,
                apiKey,
                modelName,
                prompt: 'Respond with the single word "OK".',
                timeoutMs: TEST_CONNECTION_TIMEOUT_MS,
                abortSignal: null
            });
            return {
                success: true,
                via: 'proxy',
                latency: Date.now() - startProxy,
                model: proxyRes.model || modelName,
                reply: proxyRes.content?.slice(0, 30) || 'OK',
                tavernFallbackAvailable
            };
        } catch (proxyErr) {
            console.debug(`[${MODULE_NAME}] 测试后端代理未通过 (${proxyErr.message})，转为直接探测端点...`);
        }
    }

    // 路径 2: 前端直连测试
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
        controller.abort();
    }, TEST_CONNECTION_TIMEOUT_MS);

    const start = Date.now();
    try {
        const res = await fetch(targetUrl, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
                model: modelName,
                messages: [
                    { role: 'user', content: 'Respond with the single word "OK".' }
                ],
                max_tokens: 8,
                temperature: 0.1
            }),
            signal: controller.signal
        });

        const latency = Date.now() - start;

        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            const isAuth = res.status === 401 || errBody.includes('Authentication Fails') || errBody.includes('invalid_api_key');
            if (isAuth) {
                return {
                    success: false,
                    isAuthError: true,
                    latency,
                    error: `API 认证失败 (HTTP 401): API Key 无效或未授权。\n\n【重要提示】若酒馆主会话已配置好此模型且能正常对话，强烈建议直接关闭“启用独立提炼 API”，插件将全自动免 Key 复用酒馆主连接，零配置且无任何报错！`,
                    tavernFallbackAvailable
                };
            }

            return {
                success: false,
                latency,
                error: `HTTP ${res.status} (${res.statusText}): ${errBody.slice(0, 160)}`,
                tavernFallbackAvailable
            };
        }

        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content?.trim();
        return {
            success: true,
            via: 'direct',
            latency,
            model: data?.model || modelName,
            reply: content || 'OK',
            tavernFallbackAvailable
        };
    } catch (e) {
        if (e.name === 'AbortError') {
            return {
                success: false,
                error: `连接超时 (超过 ${TEST_CONNECTION_TIMEOUT_MS / 1000} 秒无响应)`,
                tavernFallbackAvailable
            };
        }

        const isCors = e.name === 'TypeError' || String(e.message).includes('Failed to fetch') || String(e.message).includes('NetworkError');
        if (isCors) {
            return {
                success: false,
                isCors: true,
                error: `跨域请求被拦截 (CORS Error): 浏览器安全策略禁止直接跨域请求商业云端 API (${targetUrl})。智谱/DeepSeek 等服务商未开放前端 CORS 权限。\n\n解决方案：\n1. 【强烈推荐】取消勾选“启用独立提炼 API”，直接使用酒馆当前主模型（通过酒馆后端代理，免填 Key、无 CORS 跨域限制）；\n2. 使用本地模型 (如 Ollama: http://127.0.0.1:11434/v1 或 LM Studio)；\n3. 或配置支持 CORS 跨域的反向代理中转。`,
                tavernFallbackAvailable
            };
        }

        return {
            success: false,
            error: e.message || '网络连接失败',
            tavernFallbackAvailable
        };
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * 单独测试酒馆宿主原生主模型接口连通性 (generateRaw / generateQuietPrompt)
 *
 * @param {object|null} [c=null] - SillyTavern 上下文对象
 * @returns {Promise<{ success: boolean, via: string|null, latency: number, reply?: string, error?: string }>}
 */
export async function testTavernNativeConnection(c = null) {
    const context = c || (typeof window !== 'undefined' && window.SillyTavern?.getContext ? window.SillyTavern.getContext() : null);
    const start = Date.now();

    if (!context) {
        return {
            success: false,
            via: null,
            latency: 0,
            error: '未检测到 SillyTavern 上下文'
        };
    }

    if (typeof context.generateRaw === 'function') {
        try {
            const res = await withTimeout(
                () => context.generateRaw({ prompt: 'Respond with the single word "OK".', responseLength: 16 }),
                TEST_CONNECTION_TIMEOUT_MS,
                '酒馆原生 generateRaw 连通测试',
                null,
                context
            );
            return {
                success: true,
                via: 'tavern_generateRaw',
                latency: Date.now() - start,
                reply: String(res || 'OK').slice(0, 40)
            };
        } catch (err) {
            return {
                success: false,
                via: 'tavern_generateRaw',
                latency: Date.now() - start,
                error: err.message || String(err)
            };
        }
    }

    if (typeof context.generateQuietPrompt === 'function') {
        try {
            const res = await withTimeout(
                () => context.generateQuietPrompt({ quietPrompt: 'Respond with the single word "OK".', responseLength: 16, removeReasoning: true }),
                TEST_CONNECTION_TIMEOUT_MS,
                '酒馆原生 generateQuietPrompt 连通测试',
                null,
                context
            );
            return {
                success: true,
                via: 'tavern_generateQuietPrompt',
                latency: Date.now() - start,
                reply: String(res || 'OK').slice(0, 40)
            };
        } catch (err) {
            return {
                success: false,
                via: 'tavern_generateQuietPrompt',
                latency: Date.now() - start,
                error: err.message || String(err)
            };
        }
    }

    return {
        success: false,
        via: null,
        latency: Date.now() - start,
        error: '当前宿主未提供 generateRaw 或 generateQuietPrompt 接口'
    };
}

/**
 * 双轨并行连通性诊断：严格独立区分【自定义独立提炼 API】与【酒馆原生主模型接口】，杜绝混淆降级结论
 *
 * @param {object|null} [overrideSettings=null]
 * @param {object|null} [c=null]
 */
export async function runDualTrackDiagnostics(overrideSettings = null, c = null) {
    const settings = overrideSettings || getSettings();
    const context = c || (typeof window !== 'undefined' && window.SillyTavern?.getContext ? window.SillyTavern.getContext() : null);
    const customApiEnabled = Boolean(settings?.useCustomApi);

    const customApi = customApiEnabled
        ? await testCustomApiConnection(settings, context)
        : { skipped: true, reason: '未开启独立提炼 API' };

    const tavernNative = await testTavernNativeConnection(context);

    let recommendation = '';
    if (customApiEnabled) {
        if (customApi.success && tavernNative.success) {
            recommendation = `独立提炼 API (${customApi.via === 'proxy' ? '酒馆后端代理' : '前端直连'}) 与酒馆原生主模型均连通正常，双轨热备可用。`;
        } else if (customApi.success && !tavernNative.success) {
            recommendation = `独立提炼 API 连通正常，建议保持开启；酒馆原生接口不可用 (${tavernNative.error})。`;
        } else if (!customApi.success && tavernNative.success) {
            const detail = customApi.isCors ? 'CORS 跨域限制' : (customApi.isAuthError ? '401 密钥无效' : '独立端点故障');
            recommendation = `独立 API 不可用 (${detail})，但酒馆原生通道 (${tavernNative.via}) 正常！建议取消勾选“启用独立提炼 API”或保持主模型降级兜底开启。`;
        } else {
            recommendation = '独立 API 与酒馆原生通道均测试未通过，请先检查酒馆主会话 API 连接设置。';
        }
    } else {
        if (tavernNative.success) {
            recommendation = `当前使用酒馆原生主模型通道 (${tavernNative.via}) 连通正常 (${tavernNative.latency}ms)，免填 Key 无 CORS 限制。`;
        } else {
            recommendation = `酒馆原生主模型通道不可用 (${tavernNative.error})，请检查酒馆主连接或开启独立提炼 API。`;
        }
    }

    return {
        timestamp: new Date().toISOString(),
        customApiEnabled,
        customApi,
        tavernNative,
        recommendation
    };
}
