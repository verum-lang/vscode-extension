import * as path from 'node:path';
import * as vscode from 'vscode';
import {
    LanguageClient,
    LanguageClientOptions,
    ServerOptions,
    RequestType,
    Position as LSPPosition,
    Range as LSPRange,
    TextDocumentIdentifier,
    State,
    RevealOutputChannelOn,
    SemanticTokensRegistrationType,
    CodeLensRequest,
    InlayHintRequest,
} from 'vscode-languageclient/node';

import { DocumentRequests } from './documentRequests';
import { isStdlibDocument, navigationOptions, readOnlyMiddleware, StdlibSources, stdlibRequest, stdlibScheme } from './stdlibSource';
import { SessionController, Session } from './session';
import { applyTokenEdits, invalidToken, symbolTokens, TokenHistory } from './highlighting';
import { DashboardWebviewProvider, ProfileData, profileSummary } from './dashboardWebview';
import { refinementJudgment } from './analysis';
import { ArchitectureProvider } from './architecture';
import { VerumDebugConfigurationProvider, VerumDebugAdapterDescriptorFactory } from './debugAdapter';

// ---------------------------------------------------------------------------
// LSP protocol types
// ---------------------------------------------------------------------------

interface ValidateRefinementParams {
    text_document: TextDocumentIdentifier;
    position: LSPPosition;
    mode?: 'quick' | 'thorough' | 'complete';
}

interface ValidateRefinementResult {
    status: 'valid' | 'invalid' | 'unknown' | 'not_applicable';
    valid: boolean;
    diagnostics: RefinementDiagnostic[];
    performance_ms: number;
}

interface RefinementDiagnostic {
    range: LSPRange;
    severity: number;
    code?: string | number;
    source: string;
    message: string;
    counterexample?: CounterexampleData;
    quick_fixes?: QuickFix[];
    validation_time_ms?: number;
    smt_solver?: string;
}

interface CounterexampleData {
    variable: string;
    value: string;
    type: string;
    constraint: string;
    violation_reason: string;
    trace?: ExecutionTrace[];
}

interface ExecutionTrace {
    line: number;
    operation: string;
    value: string;
    explanation: string;
}

interface QuickFix {
    title: string;
    kind: string;
    edits: TextEditLSP[];
    priority: number;
    impact: 'safe' | 'breaking' | 'unsafe';
    description?: string;
}

interface TextEditLSP {
    range: LSPRange;
    newText: string;
}

interface PromoteToCheckedParams {
    text_document: TextDocumentIdentifier;
    range: LSPRange;
    include_proof?: boolean;
}

interface PromoteToCheckedResult {
    success: boolean;
    edits: TextEditLSP[];
    proof_comment?: string;
}

interface InferRefinementParams {
    text_document: TextDocumentIdentifier;
    symbol: string;
}

interface InferRefinementResult {
    inferred_type: string;
    confidence: 'high' | 'medium' | 'low';
    usages: CodeLocation[];
    edits: TextEditLSP[];
}

interface CodeLocation {
    uri: string;
    range: LSPRange;
    context: string;
}

interface GetProfileParams {
    textDocument: TextDocumentIdentifier;
}


// Custom request types
const validateRefinementRequest = new RequestType<ValidateRefinementParams, ValidateRefinementResult, void>('verum/validateRefinement');
const promoteToCheckedRequest = new RequestType<PromoteToCheckedParams, PromoteToCheckedResult, void>('verum/promoteToChecked');
const inferRefinementRequest = new RequestType<InferRefinementParams, InferRefinementResult, void>('verum/inferRefinement');
const getProfileRequest = new RequestType<GetProfileParams, ProfileData, void>('verum/getProfile');

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

let client: LanguageClient | undefined;
let outputChannel: vscode.LogOutputChannel;
let statusBarItem: vscode.StatusBarItem;
let symbolCountItem: vscode.StatusBarItem;
let verificationStatusItem: vscode.StatusBarItem;
let dashboardProvider: DashboardWebviewProvider | undefined;
let architecture: ArchitectureProvider | undefined;

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

