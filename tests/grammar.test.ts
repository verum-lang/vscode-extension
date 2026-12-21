import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import oniguruma from 'vscode-oniguruma';
import textmate, { type IGrammar, type StateStack } from 'vscode-textmate';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const contribution = manifest.contributes.grammars.find((g: { language: string }) => g.language === 'verum');
const languageIds = ['verum', 'sql', 'html', 'json', 'jsonc', 'yaml', 'xml', 'css', 'lua', 'shellscript'];
const languageId = (language: string) => languageIds.indexOf(language) + 1;

let registry: textmate.Registry;
let grammar: IGrammar;
let root: StateStack;

beforeAll(async () => {
    const require = createRequire(import.meta.url);
    await oniguruma.loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')));
    registry = new textmate.Registry({
        onigLib: Promise.resolve(oniguruma),
        loadGrammar: async name => name === contribution.scopeName
            ? textmate.parseRawGrammar(readFileSync(contribution.path, 'utf8'), contribution.path) : null,
    });
    const embeddedLanguages = Object.fromEntries(
        Object.entries<string>(contribution.embeddedLanguages).map(([scope, lang]) => [scope, languageId(lang)]),
    );
    const loaded = await registry.loadGrammarWithConfiguration(contribution.scopeName, languageId('verum'), { embeddedLanguages });
    if (!loaded) { throw new Error('Missing Verum grammar'); }
    grammar = loaded;
    root = grammar.tokenizeLine('', textmate.INITIAL).ruleStack;
});

afterAll(() => registry?.dispose());

function line(source: string, state = textmate.INITIAL) {
    const { tokens, ruleStack, stoppedEarly } = grammar.tokenizeLine(source, state);
    expect(stoppedEarly).toBe(false);
    function scopes(part: string) {
        const offset = source.indexOf(part);
        const token = tokens.find(t => t.startIndex <= offset && offset < t.endIndex);
        if (!token) { throw new Error(`No token for ${part} in ${source}`); }
        return token.scopes;
    }
    return { scopes, state: ruleStack };
}

