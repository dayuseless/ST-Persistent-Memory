/**
 * 注入候选筛选、混合排序与预算分桶装载模块 (v0.1.60)
 *
 * 职责：
 * 1. 解析当前有效在场角色集合并剔除群聊禁用成员 (resolveEffectiveInScene)
 * 2. 按章节证据、墓碑、生命周期、休眠、ACL、witness 与替代标记分流候选记忆 (partitionMemoryCandidates)
 * 3. RRF / Linear 双路打分与沉睡唤醒门槛裁决 (rankTriggeredCandidates)
 * 4. 常驻 / 激活 / 缓冲三层分桶预算装载与时间线排序 (packMemoryBuckets)
 */

import { MODULE_NAME, MEMORY_STATUS, MEMORY_LIFECYCLE } from './config.js';
import { canRecipientAccessMemory } from './acl.js';
import { chapterEvidence } from './chapter-coop.js';
import { calculateHybridMemoryScore, rankCandidatesWithRRF } from './retrieval.js';
import { formatInjectedMemoryLine } from './injector-format.js';

/**
 * 确定当前在场角色名单 (区分 undefined 未知与 [] 显式无人，并自动剔除群聊禁用成员)
 */
export function resolveEffectiveInScene(c, scene, charName, userName) {
    let inScene;
    if (scene.in_scene_characters === undefined) {
        inScene = [charName, userName].filter(Boolean);
    } else if (Array.isArray(scene.in_scene_characters)) {
        inScene = scene.in_scene_characters;
    } else {
        inScene = [];
    }

    // 若处于群聊且存在群组禁言/禁用成员列表 (disabled_members)，在场名单中自动剔除已静音/禁用的角色
    if (Array.isArray(inScene) && inScene.length > 0 && c?.groupId && Array.isArray(c?.groups)) {
        const activeGroup = c.groups.find(g => String(g.id) === String(c.groupId));
        if (activeGroup && Array.isArray(activeGroup.disabled_members) && activeGroup.disabled_members.length > 0) {
            const disabledSet = new Set(activeGroup.disabled_members.map(m => String(m).trim().toLowerCase()));
            const disabledNames = new Set();
            if (Array.isArray(c.characters)) {
                c.characters.forEach(ch => {
                    const av = String(ch?.avatar || '').trim().toLowerCase();
                    const nm = String(ch?.name || '').trim().toLowerCase();
                    if (disabledSet.has(av) || disabledSet.has(nm) || ch?.disabled || ch?.is_disabled) {
                        disabledNames.add(nm);
                    }
                });
            }
            activeGroup.disabled_members.forEach(m => disabledNames.add(String(m).trim().toLowerCase()));

            inScene = inScene.filter(name => !disabledNames.has(String(name).trim().toLowerCase()));
        }
    }

    return inScene;
}

/**
 * 按章节核对、生命周期、休眠、ACL 准出、目击者与状态流转规则筛选候选记忆
 */
