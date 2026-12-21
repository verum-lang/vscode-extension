# Developing the Verum extension

Use Node.js 24.5 or newer and npm. Install with `npm ci`. Run `npm test` to compile, lint and run unit tests followed by VS Code extension-host tests. The test runner uses its own editor profile. Set `VSCODE_EXECUTABLE_PATH` to an installed VS Code executable or allow the runner to download stable VS Code. `VERUM_TEST_PROFILE` optionally selects an isolated profile directory.

For a live language-server test, set `VERUM_TEST_SERVER` to the absolute Verum CLI path and run `npm test`. Once compiled, `npm run test:lsp` requires that path. `VERUM_TEST_EDITS` controls the number of edits (minimum ten). The test checks concurrent token requests, token positions and the arrival and clearing of compiler errors. It toggles semantic highlighting, restarts the server and disables and re-enables it. To test unpacked VSIX contents, set `VERUM_TEST_EXTENSION` to the extracted extension directory.

`npm run package` produces the VSIX. The production entry point bundles the language client with esbuild. The TypeScript 7 compiler runs through the explicit `typescript-compiler` alias. ESLint uses its compatible TypeScript 6 peer API. Keep the compiler path explicit when updating the toolchain.

## Data flow

Set `VERUM_TEST_PROOF_SOURCE` to a local proof file with at least two declarations to exercise the compiled extension on a disposable copy. With a known affected language server, set `VERUM_TEST_LEGACY=1` to require a cleared semantic overlay for that document. Both modes check recovery on a subsequent valid document change.

- The language contribution points to `syntaxes/verum.tmLanguage.json`. The grammar tests use real TextMate state stacks and the Oniguruma WebAssembly engine. Check grammar and snippet changes against Verum’s published grammar and scanner.
- `src/extension.ts` owns one server session. The controller serializes startup and disposal. The watcher and state listener live for one session. Editor symbols reuse the Outline response. Diagnostic changes update the status bar independently.
- `src/highlighting.ts` applies LSP edits to the original integer stream, validates positions against the current document and recomputes relative positions while filtering lexical colours. Invalid responses clear the overlay and leave no delta base. Only full documents populate history. The cache holds one revision per document, up to 32 documents and 4 MiB. A missing revision requests a complete result.
- `src/highlightRequests.ts` shares work between readers of a single document version. A cancelled reader detaches independently. An edit cancels the old request but preserves the validated delta base. Server refresh, configuration changes and restarts clear both. Cached range answers include whole intersecting symbols with document-relative coordinates.
- The Verum server sends compiler and saved-file lint diagnostics through `textDocument/publishDiagnostics`. The client skips the duplicate pull for that provider. Other providers retain their negotiated pull behaviour.
- `src/architecture.ts` validates snapshot identity with the document version and source hash. At most two outstanding snapshots and one pending refresh are allowed per connected view.
- `src/dashboardWebview.ts` waits for the webview to report readiness, coalesces pending updates and ignores actions tied to old reports. The profile wire format uses microseconds for analysis and nanoseconds for estimated CBGR costs.
- `src/debugAdapter.ts` starts the CLI with the DAP stdio transport. Tasks use distinct process arguments for the CLI path, target file and flags.
