import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { documentSnapshot, DocumentSnapshot } from './analysis';

class AnalysisItem extends vscode.TreeItem {
    constructor(label: string, readonly children: AnalysisItem[] = [], uri?: vscode.Uri, range?: vscode.Range) {
        super(label, children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        if (uri && range) { this.command = { command: 'vscode.open', title: 'Open declaration', arguments: [uri, { selection: range }] }; }
    }
}

/** Compiler-owned declaration/context projection shared with Verum Studio. */
export class ArchitectureProvider implements vscode.TreeDataProvider<AnalysisItem>, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this.changed.event;
    private readonly view: vscode.TreeView<AnalysisItem>;
    private readonly subscriptions: vscode.Disposable[] = [];
    private timer: ReturnType<typeof setTimeout> | undefined;
    private request: vscode.CancellationTokenSource | undefined;
    private generation = 0;
    private snapshot: DocumentSnapshot | undefined;
    private disposed = false;

    constructor(private readonly client: () => LanguageClient | undefined) {
        this.view = vscode.window.createTreeView('verum.architecture', { treeDataProvider: this, showCollapseAll: true });
        this.subscriptions.push(
            vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (event.document.languageId === 'verum') { this.refresh(true); }
            }),
            vscode.workspace.onDidCloseTextDocument(() => this.refresh()),
        );
        const watcher = vscode.workspace.createFileSystemWatcher('**/*.{vr,toml}');
        this.subscriptions.push(watcher, watcher.onDidChange(() => this.refresh(true)),
            watcher.onDidCreate(() => this.refresh(true)), watcher.onDidDelete(() => this.refresh(true)));
        this.refresh();
    }

    refresh(debounce = false): void {
        if (this.disposed) { return; }
        const generation = ++this.generation;
        clearTimeout(this.timer);
        this.request?.cancel();
        this.request?.dispose();
        this.request = undefined;
        this.snapshot = undefined;
        this.changed.fire();
        const document = vscode.window.activeTextEditor?.document;
        if (!document || document.isClosed || document.languageId !== 'verum' || document.uri.scheme !== 'file') {
            this.view.message = 'Open a saved .vr file to inspect its current buffer.';
            return;
        }
        const client = this.client();
        if (!client?.isRunning()) {
            this.view.message = 'Start the Verum language server to inspect architecture.';
            return;
        }
        this.view.message = 'Analyzing current buffer…';
        const delay = debounce ? vscode.workspace.getConfiguration('verum.lsp').get<number>('diagnosticDelay', 200) : 0;
        this.timer = setTimeout(() => { void this.load(client, document, generation); }, delay);
    }

    private async load(client: LanguageClient, document: vscode.TextDocument, generation: number): Promise<void> {
        const version = document.version;
        const source = document.getText();
        const uri = document.uri.toString();
        const request = new vscode.CancellationTokenSource();
        this.request = request;
        try {
            const result = await client.sendRequest<unknown>('verum/documentSnapshot', { textDocument: { uri }, version }, request.token);
            if (this.disposed || generation !== this.generation || document.isClosed || document.version !== version) { return; }
            this.snapshot = documentSnapshot(result, uri, version, source);
            this.view.message = `${this.snapshot.analysis_scope} · revision ${version} · ${this.snapshot.source_hash.slice(0, 12)}${this.snapshot.project_revision ? ` · project ${this.snapshot.project_revision.slice(0, 12)}` : ''}\nDeclaration analysis; not proof of implementation correctness.`;
            this.changed.fire();
        } catch (error) {
            if (this.disposed || generation !== this.generation || request.token.isCancellationRequested) { return; }
            this.view.message = `Analysis unavailable: ${String(error)}`;
        } finally {
            if (this.request === request) { this.request = undefined; }
            request.dispose();
        }
    }

    getTreeItem(item: AnalysisItem): vscode.TreeItem { return item; }

    getChildren(parent?: AnalysisItem): AnalysisItem[] {
        if (parent) { return parent.children; }
        const snapshot = this.snapshot;
        if (!snapshot) { return []; }
        const uri = vscode.Uri.parse(snapshot.uri);
        const location = (range: { start: { line: number; character: number }; end: { line: number; character: number } }) =>
            new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
        const declarations = snapshot.declarations.map(declaration => {
            const children = declaration.requirements.map(requirement => new AnalysisItem(requirement.source, [], uri, location(requirement.range)));
            const item = new AnalysisItem(declaration.name, children, uri, location(declaration.selection_range));
            item.description = declaration.type_display || declaration.kind;
            item.tooltip = `${declaration.kind} ${declaration.name}\n${declaration.id}`;
            return item;
        });
        return [
            new AnalysisItem(`Declarations (${declarations.length})`, declarations),
            new AnalysisItem(`Imports (${snapshot.mounts.length})`, snapshot.mounts.map(mount => new AnalysisItem(mount.source, [], uri, location(mount.range)))),
            new AnalysisItem(`Resolved imports (${snapshot.bindings?.length ?? 0})`, (snapshot.bindings ?? []).map(binding => {
                const item = new AnalysisItem(binding.name, [], binding.definition ? vscode.Uri.parse(binding.definition.uri) : undefined, binding.definition ? location(binding.definition.range) : undefined);
                item.description = binding.type_display;
                item.tooltip = binding.source_module ?? binding.definition?.uri;
                return item;
            })),
            new AnalysisItem(`Diagnostics (${snapshot.diagnostics.length})`, snapshot.diagnostics.map(diagnostic => new AnalysisItem(diagnostic.message, [], uri, location(diagnostic.range)))),
        ];
    }

    dispose(): void {
        this.disposed = true;
        ++this.generation;
        clearTimeout(this.timer);
        this.request?.cancel();
        this.request?.dispose();
        this.subscriptions.forEach(subscription => subscription.dispose());
        this.view.dispose();
        this.changed.dispose();
    }
}
