/**
 * 持续记忆插件配置与常量定义 (v0.2.1)
 */

export const EXTENSION_VERSION = '0.2.1';
export const MODULE_NAME = 'st_persistent_memory';
export const INJECT_KEY = 'PERSISTENT_MEMORY_INJECT';

export const INJECTION_TEMPLATES = {
    STANDARD: 'standard', // 标准中文 (默认，通用RP)
    XML: 'xml',           // 结构化 XML (推荐 Claude 3.5 / GPT-4o)
    ENGLISH: 'english',   // 英文原生 English (推荐英文角色卡)
    COMPACT: 'compact'    // 极简紧凑 Compact (极致节省 Token)
};

export const MEMORY_TYPES = {
    FACT: 'fact',             // 客观物理事实与事件
    STATEMENT: 'statement',   // 角色/用户亲口原话与明确承诺 (不等于未来必兑现)
    INFERENCE: 'inference',   // 角色当下主观推测或心境 (保护演变轨迹)
    TODO: 'todo'              // 剧情钩子/未决事项/待办
};

// 检索注入状态
export const MEMORY_STATUS = {
    PINNED: 'pinned',         // 📌 核心常驻：每轮必带 (受 Token 总预算约束)
    TRIGGERED: 'triggered',   // ⚡ 条件激活：关键词/情境命中才带
    ARCHIVED: 'archived'      // 💤 归档休眠：不参与常规注入
};

// 事实生命周期状态 (与检索状态解耦)
export const MEMORY_LIFECYCLE = {
    ACTIVE: 'active',         // 当前仍然有效
    COMPLETED: 'completed',   // 约定已履行、待办已办结
    SUPERSEDED: 'superseded', // 旧状态已被新事件取代 (如伤势痊愈)
    REFUTED: 'refuted'        // 原有判断已被证实为假 (被证伪)
};

// 记忆知情范围 (Presence Routing 的数据来源)
export const MEMORY_SCOPE = {
    CHARACTER: 'character',   // 仅限特定角色知道的秘密/私人经历
    SHARED: 'shared',         // 在场参与者共同经历
    WORLD: 'world'            // 世界层面的公共公开常识
};

// 场景状态栏 HUD 停靠位置
export const STATUS_BAR_DOCKS = {
    INPUT_TOP: 'input_top',     // 输入框/QR栏上方 (默认，打字时一眼掌握)
    CHAT_TOP: 'chat_top',       // 聊天区吸顶 (固定置顶)
    FLOATING: 'floating'        // 独立悬浮胶囊挂件
};

// 场景状态栏 HUD 视觉皮肤
export const STATUS_BAR_THEMES = {
    GLASS: 'glass',             // 极光毛玻璃 (磨砂半透明，默认)
    CYBER: 'cyber',             // 赛博霓虹 (暗黑荧光)
    PARCHMENT: 'parchment',     // 羊皮纸复古 (奇幻跑团)
    MINIMAL: 'minimal'          // 极简极净 (黑白纯净)
};

// 控制台与弹窗界面主题 (智能跟随酒馆 / 浅色 / 暗夜)
export const UI_THEMES = {
    AUTO: 'auto',
    LIGHT: 'light',
    DARK: 'dark'
};

// 场景状态栏 HUD 预设模板
export const STATUS_BAR_PRESETS = {
    DEFAULT: {
        id: 'default',
        name: '💊 极简紧凑 (默认)',
        desc: '地点、时间、在场角色与当前行动紧凑排列',
        template: '📍 {{location}} ｜ 🕒 {{time}} ｜ 👥 {{characters}} ｜ ⚔️ {{action}}'
    },
    RPG: {
        id: 'rpg',
        name: '🎲 TRPG 跑团 / 地牢探险',
        desc: '古典奇幻与地下城跑团风格，队伍与局势一目了然',
        template: '🏰 [地点: {{location}}] ⏳ [时辰: {{time}}] 🛡️ [同伴: {{characters}}] ⚔️ [状态: {{action}}]'
    },
    GALGAME: {
        id: 'galgame',
        name: '🌸 Galgame / 恋爱日常',
        desc: '粉色氛围与羁绊羁系，突出心境与浪漫场所',
        template: '✨ 场所: {{location}} 💕 氛围: {{tension}} 👫 羁绊: {{characters}}'
    },
    DETECTIVE: {
        id: 'detective',
        name: '🔍 悬疑 / 侦探调查',
        desc: '线索与未决谜团排查，侦破悬疑案件专用',
        template: '📍 案发地: {{location}} ｜ 🕒 时间线: {{time}} ｜ 👥 关系人: {{characters}} ｜ ⚡ 谜团: {{unresolved}}'
    }
};

