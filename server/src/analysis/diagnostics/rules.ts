import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver';
import { File } from '../ast/parser';

/**
 * Base interface for all diagnostic rules.
 * Each rule inspects AST nodes and produces zero or more diagnostics.
 */
export interface DiagnosticRule {
  /** Unique rule identifier (e.g., "ES001") */
  id: string;
  /** Human-readable rule name */
  name: string;
  /** Severity of diagnostics produced by this rule */
  severity: DiagnosticSeverity;
  /** Run the rule against an AST and return diagnostics */
  check(ast: File): Diagnostic[];
}
