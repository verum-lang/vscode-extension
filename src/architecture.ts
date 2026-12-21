import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { documentSnapshot, DocumentSnapshot } from './analysis';

class AnalysisItem extends vscode.TreeItem {
    private rows?: AnalysisItem[];

    constructor(label: string, private readonly build?: () => AnalysisItem[], uri?: vscode.Uri, range?: vscode.Range) {
        super(label, build ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        if (uri && range) { this.command = { command: 'vscode.open', title: 'Open declaration', arguments: [uri, { selection: range }] }; }
    }

    get children(): AnalysisItem[] { return this.rows ??= this.build?.() ?? []; }
}

/** Compiler-owned declaration/context projection shared with Verum Studio. */
export class ArchitectureProvider implements vscode.TreeDataProvider<AnalysisItem>, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this.changed.event;
    private readonly view: vscode.TreeView<AnalysisItem>;
    private readonly visibility: vscode.Disposable;
    private readonly subscriptions: vscode.Disposable[] = [];
    private timer: ReturnType<typeof setTimeout> | undefined;
    private request: vscode.CancellationTokenSource | undefined;
    private readonly outstanding = new Set<vscode.CancellationTokenSource>();
    private queued = false;
    private generation = 0;
    private roots?: AnalysisItem[];
    private disposed = false;

    constructor(private readonly client: () => LanguageClient | undefined) {
        this.view = vscode.window.createTreeView('verum.architecture', { treeDataProvider: this, showCollapseAll: true });
        this.visibility = this.view.onDidChangeVisibility(() => this.visibilityChanged());
        this.visibilityChanged();
    }

    private visibilityChanged(): void {
        if (this.disposed) { return; }
        if (!this.view.visible) {
            this.invalidate();
            this.unsubscribe();
            return;
        }
        if (this.subscriptions.length) { return; }
        // Opening a view always reads the current project. Hidden views don't need
        // their own file watcher, document listeners, timers or a retained tree.
        const watcher = vscode.workspace.createFileSystemWatcher('**/{*.vr,Verum.toml,verum.toml}');
        this.subscriptions.push(
            vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (event.document.languageId === 'verum' && event.contentChanges.length) { this.refresh(true); }
            }),
            vscode.workspace.onDidCloseTextDocument(document => {
                if (document.languageId === 'verum') { this.refresh(true); }
            }),
            watcher, watcher.onDidChange(() => this.refresh(true)),
            watcher.onDidCreate(() => this.refresh(true)), watcher.onDidDelete(() => this.refresh(true)),
        );
        this.refresh();
    }

    private unsubscribe(): void {
        for (const subscription of this.subscriptions.splice(0)) { subscription.dispose(); }
    }

    private invalidate(): void {
        ++this.generation;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.queued = false;
        this.request?.cancel();
        this.request?.dispose();
        this.request = undefined;
        if (this.roots) {
            this.roots = undefined;
            this.changed.fire();
        }
    }

    refresh(debounce = false): void {
        if (this.disposed) { return; }
        this.invalidate();
        const running = this.client()?.isRunning();
        if (!running) { this.outstanding.clear(); }
        if (!this.view.visible) { return; }
        const document = vscode.window.activeTextEditor?.document;
        if (!document || document.isClosed || document.languageId !== 'verum' || document.uri.scheme !== 'file') {
            this.view.message = 'Open a saved .vr file to inspect its current buffer.';
            return;
        }
        if (!running) {
            this.view.message = 'Start the Verum language server to inspect architecture.';
            return;
        }
        const message = 'Analyzing current buffer…';
        if (this.view.message !== message) { this.view.message = message; }
        const delay = debounce ? vscode.workspace.getConfiguration('verum.lsp', document.uri).get<number>('diagnosticDelay', 200) : 0;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.load();
        }, delay);
    }

    private async load(): Promise<void> {
        // A stack of cancelled JSON-RPC calls can still be waiting for the
        // server's project lock. Allow one replacement to overtake a slow reply
        // and collapse any further work to a single pending refresh.
        if (this.outstanding.size >= 2) {
            this.queued = true;
            return;
        }
        this.queued = false;
        const document = vscode.window.activeTextEditor?.document;
        const client = this.client();
        if (!client?.isRunning() || !document || document.isClosed ||
            document.languageId !== 'verum' || document.uri.scheme !== 'file') { return; }
        const generation = this.generation;
        const version = document.version;
        const uri = document.uri.toString();
        const request = new vscode.CancellationTokenSource();
        this.outstanding.add(request);
        this.request = request;
        const current = () => !this.disposed && generation === this.generation &&
            vscode.window.activeTextEditor?.document === document && !document.isClosed && document.version === version;
        try {
            const result = await client.sendRequest<unknown>('verum/documentSnapshot', { textDocument: { uri }, version }, request.token);
            if (!current()) { return; }
            // Do not keep a string copy of each superseded buffer alive across
            // the await. Validate the actual text at the accepted revision.
            const snapshot = documentSnapshot(result, uri, version, document.getText());
            this.roots = tree(snapshot);
            this.view.message = `${snapshot.analysis_scope} · revision ${version} · ${snapshot.source_hash.slice(0, 12)}${snapshot.project_revision ? ` · project ${snapshot.project_revision.slice(0, 12)}` : ''}\nDeclaration analysis only. Proof status is separate.`;
            this.changed.fire();
        } catch (error) {
            if (current()) { this.view.message = `Analysis unavailable: ${String(error)}`; }
        } finally {
            if (this.request === request) {
                request.dispose();
                this.request = undefined;
            }
            this.outstanding.delete(request);
            if (this.queued) { void this.load(); }
        }
    }

    getTreeItem(item: AnalysisItem): vscode.TreeItem { return item; }

    getChildren(parent?: AnalysisItem): AnalysisItem[] {
        return parent ? parent.children : this.roots ?? [];
    }

    dispose(): void {
        if (this.disposed) { return; }
        this.disposed = true;
        this.visibility.dispose();
        this.invalidate();
        this.outstanding.clear();
        this.unsubscribe();
        this.view.dispose();
        this.changed.dispose();
    }
}