export const DEFAULT_SETTINGS = {
    enabled: true,
    uiTheme: 'auto',           // 界面主题: 'auto' (自动跟随酒馆) | 'light' (浅色) | 'dark' (暗夜)
    chapterCooperation: false,
    autoHideCovered: false,
    keepRecentFloors: 12,
    showFloatingBubble: true,  // 是否在屏幕上显示快捷悬浮球
    bubbleAutoDock: true,      // 悬浮球边缘吸附与静止半隐藏 (CatGod 风格抽屉拉手)

    // 场景外挂状态栏 HUD (Scene Status Bar & DIY)
    showStatusBar: true,          // 是否在屏幕界面呈现场景状态栏
    statusBarDock: 'input_top',   // 停靠位置: 'input_top' | 'chat_top' | 'floating'
    statusBarTheme: 'glass',      // 视觉主题: 'glass' | 'cyber' | 'parchment' | 'minimal'
    statusBarTemplate: '📍 {{location}} ｜ 🕒 {{time}} ｜ 👥 {{characters}} ｜ ⚔️ {{action}}', // DIY 模板字符串
    statusBarCollapsed: false,    // 是否默认折叠为迷你胶囊

    mode: 'async',             // 'async' (后台静默) | 'sync' (伴随标签)
    asyncFrequency: 3,         // 异步模式下每几轮提炼一次
    digestSliceCount: 6,       // 提炼时回溯的历史消息数量 (2~15)
    injectionDepth: 2,         // 注入深度 (默认 2: 紧贴最新对话上方)
    injectionPosition: 1,      // 1: IN_CHAT, 0: IN_PROMPT
    injectionTemplate: 'standard', // 提示词注入模板: 'standard' | 'xml' | 'english' | 'compact'
    maxSceneTokens: 150,       // L0 现场快照 Token/字符预算上限
    maxTotalMemoryTokens: 450, // 注入总 Token 预算上限 (防止挤占对话窗口)
    maxPinnedCount: 5,         // 常驻记忆最大条数保护
    maxTriggeredCount: 5,      // 激活记忆最大条数保护
    maxWarmCount: 3,           // 缓冲层最大条数（被动态名额挤下来的"余温"条目，0 = 关闭缓冲层）
    warmWindowTurns: 6,        // 缓冲层余温窗口：最近激活楼层距今不超过多少轮才留在缓冲里
    logVerbose: true,          // 控制台详细调试日志

    // 独立提炼 API (自定义兼容 OpenAI 格式，彻底隔离主会话与历史思维链)
    useCustomApi: false,       // 是否启用独立提取 API
    allowMainModelFallback: true, // 保留旧版的故障回退策略，可在高级设置中关闭
    customApiUrl: '',          // 自定义 Base URL (例如 https://api.openai.com/v1 或 http://localhost:11434/v1)
    customApiKey: '',          // 自定义 API Key
    customApiModel: 'gpt-4o-mini', // 自定义提炼模型名称 (如 gpt-4o-mini, deepseek-chat, qwen-turbo 等)

    // 记忆生命周期演进与高阶归并 (Consolidation)
    autoConsolidate: true,     // 是否在活跃记忆达到阈值时自动触发宏观归并压缩
    consolidateThreshold: 10,  // 触发宏观归并的活跃记忆条数阈值 (5~30，优化为更敏捷的 10)

    // 记忆长期衰减与沉睡休眠 (Inactivity Dormancy & Wake-Up)
    autoSleepEnabled: true,    // 长期未命中的记忆自动沉睡休眠
    autoSleepTurns: 20,        // 连续未被检索或提及达到多少轮后自动沉睡休眠 (5~50 轮)
    autoSleepWakeThreshold: 0.60, // 沉睡记忆混合相似度唤醒激活门槛 (0.30~0.95，默认 0.60)

    // 语义检索基建配置 (Semantic Retrieval Infrastructure)
    semanticRetrievalEnabled: true,       // 是否启用语义向量与混合检索
    externalQueryEnabled: false,          // 外部索引不自动授权发送近期消息
    retrievalFusionMethod: 'linear',      // 检索融合算法: 'linear' (经典加权混合) | 'rrf' (工业级倒数排名融合，推荐)
    rrfK: 60,                             // RRF 平滑阻尼系数 (默认 60)
    embeddingProvider: 'local',           // 'local' (内置轻量向量引擎) | 'custom_api' (OpenAI 兼容端点) | 'disabled'
    embeddingApiUrl: '',                  // 独立 Embedding API 端点 (留空沿用 customApiUrl)
    embeddingApiKey: '',                  // 独立 Embedding API Key (留空沿用 customApiKey)
    embeddingModel: 'text-embedding-3-small', // 向量模型 (如 text-embedding-3-small, bge-m3, nomic-embed-text)
    semanticThreshold: 0.25,              // 语义余弦相似度下限激活门槛 (0.1 ~ 0.9)
    semanticWeight: 0.60,                 // 混合打分权重: 语义权重占比 (0.0~1.0, 默认 0.60 语义 + 0.40 词法)
    embeddingBatchThrottleMs: 50,         // 外部 Embedding 批量请求批次间节流延迟 (毫秒，防 429 速率击穿)

    // 世界书关联与协同 (World Info Integration) - 当前会话作用域
    worldBookIntegrationEnabled: true,    // 是否启用世界书条目关联与动态注入
    worldBookContextToExtractor: true,    // 提炼时是否注入当前世界书条目索引供模型参考关联
    worldBookBoostScore: 0.35,            // 命中关联世界书时的激活加权分 (0.0~1.0)

    // 智能信息增量感知提炼节律 (Adaptive Extraction Cadence)
    adaptiveCadenceEnabled: true,         // 是否启用智能信息增量感知 (跳过无实质剧情进展的闲聊)
    adaptiveCadenceMinChars: 60           // 触发提炼所需的最小增量字符数 (低于此值且无转折则智能延迟)
};

