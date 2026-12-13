/** ST-Persistent-Memory digest-window v0.1.60 */
// Build the exact slice before advancing the checkpoint. Retain overlap only
// when the next window can also fit at least one previously unseen message.
export function digestWindows(chat, user, start, end, count, overlap = 0, firstOnly = false) {
    const windows = [];
    let next = start;
    let previousStart = start;
    while (next < end) {
        const lines = [];
        let size = 0;
        let from = next;
        let to = next;
        function line(i) {
            const m = chat[i];
            const name = String((m.is_user ? user : m.name) || (m.is_user ? 'User' : 'AI')).slice(0, 120);
            let text = typeof m.mes === 'string' ? m.mes.trim() : '';
            if (text.length > 1000) text = text.slice(0, 600) + '\n...[中间叙事已压缩]...\n' + text.slice(-300);
            return '[' + name + ']: ' + text;
        }
        const first = line(to++);
        lines.push(first);
        size += first.length;
        const min = Math.max(previousStart + 1, next - overlap);
        for (let i = next - 1; i >= min && lines.length < count - 1; i--) {
            const item = line(i);
            if (size + item.length + 2 > 3500) break;
            lines.unshift(item);
            from = i;
            size += item.length + 2;
        }
        while (to < end && lines.length < count) {
            const item = line(to);
            if (size + item.length + 2 > 3500) break;
            lines.push(item);
            size += item.length + 2;
            to++;
        }
        windows.push({ start: from, end: to, text: lines.join('\n\n') });
        if (firstOnly) break;
        previousStart = from;
        next = to;
    }
    return windows;
}
