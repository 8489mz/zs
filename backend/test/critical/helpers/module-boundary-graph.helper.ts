export const QUARANTINED_TIER2_MODULES = new Set(['hr', 'maritime-freight', 'contracting']);

/**
 * Tarjan's strongly connected components algorithm.
 * Returns only non-trivial SCCs (2+ modules/features participating in a directed cycle),
 * deterministically sorted for stable assertions and diagnostics.
 */
export function findStronglyConnectedComponents(edges: Map<string, number>): string[][] {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const key of edges.keys()) {
    const [from, to] = key.split('->');
    nodes.add(from);
    nodes.add(to);
    const list = adj.get(from);
    if (list) list.push(to);
    else adj.set(from, [to]);
  }
  for (const list of adj.values()) list.sort();

  let nextIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w = '';
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length >= 2) sccs.push(comp.sort());
    }
  };

  for (const node of [...nodes].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

export function measureIntraSccTraffic(
  edges: Map<string, number>,
  sccs: string[][],
): { intraEdges: number; intraStatements: number } {
  let intraEdges = 0;
  let intraStatements = 0;
  for (const comp of sccs) {
    const members = new Set(comp);
    for (const [key, count] of edges) {
      const [from, to] = key.split('->');
      if (members.has(from) && members.has(to)) {
        intraEdges += 1;
        intraStatements += count;
      }
    }
  }
  return { intraEdges, intraStatements };
}

export function findTier2QuarantineViolations(
  edges: Map<string, number>,
  legacyAllowlist: Record<string, number>,
): string[] {
  const violations: string[] = [];
  for (const [key, count] of edges) {
    const [from, to] = key.split('->');
    if (QUARANTINED_TIER2_MODULES.has(to) && !QUARANTINED_TIER2_MODULES.has(from)) {
      const allowed = legacyAllowlist[key] ?? 0;
      if (count > allowed) {
        violations.push(`${key} (${count} statements; quarantined Tier-2 cap ${allowed})`);
      }
    }
  }
  return violations.sort();
}
