<p align="center"><img src="icons/verum.png" alt="Verum" width="104" height="104"></p>

# Verum for Visual Studio Code

Edit and run Verum scripts, navigate projects and inspect diagnostics in VS Code. The extension recognizes `.vr` files, includes 142 snippets and uses the Verum CLI for language services, project tasks and debugging.

## Get started

1. In VS Code 1.150 or later, search Extensions for `@id:MaximSereda.verum-vscode` or use **Extensions → Install from VSIX…**. If you have the earlier *Verum Language Support* extension by Max Sereda, disable it before enabling this one. The two listings have separate update channels and register the same commands.
2. [Install Verum](https://verum-lang.org/docs/getting-started/installation/) and check `verum --version` in the integrated terminal. If VS Code cannot find the CLI, set `verum.lsp.serverPath` to its executable path.
3. Open a saved `.vr` file. Use **Verum: Run Current File** to run it. The arguments in `verum.run.defaultArgs` are passed after the CLI argument separator.
4. Open a project folder to use the Build, Run, Check and Test tasks. **Verum: Run Test** runs project tests using the selected function as a name filter when available.

## Highlighting

After migrating from MaxSereda.verum-language, run **Developer: Reload Window** in each window that had the old extension running. Duplicate Run buttons indicate that both extensions are still contributing commands.

If an older language server sends shifted symbol positions after a proof declaration, the editor keeps local syntax colours and logs the first invalid position in **Output → Verum Language Server**. The next valid response restores semantic colours automatically.

TextMate colours declarations, nested comments, formatted strings and tagged literals locally. The language server adds symbol roles and checked or unsafe modifiers when the active theme supports semantic highlighting. Set `verum.semanticHighlighting.enable` to `false` to work with the grammar alone while keeping other server features. Set `verum.lsp.enable` to `false` to disable the server entirely. Both switches apply without reloading the window.

If symbol colours lag when you have several files open, check which CLI the editor starts. Older versions run workspace lint once per saved tab and can delay edits. After updating the CLI, run **Verum: Restart Language Server**. The extension and CLI are installed separately.

The grammar recovers from an unfinished ordinary string when the next line looks like a declaration. Use a triple-quoted literal for multiline text containing source code. Tokenization is a visual aid. Use the compiler to check source validity.

## Explore a project

| Action | Result |
| --- | --- |
| Show Architecture | Browse declarations, imports and context requirements for the current buffer. |
| Format Document | Use the Verum formatter. To format on save also enable `editor.formatOnSave`. |
| Find All References, Show Implementations, Show Type Hierarchy | Use the navigation providers available from the running server. |
| Validate Refinement at Cursor | Ask the server to check the selected refinement on saved source. |
| Infer Refinement Type, Promote to &checked Reference | Review suggestions for a saved document. Changes to that document invalidate the response. |
| Profile Current File | Inspect the latest parsing and type-checking costs in Explorer. With the server disabled this launches CLI profiling. |
| Show Language Server Status | Inspect the Verum output channel. |
| Restart Language Server | Open a fresh server session using the configured executable. |

Architecture reads `verum/documentSnapshot` only while visible. An older server without this method reports the view as unavailable. Refreshing after an edit uses `verum.lsp.diagnosticDelay`. The document profile displays measured analysis time and estimated CBGR dereference cost. Run the application to measure runtime. Use the compiler proof workflow for function-wide verification.

## Settings and troubleshooting

Search for `@ext:MaximSereda.verum-vscode` in Settings. You can switch CodeLens, reference counts, run and test buttons, inlay hints and formatting independently. For DAP debugging, `verum.debug.dapServerPath` overrides the Verum executable and `verum.debug.defaultTier` selects the interpreter or native tier.

If symbols disappear, check that the status bar shows **Verum**, the file is saved locally and **Output → Verum Language Server** reports a running server. If lexical colouring is incorrect, include the shortest source that reproduces it, the theme, the first incorrect line and the preceding string or comment delimiter. For a slowdown include the number of open files, which Explorer views were visible, and whether restarting the language server changed the symptoms.

[Language documentation](https://verum-lang.org/docs/) · [Extension source](https://github.com/verum-lang/vscode-extension) · [Contributor guide](./IMPLEMENTATION.md)
