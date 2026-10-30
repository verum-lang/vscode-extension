import { createHash } from 'node:crypto';
import type { Diagnostic, Range, Location } from 'vscode-languageclient/node';

export interface Requirement { source: string; range: Range }
export interface Declaration {
    id: string; name: string; kind: string; range: Range;
    type_display?: string | null; selection_range: Range; requirements: Requirement[];
}
export interface DocumentSnapshot {
    schema: 'verum-document-analysis/1';
    uri: string; version: number; source_hash: string; parsed: boolean;
    analysis_scope: string; diagnostics: (Omit<Diagnostic, 'message'> & { message: string })[];
    project_revision?: string | null;
    library_metadata?: { sha256: string; format_version: number } | null;
    bindings?: { name: string; type_display: string; source_module?: string; definition: Location | null }[];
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
    if (((value.project_revision !== null && value.project_revision !== undefined) && (typeof value.project_revision !== 'string' || !/^[0-9a-f]{64}$/.test(value.project_revision))) ||
        (value.bindings !== undefined && (!Array.isArray(value.bindings) || !value.bindings.every(b =>
            record(b) && typeof b.name === 'string' && typeof b.type_display === 'string' &&
            (b.source_module === undefined || typeof b.source_module === 'string') &&
            (b.definition === null || (record(b.definition) && typeof b.definition.uri === 'string' && b.definition.uri.startsWith('file:') && range(b.definition.range)))))) ||
        ((value.library_metadata !== null && value.library_metadata !== undefined) && (!record(value.library_metadata) || typeof value.library_metadata.sha256 !== 'string' ||
            !/^[0-9a-f]{64}$/.test(value.library_metadata.sha256) || !Number.isSafeInteger(value.library_metadata.format_version) || Number(value.library_metadata.format_version) < 0)) ||
        typeof value.parsed !== 'boolean' || typeof value.analysis_scope !== 'string' ||
        !Array.isArray(value.diagnostics) || !value.diagnostics.every(d => record(d) && typeof d.message === 'string' && range(d.range)) ||
        !Array.isArray(value.mounts) || !value.mounts.every(requirement) ||
        !Array.isArray(value.declarations) || !value.declarations.every(d =>
            record(d) && typeof d.id === 'string' && typeof d.name === 'string' &&
            typeof d.kind === 'string' && ((d.type_display === null || d.type_display === undefined) || typeof d.type_display === 'string') && range(d.range) && range(d.selection_range) &&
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
