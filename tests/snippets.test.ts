import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Snippet { prefix: string; body: string[] }
const snippets: Record<string, Snippet> = JSON.parse(readFileSync('snippets/verum.json', 'utf8'));
const byPrefix = new Map(Object.values(snippets).map(item => [item.prefix, item.body.join('\n')]));

// Verum uses numbered placeholders, mirrors and empty stops. Defaults may refer
// to another stop, as in a theorem that mentions its bound variable twice.
function expand(prefix: string, replacement?: [number, string]) {
    const source = byPrefix.get(prefix);
    if (!source) { throw new Error(`Missing snippet ${prefix}`); }
    const values = new Map<number, string>();
    function mirror(_: string, n: string) {
        const value = values.get(Number(n));
        if (value === undefined) { throw new Error(`Unknown tab stop $${n} in ${prefix}`); }
        return value;
    }
    const text = source.replace(/\$\{(\d+):([^}]*)\}|\$(\d+)/g, (_, id, fallback, empty) => {
        const n = Number(id ?? empty);
        if (id !== undefined && values.has(n)) { throw new Error(`Repeated default for $${n} in ${prefix}`); }
        const initial = fallback?.replace(/\$(\d+)/g, mirror) ?? '';
        const value = values.get(n) ?? (replacement?.[0] === n ? replacement[1] : initial);
        values.set(n, value);
        return value;
    });
    const stops = [...values.keys()].filter(n => n !== 0);
    expect(stops, prefix).toEqual(stops.map((_, i) => i + 1));
    expect(text, prefix).not.toMatch(/\$\{|\$\d/);
    return text;
}

describe('Verum snippets', () => {
    it('has unique prefixes, contiguous tab stops and parsable parameter defaults', () => {
        expect(byPrefix.size).toBe(Object.keys(snippets).length);
        for (const prefix of byPrefix.keys()) {
            const body = expand(prefix);
            expect(body, prefix).not.toMatch(/\bfn\s+\w+[^\n(]*\([^)]*\bparams\b/);
            expect(body, prefix).not.toMatch(/=>\s*\/\//);
            expect(body, prefix).not.toMatch(/=>\s*,/);
        }
    });

    it('mirrors renames across generic bounds, resources, proof terms and tags', () => {
        expect(expand('fn-where', [2, 'Item'])).toContain('name<Item>(value: Item) -> ReturnType\nwhere Item: Protocol');
        expect(expand('resource', [1, 'file'])).toContain('defer release(file);');
        expect(expand('html', [1, 'article'])).toContain('<article>content</article>');
        for (const prefix of ['theorem', 'lemma']) {
            const text = expand(prefix, [2, 'n']);
            expect(text).toContain('(n: Int): n == n');
            expect(text).toContain('exact(@builtin_refl(n));');
        }
    });

    it('emits the current signature, protocol and collection forms', () => {
        expect(expand('fn-throws')).toContain('throws(ErrorType) -> ReturnType');
        for (const prefix of ['protocol', 'protocol-assoc']) {
            expect(expand(prefix)).toMatch(/\};$/);
        }
        expect(expand('context-protocol')).toMatch(/\}$/);
        expect(expand('map')).toContain('key: value');
        expect(expand('result')).toContain('Result<Int, Text> = Ok(42)');
        expect(expand('heap')).toContain('Heap.new(value)');
        expect(expand('shared')).toContain('Shared.new(value)');
        expect(expand('axiom')).toContain('ensures proposition;');
    });

    it('keeps arm expressions editable without commenting out their punctuation', () => {
        expect(expand('match-maybe', [3, 'consume(x)'])).toContain('Some(x) => { consume(x) },');
        expect(expand('match-result', [5, 'log(e)'])).toContain('Err(e) => { log(e) },');
        expect(expand('select', [6, 'finish()'])).toContain('future_b.await => { finish() },');
        expect(expand('try-full', [3, 'recover_error()'])).toContain('err => { recover_error() },');
    });
});
