import * as vscode from 'vscode';
import { strict as assert } from 'node:assert';
import { describe, it } from './index';

describe('Profile dashboard in the extension host', () => {
    it('contributes a focusable profile webview and architecture tree', async () => {
        const extension = vscode.extensions.getExtension('MaxSereda.verum-language');
        assert.ok(extension);
        await extension.activate();
        const doc = await vscode.workspace.openTextDocument({ language: 'verum', content: 'fn main() {}' });
        await vscode.window.showTextDocument(doc);
        const views = extension.packageJSON.contributes.views.explorer;
        assert.equal(views.find((view: { id: string }) => view.id === 'verum.profileDashboard')?.type, 'webview');
        for (const id of ['verum.profileDashboard', 'verum.architecture']) {
            await vscode.commands.executeCommand(id + '.focus');
        }
    });
});
