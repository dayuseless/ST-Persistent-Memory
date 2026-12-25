/**
 * ST-Persistent-Memory - 插件配置读写与脱敏备份服务 (Settings Manager, v0.1.60)
 * 职责：
 * 1. 从 SillyTavern extensionSettings 与本地脱敏备份读取并补全默认配置 (getSettings)
 * 2. 提供配置增量更新契约 (updateSettings) 与章节协作 epoch 初始化联动
 * 3. 对 localStorage 备份执行敏感 API Key 与外部查询标志脱敏，防止凭据泄漏
 * 4. 即时持久化扩展配置 (saveSettingsImmediately)
 */

import { MODULE_NAME, DEFAULT_SETTINGS } from './config.js';
import { armChapters } from './chapter-coop.js';

let settingsCache = null;
let hostSaveSettingsFn = null;

function getContext() {
    return window.SillyTavern?.getContext?.() ?? null;
}

function getExtSettingsObject() {
    const c = getContext();
    return c?.extensionSettings ?? c?.extension_settings ?? window?.extension_settings ?? null;
}

/**
 * P1-04 修复：针对 localStorage 备份执行敏感凭据脱敏过滤
 * 严禁将用户 API Key 以明文形式备份至浏览器共享本地存储中
 */
function getSanitizedSettingsForBackup(settings) {
    if (!settings || typeof settings !== 'object') return {};
    const safe = Object.assign({}, settings);
    delete safe.customApiKey;
    delete safe.embeddingApiKey;
    delete safe.externalQueryEnabled;
    return safe;
}

/**
 * 调用宿主原生持久化方法，确保真正即时落盘
 */
async function invokeHostSaveSettings() {
    if (typeof hostSaveSettingsFn === 'function') {
        try {
            await hostSaveSettingsFn();
            return true;
        } catch {}
    }
    const c = getContext();
    if (typeof c?.saveSettings === 'function') {
        try {
            await c.saveSettings();
            return true;
        } catch {}
    }
    try {
        if (typeof window !== 'undefined') {
            const mod = await import('/script.js');
            if (typeof mod?.saveSettings === 'function') {
                hostSaveSettingsFn = mod.saveSettings;
                await hostSaveSettingsFn();
                return true;
            }
        }
    } catch {}
    if (typeof c?.saveSettingsDebounced === 'function') {
        try {
            c.saveSettingsDebounced();
            return true;
        } catch {}
    }
    return false;
}

export function getSettings() {
    const extSettings = getExtSettingsObject();

    let restored = null;
    try {
        if (typeof localStorage !== 'undefined') {
            const raw = localStorage.getItem('ST_PM_SETTINGS_BACKUP');
            if (raw) {
                restored = JSON.parse(raw);
                if (restored && (restored.customApiKey || restored.embeddingApiKey || restored.externalQueryEnabled)) {
                    delete restored.externalQueryEnabled;
                    delete restored.customApiKey;
                    delete restored.embeddingApiKey;
                    localStorage.setItem('ST_PM_SETTINGS_BACKUP', JSON.stringify(restored));
                }
            }
        }
    } catch {}

    // 1. 优先从 SillyTavern 官方 extensionSettings 载入与维护
    if (extSettings) {
        if (!extSettings[MODULE_NAME]) {
            extSettings[MODULE_NAME] = Object.assign({}, DEFAULT_SETTINGS, restored || {});
        } else {
            // 确保旧版本配置缺省的默认值被全量补齐 (如 mode)
            for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
                if (extSettings[MODULE_NAME][key] === undefined) {
                    extSettings[MODULE_NAME][key] = (restored && restored[key] !== undefined) ? restored[key] : val;
                }
            }
            // 防御保护：若 localStorage 备份中存在用户自定义的 Token 预算等关键配置，优先恢复生效
            if (restored) {
                if (restored.maxSceneTokens !== undefined && extSettings[MODULE_NAME].maxSceneTokens === DEFAULT_SETTINGS.maxSceneTokens && restored.maxSceneTokens !== DEFAULT_SETTINGS.maxSceneTokens) {
                    extSettings[MODULE_NAME].maxSceneTokens = restored.maxSceneTokens;
                }
                if (restored.maxTotalMemoryTokens !== undefined && extSettings[MODULE_NAME].maxTotalMemoryTokens === DEFAULT_SETTINGS.maxTotalMemoryTokens && restored.maxTotalMemoryTokens !== DEFAULT_SETTINGS.maxTotalMemoryTokens) {
                    extSettings[MODULE_NAME].maxTotalMemoryTokens = restored.maxTotalMemoryTokens;
                }
            }
        }
        settingsCache = extSettings[MODULE_NAME];
        return settingsCache;
    }

    // 2. 运行环境尚未完全就绪时的持久化兜底
    if (!settingsCache) {
        settingsCache = Object.assign({}, DEFAULT_SETTINGS, restored || {});
    }
    return settingsCache;
}

export function updateSettings(patch) {
    if (!patch || typeof patch !== 'object') return false;
    const cleanPatch = typeof structuredClone === 'function' ? structuredClone(patch) : JSON.parse(JSON.stringify(patch));
    const settings = getSettings();
    const starting = settings.chapterCooperation !== true || !settings.enabled || settings.mode !== 'async' || !settings.chapterEpoch;
    delete cleanPatch.chapterEpoch;
    Object.assign(settings, cleanPatch);
    if (settings.chapterCooperation === true && settings.enabled && settings.mode === 'async' && starting) {
        settings.chapterEpoch = globalThis.crypto?.randomUUID?.() || Date.now().toString(36);
        armChapters(getContext(), settings);
    }

    if (settingsCache && settingsCache !== settings) {
        Object.assign(settingsCache, cleanPatch);
    }

    const extSettings = getExtSettingsObject();
    if (extSettings) {
        extSettings[MODULE_NAME] = settings;
    }

    const c = getContext();
    c?.saveSettingsDebounced?.();

    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('ST_PM_SETTINGS_BACKUP', JSON.stringify(getSanitizedSettingsForBackup(settings)));
        }
    } catch {}

    try {
        window.__persistentMemory?.injectNow?.();
    } catch {}

    // 对外契约：patch 合法并已写入内存与宿主配置，返回 true。
    // 返回 false 只表示入参非法，绝不代表"写了一半"—— 中途失败会向上抛异常。
    return true;
}

/**
 * 立即持久化配置 (双重保险：宿主主配置即时落盘 + 本地安全脱敏备份)
 */
export function saveSettingsImmediately() {
    const c = getContext();
    const settings = getSettings();
    try {
        const extSettings = getExtSettingsObject();
        if (extSettings) {
            extSettings[MODULE_NAME] = settings;
        }
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('ST_PM_SETTINGS_BACKUP', JSON.stringify(getSanitizedSettingsForBackup(settings)));
        }

        invokeHostSaveSettings();

        try {
            window.__persistentMemory?.injectNow?.();
        } catch {}
        return true;
    } catch (e) {
        console.error(`[${MODULE_NAME}] 立即保存配置失败:`, e);
        return false;
    }
}