export function partitionMemoryCandidates(memories, { c, settings, generatingEntity, inScene, template, syncProtocol }) {
    const pinnedCandidates = [];
    const eligibleTriggeredPool = [];
    const suppressedCandidates = [];

    const supported = chapterEvidence(c);
    for (const mem of memories) {
        if (!supported(mem)) {
            suppressedCandidates.push({ mem, reason: '章节来源、完整原句或角色无法核对，仅留档', score: 0 });
            continue;
        }
        // 规则 0：血缘墓碑条目仅用于维系演化拓扑图谱，严禁参与任何阶段检索与提示词装载
        if (mem.is_tombstone) {
            suppressedCandidates.push({ mem, reason: '结项墓碑条目 (仅维系血缘拓扑)', score: 0 });
            continue;
        }

        // 规则 A：生命周期过滤——已完成、已被取代、已被证伪的条目绝不主动注入
        if (mem.lifecycle && mem.lifecycle !== MEMORY_LIFECYCLE.ACTIVE) {
            const lcLabel = mem.lifecycle === 'completed' ? '已办结' : (mem.lifecycle === 'superseded' ? '已迭代' : (mem.lifecycle === 'refuted' ? '已证伪' : mem.lifecycle));
            suppressedCandidates.push({ mem, reason: `生命周期非活跃 (${lcLabel})`, score: 0 });
            continue;
        }

        // 规则 B：归档状态绝不常规注入 (除非处于活跃生命周期且启用沉睡唤醒)
        const isArchived = mem.status === MEMORY_STATUS.ARCHIVED || mem.status === 'dormant';
        const allowDormantRecall = settings.autoSleepEnabled !== false && isArchived && (!mem.lifecycle || mem.lifecycle === MEMORY_LIFECYCLE.ACTIVE);
        if (isArchived && !allowDormantRecall) {
            suppressedCandidates.push({ mem, reason: '处于归档休眠状态 (未开启沉睡唤醒)', score: 0 });
            continue;
        }

        // 规则 C (P0 解耦收敛)：统一由 ACL 判定层裁决当前生成接收主体 (POV) 是否有权获知该条记忆
        const access = canRecipientAccessMemory(mem, generatingEntity, inScene, {
            userName: c?.name1 || '',
            requireInScene: true,
            context: c || null
        });

        if (!access.allowed) {
            suppressedCandidates.push({ mem, reason: `权限隔离: ${access.reason || '当前主体无权获知'}`, score: 0 });
            continue;
        }

        // 规则 D：主角未亲历/未被告知的条目默认不注入（只留档，UI 可见）
        // 例外：用户手动置顶 (PINNED) 等于显式接管，强制可见；undefined（旧数据/漏标注）按可见处理
        if (mem.witness === false && mem.status !== MEMORY_STATUS.PINNED) {
            suppressedCandidates.push({
                mem,
                reason: '主角未亲历或未被告知 (witness=false)',
                fix: '若主角已目睹/被告知，重新提炼并标注 witness:true；若这条必须出现，置顶该条（PINNED）强制注入',
                score: 0
            });
            continue;
        }

        // 规则 F：脏数据兜底——superseded_by 已指向后继条目，但 lifecycle 仍是 active
        // 说明状态流转没写全（提炼时只落地了新条目、没退役旧条目）。此时不得注入，避免新旧两版事实同时在场
        if (mem.superseded_by && (!mem.lifecycle || mem.lifecycle === MEMORY_LIFECYCLE.ACTIVE)) {
            suppressedCandidates.push({
                mem,
                reason: `已被替代 (superseded_by: ${mem.superseded_by}) 但仍标记活跃，疑似状态流转未落全`,
                fix: '在控制台把该条 lifecycle 改为 superseded（或重新提炼一次，让它被正常取代）',
                score: 0
            });
            continue;
        }

        const extraWarning = access.extraWarning || '';
        const { line: formattedLine, tokens: itemTokens } = formatInjectedMemoryLine(mem, extraWarning, template, syncProtocol);

        // 常驻项 (Pinned)
        if (mem.status === MEMORY_STATUS.PINNED || mem.is_pinned === true) {
            pinnedCandidates.push({ mem, line: formattedLine, tokens: itemTokens, extraWarning });
            continue;
        }

        // 条件激活项 (Triggered) 与 沉睡记忆联想唤醒 (Dormant Recall)
        if (mem.status === MEMORY_STATUS.TRIGGERED || allowDormantRecall) {
            eligibleTriggeredPool.push({ mem, line: formattedLine, tokens: itemTokens, wasArchived: isArchived, extraWarning });
        } else {
            suppressedCandidates.push({
                mem,
                reason: `非检索状态 (${mem.status || '未设定'})`,
                score: 0
            });
        }
    }

    return { pinnedCandidates, eligibleTriggeredPool, suppressedCandidates };
}

/**
 * 候选融合排序与激活/唤醒门槛裁决 (支持 RRF 倒数排名融合与 Linear 经典加权)
 */
