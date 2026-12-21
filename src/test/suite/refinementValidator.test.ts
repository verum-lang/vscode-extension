import * as vscode from 'vscode';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from './index';

async function waitFor<T>(name: string, probe: () => Promise<T>, accepts: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 15000;
    do {
        const value = await probe();
        if (accepts(value)) { return value; }
        await delay(75);
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for ' + name);
}

describe('Verum documents', () => {
    it('recognizes an unsaved Verum buffer with the language server disabled', async () => {
        const doc = await vscode.workspace.openTextDocument({ language: 'verum', content: 'fn identity(x: Int) -> Int { x }' });
        assert.equal(doc.languageId, 'verum');
    });

    const binary = process.env.VERUM_TEST_SERVER;
    if (!binary) { return; }
    it('updates semantic tokens across edits, configuration changes and server restarts', async () => {
        const options = vscode.workspace.getConfiguration('verum.lsp');
        const semantic = vscode.workspace.getConfiguration('verum.semanticHighlighting');
        const target = vscode.ConfigurationTarget.Global;
        const temp = await mkdtemp(path.join(tmpdir(), 'verum-editor-'));
        const uri = vscode.Uri.file(path.join(temp, 'subject.vr'));
        const read = async () => vscode.commands.executeCommand<vscode.SemanticTokens | undefined>(
            'vscode.provideDocumentSemanticTokens', uri);
        const legend = async () => vscode.commands.executeCommand<vscode.SemanticTokensLegend | undefined>(
            'vscode.provideDocumentSemanticTokensLegend', uri);
        const expectTokens = () => waitFor('semantic tokens', read, value => !!value?.data.length);
        try {
            await writeFile(uri.fsPath, 'fn identity(x: Int) -> Int { x }\n');
            const doc = await vscode.workspace.openTextDocument(uri);
            assert.equal(doc.languageId, 'verum');
            await vscode.window.showTextDocument(doc);
            await options.update('serverPath', binary, target);
            await options.update('enable', true, target);
            const types = await waitFor('LSP registration', legend, Boolean);
            assert.ok(types);
            const data = (await expectTokens())!.data;
            const names = [];
            for (let i = 0; i < data.length; i += 5) { names.push(types.tokenTypes[data[i + 3]]); }
            assert.ok(names.includes('function'), JSON.stringify(names));
            assert.ok(!names.includes('operator') && !names.includes('keyword'));

            // Exercise a file-backed proof document. Only the disposable test file receives edits.
            const source = process.env.VERUM_TEST_PROOF_SOURCE;
            const proof = source ? await readFile(source, 'utf8') : [
                '@verify(certified)',
                'public theorem same(x: Int): x == x { proof by reflexivity }',
                'public pure fn next(x: Int) -> Int { x }',
                '',
            ].join('\n');
            const replace = async (content: string) => {
                const edit = new vscode.WorkspaceEdit();
                edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content);
                assert.ok(await vscode.workspace.applyEdit(edit));
            };
            const checkProof = async () => {
                const tokens = await read();
                assert.ok(tokens, 'No response for proof document');
                if (process.env.VERUM_TEST_LEGACY === '1') {
                    assert.equal(tokens.data.length, 0, 'An invalid response must clear the semantic layer');
                    return;
                }
                let line = 0;
                let column = 0;
                const functions = new Set<string>();
                for (let i = 0; i < tokens.data.length; i += 5) {
                    const [delta, offset, length, kind] = tokens.data.subarray(i, i + 4);
                    line += delta;
                    column = (delta ? 0 : column) + offset;
                    const name = doc.lineAt(line).text.slice(column, column + length);
                    assert.equal(name.length, length);
                    if (types.tokenTypes[kind] === 'function') { functions.add(name); }
                }
                const declarations = Array.from(proof.matchAll(/^\s*(?:public\s+)?(?:pure\s+)?(?:theorem|fn)\s+(\w+)/gm));
                assert.ok(declarations.length >= 2);
                for (const [, name] of declarations) { assert.ok(functions.has(name), 'Missing ' + name); }
            };
            // Pushed compiler diagnostics must arrive and clear even when no
            // second project analysis is requested via textDocument/diagnostic.
            if (process.env.VERUM_TEST_LEGACY !== '1') {
                const errors = async () => vscode.languages.getDiagnostics(uri)
                    .filter(d => d.severity === vscode.DiagnosticSeverity.Error);
                await replace('fn identity(x: Int) -> Int { x');
                await waitFor('compiler error', errors, list => list.length > 0);
                await replace('fn identity(x: Int) -> Int { x }\n');
                await waitFor('compiler error cleared', errors, list => list.length === 0);
                assert.deepEqual((await expectTokens())!.data, data);
            }
            await replace(proof);
            await checkProof();
            const concurrent = await Promise.all(Array.from({ length: 8 }, read));
            for (const response of concurrent) {
                assert.deepEqual(response?.data, concurrent[0]?.data);
            }
            await replace('// 🌱\n' + proof);
            await checkProof();
            await replace('fn identity(x: Int) -> Int { x }\n');
            assert.deepEqual((await expectTokens())!.data, data);

            const edits = Number(process.env.VERUM_TEST_EDITS || 60);
            const latency: number[] = [];
            assert.ok(Number.isSafeInteger(edits) && edits >= 10);
            for (let index = 0; index < edits; index++) {
                const edit = new vscode.WorkspaceEdit();
                edit.replace(uri, doc.lineAt(0).range, 'fn identity' + index + '(x: Int) -> Int { x }');
                assert.ok(await vscode.workspace.applyEdit(edit));
                if ((index + 1) % 10 === 0) {
                    const start = performance.now();
                    const current = (await expectTokens())!.data;
                    latency.push(performance.now() - start);
                    assert.equal(current[1], 3);
                    assert.equal(current[2], ('identity' + index).length);
                }
            }
            const samples = latency.slice().sort((a, b) => a - b);
            console.log('Token latency (ms)', JSON.stringify({
                n: samples.length,
                median: samples[Math.floor(samples.length / 2)],
                p95: samples[Math.ceil(samples.length * 0.95) - 1],
                max: samples[samples.length - 1],
            }));
            assert.ok(await doc.save());
            await semantic.update('enable', false, target);
            await waitFor('TextMate-only mode', read, value => !value?.data.length);
            assert.ok(await legend(), 'Switching highlighting should keep the server registered');
            await semantic.update('enable', true, target);
            await expectTokens();
            await Promise.all(Array.from({ length: 5 }, () => vscode.commands.executeCommand('verum.restartLanguageServer')));
            await expectTokens();
            await options.update('enable', false, target);
            await waitFor('LSP shutdown', legend, value => !value);
            await options.update('enable', true, target);
            await expectTokens();
            console.log('Verified ' + edits + ' editor changes and live LSP transitions');
        } finally {
            await options.update('enable', false, target);
            await semantic.update('enable', undefined, target);
            await options.update('serverPath', undefined, target);
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            await rm(temp, { recursive: true, force: true });
        }
    });
});
