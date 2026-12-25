/**
 * 外部 Embedding API 客户端与向量批量索引模块 (v0.1.60)
 *
 * 职责：
 * 1. 通用 OpenAI 兼容 /embeddings 批量接口调用（429/5xx 重试、Retry-After、超时与乱序防护）
 * 2. 外部 Embedding API 连通性诊断测试
 * 3. 在线查询向量获取与全量记忆库异步/同步分批重建索引（含本地向量降级）
 */

import { MODULE_NAME } from './config.js';
import {
    computeMemoryEmbeddingHash,
    embeddingModelKey,
    getMemoryEmbeddingText,
    isEmbeddingDirty,
    syncEnsureLocalEmbedding
} from './vector.js';

export const EMBEDDING_TIMEOUT_MS = 15000;
export const DEFAULT_EMBEDDING_MAX_RETRIES = 2;
export const DEFAULT_EMBEDDING_INITIAL_DELAY_MS = 400;
export const DEFAULT_EMBEDDING_MAX_DELAY_MS = 5000;
export const DEFAULT_BATCH_THROTTLE_MS = 50;

let lastEmbeddingExecutionInfo = {
    configuredProvider: null,
    actualProvider: null,
    model: null,
    dimensions: null,
    fallbackCount: 0,
    fallbackReason: null,
    latency: null,
    timestamp: 0
};

/**
 * 获取最近一次 Embedding 执行通道与降级遥测信息
 */
export function getLastEmbeddingExecutionInfo() {
    return { ...lastEmbeddingExecutionInfo };
}

/**
 * 重置 Embedding 执行遥测状态
 */
export function resetLastEmbeddingExecutionInfo() {
    lastEmbeddingExecutionInfo = {
        configuredProvider: null,
        actualProvider: null,
        model: null,
        dimensions: null,
        fallbackCount: 0,
        fallbackReason: null,
        latency: null,
        timestamp: 0
    };
}

/**
 * 通用 OpenAI 兼容 /embeddings 接口调用
 * 内置速率限制重试 (429 Backoff)、临时服务异常重试 (5xx) 与网络抖动自愈
 */
export async function fetchApiEmbedding(texts, options = {}) {
    const {
        apiUrl,
        apiKey,
        model = 'text-embedding-3-small',
        timeoutMs = EMBEDDING_TIMEOUT_MS,
        maxRetries = DEFAULT_EMBEDDING_MAX_RETRIES,
        initialDelayMs = DEFAULT_EMBEDDING_INITIAL_DELAY_MS,
        maxDelayMs = DEFAULT_EMBEDDING_MAX_DELAY_MS
    } = options;

    if (!apiUrl || typeof apiUrl !== 'string') {
        throw new Error('未提供有效的 Embedding API Base URL');
    }

    let endpoint = apiUrl.trim().replace(/\/+$/, '');
    if (!endpoint.endsWith('/embeddings')) {
        endpoint = `${endpoint}/embeddings`;
    }

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
        headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }

    const inputTexts = Array.isArray(texts) ? texts : [texts];

    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model: model.trim() || 'text-embedding-3-small',
                    input: inputTexts
                }),
                signal: controller.signal
            });

            if (!res.ok) {
                const isRetryable = res.status === 429 || (res.status >= 500 && res.status <= 504);
                if (isRetryable && attempt < maxRetries) {
                    let waitTime = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 50));
                    // 检查 Retry-After 标头 (秒数或 HTTP-date)
                    const retryAfter = res.headers?.get ? (res.headers.get('retry-after') || res.headers.get('Retry-After')) : null;
                    if (retryAfter) {
                        const parsedSec = parseFloat(retryAfter);
                        if (!isNaN(parsedSec) && parsedSec > 0) {
                            waitTime = Math.min(maxDelayMs, Math.round(parsedSec * 1000));
                        }
                    }
                    console.warn(`[${MODULE_NAME}] [Embedding] 外部 API 触发限流或临时错误 (HTTP ${res.status})，等待 ${waitTime}ms 后重试 (尝试 ${attempt + 1}/${maxRetries})...`);
                    await new Promise(r => setTimeout(r, waitTime));
                    continue;
                }

                const errText = await res.text().catch(() => '');
                throw new Error(`Embedding API 响应错误 HTTP ${res.status}: ${errText.slice(0, 200)}`);
            }

            const data = await res.json();
            if (!data || !Array.isArray(data.data)) {
                throw new Error('Embedding API 返回数据格式缺失 data 数组');
            }

            // Never shift later embeddings onto earlier records if an index is missing.
            const ordered = Array(inputTexts.length);
            for (const [i, item] of data.data.entries()) {
                const index = item.index ?? i;
                if (!Number.isInteger(index) || index < 0 || index >= ordered.length || index in ordered) {
                    throw new Error('向量响应索引无效');
                }
                ordered[index] = item.embedding;
            }
            return ordered;
        } catch (err) {
            lastError = err;
            if (err.name === 'AbortError') {
                lastError = new Error(`Embedding API 请求超时 (超过 ${timeoutMs / 1000} 秒未响应)`);
            }
            // 若为可重试的网络抖动且未达重试上限
            const isNetworkErr = err.name !== 'AbortError' && (err.name === 'TypeError' || err.message?.includes('fetch failed') || err.message?.includes('network'));
            if (isNetworkErr && attempt < maxRetries) {
                const waitTime = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 50));
                console.warn(`[${MODULE_NAME}] [Embedding] 外部 API 网络异常 (${err.message})，等待 ${waitTime}ms 后重试 (尝试 ${attempt + 1}/${maxRetries})...`);
                await new Promise(r => setTimeout(r, waitTime));
                continue;
            }
            throw lastError;
        } finally {
            clearTimeout(timeoutId);
        }
    }

    throw lastError || new Error('Embedding API 重试用尽');
}