let controller: SessionController<Session>;
const stdlib = new StdlibSources();
const tokenHistory = new TokenHistory<vscode.TextDocument>();
let tokenRefresh: vscode.Disposable | undefined;
const highlights = new DocumentRequests<vscode.TextDocument, vscode.SemanticTokens | null | undefined>();
function resetHighlights(): void {
    highlights.clear();
    tokenHistory.clear();
}
function stopHighlights(): void {
    tokenRefresh?.dispose();
    tokenRefresh = undefined;
    resetHighlights();
}
const invalidHighlights = new WeakSet<vscode.TextDocument>();
let pendingProfile: vscode.CancellationTokenSource | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    // A removed extension can still own the view until this window reloads.
    // Detect the conflict before creating another client or status bar.
    const legacy = vscode.extensions.getExtension('MaxSereda.verum-language');
    if (legacy?.isActive) {
        reportLegacyConflict();
        return;
    }
    try {
        registerDashboard(context);
    } catch (error) {
        dashboardProvider?.dispose();
        dashboardProvider = undefined;
        if (!(error instanceof Error) ||
            !error.message.includes("View provider for 'verum.profileDashboard' already registered")) {
            throw error;
        }
        reportLegacyConflict();
        return;
    }
    outputChannel = vscode.window.createOutputChannel('Verum Language Server', { log: true });
    context.subscriptions.push(outputChannel);
    createStatusBarItems(context);
    registerCommands(context);
    registerTaskProvider(context);
    registerTerminalLinkProvider(context);
    registerDebugAdapter(context);
    architecture = new ArchitectureProvider(() => client);
    controller = new SessionController(createSession, reportServerError);
    context.subscriptions.push(
        architecture,
        stdlib,
        vscode.workspace.registerTextDocumentContentProvider(stdlibScheme, stdlib),
        vscode.workspace.onDidChangeConfiguration(configurationChanged),
        vscode.window.onDidChangeActiveTextEditor(resetEditor),
        vscode.workspace.onDidCloseTextDocument(doc => {
            highlights.cancel(doc);
            tokenHistory.drop(doc);
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (!event.contentChanges.length) { return; }
            highlights.cancel(event.document);
            if (event.document === vscode.window.activeTextEditor?.document) {
                pendingProfile?.cancel();
                symbolCountItem.hide();
            }
        }),
        vscode.languages.onDidChangeDiagnostics(({ uris }) => {
            const doc = vscode.window.activeTextEditor?.document;
            if (doc?.languageId === 'verum' && uris.some(uri => uri.toString() === doc.uri.toString())) {
                showDiagnostics(doc);
            }
        }),
    );
    const sources = new Set(vscode.workspace.textDocuments.filter(doc => doc.languageId === 'verum'));
    const showViews = () => vscode.commands.executeCommand('setContext', 'verum.hasSources', sources.size > 0);
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(doc => {
            if (isStdlibDocument(doc) && doc.languageId !== 'verum') {
                // Respect the SDK language even with a custom *.vr file association.
                void vscode.languages.setTextDocumentLanguage(doc, 'verum').then(undefined,
                    error => { if (!doc.isClosed) { outputChannel.warn(String(error)); } });
                return;
            }
            if (doc.languageId !== 'verum') { return; }
            sources.add(doc);
            if (sources.size === 1) { void showViews(); }
        }),
        vscode.workspace.onDidCloseTextDocument(doc => {
            if (sources.delete(doc) && !sources.size) { void showViews(); }
        }),
    );
    await showViews();
    resetEditor();
    await controller.reload();
}

export async function deactivate(): Promise<void> {
    pendingProfile?.cancel();
    await controller?.close();
}

function reportLegacyConflict(): void {
    void vscode.window.showWarningMessage(
        'Another Verum extension is still running. Disable Verum Language Support by MaxSereda if installed, then reload this window to start Verum for VS Code.',
        'Show Extensions', 'Reload Window',
    ).then(action => {
        if (action === 'Show Extensions') { void vscode.commands.executeCommand('workbench.extensions.search', '@installed verum'); }
        if (action === 'Reload Window') { void vscode.commands.executeCommand('workbench.action.reloadWindow'); }
    });
}

function reportServerError(error: unknown): void {
    outputChannel.error(String(error));
    statusBarItem.text = '$(error) Verum';
    statusBarItem.tooltip = `Language server error: ${error}`;
    statusBarItem.command = 'verum.restartLanguageServer';
    void vscode.window.showErrorMessage(`Verum language server: ${error}`, 'Retry', 'Show Output')
        .then(action => {
            if (action === 'Retry') { void controller.reload(); }
            if (action === 'Show Output') { outputChannel.show(); }
        });
}

const serverSettings = {
    lsp: ['enableRefinementValidation', 'validationMode', 'smtSolver', 'smtTimeout',
        'cacheValidationResults', 'cacheTtlSeconds', 'cacheMaxEntries', 'showCounterexamples',
        'maxCounterexampleTraces'],
    cbgr: ['enableProfiling', 'showOptimizationHints'],
    verification: ['showCostWarnings', 'slowThresholdMs'],
};

function serverOptions(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [section, names] of Object.entries(serverSettings)) {
        const group = vscode.workspace.getConfiguration('verum.' + section);
        for (const name of names) {
            const key = section === 'lsp' ? name : section + name[0].toUpperCase() + name.slice(1);
            result[key] = group.get(name);
        }
    }
    return result;
}

