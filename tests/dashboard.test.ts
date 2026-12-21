import { runInNewContext } from 'node:vm';
import type * as vscode from 'vscode';
import { describe, expect, it, vi } from 'vitest';
import { DashboardWebviewProvider, profileSummary, type ProfileData } from '../src/dashboardWebview';
import { EventEmitter } from './mocks/vscode';

function report(total = 1_250): ProfileData {
    return {
        compilationMetrics: { unit: 'microseconds', total, parsing: 250, typeChecking: total - 250, verification: 0, codegen: 0 },
        runtimeMetrics: { total: 0, businessLogic: 0, cbgrOverhead: 15, measured: false },
        hotSpots: [{
            functionName: 'read<T>', file: '/project/file.vr', line: 12, type: 'CBGR',
            location: '/project/file.vr:12:0', time: 0.015, impactPercent: 1,
        }],
        recommendations: [],
    };
}

function dashboard() {
    const subscriptions: vscode.Disposable[] = [];
    const provider = new DashboardWebviewProvider('file:///extension' as unknown as vscode.Uri, { subscriptions } as vscode.ExtensionContext);
    function attach() {
        const received = new EventEmitter<unknown>();
        const closed = new EventEmitter<void>();
        const visibility = new EventEmitter<void>();
        const postMessage = vi.fn(async (_message: unknown) => true);
        const webview = { html: '', postMessage, asWebviewUri: String, onDidReceiveMessage: received.event };
        const view = { webview, visible: true, onDidDispose: closed.event, onDidChangeVisibility: visibility.event };
        provider.resolveWebviewView(view as unknown as vscode.WebviewView,
            {} as vscode.WebviewViewResolveContext, { isCancellationRequested: false } as vscode.CancellationToken);
        return { view, received, postMessage, closed, visibility };
    }
    return { attach, provider, subscriptions };
}

