import { createHash } from 'node:crypto';
import type { Diagnostic, Range } from 'vscode-languageclient/node';

export interface Requirement { source: string; range: Range }
export interface Declaration {
    id: string; name: string; kind: string; range: Range;
    selection_range: Range; requirements: Requirement[];
}
export interface DocumentSnapshot {
    schema: 'verum-document-analysis/1';
    uri: string; version: number; source_hash: string; parsed: boolean;
    analysis_scope: string; diagnostics: (Omit<Diagnostic, 'message'> & { message: string })[];
    declarations: Declaration[]; mounts: Requirement[];
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function range(value: unknown): value is Range {
    if (!record(value) || !record(value.start) || !record(value.end)) { return false; }
    const validPosition = (p: Record<string, unknown>) =>
        Number.isSafeInteger(p.line) && Number(p.line) >= 0 &&
        Number.isSafeInteger(p.character) && Number(p.character) >= 0;
    return validPosition(value.start) && validPosition(value.end) &&
        (Number(value.start.line) < Number(value.end.line) ||
         (value.start.line === value.end.line && Number(value.start.character) <= Number(value.end.character)));
}
function requirement(value: unknown): value is Requirement {
    return record(value) && typeof value.source === 'string' && range(value.range);
}

/** Validate the actual LSP receipt before presenting it as current analysis. */
export function documentSnapshot(value: unknown, uri: string, version: number, source: string): DocumentSnapshot {
    if (!record(value) || value.schema !== 'verum-document-analysis/1' ||
        value.uri !== uri || value.version !== version ||
        value.source_hash !== createHash('sha256').update(source).digest('hex')) {
        throw new Error('The language server returned an incompatible or stale source revision.');
    }
    if (typeof value.parsed !== 'boolean' || typeof value.analysis_scope !== 'string' ||
        !Array.isArray(value.diagnostics) || !value.diagnostics.every(d => record(d) && typeof d.message === 'string' && range(d.range)) ||
        !Array.isArray(value.mounts) || !value.mounts.every(requirement) ||
        !Array.isArray(value.declarations) || !value.declarations.every(d =>
            record(d) && typeof d.id === 'string' && typeof d.name === 'string' &&
            typeof d.kind === 'string' && range(d.range) && range(d.selection_range) &&
            Array.isArray(d.requirements) && d.requirements.every(requirement))) {
        throw new Error('The language server returned an invalid analysis receipt.');
    }
    return value as unknown as DocumentSnapshot;
}

export function refinementJudgment(result: { status?: unknown; valid?: unknown }): 'valid' | 'invalid' | 'unknown' | 'not_applicable' {
    if (result.status === 'valid' && result.valid === true) { return 'valid'; }
    if (result.valid === false && (result.status === 'invalid' || result.status === 'not_applicable')) { return result.status; }
    return 'unknown';
}