function configurationChanged(event: vscode.ConfigurationChangeEvent): void {
    if (event.affectsConfiguration('verum.lsp.enable') || event.affectsConfiguration('verum.lsp.serverPath')) {
        void controller.reload();
        return;
    }
    if (!client?.isRunning()) { return; }
    if (event.affectsConfiguration('verum.semanticHighlighting.enable')) { resetHighlights(); }
    const refresh = new Set<vscode.EventEmitter<void>>();
    for (const doc of vscode.workspace.textDocuments) {
        if (doc.languageId !== 'verum') { continue; }
        if (event.affectsConfiguration('verum.semanticHighlighting.enable', doc.uri)) {
            const provider = client.getFeature(SemanticTokensRegistrationType.method).getProvider(doc);
            if (provider) { refresh.add(provider.onDidChangeSemanticTokensEmitter); }
        }
        if (event.affectsConfiguration('verum.lsp.showInlayHints', doc.uri)) {
            const provider = client.getFeature(InlayHintRequest.method).getProvider(doc);
            if (provider) { refresh.add(provider.onDidChangeInlayHints); }
        }
        if (event.affectsConfiguration('verum.codeLens', doc.uri)) {
            const provider = client.getFeature(CodeLensRequest.method).getProvider(doc);
            if (provider) { refresh.add(provider.onDidChangeCodeLensEmitter); }
        }
    }
    for (const emitter of refresh) { emitter.fire(); }

    // The server revalidates every open document on this notification.
    if (Object.entries(serverSettings).some(([group, keys]) =>
        keys.some(key => event.affectsConfiguration(`verum.${group}.${key}`)))) {
        sendSettings(client);
    }
}

function sendSettings(target: LanguageClient): void {
    void target.sendNotification('workspace/didChangeConfiguration', {
        settings: { verum: serverOptions() },
    }).catch(error => outputChannel.warn(String(error)));
}

async function highlight(server: LanguageClient, doc: vscode.TextDocument, token: vscode.CancellationToken,
                         provide: (request: vscode.CancellationToken) =>
                             vscode.ProviderResult<vscode.SemanticTokens | vscode.SemanticTokensEdits>,
                         mode: 'full' | 'range' | 'edits', previousId?: string, range?: vscode.Range) {
    const enabled = () => vscode.workspace.getConfiguration('verum.semanticHighlighting', doc.uri).get('enable', true);
    const version = doc.version;
    const stale = () => token.isCancellationRequested || doc.isClosed || doc.version !== version || client !== server;
    if (stale()) { return null; }
    if (!enabled()) { return new vscode.SemanticTokens(new Uint32Array()); }
    tokenRefresh ??= server.getFeature(SemanticTokensRegistrationType.method).getProvider(doc)
        ?.onDidChangeSemanticTokensEmitter.event(resetHighlights);
    const legend = server.initializeResult?.capabilities.semanticTokensProvider?.legend.tokenTypes;
    // Only complete, validated document streams can satisfy another request.
    // Keep the unfiltered vector for server deltas, never an editor-owned view.
    const cached = tokenHistory.current(doc, version);
    if (cached && legend) {
        return new vscode.SemanticTokens(symbolTokens(cached.data, legend, range), range ? undefined : cached.id);
    }
    const base = previousId ? tokenHistory.get(doc, previousId) : undefined;
    const full = () => server.getFeature(SemanticTokensRegistrationType.method).getProvider(doc)
        ?.full?.provideDocumentSemanticTokens(doc, token);
    if (mode === 'edits' && !base) { return full(); }
    const load = async (request: vscode.CancellationToken) => {
        if (request.isCancellationRequested) { return null; }
        const tokens = await provide(request);
        if (request.isCancellationRequested || doc.isClosed || doc.version !== version || client !== server) { return null; }
        if (!enabled()) { return new vscode.SemanticTokens(new Uint32Array()); }
        if (!tokens) { return null; }
        const data = 'data' in tokens ? tokens.data : base && applyTokenEdits(base, tokens.edits);
        if (!data) { return mode === 'edits' ? undefined : null; }
        const bad = legend && invalidToken(data, legend, doc);
        if (!legend || bad) {
            if (mode !== 'range') { tokenHistory.drop(doc); }
            if (!invalidHighlights.has(doc)) {
                const reason = bad ? 'invalid token at ' + (bad.line + 1) + ':' + (bad.column + 1) : 'missing legend';
                outputChannel.warn('Verum semantic highlighting: ' + reason + '. Using TextMate for this response. Check the Verum language server version.');
                invalidHighlights.add(doc);
            }
            // An empty replacement clears the previous overlay. Do not give the
            // editor a result ID for a stream we cannot use as a delta base.
            return new vscode.SemanticTokens(new Uint32Array());
        }
        if (mode !== 'range') { invalidHighlights.delete(doc); }
        const id = mode === 'range' ? undefined : tokenHistory.remember(doc, tokens.resultId, data, version);
        return new vscode.SemanticTokens(symbolTokens(data, legend), id);
    };
    if (mode === 'range') { return load(token); }
    const response = await highlights.run(doc, version, token, load);
    if (stale()) { return null; }
    // A malformed delta cannot be applied. Retry only after the shared
    // request has settled so a full request never joins its own promise.
    return response === undefined ? full() : response;
}

