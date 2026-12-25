/** ST-Persistent-Memory v0.1.60: 旧楼事件投影替换（仅出站请求，默认关闭）. */
import { MODULE_NAME } from './config.js';
import { sessionKey, watchSession, messageVersion } from './session.js';

const enabled = (c, s) => s?.enabled === true && s.autoHideCovered === true && s.chapterCooperation !== true &&
    Number.isInteger(s.keepRecentFloors) && s.keepRecentFloors >= 1 && s.keepRecentFloors <= 500 &&
    Array.isArray(c?.chat) && (c.groupId == null || c.groupId === '') && !!c.chatId &&
    !!c.characters?.[c.characterId]?.avatar;
const role = m => m.is_user ? 'user' : 'assistant';
const units = m => m.mes.split(/[。！？；，、,.!?;\n]+/u).map(x => x.trim()).filter(Boolean);
// Check the whole utterance BEFORE splitting. A question mark or a conditional
// in a different clause can change the meaning of every excerpt in the row.
const uncertain = /[?？]|请问|是否|能否|有无|有没有|是不是|难道|怎么|为何|为什么|哪里|何时|谁|[吗么呢嘛](?:[。！!\s]|$)|假[设使如若想]|设想|想象|倘[若使]|如果|要是|只要|除非|即使|万一|或许|也许|可能|据说|传闻|听说|猜测|未必|若|疑似|\b(?:if|unless|suppos\w*|hypothe\w*|imagin\w*|what|why|whether|maybe|might|perhaps|could|would)\b/iu;
const quantityOrTime = /[\p{N}零一二两兩三四五六七八九十百千万萬亿億兆壹贰貳叁參肆伍陆陸柒捌玖拾佰仟廿卅半几数每年月日周星期晨晚时分秒昨今明前]|总计|合计|共计|各自|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|yesterday|today|tomorrow|each|every|all)\b/iu;
function eligible(m) {
    if (!m || typeof m.mes !== 'string' || !m.send_date || typeof m.is_user !== 'boolean' ||
        m.is_system || m.is_hidden || m.mes.length > 1000 || m.mes.includes('<') ||
        m.extra?.file || m.extra?.image || m.extra?.media || m.extra?.tool_invocations ||
        m.extra?.display_text || m.extra?.reasoning || m.extra?.isSmallSys || m.extra?.isNarrator) return false;
    if (uncertain.test(m.mes) || /\p{N}[.,，]\p{N}/u.test(m.mes)) return false;
    const sections = units(m);
    return sections.length > 0 && sections.length <= 12 && sections.every(x => x.length <= 120);
}

