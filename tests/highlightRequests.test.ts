import { describe, expect, it, vi } from 'vitest';
import { CancellationTokenSource } from 'vscode';
import { HighlightRequests } from '../src/highlightRequests';
import { symbolTokens, TokenHistory } from '../src/highlighting';

describe('semantic requests during typing', () => {
    it('shares a full result while allowing one consumer to cancel independently', async () => {
        const requests = new HighlightRequests<object, number>();
        const doc = {};
        const first = new CancellationTokenSource(), second = new CancellationTokenSource();
        const load = vi.fn(async token => token.isCancellationRequested ? -1 : 17);
        const one = requests.run(doc, 1, first.token, load);
        const two = requests.run(doc, 1, second.token, load);
        first.cancel();
        expect(await one).toBeNull();
        expect(await two).toBe(17);
        expect(load).toHaveBeenCalledTimes(1);
        expect(load.mock.calls[0][0].isCancellationRequested).toBe(false);
    });

    it('cancels the wire request after the last reader leaves and allows an immediate retry', async () => {
        const requests = new HighlightRequests<object, number>();
        const doc = {};
        const a = new CancellationTokenSource(), b = new CancellationTokenSource();
        const reply = Promise.withResolvers<number>();
        const load = vi.fn(async _token => reply.promise);
        const one = requests.run(doc, 1, a.token, load);
        const two = requests.run(doc, 1, b.token, load);
        await Promise.resolve();
        const wire = load.mock.calls[0][0];
        a.cancel();
        expect(wire.isCancellationRequested).toBe(false);
        b.cancel();
        expect(wire.isCancellationRequested).toBe(true);
        expect(await Promise.all([one, two])).toEqual([null, null]);
        expect(await requests.run(doc, 1, new CancellationTokenSource().token, async () => 8)).toBe(8);
        reply.resolve(99);
        expect(await requests.run(doc, 1, b.token, load)).toBeNull();
        expect(load).toHaveBeenCalledTimes(1);
    });

    it('disposes subscriptions even when the server never settles a cancelled request', async () => {
        const requests = new HighlightRequests<object, number>();
        const doc = {}, unsubscribe = vi.fn();
        const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: unsubscribe }) };
        const pending = requests.run(doc, 1, token, () => new Promise(() => {}));
        await Promise.resolve();
        requests.cancel(doc);
        expect(await pending).toBeNull();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('does not let a late result replace newer work, even across a restart', async () => {
        const requests = new HighlightRequests<object, number>();
        const doc = {}, other = {};
        const token = new CancellationTokenSource().token;
        const old = Promise.withResolvers<number>(), newer = Promise.withResolvers<number>();
        const first = requests.run(doc, 1, token, async () => old.promise);
        const unrelated = requests.run(other, 1, token, async () => 5);
        const second = requests.run(doc, 2, token, async () => newer.promise);
        expect(await first).toBeNull();
        old.resolve(11);
        expect(await unrelated).toBe(5);
        const same = requests.run(doc, 2, token, async () => 9);
        requests.clear();
        expect(await Promise.all([second, same])).toEqual([null, null]);
        newer.resolve(22);
        expect(await requests.run(doc, 2, token, async () => 3)).toBe(3);
    });

    it('recovers from a failed request and never treats an old delta base as current', async () => {
        const requests = new HighlightRequests<object, number>();
        const doc = {}, token = new CancellationTokenSource().token;
        await expect(requests.run(doc, 5, token, async () => { throw Error('disconnected'); }))
            .rejects.toThrow('disconnected');
        expect(await requests.run(doc, 5, token, async () => 17)).toBe(17);
        const history = new TokenHistory<object>();
        const raw = Uint32Array.of(0,1,3,0,0);
        history.remember(doc, 'a', raw, 4);
        expect(history.current(doc, 4)?.data).toBe(raw);
        expect(history.get(doc, 'a')).toBe(raw);
        expect(history.current(doc, 5)).toBeUndefined();
        expect(history.current({}, 4)).toBeUndefined();
        history.clear();
        expect(history.current(doc, 4)).toBeUndefined();
    });

    it('returns only intersecting symbols with the first position relative to the document', () => {
        const raw = Uint32Array.of(0,1,2,1,0, 2,1,1,0,0, 0,3,4,1,0, 0,6,2,1,5, 1,6,8,1,4);
        const part = (sl: number, sc: number, el: number, ec: number) =>
            Array.from(symbolTokens(raw, ['keyword', 'variable'], {
                start: { line: sl, character: sc }, end: { line: el, character: ec },
            }));
        expect(part(2,5,3,6)).toEqual([2,4,4,1,0, 0,6,2,1,5]);
        expect(part(2,8,3,7)).toEqual([2,10,2,1,5, 1,6,8,1,4]);
        expect(part(2,8,2,10)).toEqual([]);
        expect(part(2,5,2,5)).toEqual([]);
        expect(part(2,5,1,7)).toEqual([]);
    });
});