export function rankTriggeredCandidates(eligibleTriggeredPool, queryContext, settings, suppressedCandidates) {
    const triggeredCandidates = [];
    const isRrfMode = settings.retrievalFusionMethod === 'rrf';
    const configuredWakeThreshold = Number(settings.autoSleepWakeThreshold);
    const wakeThreshold = (!isNaN(configuredWakeThreshold) && configuredWakeThreshold > 0)
        ? configuredWakeThreshold
        : 0.60;

    if (isRrfMode && eligibleTriggeredPool.length > 0) {
        const rrfK = Number(settings.rrfK) || 60;
        const rankedRrf = rankCandidatesWithRRF(eligibleTriggeredPool, queryContext, settings, rrfK);
        const rrfMap = new Map(rankedRrf.map(r => [r.id, r]));

        for (const item of eligibleTriggeredPool) {
            const rrfInfo = rrfMap.get(item.mem.id);
            if (!rrfInfo) {
                suppressedCandidates.push({
                    mem: item.mem,
                    reason: item.wasArchived ? '沉睡记忆未达有效召回条件' : '双通道无命中，相关度未达激活门槛',
                    score: 0,
                    fusionMethod: 'rrf'
                });
                continue;
            }

            // 沉睡记忆唤醒门槛过滤
            if (item.wasArchived) {
                const passesWake = rrfInfo.semanticScore >= wakeThreshold || rrfInfo.lexicalScore >= 2.0;
                if (!passesWake) {
                    suppressedCandidates.push({
                        mem: item.mem,
                        reason: `沉睡记忆得分 (语义:${rrfInfo.semanticScore.toFixed(2)}, 词法:${rrfInfo.lexicalScore.toFixed(2)}) 未达唤醒门槛 (${wakeThreshold.toFixed(2)})`,
                        score: rrfInfo.rrfScore,
                        rrfScore: rrfInfo.rrfScore,
                        semanticRank: rrfInfo.semanticRank,
                        lexicalRank: rrfInfo.lexicalRank,
                        fusionMethod: 'rrf'
                    });
                    continue;
                }
            }

            triggeredCandidates.push({
                ...item,
                score: rrfInfo.rrfScore,
                rrfScore: rrfInfo.rrfScore,
                semanticRank: rrfInfo.semanticRank,
                lexicalRank: rrfInfo.lexicalRank,
                semanticScore: rrfInfo.semanticScore,
                lexicalScore: rrfInfo.lexicalScore,
                fusionMethod: 'rrf'
            });
        }
    } else {
        // 兼容回退模式：经典加权打分 (Linear)
        for (const item of eligibleTriggeredPool) {
            const score = calculateHybridMemoryScore(item.mem, queryContext, settings);
            // 量纲归一：linear 融合分落在 0~5，唤醒门槛按 0~1 语义设计，比较前统一除以 5
            const normalizedScore = score / 5;
            const minScore = item.wasArchived ? wakeThreshold : 0;
            if (normalizedScore > minScore) {
                triggeredCandidates.push({ ...item, score, normalizedScore, fusionMethod: 'linear' });
            } else {
                suppressedCandidates.push({
                    mem: item.mem,
                    reason: item.wasArchived
                        ? `沉睡记忆得分 (${normalizedScore.toFixed(2)}) 未达唤醒门槛 (${wakeThreshold.toFixed(2)})`
                        : `相关度得分 (${score.toFixed(2)}) 低于激活门槛`,
                    score,
                    normalizedScore,
                    fusionMethod: 'linear'
                });
            }
        }
    }

    return { triggeredCandidates, isRrfMode };
}

/**
 * 按 Token 预算与弹性容量上限分桶装载常驻项、激活项与缓冲层，并返回按时间线排好序的场景相关条目
 */
