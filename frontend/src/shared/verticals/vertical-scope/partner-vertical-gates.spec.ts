import { describe, expect, it } from 'vitest';
import { resolvePartnerVerticalGates } from './partner-vertical-gates';

describe('resolvePartnerVerticalGates (strict vertical isolation)', () => {
  it('hides import, maritime, contracting, and CRM fields on wholesale_van even when stale importModuleEnabled=true', () => {
    const gates = resolvePartnerVerticalGates(
      { activityType: 'wholesale_van', features: ['deliveryReps', 'sales', 'purchases', 'suppliers', 'customers'] },
      { businessIndustry: 'wholesale_van', importModuleEnabled: true, maritimeFreightModuleEnabled: true, contractingModuleEnabled: true },
    );

    expect(gates.vertical).toBe('wholesale_van');
    expect(gates.showImportFields).toBe(false);
    expect(gates.showMaritimeFields).toBe(false);
    expect(gates.showContractingFields).toBe(false);
    expect(gates.showDistributionFields).toBe(true);
    expect(gates.showCrmLink).toBe(false);
  });

  it('enables import fields on import_export vertical while isolating maritime/contracting/distribution', () => {
    const gates = resolvePartnerVerticalGates(
      { activityType: 'import_export', features: ['import', 'suppliers', 'customers'] },
      { businessIndustry: 'import_export', importModuleEnabled: true },
    );

    expect(gates.vertical).toBe('import_export');
    expect(gates.showImportFields).toBe(true);
    expect(gates.showMaritimeFields).toBe(false);
    expect(gates.showContractingFields).toBe(false);
    expect(gates.showDistributionFields).toBe(false);
  });

  it('enables maritime fields only on maritime vertical or retail with explicit maritime entitlement', () => {
    const maritime = resolvePartnerVerticalGates(
      { activityType: 'maritime_freight', features: ['maritime_freight', 'customers'] },
      { businessIndustry: 'maritime_freight', maritimeFreightModuleEnabled: true },
    );
    expect(maritime.showMaritimeFields).toBe(true);
    expect(maritime.showImportFields).toBe(false);
    expect(maritime.showDistributionFields).toBe(false);

    const retailPlain = resolvePartnerVerticalGates(
      { activityType: 'retail_general', features: ['pos', 'sales', 'customers'] },
      { businessIndustry: 'retail_general' },
    );
    expect(retailPlain.showMaritimeFields).toBe(false);
    expect(retailPlain.showImportFields).toBe(false);
    expect(retailPlain.showContractingFields).toBe(false);
    expect(retailPlain.showDistributionFields).toBe(false);
  });

  it('enables contracting fields on contracting vertical without leaking maritime or import', () => {
    const gates = resolvePartnerVerticalGates(
      { activityType: 'contracting', features: ['contracting', 'customers', 'suppliers'] },
      { businessIndustry: 'contracting', contractingModuleEnabled: true, importModuleEnabled: true },
    );

    expect(gates.vertical).toBe('contracting');
    expect(gates.showContractingFields).toBe(true);
    expect(gates.showMaritimeFields).toBe(false);
    expect(gates.showImportFields).toBe(false);
    expect(gates.showDistributionFields).toBe(false);
  });
});
