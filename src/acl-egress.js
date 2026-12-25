/**
 * 准出侧 POV 知情范围路由与在场保密判定模块 (ACL Egress, v0.1.60)
 *
 * 职责：
 * 判定当前生成接收主体 (Recipient / POV) 是否有权在提示词生成中获知某条记忆，
 * 执行物理在场校验 (区分 null 未知与 []/非法格式) 与旁观泄密提示生成。
 */

import { MEMORY_SCOPE } from './config.js';
import {
    resolveOptionsContext,
    normalizeName,
    isCoreParticipant,
    buildEffectiveScene,
    getContextParticipants,
    resolveCanonicalParticipant
} from './acl-participants.js';

const VALID_SCOPES = new Set(Object.values(MEMORY_SCOPE));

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
    // Distinct exact names are never aliases. Resolve abbreviations only
    // against an unambiguous roster, not by raw substring membership.
    const samePerson = (a, b) => {
        if (normalizeName(a) === normalizeName(b)) return true;
        const left = resolveCanonicalParticipant(a, rosterList, options);
        const right = resolveCanonicalParticipant(b, rosterList, options);
        if (left && right) return left === right;
        if (resolveOptionsContext(options)?.groupId) return false;
        const ca = resolveCanonicalParticipant(a, canonicalDict, options);
        const cb = resolveCanonicalParticipant(b, canonicalDict, options);
        return Boolean(ca && cb && ca === cb);
    };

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
        const isInScene = effectiveScene.some(sc => samePerson(sc, trimmedRecipient));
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
        const isMatch = samePerson(char, trimmedRecipient);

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

        const isRecipientKnown = knownList.some(k => samePerson(k, trimmedRecipient));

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
            const isKnown = outsider => knownList.some(k => samePerson(k, outsider));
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
