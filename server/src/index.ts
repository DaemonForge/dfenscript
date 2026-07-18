import {
    createConnection,
    TextDocuments,
    TextDocumentSyncKind,
    ProposedFeatures,
    InitializeParams,
    InitializeResult,
    ConfigurationItem,
    FileChangeType
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { registerAllHandlers } from './lsp/registerAll';
import * as url from 'node:url';
import * as fs from 'fs/promises';
import { findAllFiles, readFileUtf8 } from './util/fs';
import { Analyzer } from './analysis/project/graph';
import { revalidateOpenDocs } from './lsp/revalidate';
import { getConfiguration } from './util/config';


// Create LSP connection (stdio or Node IPC autodetect).
const connection = createConnection(ProposedFeatures.all);

// Track open documents — in-memory mirror of the client.
export const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

let workspaceRoots: string[] = [];
let indexingComplete = false;
let indexingPromise: Promise<void> | null = null;

connection.onInitialize((_params: InitializeParams): InitializeResult => {
    const folders = _params.workspaceFolders ?? [];
    if (folders.length > 0) {
        workspaceRoots = folders.map(f => url.fileURLToPath(f.uri));
    } else if (_params.rootUri) {
        workspaceRoots = [url.fileURLToPath(_params.rootUri)];
    }

    return {
        capabilities: {
            textDocumentSync: TextDocumentSyncKind.Incremental,
            completionProvider: { resolveProvider: false, triggerCharacters: ['.', '>', ':'] },
            signatureHelpProvider: { triggerCharacters: ['(', ','] },
            definitionProvider: true,
            hoverProvider: true,
            referencesProvider: true,
            renameProvider: { prepareProvider: true },
            workspaceSymbolProvider: true
        }
    };
});

connection.onInitialized(() => {
    indexingPromise = (async () => {
    let indexedCount = 0; // files successfully parsed this run (for the completion notification)
    try {
    const config = await getConfiguration(connection);
    const includePaths = config.includePaths as string[] || [];
    const preprocessorDefines = config.preprocessorDefines as string[] || [];
    
    // Store include paths on the analyzer so diagnostics can be suppressed
    if (includePaths.length > 0) {
        Analyzer.instance().setIncludePaths(includePaths);
    }
    Analyzer.instance().setWorkspaceRoots(workspaceRoots);
    
    // Configure preprocessor defines
    if (preprocessorDefines.length > 0) {
        Analyzer.instance().setPreprocessorDefines(preprocessorDefines);
        console.log(`Preprocessor defines: ${preprocessorDefines.join(', ')}`);
    }

    const pathsToIndex = [...workspaceRoots, ...includePaths];
    const allFiles: string[] = [];
    const seenRealPaths = new Set<string>();

    for (const basePath of pathsToIndex) {
        console.log(`Adding folder ${basePath} to indexing`);
        try {
            const files = await findAllFiles(basePath, ['.c']);
            for (const file of files) {
                // Deduplicate by resolved real path (handles subst drives, junctions, symlinks)
                try {
                    const realPath = await fs.realpath(file);
                    const normalizedReal = realPath.toLowerCase();
                    if (!seenRealPaths.has(normalizedReal)) {
                        seenRealPaths.add(normalizedReal);
                        allFiles.push(file);
                    }
                } catch {
                    // If realpath fails, include the file anyway
                    allFiles.push(file);
                }
            }
        } catch (err) {
            console.warn(`Failed to scan path: ${basePath} – ${String(err)}`);
        }
    }

    console.log(`Indexing ${allFiles.length} EnScript files (${seenRealPaths.size} unique)...`);

    // Notify client that indexing is starting
    connection.sendNotification('enscript/indexingStart', { 
        fileCount: allFiles.length
    });

    const startTime = Date.now();
    let lastProgressUpdate = 0;

    for (let i = 0; i < allFiles.length; i++) {
        const filePath = allFiles[i];
        const uri = url.pathToFileURL(filePath).toString();
        
        try {
            const text = await readFileUtf8(filePath);
            const doc = TextDocument.create(uri, 'enscript', 1, text);
            Analyzer.instance().parseAndCache(doc);
            indexedCount++;
        } catch (err) {
            // One unreadable/unparseable file must not abort the whole batch.
            console.warn(`Failed to index ${filePath}: ${String(err)}`);
            continue;
        }

        // Send progress updates at most every 500ms
        const now = Date.now();
        if (now - lastProgressUpdate >= 500) {
            connection.sendNotification('enscript/indexingProgress', { 
                current: i + 1,
                total: allFiles.length,
                percent: Math.round((i + 1) / allFiles.length * 100)
            });
            lastProgressUpdate = now;
        }
    }
    
    const elapsed = Date.now() - startTime;

    const stats = Analyzer.instance().getIndexStats();
    const moduleNames: Record<number, string> = { 1: '1_Core', 2: '2_GameLib', 3: '3_Game', 4: '4_World', 5: '5_Mission' };
    console.log(
        `Indexing complete in ${elapsed}ms: ${stats.files} files, ` +
        `${stats.classes} classes, ${stats.functions} functions, ` +
        `${stats.enums} enums, ${stats.typedefs} typedefs, ${stats.globals} globals` +
        (stats.parseErrors > 0 ? ` (${stats.parseErrors} parse errors)` : '')
    );
    // Log per-module file counts
    const modParts = Object.entries(stats.moduleCounts)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([m, count]) => `${moduleNames[Number(m)] || m}: ${count}`);
    if (modParts.length > 0) {
        console.log(`  Modules: ${modParts.join(', ')}`);
    }

    } catch (err) {
        // Swallow-and-log so indexingPromise always RESOLVES. Nothing awaits it on
        // the normal path (checkWorkspace only awaits while !indexingComplete, which
        // the finally sets), so a rejection here would surface as an unhandled
        // promise rejection.
        console.error(`Workspace indexing failed: ${err instanceof Error ? err.stack : String(err)}`);
    } finally {
        // Always mark indexing complete and notify the client, even if indexing
        // threw partway through — otherwise the client status bar spins forever
        // and enscript/checkWorkspace awaits a promise that never resolves.
        indexingComplete = true;
        connection.sendNotification('enscript/indexingComplete', {
            fileCount: indexedCount,
            workspaceRoots: workspaceRoots
        });
    }
    })(); // end of indexingPromise IIFE
});