/**
 * 测试 Embedding API 连通性
 */
export async function testEmbeddingApiConnection(options = {}) {
    const start = Date.now();
    const targetModel = options.model || 'text-embedding-3-small';
    try {
        const testText = 'SillyTavern Persistent Memory Embedding Ping';
        const embeddings = await fetchApiEmbedding([testText], options);
        const latency = Date.now() - start;

        if (Array.isArray(embeddings) && embeddings.length > 0 && Array.isArray(embeddings[0])) {
            lastEmbeddingExecutionInfo = {
                configuredProvider: 'custom_api',
                actualProvider: 'custom_api',
                model: targetModel,
                dimensions: embeddings[0].length,
                fallbackCount: 0,
                fallbackReason: null,
                latency,
                timestamp: Date.now()
            };
            return {
                success: true,
                latency,
                dimensions: embeddings[0].length,
                model: targetModel
            };
        }
        lastEmbeddingExecutionInfo = {
            configuredProvider: 'custom_api',
            actualProvider: 'local_fallback',
            model: targetModel,
            dimensions: null,
            fallbackCount: 1,
            fallbackReason: 'API 返回的嵌入向量结构异常',
            latency,
            timestamp: Date.now()
        };
        return {
            success: false,
            error: 'API 返回的嵌入向量结构异常'
        };
    } catch (err) {
        lastEmbeddingExecutionInfo = {
            configuredProvider: 'custom_api',
            actualProvider: 'local_fallback',
            model: targetModel,
            dimensions: null,
            fallbackCount: 1,
            fallbackReason: err.message || String(err),
            latency: Date.now() - start,
            timestamp: Date.now()
        };
        return {
            success: false,
            error: err.message || String(err)
        };
    }
}

// Network retrieval is opt-in. If the model, dimensions or text changed,
// compare the local pair instead of mixing unrelated embedding spaces.
export async function fetchQueryEmbedding(queryText, settings) {
    if (settings.embeddingProvider !== 'custom_api' || settings.externalQueryEnabled !== true ||
        settings.semanticRetrievalEnabled === false || !queryText) return null;
    const key = embeddingModelKey(settings);
    const model = settings.embeddingModel || 'text-embedding-3-small';
    const start = Date.now();
    try {
        const [vector] = await fetchApiEmbedding([queryText], {
            apiUrl: settings.embeddingApiUrl || settings.customApiUrl,
            apiKey: settings.embeddingApiKey || settings.customApiKey,
            model,
            timeoutMs: 4500, maxRetries: 0
        });
        const valid = Array.isArray(vector) && vector.length && vector.every(Number.isFinite);
        lastEmbeddingExecutionInfo = {
            configuredProvider: 'custom_api',
            actualProvider: valid ? 'custom_api' : 'local_fallback',
            model,
            dimensions: valid ? vector.length : null,
            fallbackCount: valid ? 0 : 1,
            fallbackReason: valid ? null : '查询向量响应格式无效',
            latency: Date.now() - start,
            timestamp: Date.now()
        };
        return valid ? { key, vector, queryText } : null;
    } catch (err) {
        lastEmbeddingExecutionInfo = {
            configuredProvider: 'custom_api',
            actualProvider: 'local_fallback',
            model,
            dimensions: null,
            fallbackCount: 1,
            fallbackReason: err.message || String(err),
            latency: Date.now() - start,
            timestamp: Date.now()
        };
        throw err;
    }
}

/**
 * 批量为记忆库建立/更新向量索引 (同步/异步双通道)
 */
