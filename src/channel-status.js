/**
 * 提炼与 Embedding 真实执行通道可观测性聚合模块 (Channel Observability, v0.1.60)
 *
 * 职责：
 * 1. 统一映射底层执行通道与 Embedding 引擎标签 (formatProviderLabel / formatEmbeddingProviderLabel)
 * 2. 聚合状态持久化记录、运行时遥测 (api / embedding-client) 与最近生成痕迹节点
 * 3. 输出无敏感凭据、只读安全的通道健康快照供 HUD、双轨诊断、一键重试与 SDK 消费
 */

import { getState } from './store.js';
import { getSettings } from './settings.js';
import { getLastDigestExecutionInfo } from './api.js';
import { getLastEmbeddingExecutionInfo } from './embedding-client.js';
import { getGenerationTraces } from './trace.js';

export function formatProviderLabel(provider) {
    switch (provider) {
        case 'custom_api_proxy': return '独立 API (酒馆后端代理)';
        case 'custom_api_direct': return '独立 API (前端直连)';
        case 'tavern_generateRaw': return '酒馆原生 (generateRaw)';
        case 'tavern_generateQuietPrompt': return '酒馆原生 (generateQuietPrompt)';
        case 'sync_tag': return '伴随同步标签 (Sync Tag)';
        default: return provider ? String(provider) : '尚未执行';
    }
}

export function formatEmbeddingProviderLabel(provider) {
    switch (provider) {
        case 'custom_api': return '外部向量 API';
        case 'local_fallback': return '本地降级向量 (256D)';
        case 'local': return '内置本地向量 (256D)';
        case 'disabled': return '已关闭语义向量';
        default: return provider ? String(provider) : '内置本地向量 (256D)';
    }
}

/**
 * 聚合当前提炼通道与 Embedding 向量通道的真实运行状态快照
 * 注意：绝不读取或暴露 customApiKey / embeddingApiKey 等敏感密钥
 *
 * @param {object} [overrides={}]
 * @returns {object}
 */