// Only materialize expanded branches. VS Code may ask for the same children
// repeatedly during layout, so share them for the lifetime of this revision.
function tree(snapshot: DocumentSnapshot): AnalysisItem[] {
    const uri = vscode.Uri.parse(snapshot.uri);
    const location = (range: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
        new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
    const branch = <T>(rows: T[], render: (value: T) => AnalysisItem) =>
        rows.length ? () => rows.map(render) : undefined;
    const bindings = snapshot.bindings ?? [];
    return [
        new AnalysisItem(`Declarations (${snapshot.declarations.length})`, branch(snapshot.declarations, declaration => {
            const children = branch(declaration.requirements, requirement =>
                new AnalysisItem(requirement.source, undefined, uri, location(requirement.range)));
            const item = new AnalysisItem(declaration.name, children, uri, location(declaration.selection_range));
            item.description = declaration.type_display || declaration.kind;
            item.tooltip = `${declaration.kind} ${declaration.name}\n${declaration.id}`;
            return item;
        })),
        new AnalysisItem(`Imports (${snapshot.mounts.length})`, branch(snapshot.mounts, mount =>
            new AnalysisItem(mount.source, undefined, uri, location(mount.range)))),
        new AnalysisItem(`Resolved imports (${bindings.length})`, branch(bindings, binding => {
            const item = new AnalysisItem(binding.name, undefined, binding.definition ? vscode.Uri.parse(binding.definition.uri) : undefined,
                binding.definition ? location(binding.definition.range) : undefined);
            item.description = binding.type_display;
            item.tooltip = binding.source_module ?? binding.definition?.uri;
            return item;
        })),
        new AnalysisItem(`Diagnostics (${snapshot.diagnostics.length})`, branch(snapshot.diagnostics, diagnostic =>
            new AnalysisItem(diagnostic.message, undefined, uri, location(diagnostic.range)))),
    ];
}