describe('Profile dashboard lifetime', () => {
    it('delivers the latest receipt on first load and after the hidden iframe is recreated', async () => {
        const { attach, provider, subscriptions } = dashboard();
        provider.updateProfile(report());
        const { received, postMessage, view, visibility } = attach();
        provider.updateProfile(report(2500));
        expect(postMessage).not.toHaveBeenCalled();
        received.fire({ type: 'ready' });
        await Promise.resolve();
        expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 2, metrics: expect.objectContaining({ total: '2.5 ms' }) }));
        view.visible = false;
        visibility.fire();
        provider.updateProfile(report(5000));
        expect(postMessage).toHaveBeenCalledTimes(1);
        view.visible = true;
        visibility.fire();
        received.fire({ type: 'ready' });
        expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3, metrics: expect.objectContaining({ total: '5 ms' }) }));
        subscriptions.forEach(item => item.dispose());
        received.fire({ type: 'ready' });
        provider.updateProfile(report());
        expect(postMessage).toHaveBeenCalledTimes(2);
    });

    it('collects only the newest update under backpressure and stops using replaced or disposed panels', async () => {
        const { attach, provider } = dashboard();
        const old = attach();
        let finish!: (accepted: boolean) => void;
        old.postMessage.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
        old.received.fire({ type: 'ready' });
        for (let i = 1; i <= 100; i++) { provider.updateProfile(report(1000 * i)); }
        expect(old.postMessage).toHaveBeenCalledTimes(1);
        finish(true);
        await Promise.resolve();
        expect(old.postMessage).toHaveBeenCalledTimes(2);
        expect(old.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 100 }));
        const latest = attach();
        old.received.fire({ type: 'ready' });
        old.closed.fire();
        latest.received.fire({ type: 'ready' });
        expect(latest.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 100 }));
        latest.closed.fire();
        latest.received.fire({ type: 'ready' });
        provider.updateProfile(report());
        expect(old.postMessage).toHaveBeenCalledTimes(2);
        expect(latest.postMessage).toHaveBeenCalledTimes(1);
        provider.dispose();
    });

    it('executes the embedded script, registers before ready and renders truthful LSP units', () => {
        const { attach, provider } = dashboard();
        const sample = report();
        sample.recommendations.push({
            type: 'cbgr', priority: 'medium', autoFixable: true,
            title: 'Consider checked references', description: 'Inspect the use of read<T>.', impact: 'Reduce dereference costs.',
            codeChange: { before: '&T', after: '&checked T' },
        });
        provider.updateProfile(sample);
        const { view, received, postMessage } = attach();
        const element = { innerHTML: '', addEventListener: vi.fn(), contains: vi.fn().mockReturnValue(false) };
        const refresh = { textContent: 'Run profile', addEventListener: vi.fn(), focus: vi.fn() };
        const save = { hidden: true, addEventListener: vi.fn() };
        const status = { textContent: '' };
        const dom = { content: element, refreshBtn: refresh, exportBtn: save, status };
        const inbound = vi.fn((message: unknown) => received.fire(message));
        let deliver!: (message: { data: unknown }) => void;
        const script = view.webview.html.match(/<script [^>]*>([\s\S]*?)<\/script>/)?.[1];
        expect(script).toBeDefined();
        runInNewContext(script!, {
            acquireVsCodeApi: () => ({ postMessage: inbound }),
            document: { getElementById: (id: keyof typeof dom) => dom[id] },
            window: { addEventListener: (_event: string, listener: typeof deliver) => { deliver = listener; } },
        });
        expect(postMessage).toHaveBeenCalledTimes(1);
        const payload = postMessage.mock.calls[0][0] as Record<string, unknown>;
        const initialListeners = element.addEventListener.mock.calls.length;
        deliver({ data: payload });
        const rendered = element.innerHTML;
        expect(status.textContent).toContain('1.25 ms');
        expect(save.hidden).toBe(false);
        expect(refresh.textContent).toBe('Refresh');
        expect(refresh.focus).not.toHaveBeenCalled();
        expect(view.webview.html).toContain('icons/verum.png');
        expect(view.webview.html).toContain('id="status" role="status"');
        expect(view.webview.html).toContain('id="exportBtn" hidden');
        expect(rendered).toContain('<summary>Consider checked references</summary>');
        expect(rendered).toContain('&amp;checked T');
        expect(rendered).toContain('aria-label="Open read&lt;T&gt;');
        expect(rendered).not.toContain('<table');
        const click = element.addEventListener.mock.calls[0][1];
        const target = { closest: () => ({ classList: { contains: () => true }, dataset: { index: '0' } }) };
        // Inspect the actual outbound message without performing host navigation.
        inbound.mockImplementation(() => undefined);
        click({ target });
        expect(inbound).toHaveBeenLastCalledWith({ type: 'navigateToHotSpot', revision: 1, index: 0 });
        save.addEventListener.mock.calls[0][1]();
        expect(inbound).toHaveBeenLastCalledWith({ type: 'exportProfile', revision: 1 });
        expect(rendered).toContain('250 µs');
        expect(rendered).toContain('15 ns');
        expect(rendered).toContain('read&lt;T&gt;');
        expect(rendered).not.toMatch(/NaN|Infinity/);
        deliver({ data: { ...payload, revision: 0, metrics: {} } });
        expect(element.innerHTML).toBe(rendered);
        element.contains.mockReturnValue(true);
        deliver({ data: { ...payload, revision: 2 } });
        expect(refresh.focus).toHaveBeenCalledWith({ preventScroll: true });
        expect(element.addEventListener).toHaveBeenCalledTimes(initialListeners);
        provider.dispose();
    });

    it('never reports missing phases, incompatible units or server errors as measurements', () => {
        const data = report();
        expect(profileSummary(data, 'verification')).toMatch(/does not measure/);
        expect(profileSummary(data, 'cbgr')).toContain('15 ns');
        expect(profileSummary(data, 'cbgr')).not.toContain('%');
        expect(profileSummary(data, 'all')).toContain('1.25 ms');
        expect(() => profileSummary({ ...data, error: 'Document not found' }, 'all')).toThrow('Document not found');
        expect(() => profileSummary(report(Number.NaN), 'all')).toThrow('Incompatible');
        expect(() => profileSummary({ ...data, compilationMetrics: {} } as ProfileData, 'all')).toThrow('Incompatible');
    });
});
