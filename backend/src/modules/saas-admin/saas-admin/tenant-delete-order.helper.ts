export interface TableFkEdge {
  child: string;
  parent: string;
}

/**
 * Orders tenant-scoped tables for deletion so referencing (child) tables are
 * deleted strictly before referenced (parent) tables.
 *
 * Uses Kahn's topological sort over cross-table FK edges:
 * - Self-references (`child === parent`) are ignored here and unlinked separately
 *   before deleting the table.
 * - `settlement_allocations` is prioritized first among zero-in-degree leaves.
 * - Any remaining mutual-cycle tables are appended in deterministic sorted order
 *   so the caller's savepoint retry loop can finish them safely.
 */
export function orderTablesForTenantDelete(tables: readonly string[], fkEdges: ReadonlyArray<TableFkEdge>): string[] {
  const uniqueTables = Array.from(new Set(tables));
  const tableSet = new Set(uniqueTables);

  // If `child` has an FK pointing to `parent`, `child` MUST be deleted before `parent`.
  // In delete-order graph: edge child -> parent, so inDegree[parent] counts child tables
  // that must finish deleting before `parent`.
  const parentsOfChild = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const t of uniqueTables) {
    parentsOfChild.set(t, new Set());
    inDegree.set(t, 0);
  }

  for (const edge of fkEdges) {
    if (!edge || edge.child === edge.parent) continue;
    if (!tableSet.has(edge.child) || !tableSet.has(edge.parent)) continue;
    const parents = parentsOfChild.get(edge.child)!;
    if (!parents.has(edge.parent)) {
      parents.add(edge.parent);
      inDegree.set(edge.parent, (inDegree.get(edge.parent) ?? 0) + 1);
    }
  }

  const compareNames = (a: string, b: string): number => {
    if (a === 'settlement_allocations' && b !== 'settlement_allocations') return -1;
    if (b === 'settlement_allocations' && a !== 'settlement_allocations') return 1;
    return a.localeCompare(b);
  };

  const queue = uniqueTables.filter((t) => (inDegree.get(t) ?? 0) === 0).sort(compareNames);
  const ordered: string[] = [];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    ordered.push(current);

    const newlyReady: string[] = [];
    for (const parent of parentsOfChild.get(current) ?? []) {
      const nextDeg = (inDegree.get(parent) ?? 0) - 1;
      inDegree.set(parent, nextDeg);
      if (nextDeg === 0 && !visited.has(parent)) {
        newlyReady.push(parent);
      }
    }
    if (newlyReady.length > 0) {
      queue.push(...newlyReady);
      queue.sort(compareNames);
    }
  }

  // Append any remaining mutual-cycle tables deterministically for savepoint retry fallback.
  const remaining = uniqueTables.filter((t) => !visited.has(t)).sort(compareNames);
  ordered.push(...remaining);

  return ordered;
}
