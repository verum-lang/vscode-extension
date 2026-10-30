export class EventEmitter<T> {
    private listeners = new Set<(event: T) => void>();
    event = (listener: (event: T) => void) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    };
    fire(event: T) { this.listeners.forEach(listener => listener(event)); }
    dispose() { this.listeners.clear(); }
}
export class CancellationTokenSource {
    token = { isCancellationRequested: false };
    cancel() { this.token.isCancellationRequested = true; }
    dispose() { /* The mock retains the token for delayed response controls. */ }
}
export class TreeItem {
    constructor(public label: string, public collapsibleState: number) {}
}
export const TreeItemCollapsibleState = { None: 0, Collapsed: 1 };
export class Range { constructor(readonly startLine: number, readonly startCharacter: number, readonly endLine: number, readonly endCharacter: number) {} }
export const Uri = { parse: (value: string) => ({ toString: () => value, scheme: 'file' }) };
export const events = { active: new EventEmitter<void>(), change: new EventEmitter<{ document: unknown }>(), close: new EventEmitter<void>(), disk: new EventEmitter<void>() };
export const views: { message?: string; dispose: () => void }[] = [];
export const window: { activeTextEditor?: { document: unknown }; onDidChangeActiveTextEditor: typeof events.active.event; createTreeView: () => typeof views[number] } = {
    onDidChangeActiveTextEditor: events.active.event,
    createTreeView() { const view = { message: '', dispose() {} }; views.push(view); return view; },
};
export const workspace = {
    createFileSystemWatcher: () => ({ dispose() {}, onDidChange: events.disk.event, onDidCreate: new EventEmitter<void>().event, onDidDelete: new EventEmitter<void>().event }),
    onDidChangeTextDocument: events.change.event,
    onDidCloseTextDocument: events.close.event,
    getConfiguration: () => ({ get: (_name: string, fallback: unknown) => fallback }),
};
export function reset() {
    window.activeTextEditor = undefined;
    views.length = 0;
    Object.values(events).forEach(event => event.dispose());
}
