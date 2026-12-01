/**
 * 持续记忆访问控制与统一数据准入判定层 (Unified ACL & Ingestion Gate, v0.1.59)
 *
 * 核心设计纪律：
 * 1. 权责解耦：AI 负责提出记忆变更建议，ACL 负责验证变更合法性，状态引擎负责执行状态落盘。
 * 2. 来源与可信度解耦：数据来源 (AI提炼 / 历史回溯 / 备份导入 / 手工录入 / 长程归并) 不等于数据可信度。
 *    所有外部与内部数据统一经由本模块执行：格式规范化 -> 结构合法性校验 -> 权威参与者 ACL 校验 -> 越权提权防线。
 * 3. 严格 Fail-Closed：校验未通过坚决拒绝入库，受限私密与共享记忆绝不静默降级为 world 公共记忆。
 * 4. 双向准入/准出闭环：准入 (Ingress) 严格核验参与者资质，准出 (Egress) 严格核验生成接收主体 (POV) 与在场保密约束。
 */

import { MODULE_NAME, MEMORY_TYPES, MEMORY_STATUS, MEMORY_LIFECYCLE, MEMORY_SCOPE } from './config.js';

const VALID_TYPES = new Set(Object.values(MEMORY_TYPES));
const VALID_SCOPES = new Set(Object.values(MEMORY_SCOPE));
const VALID_LIFECYCLES = new Set(Object.values(MEMORY_LIFECYCLE));
const VALID_STATUSES = new Set(Object.values(MEMORY_STATUS));

/**
 * 记忆类型别名归一表。
 * 提炼模型偶尔会输出中文枚举或同义英文（"事件""关系""promise"），
 * 旧实现一律按非法类型整条丢弃，表现为"提炼很多轮却零沉淀"。
 * 此处只做**语义等价**归一；真正未知的类型仍然 Fail-Closed 拒绝。
 */
const TYPE_ALIASES = new Map([
    ['fact', 'fact'], ['事实', 'fact'], ['事件', 'fact'], ['设定', 'fact'], ['event', 'fact'], ['detail', 'fact'],
    ['statement', 'statement'], ['承诺', 'statement'], ['原话', 'statement'], ['对话', 'statement'], ['promise', 'statement'], ['said', 'statement'],
    ['inference', 'inference'], ['推测', 'inference'], ['心理', 'inference'], ['心境', 'inference'], ['情感', 'inference'], ['关系', 'inference'], ['relationship', 'inference'], ['emotion', 'inference'], ['feeling', 'inference'],
    ['todo', 'todo'], ['待办', 'todo'], ['伏笔', 'todo'], ['未决', 'todo'], ['hint', 'todo'], ['thread', 'todo']
]);

/**
 * 允许"剧情实体降级"的来源：AI 提炼 / 历史回溯 / 归并。
 * 人工录入与备份导入必须维持严格 Fail-Closed（用户显式指定的归属不容静默改写，
 * 导入数据可能来自其它会话，放开就会串权限）。
 */
const STORY_DOWNGRADE_SOURCES = new Set(['ai_extraction', 'backlog', 'backlog_digest', 'consolidation', 'consolidator']);

function resolveOptionsContext(options) {
    if (options && options.context !== undefined) return options.context;
    return typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null;
}

/**
 * 是否允许把"模型自行署名、但不在权威参与者名单内"的剧情实体记忆降级处理。
 * 群聊维持原样（Fail-Closed）：角色众多时正是越权风险最高的场景。
 */
function canDowngradeStoryEntity(options) {
    if (!options || !STORY_DOWNGRADE_SOURCES.has(options.source)) return false;
    const c = resolveOptionsContext(options);
    if (c && c.groupId) return false;
    return true;
}

const normalizeName = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/**
 * witness 三态归一：true / false / undefined。
 * undefined 表示"未标注"——既包括旧版本历史记忆，也包括模型漏输出。
 * 缺省语义固定为"按可见处理"，保证升级前后注入行为一致，绝不让旧存档因为少一个字段而失忆。
 */
export function normalizeWitness(v) {
    if (v === true || v === false) return v;
    if (v === 1) return true;
    if (v === 0) return false;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === 'true' || s === '是' || s === 'yes') return true;
        if (s === 'false' || s === '否' || s === 'no') return false;
    }
    return undefined;
}