export const DEFAULT_STATE = {
    version: 3,
    state_revision: 0,        // 状态修订计数器 (每次落盘递增，供容灾自愈与落盘频次核验使用)
    content_revision: 0,      // 内容修订计数器 (仅在记忆/场景真实增删改时递增，供在途提炼做并发一致性核验)
    scene: {
        scene_id: 'scene_init',   // 场景唯一标识
        location: '',             // 场景/地点
        time: '',                 // 时间/天气/环境
        action: '',               // 正在进行的动作或对话焦点 (可观察状态)
        tension: '',              // 即时气氛或张力
        unresolved: '',           // 当前悬念或未决问题
        in_scene_characters: undefined, // 当前活跃在场的角色名列表 (undefined: 初始未知/默认单聊上下文; []: 明确全员离场无人)
        updated_at: ''            // 快照最后更新时间
    },
    scene_history: [],        // 现场快照时光机历史栈 (保留最近 10 次变更快照)
    memories: [],
    turn_count: 0,
    last_digest_floor: 0,
    last_digest_message: 0,
    last_digest_time: '',
    last_digest_summary: '尚未执行提炼',
    // 提炼准入诊断：记录最近一轮被判据的条目与被降级的条目，避免"静默零沉淀"无从排查
    last_digest_rejections: [],
    last_digest_downgrades: [],
    // 生成痕迹追踪环 (有界保留最近 40 轮轻量化全链路节点，用于 DAG 因果与分叉追溯)
    generation_traces: []
};
