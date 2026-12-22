/**
 * Tenant-guard analysis core primitives (split from
 * tenant-guard-analysis.ts for the 1000-line file cap): the shared
 * fact/occurrence vocabulary both the structured-node analysis and
 * the raw-SQL analysis build on. Behaviour lives in
 * tenant-guard-analysis.ts; this file only holds the primitives.
 */

export interface TenantGuardViolation {
  kind: string;
  table: string;
}

export type Rec = Record<string, unknown>;

export function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null;
}

export function nodeKind(node: unknown): string {
  return isRecord(node) && typeof node.kind === 'string' ? node.kind : '';
}

export function tableNodeName(node: unknown): string | null {
  if (!isRecord(node) || !isRecord(node.table) || !isRecord(node.table.identifier)) return null;
  const name = node.table.identifier.name;
  return typeof name === 'string' ? name : null;
}

export interface Facts {
  qualified: Set<string>;
  unqualified: boolean;
  equiv: Array<[string, string]>;
}

export function emptyFacts(): Facts {
  return { qualified: new Set(), unqualified: false, equiv: [] };
}

export function unionFacts(a: Facts, b: Facts): Facts {
  return {
    qualified: new Set([...a.qualified, ...b.qualified]),
    unqualified: a.unqualified || b.unqualified,
    equiv: [...a.equiv, ...b.equiv],
  };
}

export function intersectFacts(a: Facts, b: Facts): Facts {
  const key = (p: [string, string]) => [...p].sort().join('=');
  const bKeys = new Set(b.equiv.map(key));
  return {
    qualified: new Set([...a.qualified].filter((q) => b.qualified.has(q))),
    unqualified: a.unqualified && b.unqualified,
    equiv: a.equiv.filter((p) => bKeys.has(key(p))),
  };
}

/** Close qualified aliases under tenant_id equivalences. */
export function closeFacts(facts: Facts): Set<string> {
  const qualified = new Set(facts.qualified);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [a, b] of facts.equiv) {
      if (qualified.has(a) && !qualified.has(b)) {
        qualified.add(b);
        changed = true;
      }
      if (qualified.has(b) && !qualified.has(a)) {
        qualified.add(a);
        changed = true;
      }
    }
  }
  return qualified;
}

export interface Ctx {
  tenantTables: ReadonlySet<string>;
  sessionTenantId: string;
  violations: TenantGuardViolation[];
  /** Qualified facts of enclosing structured scopes (correlated subqueries). */
  inheritedFacts?: Facts;
  /** Derived-table aliases proven scoped in the current structured scope. */
  derivedAliases?: Set<string>;
  /** Tenant occurrences in the raw statement being evaluated. */
  statementTenantOccurrences?: number;
}

export function addViolation(ctx: Ctx, kind: string, table: string): void {
  if (!ctx.violations.some((v) => v.kind === kind && v.table === table)) {
    ctx.violations.push({ kind, table });
  }
}

/** Does this concrete value prove tenant_id = session tenant? */
export function valueProvesScope(ctx: Ctx, value: unknown): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  return ctx.sessionTenantId ? value === ctx.sessionTenantId : true;
}

export interface Occurrence {
  table: string;
  alias: string;
}

export function evaluateOccurrences(
  ctx: Ctx,
  kind: string,
  occurrences: Occurrence[],
  facts: Facts,
  insertScopedAlias: string | null,
  statementTenantOccurrences?: number,
): void {
  const tenantOccurrences = occurrences.filter((o) => ctx.tenantTables.has(o.table));
  const qualified = closeFacts(facts);
  for (const occurrence of tenantOccurrences) {
    const scoped =
      qualified.has(occurrence.alias) ||
      // Unqualified tenant_id scopes only a single-tenant-table
      // statement; in a multi-table raw statement it scopes nothing.
      (facts.unqualified && (statementTenantOccurrences ?? tenantOccurrences.length) <= 1) ||
      occurrence.alias === insertScopedAlias;
    if (!scoped) addViolation(ctx, kind, occurrence.table);
  }
}