export function getChannelObservabilitySnapshot(overrides = {}) {
    const state = overrides.state || getState() || {};
    const settings = overrides.settings || getSettings() || {};
    const liveDigest = getLastDigestExecutionInfo() || {};
    const liveEmbedding = getLastEmbeddingExecutionInfo() || {};
    const hasCustomDigestOverride = Boolean(overrides.digestInfo);
    const hasCustomEmbeddingOverride = Boolean(overrides.embeddingInfo);
    const digestInfo = overrides.digestInfo || liveDigest;
    const embeddingInfo = overrides.embeddingInfo || liveEmbedding;
    const traces = Array.isArray(overrides.traces) ? overrides.traces : getGenerationTraces(state);
    const latestTrace = traces.length > 0 ? traces[traces.length - 1] : null;

    // 1. 提炼通道状态汇总
    const actualProvider = hasCustomDigestOverride
        ? (digestInfo.provider ?? state.last_digest_provider ?? latestTrace?.digest?.provider ?? null)
        : (state.last_digest_provider || latestTrace?.digest?.provider || digestInfo.provider || null);

    const model = hasCustomDigestOverride
        ? (digestInfo.model ?? state.last_digest_model ?? latestTrace?.digest?.model ?? null)
        : (state.last_digest_model || latestTrace?.digest?.model || digestInfo.model || null);

    const fallbackReason = hasCustomDigestOverride
        ? (digestInfo.fallbackReason ?? state.last_digest_fallback_reason ?? latestTrace?.digest?.fallback_reason ?? null)
        : (state.last_digest_fallback_reason || latestTrace?.digest?.fallback_reason || digestInfo.fallbackReason || null);

    const lastError = settings.mode === 'sync'
        ? (state.last_sync_error?.error || latestTrace?.digest?.error || null)
        : (state.last_digest_error || state.last_sync_error?.error || latestTrace?.digest?.error || null);

    let digestStatus = 'idle';
    if (lastError) {
        digestStatus = 'error';
    } else if (fallbackReason) {
        digestStatus = 'degraded';
    } else if (actualProvider) {
        digestStatus = 'healthy';
    }

    const digest = {
        configuredMode: settings.mode || 'async',
        customApiEnabled: Boolean(settings.useCustomApi),
        allowMainModelFallback: settings.allowMainModelFallback !== false,
        actualProvider,
        providerLabel: formatProviderLabel(actualProvider),
        model,
        fallbackReason,
        lastError,
        lastSummary: state.last_digest_summary || latestTrace?.digest?.summary || '',
        lastTime: state.last_digest_time || null,
        lastTraceId: latestTrace?.id || null,
        lastDurationMs: typeof latestTrace?.digest?.duration_ms === 'number' ? latestTrace.digest.duration_ms : null,
        status: digestStatus,
        canRetry: Boolean(settings.enabled !== false && (digestStatus === 'error' || digestStatus === 'degraded' || settings.mode === 'async'))
    };

    // 2. Embedding 通道状态汇总
    const memories = Array.isArray(state.memories) ? state.memories : [];
    let totalMemories = 0;
    let externalVectorCount = 0;
    let localVectorCount = 0;

    for (const m of memories) {
        if (!m || m.is_tombstone) continue;
        totalMemories++;
        if (Array.isArray(m.embedding) && m.embedding.length > 0) {
            if (m.embedding_provider === 'custom_api') externalVectorCount++;
            else if (m.embedding_provider === 'local') localVectorCount++;
        }
    }

    const configuredEmb = settings.embeddingProvider || 'local';
    const hasFreshLiveEmbedding = !hasCustomEmbeddingOverride && Number(embeddingInfo.timestamp) > 0;
    let actualEmb = configuredEmb;
    if (hasCustomEmbeddingOverride && embeddingInfo.actualProvider) {
        actualEmb = embeddingInfo.actualProvider;
    } else if (hasFreshLiveEmbedding && embeddingInfo.actualProvider) {
        actualEmb = embeddingInfo.actualProvider;
    } else if (state.last_embedding_provider) {
        actualEmb = state.last_embedding_provider;
    } else if (configuredEmb === 'custom_api' && localVectorCount > 0 && externalVectorCount === 0) {
        actualEmb = 'local_fallback';
    }

    const embFallbackCount = hasCustomEmbeddingOverride
        ? Number(embeddingInfo.fallbackCount || 0)
        : (hasFreshLiveEmbedding ? Number(embeddingInfo.fallbackCount || 0) : Number(state.last_embedding_fallback_count || 0));

    const embFallbackReason = hasCustomEmbeddingOverride
        ? (embeddingInfo.fallbackReason || null)
        : (hasFreshLiveEmbedding ? (embeddingInfo.fallbackReason || null) : (state.last_embedding_fallback_reason || null));

    const embModel = (hasCustomEmbeddingOverride || hasFreshLiveEmbedding)
        ? (embeddingInfo.model || state.last_embedding_model || (configuredEmb === 'custom_api' ? (settings.embeddingModel || 'text-embedding-3-small') : 'local-256d'))
        : (state.last_embedding_model || (configuredEmb === 'custom_api' ? (settings.embeddingModel || 'text-embedding-3-small') : 'local-256d'));

    const embDimensions = (hasCustomEmbeddingOverride || hasFreshLiveEmbedding)
        ? (typeof embeddingInfo.dimensions === 'number' ? embeddingInfo.dimensions : (configuredEmb === 'local' ? 256 : null))
        : (configuredEmb === 'local' ? 256 : null);

    let embStatus = 'healthy';
    if (configuredEmb === 'disabled') {
        embStatus = 'disabled';
    } else if (actualEmb === 'local_fallback' || embFallbackCount > 0 || Boolean(embFallbackReason)) {
        embStatus = 'degraded';
    }

    const embedding = {
        configuredProvider: configuredEmb,
        actualProvider: actualEmb,
        providerLabel: formatEmbeddingProviderLabel(actualEmb),
        model: embModel,
        dimensions: embDimensions,
        fallbackCount: embFallbackCount,
        fallbackReason: embFallbackReason,
        localVectorCount,
        externalVectorCount,
        totalMemories,
        status: embStatus
    };

    let overallHealth = 'idle';
    if (digest.status === 'error') {
        overallHealth = 'error';
    } else if (digest.status === 'degraded' || embedding.status === 'degraded') {
        overallHealth = 'degraded';
    } else if (digest.status === 'healthy') {
        overallHealth = 'healthy';
    }

    return {
        timestamp: new Date().toISOString(),
        overallHealth,
        digest,
        embedding
    };
}
