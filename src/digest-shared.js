/**
 * ST-Persistent-Memory - 提炼管道共享身份、轮次与并发锁模块 (Digest Shared, v0.1.60)
 * 职责：
 * 1. 计算实际对话轮次 (getChatTurnCount)
 * 2. 提取全局稳定会话标识 (getChatIdentifier)
 * 3. 维护按会话隔离的异步提炼并发锁 (activeChatDigests)
 *
 * 供 extractor / backlog / consolidator 共享，避免三者之间形成循环依赖。
 */

import { sessionKey } from './session.js';

/**
 * 计算实际对话轮数 (以 AI 回复次数为基准统计真实轮次)
 */
export function getChatTurnCount(chat) {
    if (!Array.isArray(chat)) return 0;
    return chat.filter(m => !m.is_user).length;
}

// 针对不同 ChatID 维护任务并发锁 (解决跨聊天串线问题)
const activeChatDigests = new Set();

export function isDigestRunningFor(c) {
    return activeChatDigests.has(sessionKey(c));
}

export function hasActiveChatDigest(taskKey) {
    return activeChatDigests.has(taskKey);
}

export function markChatDigestActive(taskKey) {
    activeChatDigests.add(taskKey);
}

export function unmarkChatDigestActive(taskKey) {
    activeChatDigests.delete(taskKey);
}

/**
 * 获取当前聊天的全局唯一稳定标识 (无有效标识时返回 null，严禁回退到统一默认会话)
 */
export function getChatIdentifier(c) {
    if (!c) return null;
    if (c.chatId) return String(c.chatId);
    if (typeof c.getCurrentChatId === 'function') {
        const id = c.getCurrentChatId();
        if (id) return String(id);
    }
    if (c.characters && c.this_chid !== undefined && c.characters[c.this_chid]) {
        const chatFile = c.characters[c.this_chid].chat;
        if (chatFile) return `char_${c.this_chid}_${chatFile}`;
    }
    return null;
}