const nameLooseMatch = (a, b) => {
    const x = normalizeName(a);
    const y = normalizeName(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (x.length >= 2 && y.includes(x)) return true;
    if (y.length >= 2 && x.includes(y)) return true;
    return false;
};

/**
 * 单聊中，生成主体本身就是这场对话的当事人（name1 / name2），视为天然在场。
 * 群聊返回 false，维持原有现场核验口径。
 */
function isCoreParticipant(recipient, options) {
    const c = resolveOptionsContext(options);
    if (!c || c.groupId) return false;
    const name1 = c.name1 || '';
    const name2 = c.name2 || '';
    return nameLooseMatch(recipient, name1) || nameLooseMatch(recipient, name2);
}

/**
 * 现推的有效在场名单 (Effective Presence Set)。
 *
 * 原则：模型写入的 `scene.in_scene_characters` 只是一个"叙事写入"，不是权威事实。
 * 在场 = 模型写的名单 ∪ 权威参与者名单（单聊 = name1/name2 及卡角色），读取时现推，
 * 而不是照抄存储值。这样"模型漏写卡角色"不会再让整局 character/shared 记忆失效。
 *
 * 群聊不并入（权威名单 = 全群成员，并入等于取消在场核验），仍严格按写入名单。
 *
 * @param {Array<string>|null} sceneChars - 已规整的场景名单；null 表示未知（不做在场核验）
 * @param {object} options - 含 context
 * @returns {Array<string>|null} 现推后的名单；null 原样返回
 */
function buildEffectiveScene(sceneChars, options) {
    if (sceneChars === null) return null;
    const c = resolveOptionsContext(options);
    if (!c || c.groupId) return sceneChars;

    const merged = [...sceneChars];
    const roster = getContextParticipants(c);
    for (const name of roster) {
        if (!merged.some(existing => nameLooseMatch(existing, name))) {
            merged.push(name);
        }
    }
    return merged;
}

/**
 * P1-01: 计算当前会话的权威可信参与者名单 (Authoritative Participants Whitelist)
 * 1. 单聊模式：严格仅认可玩家 (name1) 与当前激活角色 (name2 或 characters[characterId])，排除角色库其他无关角色。
 * 2. 群聊模式：严格基于 c.groupId 索引 c.groups[groupId].members 解析参战角色，排除未入群角色。
 * 3. 严禁将模型生成的现场名单 (state.scene.in_scene_characters) 纳入授权凭证！
 */
export function getContextParticipants(c, state = null) {
    const participants = new Set();
    if (!c) return participants;

    // 1. 玩家身份 (User)
    if (c.name1 && typeof c.name1 === 'string' && c.name1.trim()) {
        participants.add(c.name1.trim());
    }

    // 2. 检查是否为群聊 (Group Chat)
    const isGroupChat = Boolean(c.groupId);
    if (isGroupChat && Array.isArray(c.groups)) {
        const activeGroup = c.groups.find(g => String(g.id) === String(c.groupId));
        if (activeGroup && Array.isArray(activeGroup.members)) {
            // 感知群组中被禁用/静音的成员 (disabled_members)
            const disabledSet = new Set(
                Array.isArray(activeGroup.disabled_members)
                    ? activeGroup.disabled_members.map(m => String(m).trim().toLowerCase())
                    : []
            );

            const memberSet = new Set(activeGroup.members.map(m => String(m).trim().toLowerCase()));
            if (Array.isArray(c.characters)) {
                c.characters.forEach(ch => {
                    if (ch && typeof ch.name === 'string' && ch.name.trim()) {
                        const avatarName = String(ch.avatar || '').trim().toLowerCase();
                        const charName = ch.name.trim().toLowerCase();
                        const isDisabled = ch.disabled === true || ch.is_disabled === true || disabledSet.has(avatarName) || disabledSet.has(charName);
                        if (!isDisabled && (memberSet.has(avatarName) || memberSet.has(charName))) {
                            participants.add(ch.name.trim());
                        }
                    }
                });
            }
            activeGroup.members.forEach(m => {
                if (typeof m === 'string' && m.trim() && !m.includes('.')) {
                    const mLower = m.trim().toLowerCase();
                    if (!disabledSet.has(mLower)) {
                        participants.add(m.trim());
                    }
                }
            });
        }
    } else {
        // 3. 单聊模式 (1-on-1 Chat):
        if (c.name2 && typeof c.name2 === 'string' && c.name2.trim()) {
            participants.add(c.name2.trim());
        } else if (Array.isArray(c.characters) && c.characterId !== undefined && c.characters[c.characterId]) {
            const activeChar = c.characters[c.characterId];
            if (activeChar && typeof activeChar.name === 'string' && activeChar.name.trim()) {
                participants.add(activeChar.name.trim());
            }
        }
    }

    // 兜底保护：若环境仅有单一角色对象且未标明 name2/characterId
    // 仅适用于单聊。群聊的权威名单必须完全来自群组成员名单：
    // 群成员为空、未解析出成员、或唯一角色卡已被禁用时，这里若兜底补人，
    // 等于由程序自己把"未入群角色"提升为权威参与者，ACL 的前提就被破坏了。
    if (!isGroupChat && participants.size <= 1 && Array.isArray(c.characters) && c.characters.length === 1) {
        const onlyChar = c.characters[0];
        if (onlyChar?.name && typeof onlyChar.name === 'string' && onlyChar.name.trim()) {
            participants.add(onlyChar.name.trim());
        }
    }

    return participants;
}

/**
 * 规范化与消歧会话参与者名称 (Canonical Participant Resolution)
 * 解决大模型提取角色名时省略前后缀/称谓 (如将 "拜金表姐柳如烟" 提取为 "柳如烟")、
 * 或将玩家提取为通用代词 (如 "{{user}}", "user", "玩家") 导致的 ACL 准入与准出误拦截。
 *
 * @param {string} candidateName - 待匹配名称 (如 "柳如烟", "{{user}}")
 * @param {Set<string>|Array<string>} participants - 权威可信参与者名单
 * @param {object} [options]
 * @param {object} [options.context] - SillyTavern 上下文
 * @param {string} [options.userName] - 显式指定的玩家名
 * @returns {string|null} 匹配到的权威规范名称，未匹配时返回 null
 */
export function resolveCanonicalParticipant(candidateName, participants, options = {}) {
    if (!candidateName || typeof candidateName !== 'string') return null;
    const raw = candidateName.trim();
    if (!raw) return null;

    const partList = Array.isArray(participants)
        ? participants.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim())
        : (participants instanceof Set
            ? Array.from(participants).filter(p => typeof p === 'string' && p.trim()).map(p => p.trim())
            : []);

    if (partList.length === 0) return null;

    const candLower = raw.toLowerCase();

    // 1. 精确匹配 (大小写不敏感)
    for (const p of partList) {
        if (p.toLowerCase() === candLower) {
            return p;
        }
    }

    // 2. 玩家通用占位符/别名匹配
    const c = options.context || (typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null);
    const userName = options.userName || c?.name1;
    const userLower = typeof userName === 'string' && userName.trim() ? userName.trim().toLowerCase() : null;

    const USER_ALIASES = new Set(['{{user}}', '{user}', 'user', '<user>', '玩家', '主角', 'player', '你', '我']);
    if (USER_ALIASES.has(candLower) || (userLower && candLower === userLower)) {
        if (userLower) {
            const matchedUser = partList.find(p => p.toLowerCase() === userLower);
            if (matchedUser) return matchedUser;
        }
        if (partList.length > 0 && userName) {
            return userName.trim();
        }
    }

    // 3. 装饰符清洗函数 (去除常见的书名号、括号、称谓前缀)
    const stripDecorators = (name) => {
        return name
            .replace(/[【\[(（<][^】\])）>]*[】\])）>]/g, '')
            .replace(/^[@#·\-_*~]+|[@#·\-_*~]+$/g, '')
            .trim();
    };

    const cleanCand = stripDecorators(raw);
    const cleanCandLower = cleanCand.toLowerCase();

    // 4. 清洗后全等匹配
    if (cleanCandLower) {
        for (const p of partList) {
            const cleanP = stripDecorators(p).toLowerCase();
            if (cleanP && cleanP === cleanCandLower) {
                return p;
            }
        }
    }

    // 5. 子串包含消歧 (排除玩家身份后，检查单向或双向包含)
    const nonUserPartList = userLower
        ? partList.filter(p => p.toLowerCase() !== userLower)
        : partList;

    if (cleanCandLower.length >= 2) {
        const matchingParticipants = nonUserPartList.filter(p => {
            const pLower = p.toLowerCase();
            const cleanPLower = stripDecorators(p).toLowerCase();
            return pLower.includes(cleanCandLower)
                || cleanCandLower.includes(pLower)
                || (cleanPLower && cleanPLower.includes(cleanCandLower))
                || (cleanPLower && cleanCandLower.includes(cleanPLower));
        });

        if (matchingParticipants.length === 1) {
            return matchingParticipants[0];
        }
    }

    // 6. 单聊模式兜底：当在场仅有 1 位 AI 角色且候选词长度 >= 2 时
    if (nonUserPartList.length === 1 && cleanCandLower.length >= 2) {
        const singleChar = nonUserPartList[0];
        const singleCharLower = singleChar.toLowerCase();
        if (singleCharLower.includes(cleanCandLower) || cleanCandLower.includes(singleCharLower)) {
            return singleChar;
        }
    }

    return null;
}