// Require explicit exhaustive coverage and a grounded excerpt for every source
// clause. Never admit free-form model text as a substitute for dialogue.
function grounded(part, event) {
    if (typeof event !== 'string' || event.length < Math.min(6, part.length) ||
        event.trim() !== event || !part.endsWith(event) || !/[\p{L}\p{N}]/u.test(event)) return false;
    if (event === part) return true;
    // Only trim a leading narrative frame at an explicit boundary. No dropped
    // subject inside a clause, arbitrary substring, or missing trailing result.
    const omitted = part.slice(0, -event.length);
    if (part.indexOf(event) !== omitted.length ||
        !/(?:之后|以后|之际|随后|接着|\b(?:subsided|settled|cleared|faded|quieted))\s*$/iu.test(omitted)) return false;
    // 四周 can describe the surroundings or a four-week duration. Only the
    // locative use with an environmental noun can be part of a removable frame.
    const frame = omitted.replace(/^四周的(?=风|雨|雪|雾|光|声|景|空气|环境|灯|树|水|尘|烟|夜色)/u, '');
    if (quantityOrTime.test(frame)) return false;
    return !/(?:[没未不无非勿别否拒禁仅只需必须若如除并或但又再还才却直\d]|以及|然后|同时|\b(?:no|not|never|before|after|until|only|if|and|or|but|must|unless|without)\b|n't)/iu.test(omitted);
}

function render(m, row) {
    if (!eligible(m) || row?.complete !== true || !Array.isArray(row.events)) return null;
    const parts = units(m);
    if (parts.length !== row.events.length || !parts.every((part, i) => {
        const event = row.events[i];
        return grounded(part, event);
    })) return null;
    const text = '【事件】' + row.events.join('；');
    const encoder = new TextEncoder();
    return text.length < m.mes.trim().length && encoder.encode(text).length < encoder.encode(m.mes.trim()).length ? text : null;
}

async function version(m, index) {
    const bytes = new TextEncoder().encode(JSON.stringify([index, m.id ?? m.mes_id ?? null, messageVersion(m)]));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

export function eventInstructions(c, settings, win) {
    if (!enabled(c, settings)) return '';
    const indexes = [];
    for (let i = win.start; i < win.end; ++i) if (eligible(c.chat[i])) indexes.push(i);
    if (!indexes.length) return '';
    return '\n在同一 JSON 对象内另附 floor_events 数组。历史窗口从消息索引 ' + win.start +
        ' 起，按每条发言递增；仅处理索引 ' + indexes.join(',') +
        '。每条格式 {"index":整数,"complete":true,"events":["原文短句"]}。跳过疑问、假设、传闻和不确定的发言。以中英文逗号、顿号、句号、感叹号、分号或换行分句，非空分句各保留一个直到句尾的连续原文片段（至少6字，不足则完整保留）。只省略开头无关的环境描写，保持顺序及所有主体、数量、时间、动作、否定、条件、承诺和结果。不能完整表达时省略整条，禁止推断。';
}

export async function collectEvents(c, settings, win, payload) {
    try {
        const rows = payload?.floor_events;
        if (!enabled(c, settings) || !Array.isArray(rows) || rows.length > win.end - win.start) return [];
        const owner = sessionKey(c);
        const result = [];
        for (const row of rows) {
            const i = row?.index;
            if (!Number.isInteger(i) || i < win.start || i >= win.end ||
                rows.filter(x => x?.index === i).length !== 1 || !render(c.chat[i], row)) continue;
            result.push({ index: i, owner, version: await version(c.chat[i], i), complete: true, events: [...row.events] });
        }
        return result;
    } catch { return []; }
}

// Called inside the same transaction as the validated digest, never from a cursor.
export function mergeEvents(state, rows, window = null) {
    if (!rows.length && !state.floor_events?.length) return;
    const byIndex = new Map();
    for (const row of state.floor_events || []) {
        if (!window || row.index < window.start || row.index >= window.end) byIndex.set(row.index, row);
    }
    for (const row of rows) byIndex.set(row.index, row);
    state.floor_events = [...byIndex.values()].sort((x, y) => x.index - y.index).slice(-500);
}

// ST 1.19 may swallow a failed save. Read the actual current single-chat file,
// never infer persistence from saveMetadata(), live metadata, or local backup.
export async function readSaved(c) {
    const card = c.characters[c.characterId];
    if (card.chat !== c.chatId || !c.getRequestHeaders || !globalThis.AbortSignal?.timeout) return null;
    const response = await fetch('/api/chats/get', {
        method: 'POST', cache: 'no-store', headers: c.getRequestHeaders(), signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ ch_name: card.name, file_name: c.chatId, avatar_url: card.avatar }),
    });
    return response.ok ? response.json() : null;
}

function key(m) { return JSON.stringify([m.role, m.content]); }
function uniqueMap(items) {
    const result = new Map();
    items.forEach((m, i) => result.set(key(m), result.has(key(m)) ? -1 : i));
    return result;
}

