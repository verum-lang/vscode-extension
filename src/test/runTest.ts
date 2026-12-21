import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main() {
    if (process.argv.includes('--require-server') && !process.env.VERUM_TEST_SERVER) {
        throw new Error('Set VERUM_TEST_SERVER to the Verum CLI executable to exercise the language server.');
    }
    const extensionDevelopmentPath = process.env.VERUM_TEST_EXTENSION || path.resolve(__dirname, '../../');
    const extensionTestsPath = path.resolve(__dirname, './suite/index');
    const launchArgs = ['--disable-extensions', '--skip-welcome', '--skip-release-notes'];
    const profile = process.env.VERUM_TEST_PROFILE;
    if (profile) {
        launchArgs.push('--user-data-dir=' + path.resolve(profile, 'data'),
            '--extensions-dir=' + path.resolve(profile, 'extensions'));
    }
    await runTests({
        extensionDevelopmentPath, extensionTestsPath, launchArgs,
        vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH,
        version: process.env.VSCODE_VERSION || 'stable',
    });
}

main().catch(error => {
    console.error('Failed to run tests', error);
    process.exitCode = 1;
});
