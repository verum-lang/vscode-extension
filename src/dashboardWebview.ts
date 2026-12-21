import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

function duration(us: number): string {
    if (us === 0) { return '0 µs'; }
    if (us < 1) { return `${Number((us * 1000).toFixed(2))} ns`; }
    if (us < 1_000) { return `${Number(us.toFixed(2))} µs`; }
    if (us < 1_000_000) { return `${Number((us / 1_000).toFixed(2))} ms`; }
    return `${Number((us / 1_000_000).toFixed(2))} s`;
}

function profileMetrics(data: ProfileData) {
    if (data?.error) { throw new Error(data.error); }
    const compilation = data?.compilationMetrics;
    const runtime = data?.runtimeMetrics;
    if (compilation?.unit !== 'microseconds' || runtime?.measured !== false ||
        ![compilation.total, compilation.parsing, compilation.typeChecking, runtime.cbgrOverhead]
            .every(value => Number.isFinite(value) && value >= 0) ||
        !Array.isArray(data.hotSpots) || !Array.isArray(data.recommendations)) {
        throw new Error('Incompatible Verum language server profile. Check the LSP version and try again.');
    }
    // verum/getProfile times the most recent document reparse. The server
    // neither executes the app nor runs the verifier or native code generator.
    return {
        total: duration(compilation.total),
        parsing: duration(compilation.parsing),
        typeChecking: duration(compilation.typeChecking),
        cbgr: `${runtime.cbgrOverhead} ns`,
    };
}

export function profileSummary(data: ProfileData, kind: 'verification' | 'cbgr' | 'all'): string {
    const metrics = profileMetrics(data);
    if (kind === 'verification') { return 'The language server does not measure verification time.'; }
    if (kind === 'cbgr') { return `Combined CBGR dereference cost estimate: ${metrics.cbgr}. Runtime was not measured.`; }
    return `Document analysis took ${metrics.total} (parsing and type checking).`;
}

interface DashboardSession {
    view: vscode.WebviewView;
    sending: boolean;
}

export class DashboardWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    public static readonly viewType = 'verum.profileDashboard';

    private readonly listeners: vscode.Disposable[] = [];
    private session?: DashboardSession;
    private _profileData: ProfileData | null = null;
    private revision = 0;
    private disposed = false;

    constructor(private readonly _extensionUri: vscode.Uri, context: vscode.ExtensionContext) {
        context.subscriptions.push(this);
    }

    public resolveWebviewView(
        view: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        token: vscode.CancellationToken
    ) {
        if (this.disposed || token.isCancellationRequested) { return; }
        this.detach();
        view.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this._extensionUri, 'media'),
                vscode.Uri.joinPath(this._extensionUri, 'icons'),
            ],
        };
        this.listeners.push(
            view.onDidDispose(() => this.detach()),
            view.onDidChangeVisibility(() => {
                // The host tears down the hidden iframe. The next one sends
                // its own ready notification after registering its listener.
                if (!view.visible) { this.session = undefined; }
            }),
            view.webview.onDidReceiveMessage(async data => {
                if (data?.type === 'ready') {
                    this.session = { view, sending: false };
                    await this.publish(this.session);
                    return;
                }
                if (this.session?.view !== view) { return; }
                if (data?.type === 'refresh') { await this.refresh(); return; }
                // A click from an earlier report must never select the same
                // numeric index in a newer report.
                if (data?.revision !== this.revision) { return; }
                switch (data.type) {
                    case 'applyFix':
                        if (Number.isSafeInteger(data.index)) { await this.applyQuickFix(data.index); }
                        break;
                    case 'navigateToHotSpot': {
                        const hotspot = Number.isSafeInteger(data.index) && this._profileData?.hotSpots[data.index];
                        if (hotspot) { await this.navigateToHotSpot(hotspot); }
                        break;
                    }
                    case 'exportProfile':
                        await this.exportProfile();
                        break;
                }
            }),
        );
        view.webview.html = this._getHtmlForWebview(view.webview);
    }

    public updateProfile(data: ProfileData) {
        if (this.disposed) { return; }
        profileMetrics(data);
        this._profileData = data;
        this.revision++;
        if (this.session) { void this.publish(this.session); }
    }

    private async publish(session: DashboardSession) {
        if (this.session !== session || !this._profileData || session.sending) { return; }
        const revision = this.revision;
        session.sending = true;
        try {
            const data = this._profileData;
            const delivered = await session.view.webview.postMessage({
                type: 'updateProfile', revision, data, metrics: profileMetrics(data),
                hotSpotTimes: data.hotSpots.map(spot => duration(spot.time)),
            });
            if (!delivered && this.session === session && session.view.visible) {
                throw new Error('The dashboard is unavailable. Reopen the view to reload the latest profile.');
            }
        } catch (error) {
            if (this.session === session) {
                void vscode.window.showErrorMessage(`Failed to display the profile: ${String(error)}`);
            }
        } finally {
            session.sending = false;
            if (this.revision !== revision) { void this.publish(session); }
        }
    }

    private detach() {
        this.session = undefined;
        for (const listener of this.listeners.splice(0)) { listener.dispose(); }
    }

    public dispose() {
        this.disposed = true;
        this.detach();
        this._profileData = null;
    }

    private _getHtmlForWebview(webview: vscode.Webview): string {
        const styleUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'media', 'dashboard.css')
        );

        const logoUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'icons', 'verum.png'));
        const nonce = randomBytes(24).toString('base64');

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link href="${styleUri}" rel="stylesheet">
    <title>Verum Profile Dashboard</title>
