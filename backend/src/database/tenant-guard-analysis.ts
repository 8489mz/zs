/**
 * Tenant-guard query analysis (Prompt 2, 2026-12-22: C1/C2/C27).
 *
 * A tenant table occurrence is scoped ONLY by a guaranteed equality
 * `tenant_id = <session tenant>` (or, with no session tenant known, an
 * equality to some concrete non-empty value — presence-only mode for
 * pre-tenant/bootstrap work that is not explicitly bypassed).
 * `tenant_id <> x`, `IS NOT NULL`, `NOT IN (...)`, an equality that
 * sits under one branch of an OR, inside a CASE, or under NOT never
 * scopes anything. `a.tenant_id = b.tenant_id` propagates scope from
 * a guaranteed-scoped side to the other (JOIN ON / WHERE), with join
 * type respected: a LEFT JOIN's ON clause can scope the joined table,
 * never the preserved side.
 *
 * Raw SQL is analysed per scope frame: UNION/INTERSECT/EXCEPT start a
 * sibling frame (a predicate in one branch never scopes another),
 * a parenthesised SELECT is a child frame that may inherit guaranteed
 * facts from its enclosing frame (correlated subqueries), and
 * INSERT ... SELECT must carry tenant_id in its column list with the
 * select side itself scoped.
 *
 * Correlated raw fragments inside a structured query inherit the
 * structured query's guaranteed facts: `x.tenant_id = dr.tenant_id`
 * scopes x exactly when dr is guaranteed equal to the session tenant
 * (an unscoped or other-tenant outer alias scopes nothing). A derived
 * table (CTE / FROM subquery / aliased structured subquery) whose
 * tenant tables are all scoped and which projects tenant_id is itself
 * a scoped alias for equivalence purposes.
 */

export interface TenantGuardViolation {
  kind: string;
  table: string;
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null;
}

function nodeKind(node: unknown): string {
  return isRecord(node) && typeof node.kind === 'string' ? node.kind : '';
}

function tableNodeName(node: unknown): string | null {
  if (!isRecord(node) || !isRecord(node.table) || !isRecord(node.table.identifier)) return null;
  const name = node.table.identifier.name;
  return typeof name === 'string' ? name : null;
}

interface Facts {
  qualified: Set<string>;
  unqualified: boolean;
  equiv: Array<[string, string]>;
}

function emptyFacts(): Facts {
  return { qualified: new Set(), unqualified: false, equiv: [] };
}

function unionFacts(a: Facts, b: Facts): Facts {
  return {
    qualified: new Set([...a.qualified, ...b.qualified]),
    unqualified: a.unqualified || b.unqualified,
    equiv: [...a.equiv, ...b.equiv],
  };
}

function intersectFacts(a: Facts, b: Facts): Facts {
  const key = (p: [string, string]) => [...p].sort().join('=');
  const bKeys = new Set(b.equiv.map(key));
  return {
    qualified: new Set([...a.qualified].filter((q) => b.qualified.has(q))),
    unqualified: a.unqualified && b.unqualified,
    equiv: a.equiv.filter((p) => bKeys.has(key(p))),
  };
}