// Handle request to check all workspace files
connection.onRequest('enscript/checkWorkspace', async () => {
    // Wait for initial indexing to complete before checking
    if (!indexingComplete && indexingPromise) {
        console.log('Waiting for indexing to complete before checking workspace...');
        await indexingPromise;
    }
    
    console.log(`Checking all workspace files in ${workspaceRoots.join(', ')}...`);

    const allCheckFiles: string[] = [];
    for (const root of workspaceRoots) {
        const found = await findAllFiles(root, ['.c']);
        allCheckFiles.push(...found);
    }
    const files = allCheckFiles;
    const allDiagnostics: Array<{ uri: string; diagnostics: any[] }> = [];

    const analyzer = Analyzer.instance();
    let checked = 0;
    for (const filePath of files) {
        const uri = url.pathToFileURL(filePath).toString();
        // Only report diagnostics for workspace files, not include-path files
        if (!analyzer.isWorkspaceFile(uri)) continue;
        checked++;
        const text = await readFileUtf8(filePath);
        const doc = TextDocument.create(uri, 'enscript', 1, text);

        const diagnostics = analyzer.runDiagnostics(doc);
        if (diagnostics.length > 0) {
            allDiagnostics.push({ uri, diagnostics });
            // Publish diagnostics so they show in Problems panel
            connection.sendDiagnostics({ uri, diagnostics });
        }
    }

    console.log(`Checked ${checked} workspace files (${files.length} found), issues in ${allDiagnostics.length} files`);

    // Verbose breakdown by diagnostic category
    if (allDiagnostics.length > 0) {
        let unknownTypes = 0, typeMismatches = 0, duplicateVars = 0, multiLine = 0, crossModule = 0, parserDiags = 0;
        for (const { diagnostics } of allDiagnostics) {
            for (const d of diagnostics) {
                const msg = d.message;
                if (msg.startsWith('Unknown type') || msg.startsWith('Unknown base class')) unknownTypes++;
                else if (msg.includes('cannot be used from') || msg.includes('cannot be extended from')) crossModule++;
                else if (msg.startsWith('Type mismatch') || msg.startsWith('Unsafe downcast')) typeMismatches++;
                else if (msg.includes('already declared')) duplicateVars++;
                else if (msg.includes('Multi-line')) multiLine++;
                else parserDiags++;
            }
        }
        const parts: string[] = [];
        if (unknownTypes)   parts.push(`${unknownTypes} unknown types`);
        if (crossModule)     parts.push(`${crossModule} cross-module`);
        if (typeMismatches)  parts.push(`${typeMismatches} type mismatches`);
        if (duplicateVars)   parts.push(`${duplicateVars} duplicate vars`);
        if (multiLine)       parts.push(`${multiLine} multi-line`);
        if (parserDiags)     parts.push(`${parserDiags} parser warnings`);
        console.log(`  Breakdown: ${parts.join(', ')}`);
    }
    return { 
        filesChecked: checked, 
        filesWithIssues: allDiagnostics.length,
        totalIssues: allDiagnostics.reduce((sum, d) => sum + d.diagnostics.length, 0)
    };
});

// Handle file changes on disk (e.g. Copilot edits, git operations, external tools).
// The client sends these via the fileEvents watcher for **/*.c.
// For files NOT open in the editor, we re-read from disk and re-index them.
// For files that ARE open, TextDocuments already tracks their content via
// didOpen/didChange, so we skip them to avoid overwriting in-memory edits.
connection.onDidChangeWatchedFiles(async (params) => {
    const analyser = Analyzer.instance();
    let reindexedCount = 0;

    for (const change of params.changes) {
        const uri = change.uri;

        if (change.type === FileChangeType.Deleted) {
            // File was deleted — remove from index
            analyser.removeFromIndex(uri);
            // Clear diagnostics for the deleted file
            connection.sendDiagnostics({ uri, diagnostics: [] });
            continue;
        }

        // Created or Changed — re-read from disk and re-index
        // Skip files that are currently open in the editor (TextDocuments
        // already keeps them in sync via didChange notifications).
        if (documents.get(uri)) continue;

        try {
            const filePath = url.fileURLToPath(uri);
            const text = await readFileUtf8(filePath);
            const doc = TextDocument.create(uri, 'enscript', Date.now(), text);
            analyser.parseAndCache(doc);
            reindexedCount++;
        } catch (err) {
            // File may have been deleted between notification and read
            console.warn(`Failed to re-index ${uri}: ${err}`);
        }
    }

    if (reindexedCount > 0) {
        console.log(`Re-indexed ${reindexedCount} externally changed file(s)`);
        // Re-validate all open documents since the index changed
        revalidateOpenDocs(connection, documents, analyser);
    }
});

// Re-validate every open enscript document (called by the client after indexing completes)
connection.onNotification('enscript/revalidateOpenFiles', () => {
    revalidateOpenDocs(connection, documents, Analyzer.instance());
});

// Wire all feature handlers.
registerAllHandlers(connection, documents);

documents.listen(connection);

// Start listening after the handlers were registered.
connection.listen();