function createSession(): Session | undefined {
    const config = vscode.workspace.getConfiguration('verum.lsp');
    if (!config.get<boolean>('enable', true)) {
        statusBarItem.text = '$(circle-slash) Verum';
        statusBarItem.tooltip = 'Language server disabled in verum.lsp.enable';
        statusBarItem.command = 'verum.showServerStatus';
        return undefined;
    }

    const options: ServerOptions = {
        command: config.get<string>('serverPath') || 'verum',
        args: ['lsp', '--transport', 'stdio'],
    };
    const initial = serverOptions();
    const watcher = vscode.workspace.createFileSystemWatcher('**/{*.vr,Verum.toml,verum.toml}');
    const clientOptions: LanguageClientOptions = {
        ...navigationOptions,
        synchronize: { fileEvents: watcher },
        outputChannel,
        traceOutputChannel: outputChannel,
        revealOutputChannelOn: RevealOutputChannelOn.Never,
        initializationOptions: { ...initial, verumStdlibSource: true },
        middleware: {
            ...readOnlyMiddleware,
            // Verum publishes compiler findings and saved-file lint for all
            // affected documents. Pulling the compiler projection again on
            // every keypress repeats project analysis and duplicates errors.
            provideDiagnostics: (doc, previousId, token, next) => {
                const init = server.initializeResult;
                if (init?.serverInfo?.name === 'verum-lsp' &&
                    init.capabilities.diagnosticProvider?.identifier === 'verum') { return undefined; }
                return next(doc, previousId, token);
            },
            provideDocumentSemanticTokens: (doc, token, next) =>
                highlight(server, doc, token, request => next(doc, request), 'full'),
            provideDocumentSemanticTokensEdits: (doc, previousId, token, next) =>
                highlight(server, doc, token, request => next(doc, previousId, request), 'edits', previousId),
            provideDocumentRangeSemanticTokens: (doc, range, token, next) =>
                highlight(server, doc, token, request => next(doc, range, request), 'range', undefined, range),
            provideDocumentSymbols: async (doc, token, next) => {
                const version = doc.version;
                const symbols = await next(doc, token);
                if (!token.isCancellationRequested && !doc.isClosed && version === doc.version &&
                    client === server && doc === vscode.window.activeTextEditor?.document) {
                    showSymbols(symbols ?? []);
                }
                return symbols;
            },
            provideInlayHints: (doc, range, token, next) =>
                vscode.workspace.getConfiguration('verum.lsp', doc.uri).get('showInlayHints', true)
                    ? next(doc, range, token) : [],
            provideDocumentFormattingEdits: (doc, options, token, next) =>
                !isStdlibDocument(doc) && vscode.workspace.getConfiguration('verum.formatting', doc.uri).get('enable', true)
                    ? next(doc, options, token) : [],
            provideDocumentRangeFormattingEdits: (doc, range, options, token, next) =>
                !isStdlibDocument(doc) && vscode.workspace.getConfiguration('verum.formatting', doc.uri).get('enable', true)
                    ? next(doc, range, options, token) : [],
            provideCodeLenses: async (doc, token, next) => {
                if (isStdlibDocument(doc)) { return []; }
                const lenses = vscode.workspace.getConfiguration('verum.codeLens', doc.uri);
                if (!lenses.get('enable', true)) { return []; }
                return (await next(doc, token))?.filter(lens => {
                    switch (lens.command?.command) {
                        case 'verum.runFile': return lenses.get('showRunButton', true);
                        case 'verum.runTest': return lenses.get('showTestButton', true);
                        case 'editor.action.findReferences': return lenses.get('showReferences', true);
                        default: return true;
                    }
                });
            },
        },
    };

    let server: LanguageClient;
    try {
        server = new LanguageClient('verum.lsp', 'Verum Language Server', options, clientOptions);
    } catch (error) {
        watcher.dispose();
        throw error;
    }
    client = server;
    const state = server.onDidChangeState(({ newState }) => {
        if (server !== client) { return; }
        statusBarItem.command = 'verum.showServerStatus';
        // Both automatic crash recovery and a manual server replacement
        // invalidate in-flight source reads from the previous connection.
        stdlib.connect(newState === State.Running
            ? (uri, token) => server.sendRequest<unknown>(stdlibRequest, { uri }, token)
            : undefined);
        switch (newState) {
            case State.Running:
                statusBarItem.text = '$(check) Verum';
                statusBarItem.tooltip = 'Verum language server is running';
                break;
            case State.Starting:
                statusBarItem.text = '$(loading~spin) Verum';
                statusBarItem.tooltip = 'Starting Verum language server';
                break;
            case State.Stopped:
                stopHighlights();
                statusBarItem.text = '$(warning) Verum';
                statusBarItem.tooltip = 'Verum language server stopped. Click to restart.';
                statusBarItem.command = 'verum.restartLanguageServer';
                symbolCountItem.hide();
                pendingProfile?.cancel();
                break;
        }
        architecture?.refresh();
    });

    return {
        async start() {
            await server.start();
            if (JSON.stringify(initial) !== JSON.stringify(serverOptions())) { sendSettings(server); }
        },
        async dispose() {
            client = undefined;
            stdlib.connect();
            pendingProfile?.cancel();
            state.dispose();
            stopHighlights();
            watcher.dispose();
            symbolCountItem.hide();
            architecture?.refresh();
            await server.dispose();
        },
    };
}