/** Close qualified aliases under tenant_id equivalences. */
function closeFacts(facts: Facts): Set<string> {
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

interface Ctx {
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

function addViolation(ctx: Ctx, kind: string, table: string): void {
  if (!ctx.violations.some((v) => v.kind === kind && v.table === table)) {
    ctx.violations.push({ kind, table });
  }
}

/** Does this concrete value prove tenant_id = session tenant? */
function valueProvesScope(ctx: Ctx, value: unknown): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  return ctx.sessionTenantId ? value === ctx.sessionTenantId : true;
}

interface Occurrence {
  table: string;
  alias: string;
}

function evaluateOccurrences(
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

// ---------------------------------------------------------------------------
// Structured (Kysely operation node) analysis
// ---------------------------------------------------------------------------

function refTenantQualifier(node: unknown): string | null | undefined {
  // Returns qualifier ('' for unqualified) when node is a tenant_id
  // reference, undefined otherwise.
  if (!isRecord(node)) return undefined;
  const kind = nodeKind(node);
  if (kind === 'ReferenceNode') {
    const column = isRecord(node.column) && isRecord(node.column.column) ? node.column.column.name : undefined;
    if (column !== 'tenant_id') return undefined;
    const qualifier = isRecord(node.table) ? tableNodeName(node.table) : null;
    return qualifier ?? '';
  }
  if (kind === 'IdentifierNode' && node.name === 'tenant_id') return '';
  if (kind === 'ColumnNode' && isRecord(node.column) && node.column.name === 'tenant_id') return '';
  return undefined;
}

function operandValue(node: unknown): { known: boolean; value: unknown } {
  if (!isRecord(node)) return { known: false, value: undefined };
  if (nodeKind(node) === 'ValueNode') return { known: true, value: node.value };
  return { known: false, value: undefined };
}

/** Guaranteed tenant facts of one predicate expression. */
function predicateFacts(ctx: Ctx, node: unknown): Facts {
  if (!isRecord(node)) return emptyFacts();
  const kind = nodeKind(node);
  if (kind === 'ParensNode') return predicateFacts(ctx, node.node);
  if (kind === 'AndNode') return unionFacts(predicateFacts(ctx, node.left), predicateFacts(ctx, node.right));
  if (kind === 'OrNode') return intersectFacts(predicateFacts(ctx, node.left), predicateFacts(ctx, node.right));
  if (kind === 'WhereNode') return predicateFacts(ctx, node.where);
  if (kind === 'HavingNode') return predicateFacts(ctx, node.having);
  if (kind === 'OnNode') return predicateFacts(ctx, node.on);
  if (kind === 'RawNode') {
    const raw = analyzeRawSql(ctx, rawNodeSql(ctx, node));
    // A table-less fragment scopes the enclosing query; a fragment
    // with its own tables was already evaluated as its own scope.
    return raw.hasOccurrences ? emptyFacts() : raw.facts;
  }
  if (kind === 'BinaryOperationNode') {
    const operator = isRecord(node.operator) ? String(node.operator.operator ?? '') : '';
    const leftQ = refTenantQualifier(node.leftOperand);
    const rightQ = refTenantQualifier(node.rightOperand);
    const facts = emptyFacts();
    if (operator === '=') {
      if (leftQ !== undefined && rightQ !== undefined) {
        if (leftQ && rightQ) facts.equiv.push([leftQ, rightQ]);
        return facts;
      }
      const qualifier = leftQ !== undefined ? leftQ : rightQ;
      const other = leftQ !== undefined ? node.rightOperand : node.leftOperand;
      if (qualifier !== undefined) {
        const { known, value } = operandValue(other);
        if (known && valueProvesScope(ctx, value)) {
          if (qualifier) facts.qualified.add(qualifier);
          else facts.unqualified = true;
        }
      }
      return facts;
    }
    if (operator.toLowerCase() === 'in') {
      const qualifier = leftQ;
      const list = node.rightOperand;
      if (qualifier !== undefined && isRecord(list) && Array.isArray(list.values)) {
        const values = list.values as unknown[];
        if (values.length === 1 && valueProvesScope(ctx, values[0])) {
          if (qualifier) facts.qualified.add(qualifier);
          else facts.unqualified = true;
        }
      }
      return facts;
    }
    return facts;
  }
  return emptyFacts();
}

const QUERY_KINDS = new Set([
  'SelectQueryNode',
  'InsertQueryNode',
  'UpdateQueryNode',
  'DeleteQueryNode',
  'MergeQueryNode',
]);
const DDL_KINDS = /^(Create|Drop|Alter)/;

function collectOccurrences(ctx: Ctx, node: unknown, out: Occurrence[], aliasHint?: string): void {
  if (Array.isArray(node)) {
    node.forEach((item) => collectOccurrences(ctx, item, out));
    return;
  }
  if (!isRecord(node)) return;
  const kind = nodeKind(node);
  if (QUERY_KINDS.has(kind) || DDL_KINDS.test(kind)) {
    analyzeNode(ctx, node);
    return;
  }
  if (kind === 'RawNode') {
    analyzeRawSql(ctx, rawNodeSql(ctx, node));
    return;
  }
  if (kind === 'AliasNode') {
    const alias = isRecord(node.alias) && typeof node.alias.name === 'string' ? node.alias.name : undefined;
    if (alias && isRecord(node.node) && QUERY_KINDS.has(nodeKind(node.node))) {
      const inner = analyzeNode(ctx, node.node);
      if (inner && inner.tenantOccurrences > 0 && inner.allScoped && inner.projectsTenantId) {
        ctx.derivedAliases?.add(alias);
      }
      return;
    }
    collectOccurrences(ctx, node.node, out, alias);
    return;
  }
  if (kind === 'TableNode') {
    const table = tableNodeName(node);
    if (table) out.push({ table, alias: aliasHint ?? table });
    return;
  }
  if (kind === 'ReferenceNode') return;
  for (const child of Object.values(node)) collectOccurrences(ctx, child, out);
}

function insertTenantValuesOk(ctx: Ctx, node: Rec, columns: string[]): boolean {
  const tenantIdx = columns.indexOf('tenant_id');
  if (tenantIdx < 0) return false;
  const values = node.values;
  if (!isRecord(values)) return false;
  if (nodeKind(values) === 'ValuesNode' && Array.isArray(values.values)) {
    // Every inserted row must carry the session tenant explicitly.
    return values.values.every((row) => {
      if (!isRecord(row)) return false;
      if (Array.isArray(row.values)) {
        const cell = row.values[tenantIdx];
        const value = isRecord(cell) && nodeKind(cell) === 'ValueNode' ? cell.value : cell;
        return valueProvesScope(ctx, value);
      }
      return false;
    });
  }
  if (QUERY_KINDS.has(nodeKind(values))) {
    // INSERT ... SELECT: the select scope is evaluated on its own;
    // the target is scoped only when the tenant_id position is fed
    // by a tenant_id reference or the session literal.
    const selections = Array.isArray(values.selections) ? values.selections : [];
    const selection = selections[tenantIdx];
    const inner = isRecord(selection) ? selection.selection : undefined;
    if (refTenantQualifier(inner) !== undefined) return true;
    const { known, value } = operandValue(inner);
    return known && valueProvesScope(ctx, value);
  }
  return false;
}

function tenantUpdateViolation(ctx: Ctx, updates: unknown): boolean {
  if (!Array.isArray(updates)) return false;
  for (const update of updates) {
    if (!isRecord(update) || nodeKind(update) !== 'ColumnUpdateNode') continue;
    const column = isRecord(update.column) && isRecord(update.column.column) ? update.column.column.name : '';
    if (column !== 'tenant_id') continue;
    const { known, value } = operandValue(update.value);
    if (!known || !valueProvesScope(ctx, value)) return true;
  }
  return false;
}

interface NodeScopeInfo {
  tenantOccurrences: number;
  allScoped: boolean;
  projectsTenantId: boolean;
}

function analyzeNode(ctx: Ctx, node: unknown): NodeScopeInfo | null {
  const kind = nodeKind(node);
  if (!isRecord(node) || DDL_KINDS.test(kind)) return null;
  if (kind === 'RawNode') {
    analyzeRawSql(ctx, rawNodeSql(ctx, node));
    return null;
  }
  if (!QUERY_KINDS.has(kind)) {
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach((item) => analyzeNode(ctx, item));
      else if (isRecord(value)) analyzeNode(ctx, value);
    }
    return null;
  }

  const occurrences: Occurrence[] = [];
  let facts = emptyFacts();
  let insertScopedAlias: string | null = null;
  let insertTable: string | null = null;

  if (kind === 'InsertQueryNode') {
    insertTable = tableNodeName(node.into);
    const columns: string[] = [];
    if (Array.isArray(node.columns)) {
      for (const col of node.columns) {
        if (isRecord(col) && isRecord(col.column) && typeof col.column.name === 'string') {
          columns.push(col.column.name);
        }
      }
    }
    if (insertTable && insertTenantValuesOk(ctx, node, columns)) insertScopedAlias = insertTable;
    if (insertTable && isRecord(node.onConflict) && tenantUpdateViolation(ctx, node.onConflict.updates)) {
      addViolation(ctx, kind, insertTable);
    }
  }
  if (kind === 'UpdateQueryNode') {
    const table = tableNodeName(node.table);
    if (table && tenantUpdateViolation(ctx, node.updates)) addViolation(ctx, kind, table);
  }

  // Pass 1: guaranteed facts of THIS scope (where/having/join ON),
  // computed before any occurrence is judged, so a correlated raw
  // fragment in the select list inherits the outer scope's facts
  // regardless of node key order. Violations found while probing
  // raw fragments here are discarded; pass 2 re-analyses every
  // fragment with inheritance in place and records for real.
  const savedViolations = ctx.violations;
  ctx.violations = [];
  for (const [key, child] of Object.entries(node)) {
    if (key === 'where' || key === 'having') {
      facts = unionFacts(facts, predicateFacts(ctx, child));
    } else if (key === 'joins' && Array.isArray(child)) {
      for (const join of child) {
        if (!isRecord(join)) continue;
        const joinOccurrences: Occurrence[] = [];
        collectOccurrences(ctx, join.table, joinOccurrences);
        const onFacts = predicateFacts(ctx, join.on);
        const joinType = String(join.joinType ?? '');
        const joinedAliases = new Set(joinOccurrences.map((o) => o.alias));
        if (/inner|cross/i.test(joinType) || joinType === '') {
          facts = unionFacts(facts, onFacts);
        } else if (/left/i.test(joinType)) {
          // ON can scope the joined (nullable) side only.
          facts = unionFacts(facts, {
            qualified: new Set([...onFacts.qualified].filter((q) => joinedAliases.has(q))),
            unqualified: false,
            equiv: onFacts.equiv.filter(([a, b]) => joinedAliases.has(a) || joinedAliases.has(b)),
          });
        } else if (/right/i.test(joinType)) {
          facts = unionFacts(facts, {
            qualified: new Set([...onFacts.qualified].filter((q) => !joinedAliases.has(q))),
            unqualified: false,
            equiv: onFacts.equiv.filter(([a, b]) => joinedAliases.has(a) || joinedAliases.has(b)),
          });
        }
        // Full join: ON scopes neither side.
      }
    }
  }
  // An unqualified tenant_id in a single-tenant-table scope refers
  // to that table; qualify it so correlated fragments inherit it.
  const probeOccurrences: Occurrence[] = [];
  const savedDerived = ctx.derivedAliases;
  ctx.derivedAliases = new Set();
  for (const [key, child] of Object.entries(node)) {
    if (kind === 'InsertQueryNode' && key === 'columns') continue;
    collectOccurrences(ctx, child, probeOccurrences);
  }
  ctx.derivedAliases = savedDerived;
  ctx.violations = savedViolations;
  const probeTenant = probeOccurrences.filter((o) => ctx.tenantTables.has(o.table));
  if (facts.unqualified && probeTenant.length === 1) facts.qualified.add(probeTenant[0].alias);
  if (ctx.inheritedFacts) {
    facts = unionFacts(facts, { ...ctx.inheritedFacts, unqualified: facts.unqualified });
  }

  // Pass 2: collect occurrences with this scope's facts inherited by
  // nested structured subqueries and correlated raw fragments.
  const previousInherited = ctx.inheritedFacts;
  const previousDerived = ctx.derivedAliases;
  ctx.inheritedFacts = facts;
  ctx.derivedAliases = new Set();
  for (const [key, child] of Object.entries(node)) {
    if (kind === 'InsertQueryNode' && key === 'columns') continue;
    collectOccurrences(ctx, child, occurrences);
  }
  for (const alias of ctx.derivedAliases) facts.qualified.add(alias);
  ctx.inheritedFacts = previousInherited;
  ctx.derivedAliases = previousDerived;

  evaluateOccurrences(ctx, kind, occurrences, facts, insertScopedAlias);

  const tenantOccurrences = occurrences.filter((o) => ctx.tenantTables.has(o.table));
  const qualified = closeFacts(facts);
  const selections = Array.isArray(node.selections) ? node.selections : [];
  const projectsTenantId = selections.some((selection) => {
    const inner = isRecord(selection) ? selection.selection : undefined;
    if (!isRecord(inner)) return false;
    if (nodeKind(inner) === 'SelectAllNode') return true;
    if (refTenantQualifier(inner) !== undefined) return true;
    return nodeKind(inner) === 'AliasNode' && refTenantQualifier(inner.node) !== undefined;
  });
  return {
    tenantOccurrences: tenantOccurrences.length,
    allScoped: tenantOccurrences.every(
      (o) => qualified.has(o.alias) || (facts.unqualified && tenantOccurrences.length <= 1),
    ),
    projectsTenantId,
  };
}

// ---------------------------------------------------------------------------
// Raw SQL analysis
// ---------------------------------------------------------------------------

interface RawText {
  text: string;
  params: unknown[];
}

/** Reconstruct raw SQL; value params become __paramN__ marker tokens. */
function rawNodeSql(ctx: Ctx, node: Rec): RawText {
  const fragments = Array.isArray(node.sqlFragments) ? node.sqlFragments : [];
  const parameters = Array.isArray(node.parameters) ? node.parameters : [];
  const params: unknown[] = [];
  let text = '';
  for (let i = 0; i < fragments.length; i += 1) {
    text += typeof fragments[i] === 'string' ? fragments[i] : '';
    const param = parameters[i];
    if (param === undefined) continue;
    const kind = nodeKind(param);
    if (kind === 'RawNode' && isRecord(param)) {
      const inner = rawNodeSql(ctx, param);
      // Rebase inner param markers onto this list.
      text += ` ${inner.text.replace(/__param(\d+)__/g, (_m, n) => `__param${params.length + Number(n)}__`)} `;
      params.push(...inner.params);
    } else if (kind === 'ReferenceNode' && isRecord(param)) {
      const qualifier = isRecord(param.table) ? tableNodeName(param.table) : null;
      const column =
        isRecord(param.column) && isRecord(param.column.column) ? String(param.column.column.name ?? '') : '';
      text += ` ${qualifier ? `${qualifier}.` : ''}${column} `;
    } else if (kind === 'TableNode') {
      text += ` ${tableNodeName(param) ?? '?'} `;
    } else if (kind === 'IdentifierNode' && isRecord(param)) {
      text += ` ${String(param.name ?? '?')} `;
    } else if (kind === 'ColumnNode' && isRecord(param) && isRecord(param.column)) {
      text += ` ${String(param.column.name ?? '?')} `;
    } else if (kind === 'ValueNode' && isRecord(param)) {
      text += ` __param${params.length}__ `;
      params.push(param.value);
    } else if (kind.endsWith('QueryNode')) {
      analyzeNode(ctx, param);
      text += ' (?) ';
    } else if (Array.isArray(param)) {
      text += ' ? ';
    } else {
      text += ' ? ';
    }
  }
  return { text, params };
}

const RAW_KEYWORDS = new Set([
  'all',
  'and',
  'as',
  'asc',
  'between',
  'case',
  'cast',
  'conflict',
  'constraint',
  'cross',
  'default',
  'desc',
  'distinct',
  'do',
  'else',
  'end',
  'except',
  'exists',
  'fetch',
  'first',
  'for',
  'full',
  'group',
  'having',
  'in',
  'inner',
  'intersect',
  'is',
  'join',
  'last',
  'lateral',
  'left',
  'limit',
  'not',
  'nothing',
  'null',
  'nulls',
  'offset',
  'on',
  'only',
  'or',
  'order',
  'outer',
  'over',
  'partition',
  'primary',
  'references',
  'returning',
  'right',
  'select',
  'set',
  'then',
  'union',
  'using',
  'values',
  'when',
  'where',
  'window',
  'with',
]);

interface FrameFact {
  segment: number;
  branch: number;
  qualifier: string; // '' = unqualified
  equiv?: [string, string];
}

interface Frame {
  parent: Frame | null;
  unionGroup: number;
  occurrences: Occurrence[];
  facts: FrameFact[];
  segmentBranches: Map<number, number>;
  insertTable: string | null;
  insertColumns: string[];
  insertValuesOk: boolean | null;
  insertSelectChild: Frame | null;
  selectListHasTenantId: boolean;
  selectStar: boolean;
  derived: Array<{ alias: string; child: Frame }>;
  sawFrom: boolean;
  updateTenantViolation: boolean;
}

let nextUnionGroup = 1;
function newFrame(parent: Frame | null, unionGroup?: number): Frame {
  return {
    parent,
    unionGroup: unionGroup ?? nextUnionGroup++,
    occurrences: [],
    facts: [],
    segmentBranches: new Map(),
    insertTable: null,
    insertColumns: [],
    insertValuesOk: null,
    insertSelectChild: null,
    selectListHasTenantId: false,
    selectStar: false,
    derived: [],
    sawFrom: false,
    updateTenantViolation: false,
  };
}

function frameAllTenantScoped(ctx: Ctx, frame: Frame, seen: Set<Frame>): boolean {
  const tenantOccurrences = frame.occurrences.filter(
    (o) => ctx.tenantTables.has(o.table) && o.table !== frame.insertTable,
  );
  if (tenantOccurrences.length === 0) return false;
  const facts = frameGuaranteedFacts(ctx, frame, seen);
  const qualified = closeFacts(facts);
  return tenantOccurrences.every(
    (o) =>
      qualified.has(o.alias) ||
      (facts.unqualified && (ctx.statementTenantOccurrences ?? tenantOccurrences.length) <= 1),
  );
}

function frameGuaranteedFacts(ctx: Ctx, frame: Frame, seen: Set<Frame> = new Set()): Facts {
  const facts = emptyFacts();
  for (const fact of frame.facts) {
    const branches = frame.segmentBranches.get(fact.segment) ?? 1;
    const inAllBranches =
      branches === 1 ||
      frame.facts.some(
        (other) =>
          other.segment === fact.segment &&
          other.qualifier === fact.qualifier &&
          JSON.stringify(other.equiv ?? null) === JSON.stringify(fact.equiv ?? null) &&
          other.branch !== fact.branch,
      ) ||
      // Fact present in every branch (checked by counting distinct branches).
      new Set(
        frame.facts
          .filter(
            (other) =>
              other.segment === fact.segment &&
              other.qualifier === fact.qualifier &&
              JSON.stringify(other.equiv ?? null) === JSON.stringify(fact.equiv ?? null),
          )
          .map((other) => other.branch),
      ).size >= branches;
    if (!inAllBranches) continue;
    if (fact.equiv) facts.equiv.push(fact.equiv);
    else if (fact.qualifier) facts.qualified.add(fact.qualifier);
    else facts.unqualified = true;
  }
  const localTenant = frame.occurrences.filter((o) => ctx.tenantTables.has(o.table) && o.table !== frame.insertTable);
  if (facts.unqualified && localTenant.length === 1 && (ctx.statementTenantOccurrences ?? 1) <= 1)
    facts.qualified.add(localTenant[0].alias);
  // Derived tables (CTE / FROM subquery) that are fully scoped and
  // project tenant_id are scoped aliases in this frame.
  if (!seen.has(frame)) {
    seen.add(frame);
    for (const { alias, child } of frame.derived) {
      if ((child.selectListHasTenantId || child.selectStar) && frameAllTenantScoped(ctx, child, new Set(seen))) {
        facts.qualified.add(alias);
      }
    }
  }
  if (frame.parent) {
    const inherited = frameGuaranteedFacts(ctx, frame.parent, seen);
    // Inherited unqualified facts belong to the parent scope only.
    return unionFacts(facts, { ...inherited, unqualified: facts.unqualified });
  }
  return facts;
}

function evaluateFrame(ctx: Ctx, frame: Frame, statementTenantOccurrences: number): void {
  const facts = frameGuaranteedFacts(ctx, frame);
  let insertScopedAlias: string | null = null;
  if (frame.insertTable) {
    if (frame.insertValuesOk) insertScopedAlias = frame.insertTable;
    else if (
      frame.insertColumns.includes('tenant_id') &&
      frame.insertSelectChild &&
      (frame.insertSelectChild.selectListHasTenantId || frame.insertSelectChild.selectStar)
    ) {
      insertScopedAlias = frame.insertTable;
    }
    if (frame.updateTenantViolation) addViolation(ctx, 'RawNode', frame.insertTable);
  }
  evaluateOccurrences(ctx, 'RawNode', frame.occurrences, facts, insertScopedAlias, statementTenantOccurrences);
}

function analyzeRawSql(ctx: Ctx, raw: RawText): { facts: Facts; hasOccurrences: boolean } {
  const literals: string[] = [];
  const stripped = raw.text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\$[a-zA-Z_][a-zA-Z0-9_]*\$[\s\S]*?\$[a-zA-Z_][a-zA-Z0-9_]*\$/g, ' ? ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ? ')
    .replace(/'(?:[^']|'')*'/g, (match) => {
      literals.push(match.slice(1, -1).replace(/''/g, "'"));
      return ` __lit${literals.length - 1}__ `;
    })
    .replace(/"([^"]+)"/g, '$1');
  const tokens = stripped.toLowerCase().match(/[a-z_][a-z0-9_$]*|<>|!=|<=|>=|[(),.;=<>*]|\?/g) ?? [];

  const valueOfToken = (token: string | undefined): { known: boolean; value: unknown } => {
    if (!token) return { known: false, value: undefined };
    const param = token.match(/^__param(\d+)__$/);
    if (param) return { known: true, value: raw.params[Number(param[1])] };
    const lit = token.match(/^__lit(\d+)__$/);
    if (lit) return { known: true, value: literals[Number(lit[1])] };
    return { known: false, value: undefined };
  };

  const root = newFrame(null);
  // Correlated fragment inside a structured query: seed the outer
  // scope's guaranteed facts so x.tenant_id = outer.tenant_id scopes
  // x exactly when outer is guaranteed to be the session tenant.
  if (ctx.inheritedFacts) {
    root.segmentBranches.set(-1, 1);
    for (const qualifier of ctx.inheritedFacts.qualified) {
      root.facts.push({ segment: -1, branch: 0, qualifier });
    }
    for (const equiv of ctx.inheritedFacts.equiv) {
      root.facts.push({ segment: -1, branch: 0, qualifier: equiv[0], equiv });
    }
  }
  const frames: Frame[] = [root];
  const stack: Array<{ frame: Frame; depth: number; derivedParent?: Frame | null; caseDepth?: number }> = [
    { frame: root, depth: 0 },
  ];
  let depth = 0;
  let segment = 0;
  let predicate: { frame: Frame; depth: number; segment: number; branch: number } | null = null;
  // A table-less raw fragment inside a structured where (sql`tenant_id
  // = ${x}`) is itself a predicate segment.
  if (!tokens.some((t) => ['select', 'with', 'insert', 'update', 'delete', 'from'].includes(t))) {
    segment += 1;
    predicate = { frame: root, depth: 0, segment, branch: 0 };
    root.segmentBranches.set(segment, 1);
  }
  let fromDepth: number | null = null;
  let expectTable = false;
  let expectInsertColumns = false;
  let caseDepth = 0;
  let inUpdateSet = false;

  const currentFrame = () => stack[stack.length - 1].frame;

  const clauseEnd = new Set([
    'group',
    'order',
    'limit',
    'offset',
    'returning',
    'window',
    'fetch',
    'for',
    'values',
    'set',
  ]);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (token === '(') {
      depth += 1;
      if (expectInsertColumns) {
        const frame = currentFrame();
        let j = i + 1;
        let inner = 1;
        while (j < tokens.length && inner > 0) {
          if (tokens[j] === '(') inner += 1;
          else if (tokens[j] === ')') inner -= 1;
          else if (inner === 1 && /^[a-z_]/.test(tokens[j])) frame.insertColumns.push(tokens[j]);
          j += 1;
        }
        expectInsertColumns = false;
        i = j - 2;
        depth -= 1;
        continue;
      }
      if (next === 'select' || next === 'with') {
        const child = newFrame(currentFrame());
        frames.push(child);
        if (currentFrame().insertTable && !currentFrame().insertSelectChild) {
          currentFrame().insertSelectChild = child;
        }
        // CTE: name AS (SELECT ...) — the name is a derived alias in
        // the enclosing frame. FROM/JOIN (SELECT ...) alias follows
        // the closing paren and is captured on pop.
        if (prev === 'as' && tokens[i - 2] && /^[a-z_]/.test(tokens[i - 2])) {
          currentFrame().derived.push({ alias: tokens[i - 2], child });
        }
        stack.push({ frame: child, depth, derivedParent: expectTable ? currentFrame() : null, caseDepth });
        caseDepth = 0;
        predicate = null;
        expectTable = false;
      } else if (expectTable) {
        expectTable = false;
      }
      continue;
    }
    if (token === ')') {
      if (stack.length > 1 && stack[stack.length - 1].depth === depth) {
        const popped = stack.pop();
        caseDepth = popped?.caseDepth ?? 0;
        if (popped?.derivedParent) {
          const after = tokens[i + 1];
          const alias =
            after === 'as' && tokens[i + 2] && !RAW_KEYWORDS.has(tokens[i + 2])
              ? tokens[i + 2]
              : after && /^[a-z_]/.test(after) && !RAW_KEYWORDS.has(after)
                ? after
                : null;
          if (alias) popped.derivedParent.derived.push({ alias, child: popped.frame });
        }
        predicate = null;
      }
      depth = Math.max(0, depth - 1);
      if (predicate && depth < predicate.depth) predicate = null;
      if (fromDepth !== null && depth < fromDepth) fromDepth = null;
      continue;
    }
    if (token === ';') {
      predicate = null;
      fromDepth = null;
      expectTable = false;
      inUpdateSet = false;
      continue;
    }
    if (token === 'union' || token === 'intersect' || token === 'except') {
      // Sibling scope: replace the frame at this depth; predicates
      // from the finished branch never scope the next one.
      const finished = currentFrame();
      const sibling = newFrame(finished.parent, finished.unionGroup);
      frames.push(sibling);
      stack[stack.length - 1] = {
        frame: sibling,
        depth: stack[stack.length - 1].depth,
        caseDepth: stack[stack.length - 1].caseDepth,
      };
      caseDepth = 0;
      predicate = null;
      fromDepth = null;
      expectTable = false;
      continue;
    }
    if (token === ',') {
      if (fromDepth !== null && depth === fromDepth && !predicate) expectTable = true;
      continue;
    }
    if (token === '*' && !currentFrame().sawFrom && !predicate) currentFrame().selectStar = true;
    if (token === 'case') caseDepth += 1;
    if (token === 'end' && caseDepth > 0) caseDepth -= 1;

    // INSERT ... SELECT without parentheses around the select.
    if (token === 'select' && currentFrame().insertTable && !currentFrame().insertSelectChild && prev !== undefined) {
      const child = newFrame(currentFrame());
      frames.push(child);
      currentFrame().insertSelectChild = child;
      stack.push({ frame: child, depth: depth + 1, caseDepth });
      caseDepth = 0;
      // Fall through so the select list is scanned in the child.
    }

    if (token === 'where' || token === 'having' || token === 'on') {
      segment += 1;
      predicate = { frame: currentFrame(), depth, segment, branch: 0 };
      predicate.frame.segmentBranches.set(segment, 1);
      if (token === 'where' && fromDepth !== null && depth <= fromDepth) fromDepth = null;
      inUpdateSet = false;
      continue;
    }
    if (token === 'or' && predicate && depth === predicate.depth && caseDepth === 0) {
      predicate.branch += 1;
      predicate.frame.segmentBranches.set(predicate.segment, predicate.branch + 1);
      continue;
    }
    if (clauseEnd.has(token) && predicate && depth <= predicate.depth) predicate = null;
    if ((clauseEnd.has(token) || token === 'having') && fromDepth !== null && depth <= fromDepth) {
      fromDepth = null;
    }
    if (token === 'set' && prev !== undefined) inUpdateSet = true;
    if (token === 'values' && currentFrame().insertTable) {
      // Parse value tuples for the tenant_id position.
      const frame = currentFrame();
      const tenantIdx = frame.insertColumns.indexOf('tenant_id');
      if (tenantIdx >= 0) {
        let ok = true;
        let sawTuple = false;
        let j = i + 1;
        while (j < tokens.length) {
          if (tokens[j] !== '(') break;
          sawTuple = true;
          let inner = 1;
          let position = 0;
          let cellStart = j + 1;
          const cells: string[][] = [];
          let k = j + 1;
          while (k < tokens.length && inner > 0) {
            if (tokens[k] === '(') inner += 1;
            else if (tokens[k] === ')') {
              inner -= 1;
              if (inner === 0) cells.push(tokens.slice(cellStart, k));
            } else if (tokens[k] === ',' && inner === 1) {
              cells.push(tokens.slice(cellStart, k));
              cellStart = k + 1;
              position += 1;
            }
            k += 1;
          }
          const cell = cells[tenantIdx] ?? [];
          const valueToken = cell.find((t) => /^__(param|lit)\d+__$/.test(t));
          const { known, value } = valueOfToken(valueToken);
          if (!known || !valueProvesScope(ctx, value)) ok = false;
          j = k;
          if (tokens[j] === ',') {
            j += 1;
            continue;
          }
          break;
        }
        frame.insertValuesOk = sawTuple && ok;
      }
      continue;
    }

    // tenant_id references.
    if (token === 'tenant_id' && next !== '.') {
      const frame = currentFrame();
      if (!frame.sawFrom && !predicate && !inUpdateSet) frame.selectListHasTenantId = true;
      const qualifier = prev === '.' ? tokens[i - 2] : undefined;
      const qualifiedName = qualifier && /^[a-z_]/.test(qualifier) ? qualifier : '';
      const negated = prev === 'not' || tokens[i - 2] === 'not' || tokens[i - 3] === 'not';
      // tenant_id = <value|other.tenant_id> (either operand order).
      const checkEquality = (operatorAt: number, otherAt: number): void => {
        if (tokens[operatorAt] !== '=') return;
        if (tokens[otherAt + 1] === 'is') return; // = x is false / is not true
        const other = tokens[otherAt];
        if (other && tokens[otherAt + 1] === '.' && tokens[otherAt + 2] === 'tenant_id') {
          if (predicate && caseDepth === 0 && !negated && qualifiedName) {
            predicate.frame.facts.push({
              segment: predicate.segment,
              branch: predicate.branch,
              qualifier: qualifiedName,
              equiv: [qualifiedName, other],
            });
          }
          return;
        }
        const { known, value } = valueOfToken(other);
        if (!known || !valueProvesScope(ctx, value)) return;
        if (inUpdateSet && frame.insertTable) return; // set tenant_id = session is fine
        if (predicate && caseDepth === 0 && !negated) {
          predicate.frame.facts.push({
            segment: predicate.segment,
            branch: predicate.branch,
            qualifier: qualifiedName,
          });
        }
      };
      // Forward: tenant_id = X ; backward handled when X precedes.
      checkEquality(i + 1, i + 2);
      if (prev === '=') {
        // X = tenant_id — value is two tokens back (or a qualified ref).
        const before = tokens[i - 2];
        if (before && tokens[i - 1] === '=') {
          const { known, value } = valueOfToken(before);
          if (known && valueProvesScope(ctx, value) && predicate && caseDepth === 0 && !negated) {
            predicate.frame.facts.push({
              segment: predicate.segment,
              branch: predicate.branch,
              qualifier: qualifiedName,
            });
          }
        }
      }
      // tenant_id in (<single session value>)
      if (next === 'in' && tokens[i + 2] === '(' && predicate && caseDepth === 0 && !negated) {
        const { known, value } = valueOfToken(tokens[i + 3]);
        if (known && valueProvesScope(ctx, value) && tokens[i + 4] === ')') {
          predicate.frame.facts.push({
            segment: predicate.segment,
            branch: predicate.branch,
            qualifier: qualifiedName,
          });
        }
      }
      // UPDATE ... SET tenant_id = <other> moves rows across tenants.
      if (inUpdateSet && next === '=') {
        const { known, value } = valueOfToken(tokens[i + 2]);
        if (!known || !valueProvesScope(ctx, value)) {
          frame.updateTenantViolation = true;
          if (!frame.insertTable && frame.occurrences.length) {
            frame.insertTable = frame.occurrences[0].table;
          }
        }
      }
      continue;
    }

    const isTableIntroducer =
      token === 'from' ||
      token === 'join' ||
      token === 'into' ||
      token === 'using' ||
      (token === 'update' && (prev === undefined || prev === ';' || prev === '(' || prev === ')'));
    if (isTableIntroducer) {
      expectTable = true;
      predicate = null;
      if (token === 'from') {
        fromDepth = depth;
        currentFrame().sawFrom = true;
      }
      if (token === 'join') fromDepth = depth;
      continue;
    }

    if (expectTable) {
      if (token === 'lateral' || token === 'only') continue;
      if (RAW_KEYWORDS.has(token)) {
        expectTable = false;
        continue;
      }
      let table = token;
      let cursor = i;
      if (next === '.' && tokens[i + 2] && /^[a-z_]/.test(tokens[i + 2])) {
        table = tokens[i + 2];
        cursor = i + 2;
      }
      let alias = table;
      const after = tokens[cursor + 1];
      if (after === 'as' && tokens[cursor + 2] && !RAW_KEYWORDS.has(tokens[cursor + 2])) {
        alias = tokens[cursor + 2];
        i = cursor + 2;
      } else if (after && /^[a-z_]/.test(after) && !RAW_KEYWORDS.has(after)) {
        alias = after;
        i = cursor + 1;
      } else {
        i = cursor;
      }
      const frame = currentFrame();
      frame.occurrences.push({ table, alias });
      if (prev === 'into' || tokens[i - 1] === 'into' || prev === 'update') {
        frame.insertTable = table;
        expectInsertColumns = prev === 'into' || tokens[i - 1] === 'into';
      }
      expectTable = false;
      continue;
    }
  }

  let hasOccurrences = false;
  for (const frame of frames) {
    if (frame.occurrences.length) hasOccurrences = true;
    // Union siblings are independent scopes: unqualified tenant_id in
    // one branch is judged against that branch plus non-union frames.
    const statementTenantOccurrences = frames
      .filter((f) => f === frame || f.unionGroup !== frame.unionGroup)
      .reduce(
        (sum, f) =>
          sum + f.occurrences.filter((o) => ctx.tenantTables.has(o.table) && o.table !== f.insertTable).length,
        0,
      );
    ctx.statementTenantOccurrences = statementTenantOccurrences;
    evaluateFrame(ctx, frame, statementTenantOccurrences);
  }
  ctx.statementTenantOccurrences = frames.reduce(
    (sum, f) => sum + f.occurrences.filter((o) => ctx.tenantTables.has(o.table) && o.table !== f.insertTable).length,
    0,
  );
  return { facts: frameGuaranteedFacts(ctx, root), hasOccurrences };
}

export function findTenantGuardViolationsIn(
  node: unknown,
  tenantTables: ReadonlySet<string>,
  sessionTenantId: string,
): TenantGuardViolation[] {
  const ctx: Ctx = { tenantTables, sessionTenantId, violations: [] };
  analyzeNode(ctx, node);
  return ctx.violations;
}
