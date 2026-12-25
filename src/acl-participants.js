/**
 * 权威参与者解析与称谓消歧模块 (ACL Participants, v0.1.60)
 *
 * 职责：
 * 1. 基于 SillyTavern 会话/群组状态计算当前会话的权威可信参与者名单 (getContextParticipants)
 * 2. 玩家占位符别名、装饰符剥离与角色前缀/子串消歧解析 (resolveCanonicalParticipant)
 * 3. 单聊当事人在场判定与现推有效在场名单辅助工具 (isCoreParticipant / buildEffectiveScene)
 */

export function resolveOptionsContext(options) {
    if (options && options.context !== undefined) return options.context;
    return typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null;
}

export const normalizeName = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

export const nameLooseMatch = (a, b) => {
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
export function isCoreParticipant(recipient, options) {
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
export function buildEffectiveScene(sceneChars, options) {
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