export function packMemoryBuckets({
    pinnedCandidates,
    triggeredCandidates,
    remainingTokens,
    memorySectionHeaderTokens,
    maxTotalTokens,
    settings,
    currentTurn,
    isDryRun,
    suppressedCandidates
}) {
    let memorySectionReserved = false;

    // 5. 常驻项装载 (在 remainingTokens 限制下原子载入，按时间倒序)
    // 动态弹性上限：若用户上调了总预算，自动弹性扩容常驻容量 (5~15条)，充分利用 Token 空间
    const configuredMaxPinned = Number(settings.maxPinnedCount);
    const autoScaledPinned = Math.min(15, Math.max(5, Math.floor(maxTotalTokens / 80)));
    // 显式设置的常驻上限优先 (允许下调到 1~4 条)；未设置或为 0 时才按预算动态扩容
    const maxPinned = (Number.isFinite(configuredMaxPinned) && configuredMaxPinned > 0)
        ? configuredMaxPinned
        : Math.max(5, autoScaledPinned);
    const selectedPinnedItems = [];

    // 常驻项按"事实发生的楼层"正序（早发生的在前），旧数据缺 floor 的退回更新时间
    pinnedCandidates.sort((a, b) => {
        const fa = Number(a.mem.floor) || 0;
        const fb = Number(b.mem.floor) || 0;
        if (fa !== fb) return fa - fb;
        return new Date(b.mem.updated_at || 0) - new Date(a.mem.updated_at || 0);
    });

    for (const item of pinnedCandidates) {
        if (selectedPinnedItems.length >= maxPinned) {
            suppressedCandidates.push({ mem: item.mem, reason: `超出常驻记忆条数上限 (已达 ${maxPinned} 条)`, score: 1.0 });
            continue;
        }
        const requiredTokens = item.tokens + (memorySectionReserved ? 0 : memorySectionHeaderTokens);
        if (remainingTokens >= requiredTokens) {
            selectedPinnedItems.push(item);
            remainingTokens -= requiredTokens;
            memorySectionReserved = true;
        } else {
            suppressedCandidates.push({ mem: item.mem, reason: `Token 预算不足截断 (需 ${requiredTokens} tok, 结余 ${remainingTokens} tok)`, score: 1.0 });
        }
    }

    // 6. 激活项装载 (按相关度打分降序，在剩余 remainingTokens 下原子装载，遇满即停，严禁腰斩单条记忆)
    // 动态弹性上限：若用户上调总 Token 预算至 800~2000，自动弹性扩容激活容量 (5~30条)，杜绝因硬编码5条导致预算闲置
    const configuredMaxTriggered = Number(settings.maxTriggeredCount);
    const autoScaledTriggered = Math.min(30, Math.max(5, Math.floor(maxTotalTokens / 45)));
    // 显式设置的激活上限优先 (允许下调)；未设置或为 0 时才按预算动态扩容
    const maxTriggered = (Number.isFinite(configuredMaxTriggered) && configuredMaxTriggered > 0)
        ? configuredMaxTriggered
        : Math.max(5, autoScaledTriggered);
    const selectedTriggeredItems = [];
    const overflowCandidates = [];
    let hasMemoryStateMutated = false;

    // 同分时按事实发生楼层正序：叙述上早发生的事实排在前面
    triggeredCandidates.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const fa = Number(a.mem.floor) || 0;
        const fb = Number(b.mem.floor) || 0;
        if (fa !== fb) return fa - fb;
        return new Date(b.mem.updated_at || 0) - new Date(a.mem.updated_at || 0);
    });

    for (const item of triggeredCandidates) {
        if (selectedTriggeredItems.length >= maxTriggered) {
            // 先不发落：可能被缓冲层接住，剩下的才记入压制诊断
            overflowCandidates.push(item);
            continue;
        }
        const requiredTokens = item.tokens + (memorySectionReserved ? 0 : memorySectionHeaderTokens);
        if (remainingTokens >= requiredTokens) {
            selectedTriggeredItems.push(item);
            remainingTokens -= requiredTokens;
            memorySectionReserved = true;

            // 活跃度刷新与沉睡唤醒 (Wake Up)
            if (item.wasArchived) {
                if (!isDryRun) {
                    item.mem.status = MEMORY_STATUS.TRIGGERED;
                    item.mem.last_woken_floor = currentTurn;
                    hasMemoryStateMutated = true;
                }
                console.log(`[${MODULE_NAME}] [Wake-Up] 沉睡记忆 [${item.mem.id}] 被高匹配度重新唤醒: "${item.mem.content}"`);
            }
            if (currentTurn > 0 && item.mem.last_activated_floor !== currentTurn) {
                if (!isDryRun) {
                    item.mem.last_activated_floor = currentTurn;
                    hasMemoryStateMutated = true;
                }
            }
        } else {
            suppressedCandidates.push({ mem: item.mem, reason: `Token 预算已满截断 (需 ${requiredTokens} tok, 结余 ${remainingTokens} tok)`, score: item.score });
        }
    }

    // 6.5 缓冲层装载 (Warm Buffer)：本轮相关度够、但被动态名额挤下来的条目
    // 语义：仍然"能触发"，但不占用动态名额、也不刷新激活楼层（自然老化后回落到休眠候选）
    const configuredMaxWarm = Number(settings.maxWarmCount);
    const maxWarm = (Number.isFinite(configuredMaxWarm) && configuredMaxWarm >= 0)
        ? configuredMaxWarm
        : 3;
    const configuredWarmWindow = Number(settings.warmWindowTurns);
    const warmWindow = (Number.isFinite(configuredWarmWindow) && configuredWarmWindow > 0)
        ? configuredWarmWindow
        : 6;

    const selectedWarmItems = [];
    if (maxWarm > 0 && overflowCandidates.length > 0) {
        const warmPool = overflowCandidates.filter(item => {
            if (item.wasArchived) return false; // 沉睡条目不进缓冲，唤醒仍走动态门槛
            const lastFloor = Number(item.mem.last_activated_floor);
            if (!Number.isInteger(lastFloor) || lastFloor <= 0) return false;
            const age = currentTurn - lastFloor;
            // age < 0 说明楼层回退或数据异常（extractor 会在裁剪/回退时校准基准）；
            // 负龄绝不能被当成"刚热过"，否则异常条目会长期霸占缓冲名额。
            if (age < 0) return false;
            return age <= warmWindow;
        });
        // 越近热过的越靠前：缓冲是"余温"，不是随机替补
        warmPool.sort((a, b) => (Number(b.mem.last_activated_floor) || 0) - (Number(a.mem.last_activated_floor) || 0));

        for (const item of warmPool) {
            if (selectedWarmItems.length >= maxWarm) break;
            const requiredTokens = item.tokens + (memorySectionReserved ? 0 : memorySectionHeaderTokens);
            if (remainingTokens >= requiredTokens) {
                selectedWarmItems.push(item);
                remainingTokens -= requiredTokens;
                memorySectionReserved = true;
            }
        }
    }

    // 没被缓冲接住的溢出项才记入压制诊断（理由要说明是"名额"还是"余温过期"）
    const warmSelectedIds = new Set(selectedWarmItems.map(item => item.mem.id));
    for (const item of overflowCandidates) {
        if (warmSelectedIds.has(item.mem.id)) continue;
        const lastFloor = Number(item.mem.last_activated_floor);
        const age = Number.isInteger(lastFloor) && lastFloor > 0 ? (currentTurn - lastFloor) : null;
        const isFresh = age !== null && age >= 0 && age <= warmWindow;
        const isNegativeAge = age !== null && age < 0;
        suppressedCandidates.push({
            mem: item.mem,
            reason: isFresh
                ? `超出动态激活条数上限 (已达 ${maxTriggered} 条)，且缓冲层已满 (${maxWarm} 条)`
                : (isNegativeAge
                    ? `超出动态激活条数上限 (已达 ${maxTriggered} 条)，且激活楼层 (${lastFloor}) 晚于当前楼层 (${currentTurn})，楼层数据异常`
                    : `超出动态激活条数上限 (已达 ${maxTriggered} 条)，且已超出缓冲余温窗口 (${warmWindow} 层)`),
            fix: maxWarm === 0
                ? '缓冲层被关闭（maxWarmCount=0）：调高它，或把这条设为常驻'
                : (isNegativeAge
                    ? '该条 last_activated_floor 比当前楼层还新（楼层回退或导入脏数据），在控制台重置它的激活楼层'
                    : '若这条必须稳定出现，置顶为常驻（PINNED）'),
            score: item.score
        });
    }

    // 顺序：常驻（按发生楼层正序）→ 场景相关条目（缓冲 + 动态合并后按发生楼层正序）
    // 这样模型读到的是"这条事实什么时候发生的"时间线，而不是打分排名
    const orderedActiveItems = [...selectedWarmItems, ...selectedTriggeredItems].sort((a, b) => {
        const fa = Number(a.mem.floor) || 0;
        const fb = Number(b.mem.floor) || 0;
        if (fa !== fb) return fa - fb;
        return String(a.mem.created_at || '').localeCompare(String(b.mem.created_at || ''));
    });

    return {
        selectedPinnedItems,
        selectedTriggeredItems,
        selectedWarmItems,
        orderedActiveItems,
        remainingTokens,
        hasMemoryStateMutated
    };
}