</head>
<body>
    <main>
        <header>
            <img src="${logoUri}" width="22" height="22" alt="">
            <h1>Document profile</h1>
        </header>
        <p id="status" role="status">Open a Verum file to inspect parsing, type checking and reference costs.</p>
        <div class="actions">
            <button type="button" id="refreshBtn">Run profile</button>
            <button type="button" id="exportBtn" hidden>Export JSON</button>
        </div>
        <div id="content"></div>
    </main>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        let revision = 0;
        const refresh = document.getElementById('refreshBtn');
        const exportButton = document.getElementById('exportBtn');
        const content = document.getElementById('content');

        refresh.addEventListener('click', () => {
            vscode.postMessage({ type: 'refresh' });
        });
        exportButton.addEventListener('click', () => {
            vscode.postMessage({ type: 'exportProfile', revision });
        });

        // One delegated listener serves all revisions of the report.
        content.addEventListener('click', event => {
            const button = event.target.closest('button[data-index]');
            if (!button) { return; }
            const type = button.classList.contains('navigate-btn') ? 'navigateToHotSpot' : 'applyFix';
            vscode.postMessage({ type, index: Number(button.dataset.index), revision });
        });
        window.addEventListener('message', event => {
            const message = event.data;
            if (message.type === 'updateProfile' && message.revision > revision) {
                revision = message.revision;
                updateDashboard(message.data, message.metrics, message.hotSpotTimes);
            }
        });
        vscode.postMessage({ type: 'ready' });

        function updateDashboard(data, metrics, hotSpotTimes) {
            // Keep focus on a stable action when a refreshed report replaces
            // an interactive row. Never move it from another VS Code control.
            if (content.contains(document.activeElement)) { refresh.focus({ preventScroll: true }); }
            refresh.textContent = 'Refresh';
            exportButton.hidden = false;
            document.getElementById('status').textContent = \`Last analysis took \${metrics.total}.\`;
            content.innerHTML = \`
                <section>
                    <h2>Analysis costs</h2>
                    <dl>
                        <div class="metric"><dt>Parsing</dt><dd>\${metrics.parsing}</dd></div>
                        <div class="metric"><dt>Type checking</dt><dd>\${metrics.typeChecking}</dd></div>
                        <div class="metric"><dt>CBGR estimate</dt><dd>\${metrics.cbgr}</dd></div>
                    </dl>
                    <p>CBGR sums estimated dereference costs. The language server does not time execution, verification or code generation.</p>
                </section>
                <section>
                    <h2>Hot spots <span class="count">\${data.hotSpots.length}</span></h2>
                    \${data.hotSpots.length ? renderHotSpots(data.hotSpots, hotSpotTimes) : '<p>No hot spots detected.</p>'}
                </section>
                <section>
                    <h2>Recommendations <span class="count">\${data.recommendations.length}</span></h2>
                    \${data.recommendations.length ? renderRecommendations(data.recommendations) : '<p>No suggestions for this file.</p>'}
                </section>
            \`;
        }

        function renderHotSpots(hotSpots, hotSpotTimes) {
            return \`
                <ul>
                    \${hotSpots.map((hs, idx) => \`
                        <li>
                            <button type="button" class="navigate-btn" data-index="\${idx}"
                                    aria-label="Open \${escapeHtml(hs.functionName)} in \${escapeHtml(hs.file)}, line \${Number(hs.line)}, \${escapeHtml(hs.type)} cost \${hotSpotTimes[idx]}">
                                <code>\${escapeHtml(hs.functionName)}</code>
                                <span class="file-path">\${escapeHtml(hs.file)}:\${Number(hs.line)}</span>
                                <span class="meta"><span>\${escapeHtml(hs.type)}</span><span>\${hotSpotTimes[idx]}</span></span>
                            </button>
                        </li>
                    \`).join('')}
                </ul>
            \`;
        }

        function renderRecommendations(recommendations) {
            return recommendations.map((rec, idx) => \`
                <details>
                    <summary>\${escapeHtml(rec.title)}</summary>
                    <div class="meta">\${escapeHtml(rec.priority)} priority</div>
                    <p>\${escapeHtml(rec.description)}</p>
                    \${rec.codeChange ? \`
                        <div class="code-change">
                            <div>Before<pre><code>\${escapeHtml(rec.codeChange.before)}</code></pre></div>
                            <div>After<pre><code>\${escapeHtml(rec.codeChange.after)}</code></pre></div>
                        </div>
                    \` : ''}
                    <p>\${escapeHtml(rec.impact)}</p>
                    \${rec.autoFixable ? \`
                        <button type="button" class="apply-fix-btn" data-index="\${idx}"
                                aria-label="Apply fix for \${escapeHtml(rec.title)}">Apply fix</button>
                    \` : ''}
                </details>
            \`).join('');
        }

        function escapeHtml(unsafe) {
            return String(unsafe ?? '')
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#039;");
        }
    </script>
</body>
</html>`;
    }

    private async applyQuickFix(index: number) {
        if (!this._profileData || !this._profileData.recommendations[index]) {
            vscode.window.showErrorMessage('Fix not found');
            return;
        }

        const recommendation = this._profileData.recommendations[index];

        if (!recommendation.autoFixable || !recommendation.edits) {
            vscode.window.showWarningMessage('This fix cannot be applied automatically');
            return;
        }

        const edit = new vscode.WorkspaceEdit();

        for (const textEdit of recommendation.edits) {
            const uri = vscode.Uri.file(textEdit.file);
            const range = new vscode.Range(
                new vscode.Position(textEdit.range.start.line, textEdit.range.start.character),
                new vscode.Position(textEdit.range.end.line, textEdit.range.end.character)
            );

            edit.replace(uri, range, textEdit.newText);
        }

        const applied = await vscode.workspace.applyEdit(edit);

        if (applied) {
            vscode.window.showInformationMessage(`Applied: ${recommendation.title}`);
        } else {
            vscode.window.showErrorMessage('Failed to apply fix');
        }
    }

    private async refresh() {
        await vscode.commands.executeCommand('verum.profileCurrentFile');
    }

    private async navigateToHotSpot(hotspot: HotSpot) {
        try {
            // The LSP sends a one-based line and the original URI path,
            // including percent escapes. Never split a Windows path at ":".
            const uri = hotspot.file.startsWith('/') ? vscode.Uri.parse('file://' + hotspot.file) : vscode.Uri.file(hotspot.file);
            const line = Math.max(0, hotspot.line - 1);
            const column = Math.max(0, Number(hotspot.location.match(/:(\d+)$/)?.[1] ?? 0) - 1);
            const document = await vscode.workspace.openTextDocument(uri);
            const editor = await vscode.window.showTextDocument(document);

            const position = new vscode.Position(line, column);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(
                new vscode.Range(position, position),
                vscode.TextEditorRevealType.InCenter
            );
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to navigate: ${error}`);
        }
    }

    private async exportProfile() {
        if (!this._profileData) {
            vscode.window.showWarningMessage('No profile data to export');
            return;
        }

        const profile = this._profileData;
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file('verum-profile.json'),
            filters: {
                'JSON': ['json']
            }
        });

        if (uri) {
            const json = JSON.stringify(profile, null, 2);
            await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf8'));
            vscode.window.showInformationMessage(`Profile exported to ${uri.fsPath}`);
        }
    }
}

// Interfaces
export interface ProfileData {
    error?: string;
    compilationMetrics: CompilationMetrics;
    runtimeMetrics: RuntimeMetrics;
    hotSpots: HotSpot[];
    recommendations: Recommendation[];
}

export interface CompilationMetrics {
    unit: 'microseconds';
    projectChecks?: number;
    total: number;
    parsing: number;
    typeChecking: number;
    verification: number;
    codegen: number;
}

export interface RuntimeMetrics {
    measured: false;
    total: number;
    businessLogic: number;
    cbgrOverhead: number;
}

export interface HotSpot {
    functionName: string;
    file: string;
    line: number;
    location: string;
    type: 'Verification' | 'CBGR' | 'Codegen';
    time: number;
    impactPercent: number;
}

export interface Recommendation {
    title: string;
    description: string;
    type: 'optimization' | 'refactor' | 'cbgr' | 'verification' | 'cache';
    priority: 'high' | 'medium' | 'low';
    impact: string;
    autoFixable: boolean;
    codeChange?: {
        before: string;
        after: string;
    };
    edits?: TextEdit[];
}

export interface TextEdit {
    file: string;
    range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
    };
    newText: string;
}