function createStatusBarItems(context: vscode.ExtensionContext): void {
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.text = '$(loading~spin) Verum';
    statusBarItem.command = 'verum.showServerStatus';
    symbolCountItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    symbolCountItem.tooltip = 'Verum document symbols';
    verificationStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
    verificationStatusItem.command = 'workbench.actions.view.problems';
    verificationStatusItem.tooltip = 'Open Problems';
    context.subscriptions.push(statusBarItem, symbolCountItem, verificationStatusItem);
}

function resetEditor(): void {
    pendingProfile?.cancel();
    symbolCountItem.hide();
    verificationStatusItem.hide();
    const doc = vscode.window.activeTextEditor?.document;
    if (doc?.languageId === 'verum') {
        statusBarItem.show();
        showDiagnostics(doc);
    } else {
        statusBarItem.hide();
    }
}

function showDiagnostics(doc: vscode.TextDocument): void {
    let errors = 0;
    let warnings = 0;
    for (const diagnostic of vscode.languages.getDiagnostics(doc.uri)) {
        if (diagnostic.severity === vscode.DiagnosticSeverity.Error) { errors++; }
        if (diagnostic.severity === vscode.DiagnosticSeverity.Warning) { warnings++; }
    }
    if (!errors && !warnings) { verificationStatusItem.hide(); return; }
    verificationStatusItem.text = `$(error) ${errors}  $(warning) ${warnings}`;
    verificationStatusItem.backgroundColor = new vscode.ThemeColor(
        errors ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
    verificationStatusItem.show();
}

// Reuse the response requested by Outline or breadcrumbs. The status bar never
// schedules a second server traversal on every keystroke.
function showSymbols(symbols: (vscode.DocumentSymbol | vscode.SymbolInformation)[]): void {
    if (!symbols.length) { symbolCountItem.hide(); return; }
    let functions = 0;
    let types = 0;
    const work = symbols.slice();
    while (work.length) {
        const current = work.pop()!;
        switch (current.kind) {
            case vscode.SymbolKind.Function: functions++; break;
            case vscode.SymbolKind.Struct:
            case vscode.SymbolKind.Enum:
            case vscode.SymbolKind.Interface:
            case vscode.SymbolKind.Class: types++; break;
        }
        if ('children' in current) {
            for (const child of current.children) { work.push(child); }
        }
    }
    symbolCountItem.text = `$(symbol-function) ${functions}  $(symbol-class) ${types}`;
    symbolCountItem.show();
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

function registerDashboard(context: vscode.ExtensionContext): void {
    dashboardProvider = new DashboardWebviewProvider(context.extensionUri, context);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            DashboardWebviewProvider.viewType,
            dashboardProvider,
        )
    );
}

// ---------------------------------------------------------------------------
// Task provider
// ---------------------------------------------------------------------------

const taskNames = ['build', 'run', 'test', 'check'];
function makeTask(definition: vscode.TaskDefinition, folder: vscode.WorkspaceFolder | undefined,
                  name: string): vscode.Task | undefined {
    const { task, file, args = [] } = definition;
    if (definition.type !== 'verum' || !taskNames.includes(task) ||
        (file !== undefined && (typeof file !== 'string' || /^verum-stdlib:/i.test(file))) ||
        !Array.isArray(args) || args.some(value => typeof value !== 'string')) { return; }
    const cli = vscode.workspace.getConfiguration('verum.lsp', folder?.uri).get<string>('serverPath') || 'verum';
    // The CLI test subcommand discovers tests from the project. It has no
    // positional file argument. File and project runs accept a path.
    const argv = task === 'test' ? [task, ...args] : [task, file || '.', ...args];
    const cwd = folder?.uri.fsPath || (file && path.dirname(file));
    const result = new vscode.Task(
        definition, folder ?? vscode.TaskScope.Workspace, name, 'verum',
        new vscode.ProcessExecution(cli, argv, { cwd }), '$verum');
    if (task === 'build' || task === 'check') { result.group = vscode.TaskGroup.Build; }
    if (task === 'test') { result.group = vscode.TaskGroup.Test; }
    result.presentationOptions = {
        reveal: result.group === vscode.TaskGroup.Build ? vscode.TaskRevealKind.Silent : vscode.TaskRevealKind.Always,
        panel: vscode.TaskPanelKind.Dedicated,
    };
    return result;
}

function registerTaskProvider(context: vscode.ExtensionContext): void {
    context.subscriptions.push(vscode.tasks.registerTaskProvider('verum', {
        provideTasks: () => (vscode.workspace.workspaceFolders ?? []).flatMap(folder =>
            taskNames.map(task => makeTask({ type: 'verum', task }, folder, task)!)),
        resolveTask: task => makeTask(task.definition, typeof task.scope === 'object'
            ? task.scope : vscode.workspace.workspaceFolders?.[0], task.name),
    }));
}

