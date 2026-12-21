import { describe, expect, it } from 'vitest';
import { applyTokenEdits, invalidToken, symbolTokens, TokenHistory } from '../src/highlighting';

const words = (...xs: number[]) => new Uint32Array(xs);
const legend = ['keyword', 'function', 'operator', 'string', 'variable', 'comment', 'modifier'];

describe('TextMate and LSP composition', () => {
    function document(...lines: string[]) {
        return { lineCount: lines.length, lineAt: (index: number) => ({ text: lines[index] }) };
    }

    it('rejects shifted proof symbols even when every range is inside the document', () => {
        const doc = document('@verify(certified)', 'public theorem eq(): X == X {', '    proof by reflexivity', '}');
        const types = ['decorator', 'keyword', 'function', 'variable'];
        const valid = words(0,0,1,0,0, 0,1,6,0,0, 1,7,7,1,0, 0,8,2,2,3, 1,13,11,2,0);
        expect(invalidToken(valid, types, doc)).toBeUndefined();
        const edits = [{start: 16, deleteCount: 3, data: words(10,1,3)}];
        const shifted = applyTokenEdits(valid, edits)!;
        expect(invalidToken(shifted, types, doc)).toEqual({ line: 1, column: 17 });
        expect(invalidToken(words(1,19,1,3,0), types, doc)).toEqual({ line: 1, column: 19 });
        expect(invalidToken(words(1,15,2,2,0), types, doc)).toBeUndefined();
    });

    it('validates UTF-16 positions, entire symbols, overlaps and the negotiated legend', () => {
        const doc = document('// 🌱', 'fn 𐐀é(x: Int) {}', '    число_2');
        const valid = words(0,0,5,5,0, 1,3,3,1,1, 0,4,1,4,0, 1,4,7,4,0);
        expect(invalidToken(valid, legend, doc)).toBeUndefined();
        for (const invalid of [
            words(0,0,7,5,0), words(1,3,2,1,0), words(1,4,2,4,0), words(1,5,1,4,0),
            words(2,4,7,4,0, 0,0,7,4,0), words(3,0,1,1,0), words(1,7,1,20,0),
            words(0,0,0,0,0), words(1,7,1,4),
        ]) {
            expect(invalidToken(invalid, legend, doc)).toBeDefined();
        }
    });

    it('preserves relative UTF-16 offsets and modifier bits across skipped lexical tokens', () => {
        const raw = words(0,0,2,0,0, 0,3,4,1,1, 0,4,1,2,0, 0,1,1,4,0,
            1,4,15,3,0, 3,2,5,5,0, 0,8,7,6,2048, 1,2,1,4,0);
        expect(symbolTokens(raw, legend)).toEqual(words(0,3,4,1,1, 0,5,1,4,0, 4,10,7,6,2048, 1,2,1,4,0));
        expect(raw.length).toBe(40);
    });

    it('looks up token names in the negotiated legend and never emits dangling tuples', () => {
        expect(symbolTokens(words(1,2,3,0,1), ['function'])).toEqual(words(1,2,3,0,1));
        expect(symbolTokens(words(1,2,3,0,1), ['string'])).toHaveLength(0);
        expect(symbolTokens(words(1,2,3,12,1), legend)).toHaveLength(0);
        expect(symbolTokens(words(0,0,2), legend)).toHaveLength(0);
    });

    it('applies unsorted edits in the original unfiltered coordinate system', () => {
        const base = words(0,0,2,0,0, 0,3,5,1,1);
        const changed = applyTokenEdits(base, [
            { start: 7, deleteCount: 1, data: words(10) },
            { start: 0, deleteCount: 0, data: words(4,0,12,5,0) },
        ]);
        expect(symbolTokens(changed!, legend)).toEqual(words(4,3,10,1,1));
        expect(applyTokenEdits(changed!, [{ start: 0, deleteCount: 5 }])).toEqual(words(0,0,2,0,0, 0,3,10,1,1));
        expect(applyTokenEdits(base, [])).toBe(base);
    });

    it('refuses overlap, truncation and out of range deltas', () => {
        const base = words(0,0,2,0,0, 0,3,5,1,1);
        for (const edits of [[{start: 4, deleteCount: 7}], [{start: -1, deleteCount: 1}],
            [{start: 4, deleteCount: 1}], [{start: 0, deleteCount: 5}, {start: 1, deleteCount: 5}]]) {
            expect(applyTokenEdits(base, edits)).toBeUndefined();
        }
    });

    it('limits live bytes and document count over a long sequence and drops closed revisions', () => {
        const history = new TokenHistory<object>(40, 3);
        const doc = {};
        const buffer = words(1,2,3,4,0);
        for (let i = 0; i < 10_000; i++) {
            history.remember(doc, String(i), buffer);
            history.remember({}, String(i), buffer);
            expect(history.get(doc, String(i))).toBe(buffer);
        }
        expect(history.get(doc, '9998')).toBeUndefined();
        history.remember({}, 'last', buffer);
        expect(history.get(doc, '9999')).toBeUndefined();
        expect(history.remember(doc, 'oversized', new Uint32Array(15))).toBeUndefined();
        history.remember(doc, 'old', words());
        for (let i = 0; i < 3; i++) { history.remember({}, String(i), words()); }
        expect(history.get(doc, 'old')).toBeUndefined();
        history.remember(doc, 'new', buffer);
        history.drop(doc);
        expect(history.get(doc, 'new')).toBeUndefined();
    });
});
