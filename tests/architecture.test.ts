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
        events.change.fire({ document: doc, contentChanges: [{}] });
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
        events.change.fire({ contentChanges: [{}], document: { ...document(), uri: { scheme: 'file', toString: () => 'file:///dependency.vr' } } });
        await vi.advanceTimersByTimeAsync(200);
        pending.resolve(receipt(doc, 'stale')); await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()[0].children[0].label).toBe('current');
        expect(sendRequest).toHaveBeenCalledTimes(2);
        events.disk.fire(); await vi.advanceTimersByTimeAsync(200);
        expect(sendRequest).toHaveBeenCalledTimes(3);
    });

    it('does no analysis while hidden, drops old rows, then loads just the latest version', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const read = vi.spyOn(doc, 'getText');
        const sendRequest = vi.fn(async () => receipt(doc, doc.source));
        const client = { isRunning: () => true, sendRequest } as unknown as LanguageClient;
        provider = new ArchitectureProvider(() => client);
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren().length).toBeGreaterThan(0);
        const view = views[0];
        const redraw = vi.fn();
        provider.onDidChangeTreeData(redraw);
        view.setVisible(false);
        expect(provider.getChildren()).toEqual([]);
        redraw.mockClear();
        for (let i = 1; i <= 100; i++) {
            doc.version++; doc.source = 'fn v' + i + '() {}';
            events.change.fire({ document: doc, contentChanges: [{}] });
            events.disk.fire();
            events.active.fire();
            await vi.advanceTimersByTimeAsync(250);
        }
        expect([sendRequest.mock.calls.length, read.mock.calls.length]).toEqual([1, 1]);
        expect(redraw).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        view.setVisible(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(sendRequest).toHaveBeenCalledTimes(2);
        expect(provider.getChildren()[0].children[0].label).toBe('fn v100() {}');
        expect(view.message).toContain('revision 101');
    });

    it('coalesces slow cancelled work and reads text only for a current reply', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const read = vi.spyOn(doc, 'getText');
        const first = deferred<unknown>();
        const second = deferred<unknown>();
        const sendRequest = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
            .mockImplementation(async () => receipt(doc, 'latest'));
        const client = { isRunning: () => true, sendRequest } as unknown as LanguageClient;
        provider = new ArchitectureProvider(() => client);
        const redraw = vi.fn();
        provider.onDidChangeTreeData(redraw);
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 100; i++) {
            doc.version++;
            events.change.fire({ document: doc, contentChanges: [{}] });
            await vi.advanceTimersByTimeAsync(250);
        }
        expect(sendRequest).toHaveBeenCalledTimes(2);
        expect(sendRequest.mock.calls.every(call => call[2].isCancellationRequested)).toBe(true);
        expect(read).not.toHaveBeenCalled();
        expect(redraw).not.toHaveBeenCalled();
        first.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(sendRequest).toHaveBeenCalledTimes(3);
        expect(sendRequest.mock.calls[2][1].version).toBe(101);
        second.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(1);
        expect(redraw).toHaveBeenCalledTimes(1);
        expect(provider.getChildren()[0].children[0].label).toBe('latest');
    });

    it('ignores non-Verum closes and dirty-state notifications but refreshes on dependency close', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const sendRequest = vi.fn(async () => receipt(doc, 'active'));
        const client = { isRunning: () => true, sendRequest } as unknown as LanguageClient;
        provider = new ArchitectureProvider(() => client);
        await vi.advanceTimersByTimeAsync(0);
        const first = provider.getChildren();
        expect(provider.getChildren()[0]).toBe(first[0]);
        events.close.fire({ languageId: 'plaintext' });
        events.change.fire({ document: doc, contentChanges: [] });
        await vi.advanceTimersByTimeAsync(250);
        expect(sendRequest).toHaveBeenCalledTimes(1);
        events.close.fire(document());
        await vi.advanceTimersByTimeAsync(250);
        expect(sendRequest).toHaveBeenCalledTimes(2);
    });

    it('cancels work on hide and releases listeners after repeated visibility changes', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const pending = deferred<unknown>();
        const sendRequest = vi.fn().mockReturnValue(pending.promise);
        const client = { isRunning: () => true, sendRequest } as unknown as LanguageClient;
        provider = new ArchitectureProvider(() => client);
        await vi.advanceTimersByTimeAsync(0);
        const view = views[0];
        view.setVisible(false);
        expect(sendRequest.mock.calls[0][2].isCancellationRequested).toBe(true);
        pending.resolve(receipt(doc, 'hidden'));
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()).toEqual([]);
        for (let i = 0; i < 30; i++) { view.setVisible(true); view.setVisible(false); }
        provider.dispose(); provider = undefined;
        events.active.fire();
        events.disk.fire();
        view.setVisible(true);
        await vi.advanceTimersByTimeAsync(250);
        expect(sendRequest).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not accept an old receipt after closing and reopening the same URI at the same version', async () => {
        const original = document();
        window.activeTextEditor = { document: original };
        const stale = receipt(original, 'old');
        const pending = deferred<unknown>();
        const reopened = document();
        const sendRequest = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(receipt(reopened, 'fresh'));
        const client = { isRunning: () => true, sendRequest } as unknown as LanguageClient;
        provider = new ArchitectureProvider(() => client);
        await vi.advanceTimersByTimeAsync(0);
        original.isClosed = true;
        events.close.fire(original);
        window.activeTextEditor = { document: reopened };
        events.active.fire();
        await vi.advanceTimersByTimeAsync(0);
        pending.resolve(stale);
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()[0].children[0].label).toBe('fresh');
        expect(sendRequest).toHaveBeenCalledTimes(2);
    });

    it('lets a restarted client make progress when both old requests were abandoned', async () => {
        const doc = document(); window.activeTextEditor = { document: doc };
        const pending = deferred<unknown>();
        const abandoned = vi.fn().mockReturnValue(pending.promise);
        let client: LanguageClient | undefined = { isRunning: () => true, sendRequest: abandoned } as unknown as LanguageClient;
        provider = new ArchitectureProvider(() => client);
        await vi.advanceTimersByTimeAsync(0);
        events.disk.fire();
        await vi.advanceTimersByTimeAsync(200);
        expect(abandoned).toHaveBeenCalledTimes(2);
        client = undefined;
        provider.refresh();
        client = { isRunning: () => true, sendRequest: async () => receipt(doc, 'restarted') } as unknown as LanguageClient;
        provider.refresh();
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()[0].children[0].label).toBe('restarted');
        pending.resolve(receipt(doc, 'prior'));
        await vi.advanceTimersByTimeAsync(0);
        expect(provider.getChildren()[0].children[0].label).toBe('restarted');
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
