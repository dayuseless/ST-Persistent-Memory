/**
 * ST-Persistent-Memory - 详细与高级参数设置模态弹窗 (Advanced Settings Modal, v0.2.2)
 * 职责：
 * 1. 渲染完整详细模式调优界面（玩法流派预设、提炼节律、Token 预算与缓冲层、提示词模板、语义检索、长程归并/沉睡、世界书协同）
 * 2. 提供一键恢复推荐默认值与全量参数校验入库持久化
 */

import { DEFAULT_SETTINGS } from '../config.js';
import { getSettings, updateSettings, saveSettingsImmediately } from '../settings.js';
import { reindexAllMemories } from '../memory-ops.js';
import { testEmbeddingApiConnection } from '../semantic.js';
import { escapeHtml, GAMEPLAY_PRESETS, applyGameplayPreset, getEffectiveUiTheme } from './common.js';

/**
 * 弹出详细与高级参数设置模态面板
 * 用于在“傻瓜式”默认托管之外，提供精细化的底层指标调整，并支持一键重置为官方推荐默认值
 */
export function showAdvancedSettingsModal(options = {}) {
    if (typeof document === 'undefined') return;

    // 清理已有模态框
    document.querySelectorAll('#pm-advanced-settings-modal').forEach(el => el.remove());

    const settings = getSettings();

    const modalHtml = `
        <div class="pm-modal-backdrop" id="pm-advanced-settings-modal" data-pm-theme="${getEffectiveUiTheme()}">
            <div class="pm-modal-card" style="width: 94%; max-width: 680px; max-height: 88vh; display: flex; flex-direction: column; padding: 16px 20px; box-sizing: border-box; background: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.25);">
                <div class="pm-modal-header" style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px;">
                    <span style="font-weight: 700; color: #0f172a; font-size: 14px; display: flex; align-items: center; gap: 8px;">
                        <i class="fa-solid fa-sliders" style="color: #2563eb;"></i> 详细与高级参数设置 (详细模式)
                    </span>
                    <button class="pm-modal-close" id="pm-adv-modal-close" style="background: none; border: none; font-size: 22px; cursor: pointer; color: #94a3b8; line-height: 1;" title="关闭">&times;</button>
                </div>

                <div class="pm-modal-body" style="overflow-y: auto; flex: 1; padding: 12px 2px; margin: 4px 0;">
                    <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; font-size: 11px; color: #1e40af; line-height: 1.4;">
                        💡 <b>傻瓜式默认设想</b>：平时使用无需改动，系统默认已调优至黄金状态。若有特殊需求（如超长文本、自定义注入深度、特定模型 XML 模板、高阶语义权重），可在此微调底层指标。
                    </div>

                    <!-- 快捷流派预设 -->
                    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px;">
                        <div style="font-size: 11px; font-weight: 700; color: #0f172a; margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between;">
                            <span><i class="fa-solid fa-gamepad" style="color: #6366f1;"></i> 一键套用玩法流派预设 (Gameplay Presets)</span>
                            <span style="font-size: 10px; color: #64748b;">点击自动填入推荐参数</span>
                        </div>
                        <div class="pm-preset-row">
                            ${Object.values(GAMEPLAY_PRESETS).map(gp => `
                                <button type="button" class="pm-gameplay-pill ${(settings.activeGameplayPreset || '') === gp.id ? 'pm-gameplay-active' : ''}" data-gameplay="${gp.id}" title="${escapeHtml(gp.desc)}">
                                    <i class="fa-solid ${gp.icon}" style="color: ${gp.color};"></i> ${escapeHtml(gp.name)}
                                </button>
                            `).join('')}
                        </div>
                    </div>

                    <!-- 模块 1：提炼运行模式与节律编排 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-bolt" style="color: #f59e0b;"></i> 提炼运行模式与自适应节律
                        </div>
                        <div class="pm-input-row pm-mb-8">
                            <label class="pm-input-label">运行模式：</label>
                            <div class="pm-toggle-group">
                                <label class="pm-radio-label">
                                    <input type="radio" name="pm-adv-mode" value="async" ${settings.mode === 'async' ? 'checked' : ''}>
                                    <span>异步后台 (独立提炼)</span>
                                </label>
                                <label class="pm-radio-label">
                                    <input type="radio" name="pm-adv-mode" value="sync" ${settings.mode === 'sync' ? 'checked' : ''}>
                                    <span>伴随标签 (零额外请求)</span>
                                </label>
                            </div>
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">提炼频率 (每 N 轮):</label>
                                <input type="number" id="pm-adv-freq" class="pm-input" min="1" max="20" value="${settings.asyncFrequency || 3}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">历史回溯 (条数):</label>
                                <input type="number" id="pm-adv-slice" class="pm-input" min="2" max="15" value="${settings.digestSliceCount || 6}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">智能增量提炼节律：</label>
                                <select id="pm-adv-adaptive-cadence" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${settings.adaptiveCadenceEnabled !== false ? 'selected' : ''}>启用 (寒暄短句延迟以节约API)</option>
                                    <option value="0" ${settings.adaptiveCadenceEnabled === false ? 'selected' : ''}>停用 (按固定轮数强制触发)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">剧情增量门槛 (字数):</label>
                                <input type="number" id="pm-adv-adaptive-min-chars" class="pm-input" min="20" max="500" value="${settings.adaptiveCadenceMinChars || 60}">
                            </div>
                        </div>
                    </div>

                    <!-- 模块 2：Token 硬预算与配额保护 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-coins" style="color: #10b981;"></i> Token 硬预算与配额保护
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">现场快照上限 (Tok):</label>
                                <input type="number" id="pm-adv-scene-tokens" class="pm-input" min="50" max="800" value="${settings.maxSceneTokens || 150}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">记忆总 Token 预算:</label>
                                <input type="number" id="pm-adv-tokens" class="pm-input" min="150" max="2500" value="${settings.maxTotalMemoryTokens || 450}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">常驻记忆上限 (条):</label>
                                <input type="number" id="pm-adv-max-pinned" class="pm-input" min="1" max="15" value="${settings.maxPinnedCount || 5}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">激活记忆上限 (条):</label>
                                <input type="number" id="pm-adv-max-triggered" class="pm-input" min="1" max="30" value="${settings.maxTriggeredCount || 5}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">缓冲层上限 (条，0=关闭):</label>
                                <input type="number" id="pm-adv-max-warm" class="pm-input" min="0" max="10" value="${settings.maxWarmCount ?? 3}">
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">缓冲余温窗口 (轮):</label>
                                <input type="number" id="pm-adv-warm-window" class="pm-input" min="1" max="30" value="${settings.warmWindowTurns || 6}">
                            </div>
                        </div>
                    </div>

                    <div class="pm-section-card pm-mb-8">
                        <label><input type="checkbox" id="pm-hide-covered" ${settings.autoHideCovered === true ? 'checked' : ''}> 自动隐藏 AI 上下文中的已覆盖旧楼</label>
                        <label>保留最近楼数 <input type="number" id="pm-keep-floors" min="1" max="500" value="${Number(settings.keepRecentFloors) || 12}"></label>
                        <small>仅普通单聊 Chat Completion。提炼后核对当前聊天存档，逐楼以已保存事件替代原文。聊天界面不变，缺证据保留原文。</small>
                    </div>

                    <div class="pm-section-card pm-mb-8">
                        <label><input type="checkbox" id="pm-chapter-coop" ${settings.chapterCooperation === true ? 'checked' : ''}> Meowssiah 章节协作（实验）</label>
                        <small>单聊异步模式下检查已存档的新章节，暂停按轮自动提炼和旧楼隐藏。只提取以角色全名为主语的完整原句，不追补旧章。无法核对来源、姓名或原句的旧转述仅留档。手动提炼仍可用。</small>
                    </div>

                    <!-- 模块 3：提示词注入位置与格式模板 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-syringe" style="color: #6366f1;"></i> 提示词注入位置与格式模板
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">注入位置：</label>
                                <select id="pm-adv-inject-pos" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${(settings.injectionPosition ?? 1) == 1 ? 'selected' : ''}>对话内 (In-Chat @ 深度)</option>
                                    <option value="0" ${(settings.injectionPosition ?? 1) == 0 ? 'selected' : ''}>系统主提示词 (System Prompt)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">对话注入深度 (Depth):</label>
                                <input type="number" id="pm-adv-inject-depth" class="pm-input" min="0" max="20" value="${settings.injectionDepth ?? 2}">
                            </div>
                        </div>
                        <div class="pm-input-row">
                            <label class="pm-input-label">提示词注入格式模板：</label>
                            <select id="pm-adv-inject-template" class="pm-input" style="cursor: pointer;">
                                <option value="standard" ${settings.injectionTemplate === 'standard' || !settings.injectionTemplate ? 'selected' : ''}>🇨🇳 标准中文 (默认，通用RP)</option>
                                <option value="xml" ${settings.injectionTemplate === 'xml' ? 'selected' : ''}>🏷️ 结构化 XML (推荐 Claude 3.5 / GPT-4o)</option>
                                <option value="english" ${settings.injectionTemplate === 'english' ? 'selected' : ''}>🇬🇧 英文原生 English (推荐英文角色卡)</option>
                                <option value="compact" ${settings.injectionTemplate === 'compact' ? 'selected' : ''}>⚡ 极简紧凑 Compact (极致节省 Token)</option>
                            </select>
                        </div>
                    </div>

                    <label class="pm-input-label"><input type="checkbox" id="pm-adv-fallback" ${settings.allowMainModelFallback !== false ? 'checked' : ''}>
                        独立提炼接口失败时，允许把提炼内容交给酒馆主模型
                    </label>
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                            <span style="font-weight: 600; font-size: 12px; color: #0f172a; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-brain" style="color: #8b5cf6;"></i> 语义检索与混合向量 (Hybrid Search)
                            </span>
                            <div class="pm-switch">
                                <input type="checkbox" id="pm-adv-semantic-enabled" ${settings.semanticRetrievalEnabled !== false ? 'checked' : ''}>
                                <span class="pm-slider"></span>
                            </div>
                        </div>
                        <div id="pm-adv-semantic-body" style="${settings.semanticRetrievalEnabled !== false ? 'display: block;' : 'display: none;'}">
                            <div class="pm-grid-2col pm-mb-8">
                                <div class="pm-input-row">
                                    <label class="pm-input-label">向量计算引擎：</label>
                                    <select id="pm-adv-embedding-provider" class="pm-input" style="cursor: pointer;">
                                        <option value="local" ${(settings.embeddingProvider || 'local') === 'local' ? 'selected' : ''}>内置轻量向量引擎 (零依赖/全离线/秒级)</option>
                                        <option value="custom_api" ${settings.embeddingProvider === 'custom_api' ? 'selected' : ''}>外部 OpenAI 兼容端点 (/embeddings)</option>
                                    </select>
                                </div>
                                <div class="pm-input-row">
                                    <label class="pm-input-label">相似度激活门槛 (<span id="pm-adv-val-threshold">${Number(settings.semanticThreshold ?? 0.25).toFixed(2)}</span>):</label>
                                    <input type="range" id="pm-adv-semantic-threshold" min="0.10" max="0.90" step="0.05" value="${settings.semanticThreshold ?? 0.25}" style="width: 100%; cursor: pointer;">
                                </div>
                            </div>
                            <div class="pm-grid-2col pm-mb-8">
                                <div class="pm-input-row">
                                    <label class="pm-input-label">语义/词法打分权重 (<span id="pm-adv-val-weight">${Math.round((settings.semanticWeight ?? 0.60) * 100)}% 语义 + ${Math.round((1 - (settings.semanticWeight ?? 0.60)) * 100)}% 词法</span>):</label>
                                    <input type="range" id="pm-adv-semantic-weight" min="0.0" max="1.0" step="0.05" value="${settings.semanticWeight ?? 0.60}" style="width: 100%; cursor: pointer;">
                                </div>
                                <div class="pm-input-row" style="display: flex; align-items: flex-end;">
                                    <button type="button" id="pm-adv-reindex-btn" class="pm-btn-secondary" style="width: 100%; padding: 6px 10px; font-size: 11px;">
                                        <i class="fa-solid fa-arrows-rotate"></i> 重新索引全库向量
                                    </button>
                                </div>
                            </div>
                            <div id="pm-adv-embedding-api-box" style="${settings.embeddingProvider === 'custom_api' ? 'display: block;' : 'display: none;'} border-top: 1px dashed #cbd5e1; padding-top: 8px;">
                                <label class="pm-input-label"><input type="checkbox" id="pm-adv-external-query" ${settings.externalQueryEnabled === true ? 'checked' : ''}>
                                    允许将现场与最近两条消息发给向量端点，用于匹配同模型索引（默认关闭，关闭时本地检索）
                                </label>
                                <div class="pm-input-row">
                                    <label class="pm-input-label">Embedding Base URL:</label>
                                    <input type="text" id="pm-adv-embedding-url" class="pm-input" value="${escapeHtml(settings.embeddingApiUrl || '')}" placeholder="留空沿用提炼端点，或填写 https://api.openai.com/v1">
                                </div>
                                <div class="pm-grid-2col pm-mb-8">
                                    <div class="pm-input-row">
                                        <label class="pm-input-label">Embedding API Key:</label>
                                        <input type="password" id="pm-adv-embedding-key" class="pm-input" value="${escapeHtml(settings.embeddingApiKey || '')}" placeholder="留空沿用提炼密钥">
                                    </div>
                                    <div class="pm-input-row">
                                        <label class="pm-input-label">向量模型名称:</label>
                                        <input type="text" id="pm-adv-embedding-model" class="pm-input" value="${escapeHtml(settings.embeddingModel || 'text-embedding-3-small')}" placeholder="text-embedding-3-small">
                                    </div>
                                </div>
                                <div class="pm-input-row pm-mb-8">
                                    <label class="pm-input-label">批量请求节流延迟 (毫秒，防 429 速率限制):</label>
                                    <input type="number" id="pm-adv-embedding-throttle" class="pm-input" min="0" max="2000" step="50" value="${settings.embeddingBatchThrottleMs ?? 50}" placeholder="50">
                                </div>
                                <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
                                    <button type="button" id="pm-adv-test-emb-btn" class="pm-btn-test"><i class="fa-solid fa-plug"></i> 测试向量连接</button>
                                    <button type="button" id="pm-adv-inherit-emb-btn" class="pm-btn-test"><i class="fa-solid fa-copy"></i> 继承提炼 API 配置</button>
                                    <span id="pm-adv-emb-status" style="font-size: 11px; font-weight: 500;"></span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- 模块 5：长程演进与生命周期管理 -->
                    <div class="pm-section-card pm-mb-8" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 10px;">
                        <div style="font-weight: 600; font-size: 12px; color: #0f172a; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-boxes-packing" style="color: #0284c7;"></i> 长程演进与休眠生命周期
                        </div>
                        <div class="pm-grid-2col pm-mb-8">
                            <div class="pm-input-row">
                                <label class="pm-input-label">长程宏观自动归并：</label>
                                <select id="pm-adv-auto-consolidate" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${settings.autoConsolidate !== false ? 'selected' : ''}>启用 (达到阈值后台自动压缩)</option>
                                    <option value="0" ${settings.autoConsolidate === false ? 'selected' : ''}>停用 (仅允许手动触发)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">归并触发阈值 (条数):</label>
                                <input type="number" id="pm-adv-consolidate-threshold" class="pm-input" min="5" max="50" value="${settings.consolidateThreshold || 10}">
                            </div>
                        </div>
                        <div class="pm-grid-2col">
                            <div class="pm-input-row">
                                <label class="pm-input-label">闲置记忆自动沉睡：</label>
                                <select id="pm-adv-auto-sleep" class="pm-input" style="cursor: pointer;">
                                    <option value="1" ${settings.autoSleepEnabled !== false ? 'selected' : ''}>启用 (超期未提及自动休眠)</option>
                                    <option value="0" ${settings.autoSleepEnabled === false ? 'selected' : ''}>停用 (始终保持活跃)</option>
                                </select>
                            </div>
                            <div class="pm-input-row">
                                <label class="pm-input-label">沉睡未命中轮数：</label>
                                <input type="number" id="pm-adv-auto-sleep-turns" class="pm-input" min="5" max="100" value="${settings.autoSleepTurns || 20}">
                            </div>
                        </div>
                        <div class="pm-grid-2col" style="margin-top: 6px;">
                            <div class="pm-input-row" style="margin-bottom: 0;">
                                <label class="pm-input-label">沉睡唤醒匹配门槛 (Score):</label>
                                <input type="number" id="pm-adv-auto-sleep-wake-threshold" class="pm-input" min="0.30" max="0.95" step="0.05" value="${settings.autoSleepWakeThreshold !== undefined ? settings.autoSleepWakeThreshold : 0.60}">
                            </div>
                            <div class="pm-input-row" style="margin-bottom: 0; display: flex; align-items: flex-end;">
                                <span style="font-size: 11px; color: #64748b; line-height: 1.4;">
                                    休眠记忆仅在混合检索得分超过此门槛时被自动唤醒（默认 0.60）
                                </span>
                            </div>
                        </div>
                    </div>

                    <!-- 模块 6：世界书会话内协同 -->
                    <div class="pm-section-card" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                            <span style="font-weight: 600; font-size: 12px; color: #0f172a; display: flex; align-items: center; gap: 6px;">
                                <i class="fa-solid fa-book-atlas" style="color: #0284c7;"></i> 世界书深度协同与参考
                            </span>
                            <div class="pm-switch">
                                <input type="checkbox" id="pm-adv-worldbook-enabled" ${settings.worldBookIntegrationEnabled !== false ? 'checked' : ''}>
                                <span class="pm-slider"></span>
                            </div>
                        </div>
                        <div id="pm-adv-worldbook-body" style="${settings.worldBookIntegrationEnabled !== false ? 'display: block;' : 'display: none;'}">
                            <div class="pm-grid-2col">
                                <div class="pm-input-row" style="margin-bottom: 0;">
                                    <label class="pm-switch-wrapper">
                                        <span style="font-size: 12px; color: #334155; font-weight: 600;">提炼时参考世界书条目：</span>
                                        <div class="pm-switch" style="margin-left: 8px;">
                                            <input type="checkbox" id="pm-adv-worldbook-context" ${settings.worldBookContextToExtractor !== false ? 'checked' : ''}>
                                            <span class="pm-slider"></span>
                                        </div>
                                    </label>
                                </div>
                                <div class="pm-input-row" style="margin-bottom: 0;">
                                    <label class="pm-input-label">世界书条目加权 (<span id="pm-adv-val-boost">${Number(settings.worldBookBoostScore ?? 0.35).toFixed(2)}</span>):</label>
                                    <input type="range" id="pm-adv-worldbook-boost" min="0.0" max="1.0" step="0.05" value="${settings.worldBookBoostScore ?? 0.35}" style="width: 100%; cursor: pointer;">
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="pm-modal-footer" style="display: flex; justify-content: space-between; align-items: center; border-top: 1px solid #e2e8f0; padding-top: 12px; margin-top: 4px;">
                    <button type="button" class="pm-btn-secondary" id="pm-adv-restore-btn" style="padding: 6px 12px; font-size: 12px; color: #b45309; border-color: #fde68a; background: #fffbeb;" title="将本面板全部参数重置为官方推荐默认值（保持您的 API 设置）">
                        <i class="fa-solid fa-rotate-left"></i> 恢复推荐默认值
                    </button>
                    <div style="display: flex; gap: 8px;">
                        <button type="button" class="pm-btn-secondary" id="pm-adv-cancel-btn" style="padding: 6px 14px; font-size: 12px;">取消</button>
                        <button type="button" class="pm-btn-primary" id="pm-adv-save-btn" style="padding: 6px 16px; font-size: 12px; background: #059669; border-color: #047857;">
                            <i class="fa-solid fa-check"></i> 保存并应用详细设置
                        </button>
                    </div>
                </div>
            </div>
        </div>
    `;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modalEl = document.getElementById('pm-advanced-settings-modal');
    if (!modalEl) return;

    const closeModal = () => {
        modalEl.remove();
        if (typeof options.onClose === 'function') options.onClose();
    };

    modalEl.querySelector('#pm-adv-modal-close')?.addEventListener('click', closeModal);
    modalEl.querySelector('#pm-adv-cancel-btn')?.addEventListener('click', closeModal);

    // 点击背景遮罩关闭
    modalEl.addEventListener('click', (e) => {
        if (e.target === modalEl) closeModal();
    });

    // 玩法流派快捷预设一键套用
    modalEl.querySelectorAll('.pm-gameplay-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            const gpId = btn.getAttribute('data-gameplay');
            if (gpId) {
                applyGameplayPreset(gpId);
                closeModal();
                showAdvancedSettingsModal(options);
            }
        });
    });

    // 滑块联动展示
    modalEl.querySelector('#pm-adv-semantic-threshold')?.addEventListener('input', (e) => {
        const valSpan = modalEl.querySelector('#pm-adv-val-threshold');
        if (valSpan) valSpan.textContent = Number(e.target.value).toFixed(2);
    });

    modalEl.querySelector('#pm-adv-semantic-weight')?.addEventListener('input', (e) => {
        const valSpan = modalEl.querySelector('#pm-adv-val-weight');
        const sem = Math.round(Number(e.target.value) * 100);
        const lex = 100 - sem;
        if (valSpan) valSpan.textContent = `${sem}% 语义 + ${lex}% 词法`;
    });

    modalEl.querySelector('#pm-adv-worldbook-boost')?.addEventListener('input', (e) => {
        const valSpan = modalEl.querySelector('#pm-adv-val-boost');
        if (valSpan) valSpan.textContent = Number(e.target.value).toFixed(2);
    });

    // 语义检索开关与 Provider 联动
    modalEl.querySelector('#pm-adv-semantic-enabled')?.addEventListener('change', (e) => {
        const body = modalEl.querySelector('#pm-adv-semantic-body');
        if (body) body.style.display = e.target.checked ? 'block' : 'none';
    });

    modalEl.querySelector('#pm-adv-embedding-provider')?.addEventListener('change', (e) => {
        const box = modalEl.querySelector('#pm-adv-embedding-api-box');
        if (box) box.style.display = e.target.value === 'custom_api' ? 'block' : 'none';
    });

    // 世界书开关联动
    modalEl.querySelector('#pm-adv-worldbook-enabled')?.addEventListener('change', (e) => {
        const body = modalEl.querySelector('#pm-adv-worldbook-body');
        if (body) body.style.display = e.target.checked ? 'block' : 'none';
    });

    // 测试 Embedding API 连接
    modalEl.querySelector('#pm-adv-test-emb-btn')?.addEventListener('click', async () => {
        const statusEl = modalEl.querySelector('#pm-adv-emb-status');
        const url = modalEl.querySelector('#pm-adv-embedding-url')?.value?.trim() || getSettings().customApiUrl;
        const key = modalEl.querySelector('#pm-adv-embedding-key')?.value?.trim() || getSettings().customApiKey;
        const model = modalEl.querySelector('#pm-adv-embedding-model')?.value?.trim() || 'text-embedding-3-small';

        if (statusEl) {
            statusEl.style.color = '#0284c7';
            statusEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 测试向量 API 连接中...';
        }

        const res = await testEmbeddingApiConnection({ url, key, model });
        if (statusEl) {
            if (res.ok) {
                statusEl.style.color = '#16a34a';
                statusEl.innerHTML = `<i class="fa-solid fa-check"></i> ${escapeHtml(res.message)}`;
            } else {
                statusEl.style.color = '#dc2626';
                statusEl.innerHTML = `<i class="fa-solid fa-xmark"></i> ${escapeHtml(res.message)}`;
            }
        }
    });

    // 继承提炼 API
    modalEl.querySelector('#pm-adv-inherit-emb-btn')?.addEventListener('click', () => {
        const cur = getSettings();
        const urlInput = modalEl.querySelector('#pm-adv-embedding-url');
        const keyInput = modalEl.querySelector('#pm-adv-embedding-key');
        if (urlInput) urlInput.value = cur.customApiUrl || '';
        if (keyInput) keyInput.value = cur.customApiKey || '';
        window.toastr?.info?.('已同步提炼 API Base URL 与密钥至向量配置', '持续记忆');
    });

    // 重新索引全库向量
    modalEl.querySelector('#pm-adv-reindex-btn')?.addEventListener('click', async e => {
        const button = e.currentTarget;
        const saved = getSettings();
        if (modalEl.querySelector('#pm-adv-embedding-provider')?.value !== saved.embeddingProvider ||
            modalEl.querySelector('#pm-adv-embedding-model')?.value?.trim() !== saved.embeddingModel ||
            modalEl.querySelector('#pm-adv-embedding-url')?.value?.trim() !== saved.embeddingApiUrl ||
            modalEl.querySelector('#pm-adv-embedding-key')?.value?.trim() !== saved.embeddingApiKey) {
            return window.toastr?.warning?.('请先保存向量设置，再重新索引');
        }
        button.disabled = true;
        try {
            const { total, updated, fallback } = await reindexAllMemories(true);
            const message = '已重新索引 ' + updated + ' / ' + total + ' 条记忆';
            if (fallback) window.toastr?.warning?.(message + '，其中 ' + fallback + ' 条使用本地向量', '持续记忆');
            else window.toastr?.success?.(message, '持续记忆');
        } catch (err) {
            window.toastr?.error?.(err.message, '重新索引失败');
        } finally { button.disabled = false; }
    });

    // 一键恢复推荐默认值
    modalEl.querySelector('#pm-adv-restore-btn')?.addEventListener('click', () => {
        const setVal = (sel, val) => {
            const el = modalEl.querySelector(sel);
            if (el) el.value = val;
        };
        const setChecked = (sel, val) => {
            const el = modalEl.querySelector(sel);
            if (el) el.checked = Boolean(val);
        };

        const modeRadios = modalEl.querySelectorAll('input[name="pm-adv-mode"]');
        modeRadios.forEach(r => { r.checked = (r.value === DEFAULT_SETTINGS.mode); });

        setVal('#pm-adv-freq', DEFAULT_SETTINGS.asyncFrequency);
        setVal('#pm-adv-slice', DEFAULT_SETTINGS.digestSliceCount);
        setVal('#pm-adv-adaptive-cadence', DEFAULT_SETTINGS.adaptiveCadenceEnabled ? '1' : '0');
        setVal('#pm-adv-adaptive-min-chars', DEFAULT_SETTINGS.adaptiveCadenceMinChars);

        setVal('#pm-adv-scene-tokens', DEFAULT_SETTINGS.maxSceneTokens);
        setVal('#pm-adv-tokens', DEFAULT_SETTINGS.maxTotalMemoryTokens);
        setVal('#pm-adv-max-pinned', DEFAULT_SETTINGS.maxPinnedCount);
        setVal('#pm-adv-max-triggered', DEFAULT_SETTINGS.maxTriggeredCount);
        setVal('#pm-adv-max-warm', DEFAULT_SETTINGS.maxWarmCount);
        setChecked('#pm-chapter-coop', false);
        setChecked('#pm-hide-covered', DEFAULT_SETTINGS.autoHideCovered);
        setVal('#pm-keep-floors', DEFAULT_SETTINGS.keepRecentFloors);
        setVal('#pm-adv-warm-window', DEFAULT_SETTINGS.warmWindowTurns);

        setVal('#pm-adv-inject-pos', String(DEFAULT_SETTINGS.injectionPosition));
        setVal('#pm-adv-inject-depth', DEFAULT_SETTINGS.injectionDepth);
        setVal('#pm-adv-inject-template', DEFAULT_SETTINGS.injectionTemplate);

        setChecked('#pm-adv-external-query', false);
        setChecked('#pm-adv-semantic-enabled', DEFAULT_SETTINGS.semanticRetrievalEnabled);
        setVal('#pm-adv-embedding-provider', DEFAULT_SETTINGS.embeddingProvider);
        setVal('#pm-adv-semantic-threshold', DEFAULT_SETTINGS.semanticThreshold);
        setVal('#pm-adv-semantic-weight', DEFAULT_SETTINGS.semanticWeight);
        setVal('#pm-adv-embedding-throttle', DEFAULT_SETTINGS.embeddingBatchThrottleMs || 50);

        setVal('#pm-adv-auto-consolidate', DEFAULT_SETTINGS.autoConsolidate ? '1' : '0');
        setVal('#pm-adv-consolidate-threshold', DEFAULT_SETTINGS.consolidateThreshold);
        setVal('#pm-adv-auto-sleep', DEFAULT_SETTINGS.autoSleepEnabled ? '1' : '0');
        setVal('#pm-adv-auto-sleep-turns', DEFAULT_SETTINGS.autoSleepTurns);
        setVal('#pm-adv-auto-sleep-wake-threshold', DEFAULT_SETTINGS.autoSleepWakeThreshold || 0.60);

        setChecked('#pm-adv-worldbook-enabled', DEFAULT_SETTINGS.worldBookIntegrationEnabled);
        setChecked('#pm-adv-worldbook-context', DEFAULT_SETTINGS.worldBookContextToExtractor);
        setVal('#pm-adv-worldbook-boost', DEFAULT_SETTINGS.worldBookBoostScore);

        const thSpan = modalEl.querySelector('#pm-adv-val-threshold');
        if (thSpan) thSpan.textContent = Number(DEFAULT_SETTINGS.semanticThreshold).toFixed(2);
        const wSpan = modalEl.querySelector('#pm-adv-val-weight');
        if (wSpan) wSpan.textContent = `${Math.round(DEFAULT_SETTINGS.semanticWeight * 100)}% 语义 + ${Math.round((1 - DEFAULT_SETTINGS.semanticWeight) * 100)}% 词法`;
        const bSpan = modalEl.querySelector('#pm-adv-val-boost');
        if (bSpan) bSpan.textContent = Number(DEFAULT_SETTINGS.worldBookBoostScore).toFixed(2);

        window.toastr?.info?.('已填入官方推荐最佳实践参数，点击【保存并应用】即可生效。', '持续记忆');
    });

    // 保存并应用详细设置
    modalEl.querySelector('#pm-adv-save-btn')?.addEventListener('click', () => {
        const mode = modalEl.querySelector('input[name="pm-adv-mode"]:checked')?.value || 'async';
        const asyncFrequency = Math.max(1, parseInt(modalEl.querySelector('#pm-adv-freq')?.value) || 3);
        const digestSliceCount = Math.max(2, Math.min(15, parseInt(modalEl.querySelector('#pm-adv-slice')?.value) || 6));
        const adaptiveCadenceEnabled = (modalEl.querySelector('#pm-adv-adaptive-cadence')?.value ?? '1') === '1';
        const adaptiveCadenceMinChars = Math.max(20, Math.min(500, parseInt(modalEl.querySelector('#pm-adv-adaptive-min-chars')?.value) || 60));

        const maxSceneTokens = Math.max(50, Math.min(800, parseInt(modalEl.querySelector('#pm-adv-scene-tokens')?.value) || 150));
        const maxTotalMemoryTokens = Math.max(150, Math.min(2500, parseInt(modalEl.querySelector('#pm-adv-tokens')?.value) || 450));
        const maxPinnedCount = Math.max(1, Math.min(15, parseInt(modalEl.querySelector('#pm-adv-max-pinned')?.value) || 5));
        const maxTriggeredCount = Math.max(1, Math.min(30, parseInt(modalEl.querySelector('#pm-adv-max-triggered')?.value) || 5));
        const rawMaxWarm = parseInt(modalEl.querySelector('#pm-adv-max-warm')?.value);
        const maxWarmCount = isNaN(rawMaxWarm) ? 3 : Math.max(0, Math.min(10, rawMaxWarm));
        const warmWindowTurns = Math.max(1, Math.min(30, parseInt(modalEl.querySelector('#pm-adv-warm-window')?.value) || 6));

        const rawPos = parseInt(modalEl.querySelector('#pm-adv-inject-pos')?.value);
        const injectionPosition = !isNaN(rawPos) ? rawPos : 1;
        const rawDep = parseInt(modalEl.querySelector('#pm-adv-inject-depth')?.value);
        const injectionDepth = !isNaN(rawDep) ? Math.max(0, Math.min(20, rawDep)) : 2;
        const injectionTemplate = modalEl.querySelector('#pm-adv-inject-template')?.value || 'standard';

        const semanticRetrievalEnabled = modalEl.querySelector('#pm-adv-semantic-enabled')?.checked ?? true;
        const embeddingProvider = modalEl.querySelector('#pm-adv-embedding-provider')?.value || 'local';
        const rawSemThresh = parseFloat(modalEl.querySelector('#pm-adv-semantic-threshold')?.value);
        const semanticThreshold = !isNaN(rawSemThresh) ? rawSemThresh : 0.25;
        const rawSemWeight = parseFloat(modalEl.querySelector('#pm-adv-semantic-weight')?.value);
        const semanticWeight = !isNaN(rawSemWeight) ? rawSemWeight : 0.60;
        const embeddingApiUrl = modalEl.querySelector('#pm-adv-embedding-url')?.value?.trim() || '';
        const embeddingApiKey = modalEl.querySelector('#pm-adv-embedding-key')?.value?.trim() || '';
        const embeddingModel = modalEl.querySelector('#pm-adv-embedding-model')?.value?.trim() || 'text-embedding-3-small';
        const rawEmbThrottle = parseInt(modalEl.querySelector('#pm-adv-embedding-throttle')?.value);
        const embeddingBatchThrottleMs = !isNaN(rawEmbThrottle) ? Math.max(0, Math.min(2000, rawEmbThrottle)) : 50;

        const autoConsolidate = (modalEl.querySelector('#pm-adv-auto-consolidate')?.value ?? '1') === '1';
        const rawConsolidateThreshold = parseInt(modalEl.querySelector('#pm-adv-consolidate-threshold')?.value);
        const consolidateThreshold = !isNaN(rawConsolidateThreshold) ? Math.max(5, Math.min(50, rawConsolidateThreshold)) : 10;
        const autoSleepEnabled = (modalEl.querySelector('#pm-adv-auto-sleep')?.value ?? '1') === '1';
        const rawSleepTurns = parseInt(modalEl.querySelector('#pm-adv-auto-sleep-turns')?.value);
        const autoSleepTurns = !isNaN(rawSleepTurns) ? Math.max(5, Math.min(100, rawSleepTurns)) : 20;
        const rawWakeThreshold = parseFloat(modalEl.querySelector('#pm-adv-auto-sleep-wake-threshold')?.value);
        const autoSleepWakeThreshold = (!isNaN(rawWakeThreshold) && rawWakeThreshold >= 0.1 && rawWakeThreshold <= 1.0)
            ? rawWakeThreshold
            : 0.60;

        const worldBookIntegrationEnabled = modalEl.querySelector('#pm-adv-worldbook-enabled')?.checked ?? true;
        const worldBookContextToExtractor = modalEl.querySelector('#pm-adv-worldbook-context')?.checked ?? true;
        const rawWbBoost = parseFloat(modalEl.querySelector('#pm-adv-worldbook-boost')?.value);
        const worldBookBoostScore = !isNaN(rawWbBoost) ? rawWbBoost : 0.35;

        updateSettings({
            mode,
            asyncFrequency,
            digestSliceCount,
            adaptiveCadenceEnabled,
            adaptiveCadenceMinChars,
            maxSceneTokens,
            maxTotalMemoryTokens,
            maxPinnedCount,
            maxTriggeredCount,
            maxWarmCount,
            warmWindowTurns,
            chapterCooperation: mode === 'async' && modalEl.querySelector('#pm-chapter-coop')?.checked === true,
            autoHideCovered: !(mode === 'async' && modalEl.querySelector('#pm-chapter-coop')?.checked) && modalEl.querySelector('#pm-hide-covered')?.checked === true,
            keepRecentFloors: Math.max(1, Math.min(500, parseInt(modalEl.querySelector('#pm-keep-floors')?.value, 10) || 12)),
            injectionPosition,
            injectionDepth,
            injectionTemplate,
            semanticRetrievalEnabled,
            embeddingProvider,
            allowMainModelFallback: modalEl.querySelector('#pm-adv-fallback')?.checked ?? true,
            externalQueryEnabled: embeddingProvider === 'custom_api' && !!modalEl.querySelector('#pm-adv-external-query')?.checked,
            semanticThreshold,
            semanticWeight,
            embeddingApiUrl,
            embeddingApiKey,
            embeddingModel,
            embeddingBatchThrottleMs,
            autoConsolidate,
            consolidateThreshold,
            autoSleepEnabled,
            autoSleepTurns,
            autoSleepWakeThreshold,
            worldBookIntegrationEnabled,
            worldBookContextToExtractor,
            worldBookBoostScore
        });

        const ok = saveSettingsImmediately();
        closeModal();

        if (typeof options.onSave === 'function') {
            options.onSave();
        }

        if (ok) {
            window.toastr?.success?.('详细高级参数已保存并立即生效！', '持续记忆');
        } else {
            window.toastr?.error?.('保存配置失败，请检查浏览器控制台', '持续记忆');
        }
    });
}
