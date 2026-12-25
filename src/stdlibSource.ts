/// <reference lib="es2022.error" />
import * as vscode from 'vscode';
import type { LanguageClientOptions } from 'vscode-languageclient/node';
import { DocumentRequests } from './documentRequests';

export const stdlibScheme = 'verum-stdlib';
export const stdlibRequest = 'verum/stdlibSource';

type SourceReader = (uri: string, token: vscode.CancellationToken) => Promise<unknown>;

// Validate the wire form before Uri.parse decodes path separators and escapes.
// Only the server can decide whether this path belongs to its exact SDK.
export function isStdlibSource(value: string): boolean {
    const match = /^verum-stdlib:\/\/[0-9a-f]{64}\/core\/([^?#\\\s]+\.vr)$/u.exec(value);
    if (!match || match[0] !== value) { return false; }
    try {
        const parts = match[1].split('/').map(decodeURIComponent);
        return parts[parts.length - 1] !== '.vr' && parts.every(part =>
            part && part !== '.' && part !== '..' && !/[/\\\p{Cc}]/u.test(part));
    } catch {
        return false;
    }
}

export function protocolUri(value: string): vscode.Uri {
    if (/^verum-stdlib:/i.test(value) && !isStdlibSource(value)) {
        throw new Error('Invalid Verum standard library source URI.');
    }
    return vscode.Uri.parse(value);
}

export function isStdlibDocument(doc: vscode.TextDocument): boolean {
    return doc.uri.scheme === stdlibScheme;
}

// VS Code owns immutable buffers and selections for Definition and Peek. Never
// create a file or return a diagnostic in place of a source document. Failed
// opens must remain retryable, including after a language server restart.
export class StdlibSources implements vscode.TextDocumentContentProvider, vscode.Disposable {
    private readonly requests = new DocumentRequests<string, string>();
    private generation = 0;
    private read?: SourceReader;

    connect(reader?: SourceReader): void {
        this.read = reader;
        this.generation++;
        this.requests.clear();
    }

    dispose(): void { this.connect(); }

    async provideTextDocumentContent(uri: vscode.Uri, token: vscode.CancellationToken): Promise<string | null> {
        if (token.isCancellationRequested) { return null; }
        const key = uri.toString();
        if (!isStdlibSource(key)) { throw new Error('Invalid Verum standard library source URI.'); }
        const read = this.read;
        if (!read) {
            throw new Error('Start the Verum language server and retry Go to Definition.');
        }
        return this.requests.run(key, this.generation, token, async cancellation => {
            if (cancellation.isCancellationRequested) { throw new vscode.CancellationError(); }
            let result: unknown;
            try {
                result = await read(key, cancellation);
            } catch (error) {
                if (cancellation.isCancellationRequested) { throw new vscode.CancellationError(); }
                if (error && typeof error === 'object' && 'code' in error && error.code === -32601) {
                    throw new Error('This Verum language server does not support embedded standard library sources.', { cause: error });
                }
                throw new Error('Standard library source unavailable. Retry Go to Definition with the matching Verum SDK.', { cause: error });
            }
            if (!result || typeof result !== 'object' ||
                !('uri' in result) || result.uri !== key ||
                !('languageId' in result) || result.languageId !== 'verum' ||
                !('text' in result) || typeof result.text !== 'string') {
                throw new Error('Verum returned an invalid or mismatched standard library source.');
            }
            return result.text;
        });
    }
}

// Keep Markdown as Markdown (including Verum code fences), with commands and
// HTML disabled for documentation from both the workspace and the SDK.
export const navigationOptions = {
    documentSelector: [{ scheme: 'file', language: 'verum' }, { scheme: stdlibScheme, language: 'verum' }],
    markdown: { isTrusted: false, supportHtml: false, supportThemeIcons: false },
    uriConverters: { protocol2Code: protocolUri, code2Protocol: uri => uri.toString() },
} satisfies LanguageClientOptions;

export const readOnlyMiddleware = {
    provideCodeActions: (doc, range, context, token, next) =>
        isStdlibDocument(doc) ? [] : next(doc, range, context, token),
    prepareRename: (doc, position, token, next) =>
        isStdlibDocument(doc) ? undefined : next(doc, position, token),
    provideRenameEdits: (doc, position, name, token, next) =>
        isStdlibDocument(doc) ? undefined : next(doc, position, name, token),
    provideOnTypeFormattingEdits: (doc, position, ch, options, token, next) =>
        isStdlibDocument(doc) ? [] : next(doc, position, ch, options, token),
    provideDocumentRangesFormattingEdits: (doc, ranges, options, token, next) =>
        isStdlibDocument(doc) ? [] : next(doc, ranges, options, token),
    provideCompletionItem: (doc, position, context, token, next) =>
        isStdlibDocument(doc) ? [] : next(doc, position, context, token),
} satisfies NonNullable<LanguageClientOptions['middleware']>;