/**
 * 统一 ACL 判定层：检验条目的知情范围与参与者权限 (Validate Memory ACL)
 * @param {object} candidate - 包含 { scope, character, known_by } 的候选对象
 * @param {Set<string>|null} participants - 权威可信参与者名单
 * @param {object} [options]
 * @returns {{ allowed: boolean, reason?: string, code: string, normalizedScope: string, normalizedCharacter: string, normalizedKnownBy: string[] }}
 */
export function validateMemoryAcl(candidate, participants = null, options = {}) {
    if (!candidate || typeof candidate !== 'object') {
        return { allowed: false, reason: '候选条目无效', code: 'INVALID_OBJECT' };
    }

    let scope = candidate.scope;
    if (!VALID_SCOPES.has(scope)) {
        return { allowed: false, reason: `非法或未知的知情范围 "${scope}"`, code: 'INVALID_SCOPE' };
    }

    const char = typeof candidate.character === 'string' ? candidate.character.trim() : '';
    let knownBy = Array.isArray(candidate.known_by)
        ? candidate.known_by.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
        : (char ? [char] : []);

    // 结构权限合法性约束：带有角色或知情者限制的信息，严禁声称为 world 公共常识
    if (scope === MEMORY_SCOPE.WORLD && char) {
        scope = MEMORY_SCOPE.CHARACTER;
    }
    if (scope === MEMORY_SCOPE.WORLD && knownBy.length > 0) {
        scope = MEMORY_SCOPE.SHARED;
    }

    // Fail-Closed: 角色私知必须有归属角色
    if (scope === MEMORY_SCOPE.CHARACTER) {
        if (!char) {
            return { allowed: false, reason: '角色私密记忆缺少明确归属角色', code: 'MISSING_CHARACTER' };
        }
        knownBy = [char];
    }

    // Fail-Closed: 现场共知必须有至少一个非空知情者
    if (scope === MEMORY_SCOPE.SHARED) {
        if (knownBy.length === 0) {
            return { allowed: false, reason: '共享机密记忆缺少明确知情者集合 (known_by)', code: 'EMPTY_KNOWN_BY' };
        }
    }

    if (scope === MEMORY_SCOPE.WORLD) {
        knownBy = [];
    }

    // 权威可信参与者边界核验 (Fail-Closed: 受限私密/共享记忆必须有权威名单佐证)
    let effectiveParticipants = participants;
    if (effectiveParticipants === null || effectiveParticipants === undefined) {
        const c = options.context !== undefined
            ? options.context
            : (typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null);
        if (c) {
            effectiveParticipants = getContextParticipants(c);
        }
    }

    // 规范化角色与知情者 (通过权威名单解析别名与包含关系，防止因称号/前缀如“拜金表姐柳如烟”对“柳如烟”误判)
    let resolvedChar = char;
    if (char && effectiveParticipants && effectiveParticipants.size > 0) {
        const canonical = resolveCanonicalParticipant(char, effectiveParticipants, options);
        if (canonical) resolvedChar = canonical;
    }

    let resolvedKnownBy = knownBy;
    if (knownBy.length > 0 && effectiveParticipants && effectiveParticipants.size > 0) {
        resolvedKnownBy = knownBy.map(k => {
            const canonical = resolveCanonicalParticipant(k, effectiveParticipants, options);
            return canonical || k;
        });
    }

    if (effectiveParticipants !== null && effectiveParticipants !== undefined) {
        if (effectiveParticipants.size === 0) {
            // 名单为空时，受限范围记忆全部 Fail-Closed 拒绝
            if (scope === MEMORY_SCOPE.CHARACTER || scope === MEMORY_SCOPE.SHARED) {
                return {
                    allowed: false,
                    reason: `当前会话可信参与者名单为空，受限范围记忆 (${scope}) 无法核验授权归属`,
                    code: 'EMPTY_PARTICIPANTS'
                };
            }
        } else {
            // 剧情实体降级的落点：本局权威参与者共享（"这局两个当事人知道"）
            // 不用 world：world 会在导出/导入时无差别放行，等于把私密感抹平并跨会话外溢。
            const coreKnownBy = Array.from(effectiveParticipants);
            // 1. 角色私密记忆：归属角色必须属于实际参战者
            if (scope === MEMORY_SCOPE.CHARACTER && !effectiveParticipants.has(resolvedChar)) {
                // 单聊剧情里的现场 NPC（如"日向花火"）不属于授权凭证，但记忆本身是真实剧情事实。
                // 旧实现整条丢弃 → 单聊 RP 几乎零沉淀。此处对 AI 提炼来源降级为本局参与者共享；
                // 群聊与人工录入 / 备份导入维持 Fail-Closed。
                if (canDowngradeStoryEntity(options)) {
                    return {
                        allowed: true,
                        code: 'DOWNGRADED_STORY_ENTITY',
                        downgradedFrom: MEMORY_SCOPE.CHARACTER,
                        downgradedOwner: resolvedChar,
                        reason: `归属角色 "${resolvedChar}" 不在授权参与者名单内，已降级为[${coreKnownBy.join(', ')}]共享剧情事实`,
                        normalizedScope: MEMORY_SCOPE.SHARED,
                        normalizedCharacter: '',
                        normalizedKnownBy: coreKnownBy
                    };
                }
                return {
                    allowed: false,
                    reason: `私密记忆归属角色 "${resolvedChar}" 超出当前会话实际参与者名单`,
                    code: 'UNAUTHORIZED_CHAR'
                };
            }
            // 2. 共享机密记忆：known_by 中所有知情者必须全部属于实际参战者
            if (scope === MEMORY_SCOPE.SHARED) {
                const unauthorized = resolvedKnownBy.filter(k => !effectiveParticipants.has(k));
                if (unauthorized.length > 0) {
                    if (canDowngradeStoryEntity(options)) {
                        const survivors = resolvedKnownBy.filter(k => effectiveParticipants.has(k));
                        if (survivors.length === 0) {
                            // 知情者全是现场 NPC：无从约束知情范围，收敛为本局参与者共享
                            return {
                                allowed: true,
                                code: 'DOWNGRADED_STORY_ENTITY',
                                downgradedFrom: MEMORY_SCOPE.SHARED,
                                downgradedOwner: unauthorized.join(', '),
                                reason: `知情者 "${unauthorized.join(', ')}" 均不在授权参与者名单内，已降级为[${coreKnownBy.join(', ')}]共享剧情事实`,
                                normalizedScope: MEMORY_SCOPE.SHARED,
                                normalizedCharacter: '',
                                normalizedKnownBy: coreKnownBy
                            };
                        }
                        // 部分知情者合法：只保留合法知情者，范围只会收窄不会扩大
                        return {
                            allowed: true,
                            code: 'NARROWED_KNOWN_BY',
                            droppedKnownBy: unauthorized,
                            reason: `已剔除越权知情者 "${unauthorized.join(', ')}"，保留 ${survivors.join(', ')}`,
                            normalizedScope: MEMORY_SCOPE.SHARED,
                            normalizedCharacter: '',
                            normalizedKnownBy: survivors
                        };
                    }
                    return {
                        allowed: false,
                        reason: `共享机密知情者 "${unauthorized.join(', ')}" 超出当前会话实际参与者名单`,
                        code: 'UNAUTHORIZED_KNOWN_BY',
                        unauthorized
                    };
                }
            }
        }
    } else if (scope === MEMORY_SCOPE.CHARACTER || scope === MEMORY_SCOPE.SHARED) {
        // 若完全无法取得有效参与者名单且未显式指定 bypassAcl，受限记忆 Fail-Closed 坚决拒绝
        if (options.bypassAcl !== true) {
            return {
                allowed: false,
                reason: `缺失可信参与者名单，受限范围记忆 (${scope}) 拒绝准入`,
                code: 'MISSING_PARTICIPANTS'
            };
        }
    }

    return {
        allowed: true,
        code: 'OK',
        normalizedScope: scope,
        normalizedCharacter: resolvedChar,
        normalizedKnownBy: resolvedKnownBy
    };
}