async function runSource(task: 'test' | 'run', requested?: unknown, testName?: unknown): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const doc = typeof requested === 'string'
        ? vscode.workspace.textDocuments.find(document => document.uri.toString() === requested)
        : editor?.document;
    if (!doc || doc.languageId !== 'verum' || doc.uri.scheme !== 'file' || doc.isClosed) {
        void vscode.window.showWarningMessage('Open a saved .vr file first.');
        return;
    }
    if (doc.isDirty && !await doc.save()) { return; }
    if (doc.isClosed || doc.isDirty) { return; }
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const args: string[] = [];
    if (task === 'test') {
        const atCursor = doc === editor?.document
            ? /\bfn\s+([\p{L}_][\p{L}\p{N}_]*)/u.exec(doc.lineAt(editor.selection.active.line).text)?.[1]
            : undefined;
        const filter = typeof testName === 'string' ? testName : atCursor;
        if (filter) { args.push('--filter', filter); }
    } else {
        const defaults = vscode.workspace.getConfiguration('verum.run', doc.uri).get<string[]>('defaultArgs', []);
        if (defaults.length) { args.push('--', ...defaults); }
    }
    const execution = makeTask({ type: 'verum', task, file: doc.uri.fsPath, args }, folder,
        task + ' ' + path.basename(doc.uri.fsPath));
    if (execution) { await vscode.tasks.executeTask(execution); }
}

// ---------------------------------------------------------------------------
// Terminal link provider
// ---------------------------------------------------------------------------

class VerumTerminalLinkProvider implements vscode.TerminalLinkProvider {
    provideTerminalLinks(context: vscode.TerminalLinkContext): vscode.TerminalLink[] {
        const line = context.line;
        if (!line.includes('.vr:')) { return []; }
        const links: vscode.TerminalLink[] = [];
        // Anchor each match at a path boundary. A single pass also avoids
        // overlapping links for file:line and file:line:column.
        for (const match of line.matchAll(/(?:^|[\s("'\x60])([^\s"'\x60]+?\.vr):(\d+)(?::(\d+))?\b/g)) {
            const start = match.index! + match[0].indexOf(match[1]);
            links.push(new VerumTerminalLink(start, match.index! + match[0].length - start,
                match[1], Number(match[2]), Number(match[3] ?? 1)));
        }
        return links;
    }

    handleTerminalLink(link: VerumTerminalLink): void {
        const uri = resolveVerumFilePath(link.file);
        const position = new vscode.Position(Math.max(0, link.line - 1), Math.max(0, link.col - 1));
        vscode.window.showTextDocument(uri, {
            selection: new vscode.Range(position, position),
            preview: true,
        });
    }
}

class VerumTerminalLink extends vscode.TerminalLink {
    constructor(
        startIndex: number,
        length: number,
        public readonly file: string,
        public readonly line: number,
        public readonly col: number,
    ) {
        super(startIndex, length, `Open ${file}:${line}:${col}`);
    }
}

function resolveVerumFilePath(file: string): vscode.Uri {
    // If absolute, use directly
    if (file.startsWith('/') || /^[a-zA-Z]:/.test(file)) {
        return vscode.Uri.file(file);
    }
    // Otherwise resolve relative to workspace
    const wsFolder = vscode.workspace.workspaceFolders?.[0];
    if (wsFolder) {
        return vscode.Uri.joinPath(wsFolder.uri, file);
    }
    return vscode.Uri.file(file);
}

function registerTerminalLinkProvider(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.window.registerTerminalLinkProvider(new VerumTerminalLinkProvider())
    );
}

// ---------------------------------------------------------------------------
function registerDebugAdapter(context: vscode.ExtensionContext): void {
    const configProvider = new VerumDebugConfigurationProvider();
    context.subscriptions.push(
        vscode.debug.registerDebugConfigurationProvider('verum', configProvider)
    );

    const descriptorFactory = new VerumDebugAdapterDescriptorFactory();
    context.subscriptions.push(
        vscode.debug.registerDebugAdapterDescriptorFactory('verum', descriptorFactory)
    );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function registerCommands(context: vscode.ExtensionContext): void {
    const register = (id: string, handler: (...args: unknown[]) => unknown) => {
        context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    };

    // --- Server management ---

    register('verum.restartLanguageServer', () => controller.reload());

    register('verum.showServerStatus', () => {
        if (!vscode.workspace.getConfiguration('verum.lsp').get('enable', true)) {
            return vscode.commands.executeCommand('workbench.action.openSettings', 'verum.lsp.enable');
        }
        outputChannel.show(true);
        outputChannel.info('Server: ' + (client ? State[client.state] : 'Stopped'));
    });

    register('verum.runFile', uri => runSource('run', uri));
    register('verum.runTest', (uri, name) => runSource('test', uri, name));

    register('verum.showArchitecture', async () => {
        architecture?.refresh();
        await vscode.commands.executeCommand('verum.architecture.focus');
    });

    // --- Verification ---

    register('verum.verifyFunction', () => {
        vscode.window.showWarningMessage('This language server does not expose function-wide contract verification. Use the compiler proof workflow for proof judgments.');
    });

    // --- CBGR escape analysis ---

    // LSP code actions emit `verum.showEscapeAnalysis` with
    //   arguments: [uri: string, position: { line, character }]
    //
    // The rich, structured escape-analysis report (tier / escape verdict /
    // promotion availability) is already produced by the server's hover
    // handler on any `&` sigil. Rather than duplicate that logic here, we
    // re-dispatch to the built-in hover action at the reported position —
    // VS Code opens the bubble with the full markdown the server returned.
    register('verum.showEscapeAnalysis', async (...args: unknown[]) => {
        const uriArg = args[0] as string | undefined;
        const posArg = args[1] as { line?: number; character?: number } | undefined;

        if (!uriArg || typeof posArg?.line !== 'number' || typeof posArg.character !== 'number') {
            vscode.window.showWarningMessage(
                'verum.showEscapeAnalysis: missing URI or position arguments.',
            );
            return;
        }

        const uri = vscode.Uri.parse(uriArg);
        const doc = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false });
        const position = new vscode.Position(posArg.line, posArg.character);

        // Move the cursor onto the `&` sigil and trigger the hover bubble —
        // this is the same surface used elsewhere for "tell me about this
        // reference", so the UX stays consistent.
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        await vscode.commands.executeCommand('editor.action.showHover');
    });

    // --- Navigation delegates ---

    register('verum.findReferences', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) { return; }
        await vscode.commands.executeCommand(
            'editor.action.referenceSearch.trigger',
        );
    });

