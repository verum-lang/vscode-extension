import { describe, expect, it, vi } from 'vitest';
import { CancellationTokenSource, type TextDocument, type Uri } from 'vscode';
import {
    isStdlibSource, navigationOptions, protocolUri, readOnlyMiddleware, stdlibScheme, StdlibSources,
} from '../src/stdlibSource';

const archive = '0f'.repeat(32);
const prefix = 'verum-stdlib://' + archive;
const location = prefix + '/core/text/numeric/decimal.vr';
const uri = (value = location) => ({ scheme: stdlibScheme, toString: () => value }) as Uri;
const token = () => new CancellationTokenSource().token;
const source = (path = location) => ({
    uri: path, text: '/// A **policy**.\r\npublic type Policy is ();', languageId: 'verum',
});

describe('embedded Verum definitions and Peek', () => {
    it('validates escaped UTF-8 paths and the exact authority before VS Code can normalize them', () => {
        for (const valid of [location, prefix + '/core/%E6%95%B0/alg%20one.vr']) {
            expect(isStdlibSource(valid)).toBe(true);
            expect(protocolUri(valid).toString()).toBe(valid);
        }
        for (const invalid of [
            location.replace(archive, archive.toUpperCase()), location.replace(archive, archive.slice(1)),
            location.replace(archive, 'user@' + archive), location.replace(archive, archive + ':123'),
            location + '?other', location + '#line', location + '\n', location + '.txt',
            ...['/other/mod.vr', '/core/.vr', '/core//main.vr', '/core/./x.vr', '/core/../x.vr',
                '/core/%2E%2e/x.vr', '/core/x%2Fy.vr', '/core/x%5cy.vr', '/core/x%00.vr',
                '/core/%ff.vr', '/core/\\tmp.vr'].map(path => prefix + path),
        ]) {
            expect(isStdlibSource(invalid), invalid).toBe(false);
            expect(() => protocolUri(invalid)).toThrow('Invalid Verum');
        }
        expect(protocolUri('file:///example.vr').toString()).toBe('file:///example.vr');
    });

    it('never turns an unavailable or rejected source into a fake text document', async () => {
        const provider = new StdlibSources();
        const open = () => provider.provideTextDocumentContent(uri(), token());
        await expect(open()).rejects.toThrow('Start the Verum');
        const read = vi.fn(async () => source()).mockRejectedValueOnce({ code: -32601 })
            .mockRejectedValueOnce(new Error('transient'));
        provider.connect(read);
        await expect(provider.provideTextDocumentContent(uri('file:///document.vr'), token())).rejects.toThrow('Invalid');
        expect(read).not.toHaveBeenCalled();
        await expect(open()).rejects.toThrow('does not support');
        await expect(open()).rejects.toThrow('Retry');
        await expect(open()).resolves.toBe(source().text);
        expect(read).toHaveBeenCalledTimes(3);
        provider.dispose();
        await expect(open()).rejects.toThrow('Start the Verum');
    });

    it('rejects mismatched SDK, sibling path, language and non-text payloads', async () => {
        const provider = new StdlibSources();
        for (const result of [source(location.replace(archive, 'a'.repeat(64))), source(prefix + '/core/other.vr'),
            { ...source(), languageId: 'markdown' }, { ...source(), text: {} }, null]) {
            provider.connect(async () => result);
            await expect(provider.provideTextDocumentContent(uri(), token())).rejects.toThrow('mismatched');
        }
    });

    it('shares only outstanding reads and cancels the old connection on a restart', async () => {
        const provider = new StdlibSources();
        const old = Promise.withResolvers<unknown>();
        const reader = vi.fn(async (_uri: string, _token: ReturnType<typeof token>) => old.promise);
        provider.connect(reader);
        const peek = new CancellationTokenSource();
        const first = provider.provideTextDocumentContent(uri(), peek.token);
        const second = provider.provideTextDocumentContent(uri(), token());
        await Promise.resolve();
        expect(reader).toHaveBeenCalledTimes(1);
        peek.cancel();
        await expect(first).resolves.toBeNull();
        expect(reader.mock.calls[0][1].isCancellationRequested).toBe(false);
        provider.connect(async key => source(key));
        expect(reader.mock.calls[0][1].isCancellationRequested).toBe(true);
        await expect(second).resolves.toBeNull();
        old.resolve({ ...source(), text: 'stale response' });
        await expect(provider.provideTextDocumentContent(uri(), token())).resolves.toBe(source().text);
        const nested = uri(prefix + '/core/math/advanced.vr');
        await expect(provider.provideTextDocumentContent(nested, token())).resolves.toBe(source().text);
    });

    it('retains navigation and untrusted Markdown while refusing editing requests', () => {
        expect(navigationOptions.documentSelector).toContainEqual({ scheme: stdlibScheme, language: 'verum' });
        expect(navigationOptions.markdown).toEqual({ isTrusted: false, supportHtml: false, supportThemeIcons: false });
        const next = vi.fn();
        const sdk = { uri: uri() } as TextDocument;
        const disk = { uri: { scheme: 'file' } } as TextDocument;
        const position = { line: 0, character: 0 } as never;
        readOnlyMiddleware.prepareRename(sdk, position, token(), next);
        readOnlyMiddleware.provideRenameEdits(sdk, position, 'x', token(), next);
        readOnlyMiddleware.provideCodeActions(sdk, {} as never, {} as never, token(), next);
        expect(next).not.toHaveBeenCalled();
        readOnlyMiddleware.prepareRename(disk, position, token(), next);
        expect(next).toHaveBeenCalledOnce();
    });
});
