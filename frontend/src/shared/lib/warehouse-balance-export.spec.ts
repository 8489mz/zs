import { describe, expect, it } from 'vitest';
import {
  buildWarehouseBalanceExcelRows,
  groupWarehouseBalances,
  type WarehouseBalanceRow,
} from './warehouse-balance-export';

const rows: WarehouseBalanceRow[] = [
  {
    name: 'صنف أ',
    category: 'قسم ١',
    supplier: 'مورد ١',
    costPrice: 10,
    minStock: 7,
    stock: 12,
    unassignedQty: 2,
    locations: [
      { locationId: '1', locationName: 'مخزن بدر', qty: 7 },
      { locationId: '2', locationName: 'مخزن الجيزة', qty: 3 },
      { locationId: '3', locationName: 'مخزن فارغ', qty: 0 },
    ],
  },
  {
    name: 'صنف صفري',
    category: 'قسم ١',
    supplier: '',
    costPrice: 5,
    stock: 0,
    unassignedQty: 0,
    locations: [{ locationId: '1', locationName: 'مخزن بدر', qty: 0 }],
  },
  {
    name: 'صنف ب',
    category: 'قسم ٢',
    supplier: 'مورد ٢',
    costPrice: 4,
    minStock: 3,
    stock: 5,
    locations: [{ locationId: '1', locationName: 'مخزن بدر', qty: 5 }],
  },
  {
    name: 'صنف غير مخصص فقط',
    category: '',
    supplier: '',
    costPrice: 2,
    stock: 4,
    locations: [],
  },
];

describe('groupWarehouseBalances', () => {
  it('all warehouses: groups by warehouse with headline totals and excludes zero balances', () => {
    const groups = groupWarehouseBalances(rows);
    expect(groups.map((g) => g.locationName)).toEqual(['مخزن الجيزة', 'مخزن بدر', 'مخزون غير مخصص']);
    const badr = groups[1];
    expect(badr.headline).toBe('مخزن بدر — رصيده 12');
    expect(badr.totalQty).toBe(12);
    expect(badr.totalCost).toBe(90);
    expect(badr.items.map((i) => [i.name, i.qty])).toEqual([
      ['صنف أ', 7],
      ['صنف ب', 5],
    ]);
    expect(groups.flatMap((g) => g.items.map((i) => i.name))).not.toContain('صنف صفري');
  });

  it('unassigned stock is explicit, never dropped or attributed to a warehouse', () => {
    const groups = groupWarehouseBalances(rows);
    const unassigned = groups[groups.length - 1];
    expect(unassigned.locationId).toBe('');
    expect(unassigned.totalQty).toBe(6);
    expect(unassigned.items.map((i) => [i.name, i.qty])).toEqual([
      ['صنف أ', 2],
      ['صنف غير مخصص فقط', 4],
    ]);
  });

  it('specific warehouse: only that warehouse balance, no zero items, no unassigned', () => {
    const groups = groupWarehouseBalances(rows, { locationId: '2', locationName: 'مخزن الجيزة' });
    expect(groups).toHaveLength(1);
    expect(groups[0].headline).toBe('مخزن الجيزة — رصيده 3');
    expect(groups[0].items.map((i) => [i.name, i.qty])).toEqual([['صنف أ', 3]]);
  });

  it('specific empty warehouse yields one headline group with no items', () => {
    const groups = groupWarehouseBalances(rows, { locationId: '3', locationName: 'مخزن فارغ' });
    expect(groups).toHaveLength(1);
    expect(groups[0].totalQty).toBe(0);
    expect(groups[0].items).toEqual([]);
  });

  it('short mode specific warehouse: zero and at-minimum included, above-minimum excluded', () => {
    const groups = groupWarehouseBalances(rows, { locationId: '1', locationName: 'مخزن بدر', mode: 'short' });
    expect(groups).toHaveLength(1);
    expect(groups[0].headline).toContain('ناقص');
    expect(groups[0].items.map((i) => [i.name, i.qty])).toEqual([
      ['صنف أ', 7],
      ['صنف صفري', 0],
    ]);
  });

  it('short mode all warehouses: grouped per warehouse, balance mode still excludes zero', () => {
    const shortGroups = groupWarehouseBalances(rows, { mode: 'short' });
    expect(shortGroups.map((g) => g.locationName)).toEqual(['مخزن الجيزة', 'مخزن بدر', 'مخزن فارغ']);
    expect(shortGroups[0].items.map((i) => [i.name, i.qty])).toEqual([['صنف أ', 3]]);
    const balanceGroups = groupWarehouseBalances(rows, { mode: 'balance' });
    expect(balanceGroups.flatMap((g) => g.items.map((i) => i.name))).not.toContain('صنف صفري');
  });

  it('excel rows carry a headline row per warehouse before its items', () => {
    const excelRows = buildWarehouseBalanceExcelRows(groupWarehouseBalances(rows, { locationId: '1', locationName: 'مخزن بدر' }));
    expect(excelRows[0][0]).toBe('مخزن بدر — رصيده 12');
    expect(excelRows.slice(1).map((r) => r[0])).toEqual(['صنف أ', 'صنف ب']);
    expect(excelRows.slice(1).map((r) => r[1])).toEqual([7, 5]);
  });
});
