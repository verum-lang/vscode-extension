import { createHash } from 'node:crypto';
import type { LanguageClient } from 'vscode-languageclient/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchitectureProvider } from '../src/architecture';
import { events, reset, views, window } from './mocks/vscode';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
function document() {
    return { uri: { scheme: 'file', toString: () => 'file:///answer.vr' }, languageId: 'verum', version: 1, isClosed: false, source: 'fn first() {}', getText() { return this.source; } };
}
function receipt(doc: ReturnType<typeof document>, name: string) {
    return { schema: 'verum-document-analysis/1', uri: doc.uri.toString(), version: doc.version, source_hash: createHash('sha256').update(doc.source).digest('hex'), parsed: true, analysis_scope: 'single-module-with-builtins', diagnostics: [], mounts: [], declarations: [{ id: name, name, kind: 'function', range: { start: { line: 0, character: 0 }, end: { line: 0, character: doc.source.length } }, selection_range: { start: { line: 0, character: 3 }, end: { line: 0, character: 8 } }, requirements: [] }] };
}
describe('Architecture view request lifecycle', () => {
    let provider: ArchitectureProvider | undefined;
    beforeEach(() => { vi.useFakeTimers(); reset(); });
    afterEach(() => { provider?.dispose(); provider = undefined; vi.useRealTimers(); });

    it('sends the shared request and refuses late responses from an older edit', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const old = receipt(doc, 'first');
        const pending = deferred<unknown>();
        const sendRequest = vi.fn().mockReturnValueOnce(pending.promise).mockImplementationOnce(async () => receipt(doc, 'second'));
        provider = new ArchitectureProvider(() => ({ isRunning: () => true, sendRequest }) as unknown as LanguageClient);
        await vi.advanceTimersByTimeAsync(0);
        expect(sendRequest.mock.calls[0].slice(0, 2)).toEqual(['verum/documentSnapshot', { textDocument: { uri: doc.uri.toString() }, version: 1 }]);
        doc.version = 2; doc.source = 'fn second() {}';
        events.change.fire({ document: doc });
        expect(provider.getChildren()).toEqual([]);
        await vi.advanceTimersByTimeAsync(200);
        expect(provider.getChildren()[0].children[0].label).toBe('second');
        pending.resolve(old); await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()[0].children[0].label).toBe('second');
        expect(views[0].message).toContain('revision 2');
    });

    it('invalidates an unchanged consumer when another Verum buffer changes', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const pending = deferred<unknown>();
        const sendRequest = vi.fn().mockReturnValueOnce(pending.promise).mockImplementationOnce(async () => receipt(doc, 'current'));
        provider = new ArchitectureProvider(() => ({ isRunning: () => true, sendRequest }) as unknown as LanguageClient);
        await vi.advanceTimersByTimeAsync(0);
        events.change.fire({ document: { ...document(), uri: { scheme: 'file', toString: () => 'file:///dependency.vr' } } });
        await vi.advanceTimersByTimeAsync(200);
        pending.resolve(receipt(doc, 'stale')); await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()[0].children[0].label).toBe('current');
        expect(sendRequest).toHaveBeenCalledTimes(2);
        events.disk.fire(); await vi.advanceTimersByTimeAsync(200);
        expect(sendRequest).toHaveBeenCalledTimes(3);
    });

    it('does not publish results after disposal', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const pending = deferred<unknown>();
        provider = new ArchitectureProvider(() => ({ isRunning: () => true, sendRequest: () => pending.promise }) as unknown as LanguageClient);
        await vi.advanceTimersByTimeAsync(0);
        provider.dispose(); provider = undefined;
        const previous = views[0].message;
        pending.resolve(receipt(doc, 'first')); await vi.advanceTimersByTimeAsync(0);
        expect(views[0].message).toBe(previous);
    });

    it('shows unavailable rather than inventing analysis for an older server', async () => {
        window.activeTextEditor = { document: document() };
        provider = new ArchitectureProvider(() => ({ isRunning: () => true, sendRequest: async () => { throw new Error('Method not found'); } }) as unknown as LanguageClient);
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()).toEqual([]);
        expect(views[0].message).toContain('Method not found');
    });
});
