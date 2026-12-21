// Semantic token data encodes the position of each token relative to the previous one.
// Lexical colours belong to the TextMate grammar, including the scopes nested inside
// interpolated strings and tagged literals. Only layer symbol information over it.
const lexical = new Set(['comment', 'string', 'regexp', 'number', 'operator', 'keyword']);

type DocumentLines = { readonly lineCount: number; lineAt(line: number): { readonly text: string } };

// LSP coordinates can be well-formed but refer to different lexemes after
// parser recovery. A shifted stream is unsafe to overlay even on later lines
// that happen to contain another identifier in the same position.
export function invalidToken(data: Uint32Array, legend: readonly string[], doc: DocumentLines) {
    const name = /(?<![\p{ID_Continue}])[_\p{ID_Start}]\p{ID_Continue}*(?!\p{ID_Continue})/uy;
    let line = 0;
    let column = 0;
    let previousEnd = 0;
    let text: string | undefined;
    for (let i = 0; i < data.length; i += 5) {
        if (data[i]) {
            line += data[i];
            column = previousEnd = 0;
            text = undefined;
        }
        column += data[i + 1];
        const size = data[i + 2];
        const type = legend[data[i + 3]];
        if (i + 4 >= data.length || !type || !size || line >= doc.lineCount || column < previousEnd) {
            return { line, column };
        }
        previousEnd = column + size;
        text ??= doc.lineAt(line).text;
        // A Unicode sticky regexp can back up one code unit when lastIndex
        // points into a surrogate pair. Reject split characters explicitly.
        const first = text.charCodeAt(column);
        const last = text.charCodeAt(previousEnd - 1);
        if (previousEnd > text.length || (first >= 0xdc00 && first <= 0xdfff) ||
            (last >= 0xd800 && last <= 0xdbff)) { return { line, column }; }
        if (lexical.has(type)) { continue; }
        if (type === 'decorator' && size === 1 && text[column] === '@') { continue; }
        name.lastIndex = column;
        if (!name.test(text) || name.lastIndex !== previousEnd) { return { line, column }; }
    }
    return undefined;
}

export function symbolTokens(data: Uint32Array, legend: readonly string[]): Uint32Array {
    if (data.length % 5 !== 0) { return new Uint32Array(); }
    const keep = legend.map(type => !lexical.has(type));
    const result = new Uint32Array(data.length);
    let length = 0;
    let lines = 0;
    let columns = 0;
    for (let i = 0; i < data.length; i += 5) {
        const dl = data[i];
        lines += dl;
        columns = (dl ? 0 : columns) + data[i + 1];
        if (!keep[data[i + 3]] || !data[i + 2]) { continue; }
        result[length++] = lines;
        result[length++] = columns;
        result[length++] = data[i + 2];
        result[length++] = data[i + 3];
        result[length++] = data[i + 4];
        lines = columns = 0;
    }
    return result.subarray(0, length);
}

type Edit = { start: number; deleteCount: number; data?: Uint32Array };

// Edit offsets are word offsets in the original wire vector, including lexical
// tokens. They need not be multiples of five. Splice before filtering.
export function applyTokenEdits(base: Uint32Array, edits: readonly Edit[]): Uint32Array | undefined {
    if (!edits.length) { return base; }
    const sorted = edits.slice().sort((a, b) => a.start - b.start);
    let end = 0;
    let length = base.length;
    for (const edit of sorted) {
        if (!Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.deleteCount) ||
            edit.start < end || edit.deleteCount < 0 || edit.start + edit.deleteCount > base.length) {
            return undefined;
        }
        end = edit.start + edit.deleteCount;
        length += (edit.data?.length ?? 0) - edit.deleteCount;
    }
    if (length % 5) { return undefined; }
    const result = new Uint32Array(length);
    let read = 0;
    let write = 0;
    for (const edit of sorted) {
        result.set(base.subarray(read, edit.start), write);
        write += edit.start - read;
        if (edit.data) {
            result.set(edit.data, write);
            write += edit.data.length;
        }
        read = edit.start + edit.deleteCount;
    }
    result.set(base.subarray(read), write);
    return result;
}

// History is optional. If a buffer has been evicted the next request starts
// from full data. Keep at most one revision per open document.
export class TokenHistory<Key extends object> {
    private readonly entries = new Map<Key, { id: string; data: Uint32Array }>();
    private used = 0;
    constructor(private readonly byteLimit = 4 * 1024 * 1024, private readonly maxDocuments = 32) {}

    get(key: Key, id: string): Uint32Array | undefined {
        const entry = this.entries.get(key);
        return entry?.id === id ? entry.data : undefined;
    }

    drop(key: Key): void {
        this.used -= this.entries.get(key)?.data.byteLength ?? 0;
        this.entries.delete(key);
    }

    clear(): void {
        this.entries.clear();
        this.used = 0;
    }

    remember(key: Key, id: string | undefined, data: Uint32Array): string | undefined {
        this.drop(key);
        if (!id || data.byteLength > this.byteLimit || this.maxDocuments <= 0) { return; }
        while (this.entries.size >= this.maxDocuments || this.used + data.byteLength > this.byteLimit) {
            this.drop(this.entries.keys().next().value!);
        }
        const owned = data.buffer.byteLength > data.byteLength ? data.slice() : data;
        this.used += owned.byteLength;
        this.entries.set(key, { id, data: owned });
        return id;
    }
}
