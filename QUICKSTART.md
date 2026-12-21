# Start editing Verum

1. Install the extension in VS Code 1.150 or newer using **Extensions → Install from VSIX…**.
2. Open a `.vr` file. Type `fn` and use **Insert Snippet** to insert a function. Syntax colouring and snippets work without a running server.
3. [Install the Verum CLI](https://verum-lang.org/docs/getting-started/installation/). Set `verum.lsp.serverPath` if the editor cannot find it.
4. Save the file and choose **Verum: Run Current File**. For project checks open the project folder and choose **Tasks: Run Task → verum: check**.
5. Open **Verum: Show Architecture** to inspect declarations and **Verum: Profile Current File** to view analysis costs.

See the [extension guide](README.md) for troubleshooting and [development instructions](IMPLEMENTATION.md) for local builds and regression tests.