    register('verum.showImplementations', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) { return; }
        await vscode.commands.executeCommand(
            'editor.action.goToImplementation',
        );
    });

    register('verum.showTypeHierarchy', async () => {
        await vscode.commands.executeCommand(
            'editor.showTypeHierarchy',
        );
    });

    register('verum.formatDocument', async () => {
        const doc = vscode.window.activeTextEditor?.document;
        if (doc && isStdlibDocument(doc)) { return; }
        await vscode.commands.executeCommand(
            'editor.action.formatDocument',
        );
    });

    // --- Refinement / CBGR commands (preserved from original) ---

    register('verum.promoteToChecked', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !client?.isRunning()) { return; }
        if (!savedRefinementSource(editor.document)) { return; }
        const server = client;
        const revision = editor.document.version;

        const selection = editor.selection;
        const range: LSPRange = {
            start: { line: selection.start.line, character: selection.start.character },
            end: { line: selection.end.line, character: selection.end.character },
        };

        try {
            const result = await server.sendRequest(promoteToCheckedRequest, {
                text_document: { uri: editor.document.uri.toString() },
                range,
                include_proof: true,
            });

            if (server !== client || !currentRevision(editor.document, revision)) { return; }
            if (result.success) {
                const edit = new vscode.WorkspaceEdit();
                for (const e of result.edits) {
                    edit.replace(
                        editor.document.uri,
                        lspRangeToVSCode(e.range),
                        e.newText,
                    );
                }
                if (result.proof_comment) {
                    const pos = new vscode.Position(selection.start.line, 0);
                    edit.insert(editor.document.uri, pos, result.proof_comment + '\n');
                }
                if (!await vscode.workspace.applyEdit(edit)) {
                    void vscode.window.showWarningMessage('The proposed edit could not be applied.');
                    return;
                }
                vscode.window.showInformationMessage('Promoted to &checked reference.');
            } else {
                vscode.window.showWarningMessage('Cannot promote: escape analysis could not prove safety.');
            }
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to promote to &checked: ${error}`);
        }
    });

    register('verum.addRuntimeCheck', async () => {
        const doc = vscode.window.activeTextEditor?.document;
        if (doc && isStdlibDocument(doc)) { return; }
        await vscode.commands.executeCommand('editor.action.codeAction', { kind: 'quickfix' });
    });

    register('verum.inferRefinement', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !client?.isRunning()) { return; }
        if (!savedRefinementSource(editor.document)) { return; }
        const server = client;
        const revision = editor.document.version;

        const position = editor.selection.active;
        const wordRange = editor.document.getWordRangeAtPosition(position);
        if (!wordRange) { return; }

        const symbol = editor.document.getText(wordRange);

        try {
            const result = await server.sendRequest(inferRefinementRequest, {
                text_document: { uri: editor.document.uri.toString() },
                symbol,
            });

            if (server !== client || !currentRevision(editor.document, revision)) { return; }
            const message = `Inferred type: ${result.inferred_type} (${result.confidence} confidence)`;
            const action = await vscode.window.showInformationMessage(message, 'Apply', 'Show Usages');

            if (server !== client || !currentRevision(editor.document, revision)) { return; }
            if (action === 'Apply') {
                const edit = new vscode.WorkspaceEdit();
                for (const e of result.edits) {
                    edit.replace(editor.document.uri, lspRangeToVSCode(e.range), e.newText);
                }
                await vscode.workspace.applyEdit(edit);
            } else if (action === 'Show Usages') {
                const locations = result.usages.map(u =>
                    new vscode.Location(
                        vscode.Uri.parse(u.uri),
                        lspRangeToVSCode(u.range),
                    )
                );
                await vscode.commands.executeCommand(
                    'editor.action.showReferences',
                    editor.document.uri,
                    position,
                    locations,
                );
            }
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to infer refinement: ${error}`);
        }
    });

    register('verum.validateRefinementAtCursor', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !client?.isRunning()) { return; }
        if (!savedRefinementSource(editor.document)) { return; }
        const server = client;
        const revision = editor.document.version;

        const position = editor.selection.active;
        const lspPosition: LSPPosition = { line: position.line, character: position.character };

        try {
            const result = await server.sendRequest(validateRefinementRequest, {
                text_document: { uri: editor.document.uri.toString() },
                position: lspPosition,
                mode: 'thorough',
            });

            if (server !== client || !currentRevision(editor.document, revision)) { return; }
            const judgment = refinementJudgment(result);
            if (judgment === 'not_applicable') {
                vscode.window.showInformationMessage('No refinement applies at this location.');
            } else if (judgment === 'unknown') {
                vscode.window.showWarningMessage('Refinement analysis is inconclusive; no verification judgment is available.');
            } else if (judgment === 'valid') {
                vscode.window.showInformationMessage(
                    `The server checked this refinement in ${result.performance_ms}ms.`
                );
            } else {
                const diagnostic = result.diagnostics[0];
                if (diagnostic?.counterexample) {
                    const ce = diagnostic.counterexample;
                    vscode.window.showErrorMessage(
                        `Counterexample: ${ce.variable} = ${ce.value}\n${ce.violation_reason}`
                    );
                } else {
                    vscode.window.showWarningMessage('Refinement validation failed.');
                }
            }
        } catch (error) {
            vscode.window.showErrorMessage(`Validation failed: ${error}`);
        }
    });

    // --- Profiling commands ---

    register('verum.showVerificationProfile', async () => {
        await runProfileCommand('verification');
    });

    register('verum.showCbgrProfile', async () => {
        await runProfileCommand('cbgr');
    });

    register('verum.openProfile', async () => {
        await runProfileCommand('all');
    });

    register('verum.profileCurrentFile', async () => {
        await runProfileCommand('all');
    });
}