/**
 * 统一数据规范化与合法性验证入口 (Unified Normalization & Ingestion Pipeline)
 * 无论数据来自 AI提炼、备份导入、历史回溯、长程归并还是人工录入，全链路经此门禁
 *
 * 流水线：
 * 外部数据 -> 格式规范化 -> 结构合法性校验 -> 权限 ACL 校验 -> 纯净记忆对象
 *
 * @param {object} raw - 原始记忆数据
 * @param {object} [options]
 * @param {Set<string>|null} [options.participants] - 权威可信参与者名单
 * @param {string} [options.source='unknown'] - 数据来源标识 (ai_extraction | backup_import | manual_user | consolidation | migration)
 * @param {number} [options.maxContentLen=150] - 最大允许内容字数
 * @param {object} [options.context] - SillyTavern 运行上下文
 * @returns {{ valid: boolean, memory: object|null, reason?: string, aclRejected?: boolean }}
 */
export function normalizeAndValidateMemory(raw, options = {}) {
    if (!raw || typeof raw !== 'object') {
        return { valid: false, memory: null, reason: '数据根节点不是有效对象' };
    }

    // 1. 内容校验与截断
    if (typeof raw.content !== 'string' || !raw.content.trim()) {
        return { valid: false, memory: null, reason: '记忆正文为空或非字符串' };
    }
    const maxLen = Number(options.maxContentLen) || 150;
    const content = raw.content.trim().slice(0, maxLen);
    if (!content) {
        return { valid: false, memory: null, reason: '记忆正文修剪后为空' };
    }

    // 2. 类型白名单校验 (Fail-Closed: 未知类型直接拒绝；已知同义变体归一后放行)
    const rawType = typeof raw.type === 'string' ? raw.type.trim() : '';
    const canonicalType = rawType ? (TYPE_ALIASES.get(rawType) || TYPE_ALIASES.get(rawType.toLowerCase()) || rawType) : '';
    if (canonicalType && !VALID_TYPES.has(canonicalType)) {
        return { valid: false, memory: null, reason: `记忆类型 "${raw.type}" 非法，拒绝入库`, code: 'INVALID_TYPE' };
    }
    const type = VALID_TYPES.has(canonicalType) ? canonicalType : MEMORY_TYPES.FACT;

    // 3. 知情范围初步解析
    let rawScope = raw.scope;
    if (!rawScope) {
        if (raw.character) {
            rawScope = MEMORY_SCOPE.CHARACTER;
        } else if (Array.isArray(raw.known_by) && raw.known_by.length > 0) {
            rawScope = MEMORY_SCOPE.SHARED;
        } else if (options.defaultScope && VALID_SCOPES.has(options.defaultScope)) {
            rawScope = options.defaultScope;
        } else if (options.source === 'backup_import') {
            // P1-01: 备份导入缺少知情范围与角色字段时，遵循保守封闭原则默认归属于当前角色私有，绝不擅自提权至 world
            rawScope = MEMORY_SCOPE.CHARACTER;
        } else if (options.source === 'manual_user' || options.source === 'add_memory') {
            // 用户手动录入：默认视为该会话内的公共常识
            rawScope = MEMORY_SCOPE.WORLD;
        } else {
            // Fail-Closed：模型提炼 / 历史回溯 / 长程归并缺省 scope 时，一律收敛为当前角色私知，
            // 严禁因字段漏写把私密内容静默提升为 world 公共记忆
            rawScope = MEMORY_SCOPE.CHARACTER;
        }
    }
    if (!VALID_SCOPES.has(rawScope)) {
        return { valid: false, memory: null, reason: `记忆知情范围 "${raw.scope}" 非法，拒绝入库` };
    }

    const c = options.context || (typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null);
    const char = typeof raw.character === 'string' && raw.character.trim()
        ? raw.character.trim().slice(0, 30)
        : (rawScope === MEMORY_SCOPE.CHARACTER ? (c?.name2 || 'Character') : '');

    let rawKnownBy = Array.isArray(raw.known_by)
        ? raw.known_by.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim().slice(0, 30))
        : (char ? [char] : []);

    // 4. 执行统一权限判定层 ACL 校验
    const participants = options.participants !== undefined
        ? options.participants
        : getContextParticipants(c);

    const aclResult = validateMemoryAcl({
        scope: rawScope,
        character: char,
        known_by: rawKnownBy,
        content
    }, participants, options);

    if (!aclResult.allowed) {
        return {
            valid: false,
            memory: null,
            reason: aclResult.reason,
            aclRejected: true,
            code: aclResult.code
        };
    }

    // 5. 规范化生命周期与状态 (P2 强化：若显式指定了非法值，Fail-Closed 直接拒绝，严禁静默降级)
    if (raw.lifecycle !== undefined && !VALID_LIFECYCLES.has(raw.lifecycle)) {
        return { valid: false, memory: null, reason: `记忆生命周期 "${raw.lifecycle}" 非法，拒绝入库` };
    }
    const lifecycle = raw.lifecycle || MEMORY_LIFECYCLE.ACTIVE;

    if (raw.status !== undefined && !VALID_STATUSES.has(raw.status)) {
        return { valid: false, memory: null, reason: `记忆状态 "${raw.status}" 非法，拒绝入库` };
    }
    const status = raw.status === MEMORY_STATUS.PINNED ? MEMORY_STATUS.PINNED : (raw.status || MEMORY_STATUS.TRIGGERED);

    // 6. 规范化触发词
    const triggerKeys = Array.isArray(raw.trigger_keys)
        ? Array.from(new Set(raw.trigger_keys.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim().slice(0, 30))))
        : [];

    // 7. 规范化世界书关联结构 (lorebook_ref)
    let lorebookRef = null;
    if (raw.lorebook_ref && typeof raw.lorebook_ref === 'object') {
        const lb = raw.lorebook_ref;
        const entryName = typeof lb.entry_name === 'string' ? lb.entry_name.trim().slice(0, 80) : '';
        const bookName = typeof lb.book === 'string' ? lb.book.trim().slice(0, 80) : (typeof lb.file_name === 'string' ? lb.file_name.trim().slice(0, 80) : '');
        let uidVal = null;
        if (Number.isInteger(lb.entry_uid)) {
            uidVal = lb.entry_uid;
        } else if (lb.entry_uid !== null && lb.entry_uid !== undefined && !isNaN(Number(lb.entry_uid))) {
            uidVal = Number(lb.entry_uid);
        }
        if (entryName || uidVal !== null) {
            lorebookRef = {
                book: bookName,
                file_name: bookName,
                entry_uid: uidVal,
                entry_name: entryName,
                promoted_from_scope: typeof lb.promoted_from_scope === 'string' ? lb.promoted_from_scope.trim() : undefined,
                original_character: typeof lb.original_character === 'string' ? lb.original_character.trim() : undefined,
                original_known_by: Array.isArray(lb.original_known_by) ? lb.original_known_by.filter(k => typeof k === 'string').map(k => k.trim()) : undefined
            };
        }
    }

    const sanitizeId = (id) => {
        if (typeof id === 'string' && /^[a-zA-Z0-9_\-\.]+$/.test(id.trim())) {
            return id.trim();
        }
        return 'mem-' + Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 6);
    };

    const currentFloor = Number(raw.floor) || 0;
    const lastActivatedFloor = Number.isInteger(raw.last_activated_floor) ? raw.last_activated_floor : currentFloor;

    const normalized = {
        id: sanitizeId(raw.id),
        content,
        type,
        status,
        lifecycle,
        scope: aclResult.normalizedScope,
        character: aclResult.normalizedCharacter,
        known_by: aclResult.normalizedKnownBy,
        lorebook_ref: lorebookRef,
        synced_to_world_info: Boolean(raw.synced_to_world_info),
        synced_at: typeof raw.synced_at === 'string' ? raw.synced_at : null,
        trigger_keys: triggerKeys,
        floor: currentFloor,
        last_activated_floor: lastActivatedFloor,
        created_at: raw.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
    };

    if (Array.isArray(raw.consolidated_from)) {
        normalized.consolidated_from = raw.consolidated_from.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim());
    }

    // supersedes：本条取代了哪些旧条目（正向边，与旧条目的 superseded_by 互为镜像）
    // 只做形状归一，存在性与越权判定交给 schema / state（它们才看得到记忆库）
    if (Array.isArray(raw.supersedes)) {
        const ids = Array.from(new Set(raw.supersedes
            .filter(v => typeof v === 'string' && v.trim())
            .map(v => v.trim())));
        if (ids.length > 0) {
            normalized.supersedes = ids.slice(0, 3);
        }
    }
    if (typeof raw.superseded_by === 'string' && raw.superseded_by.trim()) {
        normalized.superseded_by = raw.superseded_by.trim();
    }
    if (Number.isInteger(raw.last_woken_floor)) {
        normalized.last_woken_floor = raw.last_woken_floor;
    }

    // witness 三态：只有模型显式给出才写入；缺失保持 undefined（旧数据与漏标注都走"可见"默认）
    const witness = normalizeWitness(raw.witness);
    if (witness !== undefined) {
        normalized.witness = witness;
    }

    // 归档墓碑标记与原文摘要必须原样透传，否则备份往返一次就退化成普通条目：
    // - 丢了 is_tombstone，下次 purge 会把 "[已归档结项: …]" 再包一层，标题层层嵌套；
    // - 丢了 content_digest，复活门禁失去比对依据，已归档的旧事实可被静默重写回来。
    if (raw.is_tombstone === true) {
        normalized.is_tombstone = true;
    }
    if (typeof raw.content_digest === 'string' && raw.content_digest.trim()) {
        // 与正文准入上限一致：不能只留 80 字，否则长原文墓碑化后相似度会跌破复活门禁。
        normalized.content_digest = raw.content_digest.trim().slice(0, 400);
    }
    if (typeof raw.purged_at === 'string' && raw.purged_at.trim()) {
        normalized.purged_at = raw.purged_at.trim();
    }

    return {
        valid: true,
        memory: normalized,
        aclCode: aclResult.code,
        aclNote: aclResult.code && aclResult.code !== 'OK' ? aclResult.reason : null,
        downgradedFrom: aclResult.downgradedFrom || null
    };
}

