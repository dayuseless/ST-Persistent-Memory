import assert from 'node:assert/strict';
import { resetSession, sessionKey, watchSession } from '../../src/session.js';
import { digestWindows } from '../../src/digest-window.js';
import { nextDigestIndex } from '../../src/backlog.js';
import { test, useSuite } from '../harness.mjs';

useSuite('closeout');
const msg = (mes, is_user = false) => ({ name: is_user ? 'A' : 'B', mes, is_user });
const context = chatId => ({ chatId, chat: [msg('one', true), msg('two')] });

function withLive(initial, fn) {
    const host = window.SillyTavern;
    let live = initial;
    window.SillyTavern = { ...host, getContext: () => live };
    resetSession();
    try { fn(c => { live = c; }); }
    finally { window.SillyTavern = host; resetSession(); }
}

test('T191: watched range survives append but not a changed message', () => {
    const a = context('A');
    withLive(a, () => {
        const current = watchSession(a, 0, 2);
        assert.equal(current(), true);
        a.chat.push(msg('three', true));
        assert.equal(current(), true);
        a.chat[1].mes = 'edited';
        assert.equal(current(), false);
    });
}, 191);

test('T192: switching A to B and back does not revive an old generation', () => {
    const a = context('A');
    withLive(a, switchTo => {
        const old = watchSession(a, 0, 2);
        switchTo(context('B')); resetSession();
        assert.equal(old(), false);
        switchTo(a); resetSession();
        assert.equal(old(), false);
        assert.equal(watchSession(a, 0, 2)(), true);
    });
}, 192);

test('T193: separate card identities have distinct persistent keys', () => {
    const a = { ...context('same title'), characterId: 0, characters: [{ avatar: 'a.png' }] };
    const b = { ...a, characters: [{ avatar: 'b.png' }] };
    assert.notEqual(sessionKey(a), sessionKey(b));
    assert.equal(sessionKey(a), sessionKey({ ...a }));
}, 193);

test('T194: digest windows overlap without skipping a trailing partial window', () => {
    const chat = Array.from({ length: 8 }, (_, i) => msg(`m${i}`, i % 2 === 0));
    const windows = digestWindows(chat, 'A', 0, 8, 3, 1);
    assert.deepEqual(windows.map(w => [w.start, w.end]), [[0, 3], [2, 5], [4, 7], [6, 8]]);
    assert.deepEqual(digestWindows(chat, 'A', 0, 8, 3, 1, true), windows.slice(0, 1));
    assert.deepEqual(digestWindows(chat, 'A', 8, 8, 3), []);
}, 194);

test('T195: character budget cannot stop progress on long messages', () => {
    const chat = Array.from({ length: 7 }, (_, i) => msg(`m${i}` + 'x'.repeat(8000), i % 2 === 0));
    let end = 0;
    for (const w of digestWindows(chat, 'A', 0, chat.length, 6, 1)) {
        assert.ok(w.start <= end && w.end > end && w.end <= chat.length);
        assert.ok(w.text.length <= 3500);
        end = w.end;
    }
    assert.equal(end, chat.length);
}, 195);

test('T196: cursor resumes within user posts without skipping the next response', () => {
    const chat = [msg('u1', true), msg('a1'), msg('u2', true), msg('u3', true), msg('a2'), msg('u4', true)];
    const next = (floor, offset) => nextDigestIndex(chat, { last_digest_floor: floor, last_digest_message: offset });
    assert.equal(next(1, 3), 3);
    assert.equal(next(1, 4), 4);
    assert.equal(next(1, 5), 2);
    assert.equal(next(1, 6), 2);
    assert.equal(next(2, 6), 6);
}, 196);