export async function projectEvents(c, settings, state, messages, read = readSaved) {
    if (!enabled(c, settings) || !Array.isArray(messages) || !state?.floor_events?.length) return messages;
    const chat = c.chat;
    const floors = chat.map((m, i) => ({ m, i })).filter(({ m }) => !m.is_system && !m.is_hidden);
    const older = floors.slice(0, -settings.keepRecentFloors);
    if (!older.length || !floors.at(-1).m.is_user) return messages;
    const oldIndexes = new Set(older.map(x => x.i));
    const outbound = uniqueMap(messages);
    const source = uniqueMap(floors.map(({ m }) => ({ role: role(m), content: m.mes })));
    const at = m => outbound.get(key({ role: role(m), content: m.mes }));
    const last = messages.findLastIndex(m => ['user', 'assistant'].includes(m.role));
    if (last < 0 || at(floors.at(-1).m) !== last) return messages;
    const owner = sessionKey(c);
    const candidates = [];
    let previous = -1;
    for (const { m, i } of floors) {
        const pos = at(m);
        if (pos == null || pos < 0) continue;
        if (pos <= previous) return messages;
        previous = pos;
        if (!oldIndexes.has(i) || source.get(key(messages[pos])) < 0 ||
            Object.keys(messages[pos]).some(k => !['role', 'content', 'name'].includes(k))) continue;
        const matching = state.floor_events.filter(row => row?.index === i && row.owner === owner);
        if (matching.length !== 1) continue;
        const row = matching[0];
        const text = render(m, row);
        if (text && row.version === await version(m, i)) candidates.push({ i, pos, row, text });
    }
    if (!candidates.length) return messages;
    const saved = await read(c);
    const metadata = saved?.[0]?.chat_metadata;
    const records = metadata?.[MODULE_NAME]?.floor_events;
    if (!Array.isArray(saved) || !Array.isArray(records) ||
        metadata.integrity !== (c.chatMetadata ?? c.chat_metadata)?.integrity) return messages;
    const copy = messages.slice();
    for (const { i, pos, row, text } of candidates) {
        const disk = records.filter(r => r?.index === i);
        if (disk.length !== 1 || JSON.stringify(disk[0]) !== JSON.stringify(row) ||
            render(saved[i + 1], row) !== text || await version(saved[i + 1], i) !== row.version) continue;
        copy[pos] = { ...messages[pos], content: text };
    }
    return copy;
}

// ST filters the prompt array before send but preserves plain message objects.
// Bind the two events by object identity; no global "last chat" fallback.
export function installEventProjection(c, getContext, getSettings, getState, read) {
    const types = c.event_types;
    if (!types?.CHAT_COMPLETION_PROMPT_READY || !types.CHAT_COMPLETION_SETTINGS_READY) return;
    const tickets = new WeakMap();
    c.eventSource.on(types.CHAT_COMPLETION_PROMPT_READY, data => {
        try {
            const live = getContext();
            if (data.dryRun !== false || !enabled(live, getSettings()) || !data.chat?.length) return;
            tickets.set(data.chat.at(-1), { valid: watchSession(live, 0, live.chat.length),
                size: live.chat.length, refs: data.chat.slice(), body: JSON.stringify(data.chat) });
        } catch { /* unknown prompt shape: retain original */ }
    });
    c.eventSource.on(types.CHAT_COMPLETION_SETTINGS_READY, async data => {
        try {
            const messages = data.messages;
            if (!Array.isArray(messages) || !messages.length) return;
            const ticket = tickets.get(messages.at(-1));
            tickets.delete(messages.at(-1));
            if (!ticket || data.type !== 'normal' || data.json_schema) return;
            const live = getContext();
            const settings = getSettings();
            const keep = settings.keepRecentFloors;
            const same = () => ticket.valid() && getContext().chat.length === ticket.size &&
                enabled(getContext(), getSettings()) && getSettings().keepRecentFloors === keep &&
                data.messages === messages && ticket.refs.length === messages.length &&
                ticket.refs.every((v, i) => v === messages[i]) && JSON.stringify(messages) === ticket.body;
            if (!same()) return;
            const state = getState();
            const before = JSON.stringify(state.floor_events);
            const projected = await projectEvents(live, settings, state, messages, read);
            if (projected !== messages && same() && JSON.stringify(getState().floor_events) === before) {
                data.messages = projected;
            }
        } catch { /* storage unavailable, abort or host change: retain original */ }
    });
}