// ---------------------------------------------------------------------------
// Profiling helpers
// ---------------------------------------------------------------------------

async function runProfileCommand(kind: 'verification' | 'cbgr' | 'all'): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.languageId !== 'verum' || doc.uri.scheme !== 'file') {
        void vscode.window.showWarningMessage('Open a .vr file first.');
        return;
    }
    const server = client;
    const version = doc.version;
    pendingProfile?.cancel();
    const request = new vscode.CancellationTokenSource();
    pendingProfile = request;
    const current = () => !request.token.isCancellationRequested && !doc.isClosed &&
        doc.version === version && pendingProfile === request && client === server;
    try {
        if (server?.isRunning()) {
            const data = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification, title: 'Loading Verum profile', cancellable: true,
            }, async (_, token) => {
                const cancel = token.onCancellationRequested(() => request.cancel());
                try {
                    return await server.sendRequest(getProfileRequest, {
                        textDocument: { uri: doc.uri.toString() },
                    }, request.token);
                } finally { cancel.dispose(); }
            });
            if (!current()) { return; }
            const summary = profileSummary(data, kind);
            dashboardProvider?.updateProfile(data);
            await vscode.commands.executeCommand('verum.profileDashboard.focus');
            if (current()) { void vscode.window.showInformationMessage(summary); }
            return;
        }
        if (doc.isDirty && !await doc.save()) { return; }
        if (!current() || doc.isDirty) { return; }
        const cli = vscode.workspace.getConfiguration('verum.lsp', doc.uri).get<string>('serverPath') || 'verum';
        const flag = kind === 'cbgr' ? '--memory' : kind === 'verification' ? '--compilation' : '--all';
        const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
        await vscode.tasks.executeTask(new vscode.Task({ type: 'process' }, folder ?? vscode.TaskScope.Workspace,
            'profile', 'verum', new vscode.ProcessExecution(cli, ['profile', flag, doc.uri.fsPath],
                { cwd: folder?.uri.fsPath ?? path.dirname(doc.uri.fsPath) })));
    } catch (error) {
        if (current()) {
            outputChannel.warn(String(error));
            void vscode.window.showWarningMessage(`Verum profile unavailable: ${error}`);
        }
    } finally {
        if (pendingProfile === request) { pendingProfile = undefined; }
        request.dispose();
    }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function lspRangeToVSCode(range: LSPRange): vscode.Range {
    return new vscode.Range(
        new vscode.Position(range.start.line, range.start.character),
        new vscode.Position(range.end.line, range.end.character),
    );
}

function savedRefinementSource(document: vscode.TextDocument): boolean {
    if (document.languageId !== 'verum' || document.uri.scheme !== 'file' || document.isDirty) {
        vscode.window.showWarningMessage('Save this Verum file before using the server’s disk-based refinement actions.');
        return false;
    }
    return true;
}

function currentRevision(document: vscode.TextDocument, version: number): boolean {
    if (document.isClosed || document.version !== version || document.isDirty || document !== vscode.window.activeTextEditor?.document) {
        vscode.window.showWarningMessage('The source changed during analysis; the result was discarded.');
        return false;
    }
    return true;
}
