import { Connection, TextDocuments } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Analyzer } from '../analysis/project/graph';

/**
 * Publish diagnostics for a single document: files outside the workspace get
 * their diagnostics cleared, workspace files get freshly computed diagnostics.
 */
export function sendDocDiagnostics(conn: Connection, analyser: Analyzer, doc: TextDocument): void {
    if (!analyser.isWorkspaceFile(doc.uri)) {
        conn.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
        return;
    }
    // A checker throwing must not take down the connection — clear this file's
    // diagnostics and let the next keystroke re-run. All three dispatch paths
    // (open/change debounce, save, cross-file timer) funnel through here.
    try {
        conn.sendDiagnostics({ uri: doc.uri, diagnostics: analyser.runDiagnostics(doc) });
    } catch (err) {
        console.error(`Diagnostics failed for ${doc.uri}: ${err instanceof Error ? err.stack : String(err)}`);
        conn.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
    }
}

/**
 * Re-validate every open document (optionally excluding one URI). Used after
 * the global symbol index changes so open files pick up cross-file effects
 * without the user having to touch them.
 */
export function revalidateOpenDocs(
    conn: Connection,
    docs: TextDocuments<TextDocument>,
    analyser: Analyzer,
    excludeUri?: string
): void {
    for (const doc of docs.all()) {
        if (excludeUri && doc.uri === excludeUri) continue;
        sendDocDiagnostics(conn, analyser, doc);
    }
}