export async function reindexMemories(memories, settings = {}, onProgress = null) {
    if (!Array.isArray(memories)) return { total: 0, updated: 0 };

    const provider = settings.embeddingProvider || 'local';
    const modelKey = embeddingModelKey(settings);
    const dirtyList = memories.filter(m => isEmbeddingDirty(m, provider) ||
        (provider === 'custom_api' && m.embedding_model_key !== modelKey));

    if (dirtyList.length === 0) {
        return { total: memories.length, updated: 0 };
    }

    const startedAt = Date.now();
    let updatedCount = 0;

    // 通道 1: 本地内置向量化引擎 (纯同步极速计算)
    if (provider === 'local' || provider === 'disabled') {
        for (let i = 0; i < dirtyList.length; i++) {
            const m = dirtyList[i];
            if (syncEnsureLocalEmbedding(m)) {
                updatedCount++;
            }
            if (typeof onProgress === 'function') {
                onProgress(i + 1, dirtyList.length);
            }
        }
        lastEmbeddingExecutionInfo = {
            configuredProvider: provider,
            actualProvider: provider,
            model: provider === 'local' ? 'local-256d' : null,
            dimensions: provider === 'local' ? 256 : null,
            fallbackCount: 0,
            fallbackReason: null,
            latency: Date.now() - startedAt,
            timestamp: Date.now()
        };
        return { total: memories.length, updated: updatedCount };
    }

    // 通道 2: 外部 API (OpenAI 兼容端点批量处理)
    if (provider === 'custom_api') {
        const apiUrl = settings.embeddingApiUrl || settings.customApiUrl;
        const apiKey = settings.embeddingApiKey || settings.customApiKey;
        const model = settings.embeddingModel || 'text-embedding-3-small';
        const batchThrottleMs = typeof settings.embeddingBatchThrottleMs === 'number'
            ? settings.embeddingBatchThrottleMs
            : DEFAULT_BATCH_THROTTLE_MS;

        let fallbackCount = 0;
        let lastFallbackReason = null;
        let firstDims = null;

        // 批量分块请求 (每批 16 条)
        const BATCH_SIZE = 16;
        for (let i = 0; i < dirtyList.length; i += BATCH_SIZE) {
            const chunk = dirtyList.slice(i, i + BATCH_SIZE);
            if (settings.isCurrent && !settings.isCurrent()) throw new Error('会话或记忆已变化，已停止索引');
            const texts = chunk.map(m => getMemoryEmbeddingText(m));

            try {
                const vectors = await fetchApiEmbedding(texts, {
                    apiUrl,
                    apiKey,
                    model,
                    maxRetries: settings.embeddingMaxRetries ?? DEFAULT_EMBEDDING_MAX_RETRIES,
                    initialDelayMs: settings.embeddingInitialDelayMs ?? DEFAULT_EMBEDDING_INITIAL_DELAY_MS
                });
                for (let j = 0; j < chunk.length; j++) {
                    const m = chunk[j];
                    if (getMemoryEmbeddingText(m) !== texts[j]) continue;
                    if (Array.isArray(vectors[j]) && vectors[j].length > 0 && vectors[j].every(Number.isFinite)) {
                        if (firstDims === null) firstDims = vectors[j].length;
                        m.embedding = vectors[j];
                        m.embedding_hash = computeMemoryEmbeddingHash(m);
                        m.embedding_provider = 'custom_api';
                        m.embedding_model_key = modelKey;
                        updatedCount++;
                    } else {
                        // 单条降级
                        syncEnsureLocalEmbedding(m);
                        updatedCount++;
                        fallbackCount++;
                        lastFallbackReason = lastFallbackReason || '外部 Embedding 返回无效向量结构';
                    }
                }
            } catch (err) {
                console.warn(`[${MODULE_NAME}] [Semantic] 外部 Embedding API 调用失败，自动降级为本地向量引擎:`, err.message);
                lastFallbackReason = err.message || String(err);
                // 批次降级为本地向量
                for (const m of chunk) {
                    syncEnsureLocalEmbedding(m);
                    updatedCount++;
                    fallbackCount++;
                }
            }

            if (typeof onProgress === 'function') {
                onProgress(Math.min(dirtyList.length, i + BATCH_SIZE), dirtyList.length);
            }

            // 批次间速率控制节流 (若还有下一批)
            if (i + BATCH_SIZE < dirtyList.length && batchThrottleMs > 0) {
                await new Promise(r => setTimeout(r, batchThrottleMs));
            }
        }
        lastEmbeddingExecutionInfo = {
            configuredProvider: 'custom_api',
            actualProvider: fallbackCount > 0 ? 'local_fallback' : 'custom_api',
            model,
            dimensions: firstDims ?? (fallbackCount > 0 ? 256 : null),
            fallbackCount,
            fallbackReason: fallbackCount > 0 ? lastFallbackReason : null,
            latency: Date.now() - startedAt,
            timestamp: Date.now()
        };
        return { total: memories.length, updated: updatedCount };
    }

    return { total: memories.length, updated: updatedCount };
}
