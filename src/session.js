/** ST-Persistent-Memory session v0.1.60 */
// SillyTavern returns a new context object on every call. Never validate a
// deferred write against the object captured when its request was launched.
let generation = 0;
export function resetSession() { generation++; }

export function sessionKey(c) {
    if (!c) return 'default';
    const id = c.chatId || c.getCurrentChatId?.() || (c.characterId !== undefined ? 'char_' + c.characterId : 'default');
    const group = c.groupId != null && c.groupId !== '';
    const avatar = c.characters?.[c.characterId ?? c.this_chid]?.avatar;
    const integrity = (c.chatMetadata ?? c.chat_metadata)?.integrity || '';
    // Hosts without stable card identities retain the legacy key. Never
    // auto-import an ambiguous filename-only backup into a named card.
    if (!group && !avatar && !integrity && !c.accountStorage) return String(id);
    let namespace = '';
    if (c.accountStorage?.getItem && c.accountStorage?.setItem) {
        const key = 'ST_PM_BACKUP_NAMESPACE';
        namespace = c.accountStorage.getItem(key);
        if (!namespace) {
            namespace = globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36);
            c.accountStorage.setItem(key, namespace);
        }
    }
    return 'v2:' + JSON.stringify([namespace, group ? 'group' : 'card',
        group ? c.groupId : avatar || c.characterId, String(id), integrity]);
}

export function messageVersion(m) {
    return JSON.stringify([m?.is_user, m?.name, m?.send_date, m?.swipe_id, m?.mes]);
}

export function watchSession(c, start = null, end = c?.chat?.length) {
    const key = sessionKey(c);
    const initial = generation;
    const versions = start === null ? null : c.chat.slice(start, end).map(messageVersion);
    return () => {
        const live = window.SillyTavern?.getContext?.();
        if (!live || generation !== initial || sessionKey(live) !== key) return false;
        return !versions || (live.chat?.length >= end &&
            versions.every((v, i) => v === messageVersion(live.chat[start + i])));
    };
}