/**
 * 越权提权防线 (Scope Escalation Guard)
 * 当相似或已有条目发生合并更新时，严禁单方面扩大已知知情范围或转移私知
 *
 * @param {object} existing - 既有记忆条目
 * @param {object} incoming - 试图更新或融合的候选新条目
 * @returns {{ allowed: boolean, inheritedAcl: object, violated: boolean, reason?: string }}
 */
export function checkAclEscalation(existing, incoming) {
    if (!existing || !incoming) {
        return { allowed: true, inheritedAcl: {}, violated: false };
    }

    const SCOPE_RANK = {
        [MEMORY_SCOPE.CHARACTER]: 1, // 最严格：仅当前角色
        [MEMORY_SCOPE.SHARED]: 2,    // 次严格：明确在场知情者
        [MEMORY_SCOPE.WORLD]: 3      // 最公开：全员通用常识
    };

    const existScope = existing.scope || MEMORY_SCOPE.CHARACTER;
    const incomScope = incoming.scope || existScope;

    const existRank = SCOPE_RANK[existScope] || 1;
    const incomRank = SCOPE_RANK[incomScope] || 1;

    // 1. 禁止向更公开的范围提升 (例如 character -> world, shared -> world)
    if (incomRank > existRank) {
        console.warn(`[${MODULE_NAME}] [ACL Escalation Guard] 拦截模型扩大已有条目 (${existing.id}) 的可见范围 (${existScope} -> ${incomScope})，强制继承既有 ACL`);
        return {
            allowed: false,
            violated: true,
            reason: `禁止提升知情范围等级 (${existScope} -> ${incomScope})`,
            inheritedAcl: {
                scope: existScope,
                character: existing.character,
                known_by: Array.isArray(existing.known_by) ? [...existing.known_by] : [existing.character].filter(Boolean)
            }
        };
    }

    // 2. 禁止扩大 shared 记忆的 known_by 集合
    if (existScope === MEMORY_SCOPE.SHARED && incomScope === MEMORY_SCOPE.SHARED) {
        const existSet = new Set((existing.known_by || []).map(k => k.trim()));
        const incomingKnown = incoming.known_by || [];
        const expanded = incomingKnown.filter(k => typeof k === 'string' && k.trim() && !existSet.has(k.trim()));
        if (expanded.length > 0) {
            console.warn(`[${MODULE_NAME}] [ACL Escalation Guard] 拦截模型尝试向共享条目 (${existing.id}) 擅自扩充知情者 [${expanded.join(', ')}]，强制保持原知情集合`);
            return {
                allowed: false,
                violated: true,
                reason: `禁止擅自向共享机密扩充知情者 [${expanded.join(', ')}]`,
                inheritedAcl: {
                    scope: existScope,
                    character: existing.character,
                    known_by: Array.isArray(existing.known_by) ? [...existing.known_by] : []
                }
            };
        }
    }

    // 3. 禁止转移 character 私密归属
    if (existScope === MEMORY_SCOPE.CHARACTER && incomScope === MEMORY_SCOPE.CHARACTER) {
        if (existing.character && incoming.character && existing.character.trim() !== incoming.character.trim()) {
            console.warn(`[${MODULE_NAME}] [ACL Escalation Guard] 拦截模型尝试将私密记忆归属从 "${existing.character}" 转移给 "${incoming.character}"，强制保留原归属`);
            return {
                allowed: false,
                violated: true,
                reason: `禁止转移私密记忆所有者 (${existing.character} -> ${incoming.character})`,
                inheritedAcl: {
                    scope: existScope,
                    character: existing.character,
                    known_by: [existing.character]
                }
            };
        }
    }

    return {
        allowed: true,
        violated: false,
        inheritedAcl: {
            scope: existScope,
            character: existing.character,
            known_by: Array.isArray(existing.known_by) ? [...existing.known_by] : [existing.character].filter(Boolean)
        }
    };
}

