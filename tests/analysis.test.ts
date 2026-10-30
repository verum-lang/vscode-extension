import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { documentSnapshot, refinementJudgment } from '../src/analysis';

const source = 'fn answer() -> Int { 42 }';
const uri = 'file:///answer.vr';
function receipt() {
    return { schema: 'verum-document-analysis/1', uri, version: 7,
        source_hash: createHash('sha256').update(source).digest('hex'),
        parsed: true, analysis_scope: 'single-module-with-builtins',
        diagnostics: [], declarations: [{ id: `${uri}#0:24:function`, name: 'answer', kind: 'function',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 24 } },
            selection_range: { start: { line: 0, character: 3 }, end: { line: 0, character: 9 } }, requirements: [] }], mounts: [] };
}

describe('the shared source-bound analysis contract', () => {
    it('retains compiler identifiers, scope and source spelling', () => {
        const result = documentSnapshot(receipt(), uri, 7, source);
        expect(result.declarations[0].name).toBe('answer');
        expect(result.analysis_scope).toBe('single-module-with-builtins');
    });
    it.each([
        { version: 8 }, { uri: 'file:///other.vr' }, { source_hash: '0'.repeat(64) },
        { project_revision: 'bad' }, { bindings: [{ name: 'oops' }] },
        { schema: 'verum-document-analysis/2' }, { declarations: null },
        { diagnostics: [{ message: 'bad', range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } } }] },
    ])('refuses mismatched or malformed receipts: %j', changes => {
        expect(() => documentSnapshot({ ...receipt(), ...changes }, uri, 7, source)).toThrow();
    });
    it('refuses a receipt for different unsaved text at the same version', () => {
        expect(() => documentSnapshot(receipt(), uri, 7, `${source}\n`)).toThrow();
    });
});

describe('refinement outcomes never turn missing evidence into verification', () => {
    it.each([{ valid: true }, { status: 'unknown', valid: true }, { status: 'valid', valid: false }, { status: 'other', valid: true }])('treats %j as inconclusive', result => {
        expect(refinementJudgment(result)).toBe('unknown');
    });
    it.each(['valid', 'invalid', 'not_applicable'] as const)('preserves explicit %s', status => {
        expect(refinementJudgment({ status, valid: status === 'valid' })).toBe(status);
    });
});