describe('TextMate scopes before and without semantic tokens', () => {
    it('preserves capture priority on crowded lines and at Unicode word boundaries', () => {
        const text = ' '.repeat(3) + 'true Some Maybe Tensor List Heap Bool Future custom_while publicized Intλ Δelta _';
        const row = line(text);
        for (const [word, scope] of Object.entries({
            true: 'constant.language.boolean', Some: 'constant.language.option', Maybe: 'support.type.option',
            Tensor: 'support.type.tensor', List: 'support.type.collection', Heap: 'support.type.memory',
            Bool: 'support.type.primitive', Future: 'support.type.concurrency', 'Δelta': 'entity.name.type',
        })) {
            expect(row.scopes(word)).toContain(scope + '.verum');
        }
        expect(row.scopes('custom_while')).not.toContain('keyword.control.verum');
        expect(row.scopes('publicized')).not.toContain('storage.modifier.visibility.verum');
        expect(row.scopes('Intλ')).not.toContain('support.type.primitive.verum');
    });

    it('keeps signatures, proof steps and subsequent code distinct in multiline documents', () => {
        const attr = line('@verify(certified)');
        const proof = line('public theorem bounded(', attr.state);
        expect(proof.scopes('bounded')).toContain('entity.name.function.definition.verum');
        const param = line('    m: Int, other: fn(Int, Int) -> Bool,', proof.state);
        expect(param.scopes('m:')).toContain('variable.parameter.verum');
        expect(param.scopes('Int')).toContain('support.type.primitive.verum');
        const goal = line('    n: Int, ): (m >= 2) -> check(m, n)', param.state);
        expect(goal.scopes('n:')).toContain('variable.parameter.verum');
        expect(goal.scopes('check')).toContain('entity.name.function.verum');
        expect(goal.scopes('m >=')).toContain('variable.other.verum');
        expect(goal.state.equals(root)).toBe(true);
        const step = line('    have h: check(1, 2) by smt;', goal.state);
        expect(step.scopes('h:')).toContain('variable.other.definition.verum');
        expect(step.scopes('smt')).toContain('support.function.tactic.verum');
        expect(line('proof by reflexivity').scopes('reflexivity')).toContain('support.function.tactic.verum');
        expect(line('let reflexivity = 1;').scopes('reflexivity')).toContain('variable.other.definition.verum');
        const fn = line('public pure fn pair<T>(a: T, b: T) -> T { pick(a, b) }', step.state);
        expect(fn.scopes('T>')).toContain('entity.name.type.verum');
        expect(fn.scopes('a:')).toContain('variable.parameter.verum');
        expect(fn.scopes('pick')).toContain('entity.name.function.verum');
        expect(fn.state.equals(root)).toBe(true);
    });

    it('resumes after a partial signature and never marks call labels or record fields as parameters', () => {
        const partial = line('public theorem partial(x: Int,');
        const next = line('public pure fn safe(n: Int) -> Bool { ok(name: n) }', partial.state);
        expect(next.scopes('safe')).toContain('entity.name.function.definition.verum');
        expect(next.scopes('n:')).toContain('variable.parameter.verum');
        expect(next.scopes('name:')).not.toContain('variable.parameter.verum');
        expect(next.state.equals(root)).toBe(true);
        expect(line('type Point is { x: Int };').scopes('x:')).not.toContain('variable.parameter.verum');
    });
    it('distinguishes declarations, calls, references, generics and records', () => {
        const { scopes } = line('public fn перевод<T>(a: &checked T, b: &unsafe T) { print(copy(a)); b.first(); }');
        expect(scopes('перевод')).toContain('entity.name.function.definition.verum');
        expect(scopes('checked')).toContain('storage.modifier.reference.verum');
        expect(scopes('unsafe')).toContain('storage.modifier.reference.verum');
        expect(scopes('print')).toContain('support.function.builtin.verum');
        expect(scopes('copy')).toContain('entity.name.function.verum');
        expect(scopes('first')).toContain('entity.name.function.member.verum');
        const record = line('type linear Entry is { id: Int, samples: List<Int>{len(self) > 0} };');
        expect(record.scopes('Entry')).toContain('entity.name.type.definition.verum');
        expect(record.scopes('id')).not.toContain('meta.refinement.verum');
        expect(record.scopes('self')).toContain('meta.refinement.verum');
        expect(record.state.equals(root)).toBe(true);
    });

    it('keeps script headers, attributes, lifetimes and byte literals distinct', () => {
        expect(line('#!/usr/bin/env verum').scopes('#!')).toContain('comment.line.shebang.verum');
        expect(line('// /// script').scopes('script')).toContain('comment.line.double-slash.verum');
        const attr = line('@cfg(any(flag(")"), flag("other"))) fn* ids() {}');
        expect(attr.scopes('ids')).toContain('entity.name.function.definition.verum');
        expect(attr.state.equals(root)).toBe(true);
        const data = line("fn read<'a>() { b'X'; 'X'; 0x1.fp3; 1e-6; }");
        expect(data.scopes("'a")).toContain('entity.name.type.lifetime.verum');
        expect(data.scopes("b'X'")).toContain('string.quoted.byte-char.verum');
        expect(data.scopes("'X'; 0x")).toContain('string.quoted.single.verum');
        expect(data.scopes('0x1')).toContain('constant.numeric.hexfloat.verum');
        expect(data.scopes('1e-6')).toContain('constant.numeric.float.verum');
    });

    it('only exits the outermost comment on its own delimiter', () => {
        const start = line('/**/ /** docs **/ /* outer /* nested */ still inside');
        expect(start.scopes('still')).toContain('comment.block.verum');
        const end = line('done */ fn next() {}', start.state);
        expect(end.scopes('next')).toContain('entity.name.function.definition.verum');
        expect(end.state.equals(root)).toBe(true);
    });

    it('preserves multiline text and ignores delimiters inside literals and import comments', () => {
        const raw = line('let example = """');
        const middle = line('public fn demo() { /* }', raw.state);
        expect(middle.scopes('demo')).toContain('string.quoted.triple.verum');
        expect(line('quotes """";', middle.state).state.equals(root)).toBe(true);
        const text = line('let note = "title');
        expect(line('next";', text.state).scopes('next')).toContain('string.quoted.double.verum');
        const imports = line('public mount .path.{ /* ; */ First,');
        const end = line('Second as Other};', imports.state);
        expect(end.scopes('as')).toContain('keyword.operator.rename.verum');
        expect(end.state.equals(root)).toBe(true);
    });

    it('balances nested expressions and escaped braces in formatted text', () => {
        const { scopes, state } = line('f"{{literal}} {if ready { "yes" } else { "no" }} {count:04}";');
        expect(scopes('literal')).not.toContain('meta.interpolation.verum');
        expect(scopes('else')).toContain('meta.embedded.inline.verum');
        expect(scopes('yes')).toContain('string.quoted.double.verum');
        expect(scopes(':04')).toContain('support.other.format-spec.verum');
        expect(state.equals(root)).toBe(true);
    });
    it('handles escaped JSON quotes and doubled braces as used by Verum formatters', () => {
        const first = line(String.raw`let mut out = f"{{\"code\":\"{self.status.name()}\",\"message\":";`);
        expect(first.scopes('status')).toContain('meta.embedded.inline.verum');
        expect(first.state.equals(root)).toBe(true);
        const tagged = line(String.raw`json#"{\"key\":\"value\"}";`);
        expect(tagged.scopes('value')).toContain('meta.embedded.block.json');
        expect(tagged.state.equals(root)).toBe(true);
        expect(line('mat#[1, 2];').scopes('1')).toContain('string.tagged.composite.verum');
    });

    it.each(['let x = "editing', 'f"{', 'json#"editing', '@verify(', 'mount .core', 'let message = b"xx'])(
        'resumes declaration highlighting while editing %s', source => {
            const after = line('public fn fresh() {}', line(source).state);
            expect(after.scopes('fresh')).toContain('entity.name.function.definition.verum');
            expect(after.state.equals(root)).toBe(true);
        },
    );

    it('keeps host and embedded language IDs correct in encoded VS Code tokens', () => {
        // The low byte of each metadata word is the embedded language ID.
        function language(source: string, needle: string) {
            const { tokens } = grammar.tokenizeLine2(source, textmate.INITIAL);
            const offset = source.indexOf(needle);
            for (let i = tokens.length - 2; i >= 0; i -= 2) {
                if (tokens[i] <= offset) { return tokens[i + 1] & 0xff; }
            }
            throw new Error('Missing encoded token');
        }
        const sql = 'sql#"""SELECT ${record.id} FROM t""";';
        expect(language(sql, 'SELECT')).toBe(languageId('sql'));
        expect(language(sql, 'record')).toBe(languageId('verum'));
        expect(language(sql, 'FROM')).toBe(languageId('sql'));
        expect(language(sql, ';')).toBe(languageId('verum'));
        const tags = { html: 'html', json: 'json', json5: 'jsonc', yaml: 'yaml', xml: 'xml',
            css: 'css', lua: 'lua', sh: 'shellscript', rx: 'verum', csv: 'verum' };
        for (const [tag, id] of Object.entries(tags)) {
            expect(language(`${tag}#"body";`, 'body'), tag).toBe(languageId(id));
        }
    });
});

describe('editor language configuration', () => {
    const config = JSON.parse(readFileSync('language-configuration.json', 'utf8'));
    it('pairs explicit fold regions independently of declaration indentation', () => {
        const start = new RegExp(config.folding.markers.start);
        expect(start.test('// #region runtime')).toBe(true);
        expect(start.test('public fn work() {')).toBe(false);
    });
    it('indents opening delimiters in code without matching comments or strings', () => {
        const increase = new RegExp(config.indentationRules.increaseIndentPattern);
        expect(increase.test('if url == "https://example.com" { // body')).toBe(true);
        expect(increase.test('let values = [')).toBe(true);
        expect(increase.test('let label = "{')).toBe(false);
        expect(increase.test('value(); // {')).toBe(false);
        expect(increase.test('// ' + '{'.repeat(10000))).toBe(false);
    });
});