/**
 * 权限变更审计追踪 (Permission Mutation Audit Trail)
 * 在系统状态中维系环形审计队列，留存关键权限流转凭据 (如世界书升格、越权拦截)
 *
 * @param {object} state - 记忆系统全局状态
 * @param {string} action - 操作动作 (promote_world_info | scope_escalation_blocked | import_acl_rejected | manual_add)
 * @param {object} details - 审计细节
 */
export function recordAclAudit(state, action, details = {}) {
    if (!state || typeof state !== 'object') return;
    if (!Array.isArray(state.acl_audit_log)) {
        state.acl_audit_log = [];
    }

    state.acl_audit_log.push({
        timestamp: new Date().toISOString(),
        action: String(action || 'unknown'),
        details: JSON.parse(JSON.stringify(details || {}))
    });

    // 环形队列：保留最近 30 条关键权限审计事件
    if (state.acl_audit_log.length > 30) {
        state.acl_audit_log.shift();
    }
}

/**
 * P0 准出端权限判定 (Egress Access Control / POV Routing Gate)
 * 判定指定生成接收主体 (Recipient / POV) 是否有权获知该条记忆，并评估现场保密风险
 *
 * 核心规则：
 * 1. world: 全域公共记忆，任何接收主体均可接收。
 * 2. Fail-Closed: 生成接收主体 (POV) 为空或未知时，受限范围记忆 (character / shared) 坚决拒绝注入。
 * 3. 现场在场物理核验 (requireInScene=true): 受限范围记忆要求当前生成接收主体必须物理在场。
 * 4. character: 角色私密记忆，严格仅限该角色本人 (mem.character === recipient) 作为 POV 生成时获知。
 * 5. shared: 现场共享秘密，当前生成主体必须明确位于 known_by 知情者列表中。若现场有其他不知情角色，生成保密预警约束。
 *
 * @param {object} memory - 记忆条目 (含 scope, character, known_by 等)
 * @param {string|null} recipient - 当前生成接收主体角色名 (如 '角色A')
 * @param {Array<string>|null} [inSceneCharacters] - 当前现场在场角色名单 (用于在场物理校验与不知情者保密约束)
 * @param {object} [options]
 * @param {string} [options.userName] - 玩家角色名 (默认为空，用于在计算旁观泄密时排除玩家)
 * @param {boolean} [options.requireInScene=true] - 是否强制要求生成主体当前在场
 * @returns {{
 *   allowed: boolean,
 *   reason?: string,
 *   scope: string,
 *   extraWarning?: string,
 *   outsidersInScene?: string[]
 * }}
 */
