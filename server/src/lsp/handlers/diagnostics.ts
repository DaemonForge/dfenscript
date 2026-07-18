import {
  Connection,
  TextDocumentChangeEvent,
  TextDocuments
} from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Analyzer } from '../../analysis/project/graph';
import { sendDocDiagnostics, revalidateOpenDocs } from '../revalidate';
import * as fs from 'node:fs';
import * as url from 'node:url';

export function registerDiagnostics(conn: Connection, docs: TextDocuments<TextDocument>): void {
    const analyser = Analyzer.instance();

    const validate = (change: TextDocumentChangeEvent<TextDocument>) =>
        sendDocDiagnostics(conn, analyser, change.document);

    // Debounce timers per-URI so each file gets its own delay
    const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const DEBOUNCE_MS = 300;

    // Cross-file revalidation: when the global symbol index changes
    // (e.g. Copilot adds a function to file A), other open files that
    // reference those symbols need their diagnostics refreshed too.
    const CROSS_FILE_DEBOUNCE_MS = 800;
    let crossFileTimer: ReturnType<typeof setTimeout> | undefined;
    let lastKnownIndexVersion = analyser.indexVersion;

    /** Schedule a revalidation of all open docs EXCEPT `excludeUri`. */
    const scheduleCrossFileRevalidation = (excludeUri: string) => {
        if (crossFileTimer) clearTimeout(crossFileTimer);
        crossFileTimer = setTimeout(() => {
            crossFileTimer = undefined;
            revalidateOpenDocs(conn, docs, analyser, excludeUri);
        }, CROSS_FILE_DEBOUNCE_MS);
    };

    docs.onDidOpen(validate);
    docs.onDidSave((change) => {
        // On save: cancel any pending debounce and run immediately
        const uri = change.document.uri;
        const pending = debounceTimers.get(uri);
        if (pending) {
            clearTimeout(pending);
            debounceTimers.delete(uri);
        }
        validate(change);
    });
    docs.onDidChangeContent((change) => {
        // On every keystroke: do a lightweight parse + index update
        // immediately so hover/definition stay responsive, then
        // schedule the HEAVY diagnostic checks after a debounce delay.
        analyser.ensureIndexed(change.document);

        const uri = change.document.uri;
        const pending = debounceTimers.get(uri);
        if (pending) clearTimeout(pending);
        debounceTimers.set(uri, setTimeout(() => {
            debounceTimers.delete(uri);
            // Re-fetch the latest document — the user may have typed more
            const latestDoc = docs.get(uri);
            if (latestDoc) sendDocDiagnostics(conn, analyser, latestDoc);
        }, DEBOUNCE_MS));

        // indexVersion bumps on every re-parse (not only on symbol add/remove),
        // so this schedules a cross-file revalidation after most edits. It is
        // intentionally over-eager but correct: a precise "symbols changed" gate
        // would have to capture every cross-file-observable field (member/param
        // signatures, default-ness, out/inout/notnull, …) or it would silently
        // skip a needed refresh. The blast radius is the OPEN documents only,
        // coalesced by the 800ms debounce, so redundant refreshes are cheap.
        const currentVersion = analyser.indexVersion;
        if (currentVersion !== lastKnownIndexVersion) {
            lastKnownIndexVersion = currentVersion;
            scheduleCrossFileRevalidation(uri);
        }
    });

    docs.onDidClose((change) => {
        const uri = change.document.uri;
        const pending = debounceTimers.get(uri);
        if (pending) {
            clearTimeout(pending);
            debounceTimers.delete(uri);
        }

        // When a file is closed after a rename or deletion, the old URI's
        // symbols are still in the index causing duplicate warnings.
        // Check if the file still exists on disk — if not, clean up immediately
        // instead of waiting for the (potentially delayed) file watcher event.
        if (uri.startsWith('file:')) {
            try {
                const filePath = url.fileURLToPath(uri);
                if (!fs.existsSync(filePath)) {
                    analyser.removeFromIndex(uri);
                    conn.sendDiagnostics({ uri, diagnostics: [] });
                }
            } catch {
                // Ignore URI parsing errors for non-file schemes
            }
        } else {
            // Non-file buffers (untitled:, chat code blocks) never enter any
            // index; drop their cached AST so it doesn't accumulate per session.
            analyser.evictDocCache(uri);
        }
    });
}