export function canRecipientAccessMemory(memory, recipient, inSceneCharacters = null, options = {}) {
    if (!memory || typeof memory !== 'object') {
        return { allowed: false, reason: '记忆对象无效', scope: 'unknown' };
    }

    const scope = memory.scope || (memory.character ? MEMORY_SCOPE.CHARACTER : MEMORY_SCOPE.SHARED);
    if (!VALID_SCOPES.has(scope)) {
        return { allowed: false, reason: `未知或非法的知情范围 "${scope}"`, scope: 'invalid' };
    }

    const trimmedRecipient = typeof recipient === 'string' && recipient.trim() ? recipient.trim() : null;
    const isInvalidSceneType = inSceneCharacters !== undefined && inSceneCharacters !== null && !Array.isArray(inSceneCharacters);
    const sceneChars = Array.isArray(inSceneCharacters)
        ? inSceneCharacters.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim())
        : null;

    // 现推名单：在场核验与名称消歧都以"写入名单 ∪ 权威参与者"为准，不照抄存储的现场名单
    const rosterList = Array.from(getContextParticipants(resolveOptionsContext(options)) || []);
    const effectiveScene = buildEffectiveScene(sceneChars, options);
    const canonicalDict = Array.from(new Set([...(effectiveScene || []), ...rosterList]));

    const requireInScene = options.requireInScene !== false;

    // 1. 全域公共记忆 (World Scope): 世界公共常识，允许任何角色接收
    if (scope === MEMORY_SCOPE.WORLD) {
        return {
            allowed: true,
            scope: MEMORY_SCOPE.WORLD,
            extraWarning: '',
            outsidersInScene: []
        };
    }

    // 2. Fail-Closed 闭环：受限范围记忆 (Character / Shared) 必须具备已明确识别的生成接收主体
    if (!trimmedRecipient) {
        return {
            allowed: false,
            reason: '生成接收主体 (POV) 未知或缺失，受限记忆拒绝注入',
            scope
        };
    }

    // P1-02 防御：若现场名单类型非法 (如外部导入字符串或对象污染)，Fail-Closed 坚决拒绝受限记忆访问，严禁伪装为未知放行
    if (requireInScene && isInvalidSceneType) {
        return {
            allowed: false,
            reason: '现场在场角色名单格式非法 (非数组)，Fail-Closed 拒绝受限记忆访问',
            scope
        };
    }

    // 3. 现场在场物理核验：受限记忆要求生成主体当下必须在物理现场名单中 (P1: 空名单 [] 严格拒绝，null 放行)
    //    单聊例外：name1/name2 是这场对话的当事人，模型写的场景名单漏了他们属于叙事疏漏，不是授权问题，
    //    否则一旦场景名单没写卡角色，该聊所有 character/shared 记忆都会静默失效（等价于"记忆不存在"）。
    //    群聊不做豁免，仍按场景名单 + disabled_members 严判。
    if (requireInScene && effectiveScene !== null && !isCoreParticipant(trimmedRecipient, options)) {
        const isInScene = effectiveScene.some(sc => {
            if (sc === trimmedRecipient) return true;
            if (sc.toLowerCase() === trimmedRecipient.toLowerCase()) return true;
            if (sc.length >= 2 && trimmedRecipient.toLowerCase().includes(sc.toLowerCase())) return true;
            if (trimmedRecipient.length >= 2 && sc.toLowerCase().includes(trimmedRecipient.toLowerCase())) return true;
            return false;
        });
        if (!isInScene) {
            return {
                allowed: false,
                reason: `生成主体 "${trimmedRecipient}" 当前不在物理现场名单中`,
                scope
            };
        }
    }

    // 4. 角色私密记忆 (Character Scope): 仅允许归属角色自身生成时获知
    if (scope === MEMORY_SCOPE.CHARACTER) {
        const char = typeof memory.character === 'string' ? memory.character.trim() : '';
        if (!char) {
            return { allowed: false, reason: '角色私密记忆缺失归属角色', scope };
        }
        const isMatch = char === trimmedRecipient
            || char.toLowerCase() === trimmedRecipient.toLowerCase()
            || (canonicalDict.length > 0 && (() => {
                // P0 修复：双方都解析失败时不得因 undefined === undefined 而误判为同一角色
                const canonChar = resolveCanonicalParticipant(char, canonicalDict, options);
                const canonRec = resolveCanonicalParticipant(trimmedRecipient, canonicalDict, options);
                return Boolean(canonChar && canonRec && canonChar === canonRec);
            })())
            || (char.length >= 2 && trimmedRecipient.toLowerCase().includes(char.toLowerCase()))
            || (trimmedRecipient.length >= 2 && char.toLowerCase().includes(trimmedRecipient.toLowerCase()));

        if (!isMatch) {
            return {
                allowed: false,
                reason: `私密记忆归属角色 "${char}" 与当前生成主体 "${trimmedRecipient}" 不匹配`,
                scope
            };
        }
        return {
            allowed: true,
            scope: MEMORY_SCOPE.CHARACTER,
            extraWarning: '',
            outsidersInScene: []
        };
    }

    // 5. 现场共享记忆 (Shared Scope): 接收主体必须包含在 known_by 知情者列表中
    if (scope === MEMORY_SCOPE.SHARED) {
        const knownList = Array.isArray(memory.known_by) && memory.known_by.length > 0
            ? memory.known_by.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
            : (memory.character ? [memory.character.trim()] : []);

        if (knownList.length === 0) {
            return { allowed: false, reason: '共享机密记忆缺少知情者名单', scope };
        }

        const isRecipientKnown = knownList.some(k => {
            if (k === trimmedRecipient) return true;
            if (k.toLowerCase() === trimmedRecipient.toLowerCase()) return true;
            if (k.length >= 2 && trimmedRecipient.toLowerCase().includes(k.toLowerCase())) return true;
            if (trimmedRecipient.length >= 2 && k.toLowerCase().includes(trimmedRecipient.toLowerCase())) return true;
            return false;
        });

        if (!isRecipientKnown) {
            return {
                allowed: false,
                reason: `当前生成主体 "${trimmedRecipient}" 不在知情者列表 [${knownList.join(', ')}] 中`,
                scope
            };
        }

        // 计算现场不知情旁观者 (Outsiders)，防穿帮失言
        let extraWarning = '';
        let outsidersInScene = [];
        if (sceneChars !== null && sceneChars.length > 0) {
            const userName = typeof options.userName === 'string' ? options.userName.trim() : '';
            const isKnown = (outsider) => knownList.some(k => {
                if (k === outsider || k.toLowerCase() === outsider.toLowerCase()) return true;
                if (k.length >= 2 && outsider.toLowerCase().includes(k.toLowerCase())) return true;
                if (outsider.length >= 2 && k.toLowerCase().includes(outsider.toLowerCase())) return true;
                return false;
            });
            outsidersInScene = sceneChars.filter(k => k && k !== userName && !isKnown(k));
            if (outsidersInScene.length > 0) {
                extraWarning = ` [保密提示: 现场存在不知情者 ${outsidersInScene.join(', ')}，当前角色切勿透露此秘密]`;
            }
        }

        return {
            allowed: true,
            scope: MEMORY_SCOPE.SHARED,
            extraWarning,
            outsidersInScene
        };
    }

    return { allowed: false, reason: '未知分支拦截', scope };
}
