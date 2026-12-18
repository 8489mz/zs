/*
 * New file: frontend/src/features/delivery-reps/components/fleet-vehicles/fleet-ledgers.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-FLEET-EMPTY-VEHICLE-GUIDE, P6 —
 * supervisor-sweep bug 8, live trial emad 2026-12-02): the
 * "+ تسجيل غيار زيت لسيارة" and "+ تسجيل تفويل وقود لسيارة" buttons
 * did `const firstVeh = vehicles[0]; if (firstVeh) { ...open modal }`
 * with no else — on an empty fleet (van creation was blocked, so
 * emad had no vehicles at all) the click silently did nothing and
 * both buttons looked dead. They now warn and point at the vehicles
 * tab instead of silence.
 *
 * WHAT IS DRIVEN (real ledger components, mocked toast): the two
 * buttons with an empty fleet and with one vehicle.
 * - Case 1: oil ledger, no vehicles -> toast.warning with the
 *   register-first message, the maintenance modal is NOT opened.
 * - Case 2: fuel ledger, no vehicles -> same.
 * - Case 3: oil ledger, one vehicle -> the modal opens for that
 *   vehicle and no warning fires (the else-branch does not break
 *   the happy path).
 *
 * NOT DRIVEN: the maintenance modal itself (out of scope — the
 * buttons being dead was the blocker).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FleetOilLedger } from './fleet-oil-ledger';
import { FleetFuelLedger } from './fleet-fuel-ledger';

const { mockToastWarning } = vi.hoisted(() => ({
  mockToastWarning: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: mockToastWarning, info: vi.fn() },
  systemConfirm: vi.fn().mockResolvedValue(true),
}));

const oneVehicle: any = { id: 1, plateNumber: 'ABC-1234', modelName: 'Hiace', status: 'available' };

describe('fleet ledgers with no vehicles', () => {
  it('oil button warns to register a vehicle first instead of doing nothing', () => {
    const setVehicle = vi.fn();
    const setOpen = vi.fn();
    render(
      <FleetOilLedger
        allOilChanges={[]}
        vehicles={[]}
        setMaintenanceVehicle={setVehicle}
        setIsMaintenanceOpen={setOpen}
        isOilLoading={false}
      />,
    );
    fireEvent.click(screen.getByText('+ تسجيل غيار زيت لسيارة'));
    expect(mockToastWarning).toHaveBeenCalledWith('لا توجد مركبات مسجلة بعد — سجل مركبة أولاً من تبويب المركبات');
    expect(setVehicle).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();
  });

  it('fuel button warns to register a vehicle first instead of doing nothing', () => {
    const setVehicle = vi.fn();
    const setOpen = vi.fn();
    render(
      <FleetFuelLedger
        allFuelLogs={[]}
        vehicles={[]}
        setMaintenanceVehicle={setVehicle}
        setIsMaintenanceOpen={setOpen}
        isFuelLoading={false}
      />,
    );
    fireEvent.click(screen.getByText('+ تسجيل تفويل وقود لسيارة'));
    expect(mockToastWarning).toHaveBeenCalledWith('لا توجد مركبات مسجلة بعد — سجل مركبة أولاً من تبويب المركبات');
    expect(setVehicle).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();
  });

  it('oil button still opens the modal for the first vehicle when one exists', () => {
    const setVehicle = vi.fn();
    const setOpen = vi.fn();
    render(
      <FleetOilLedger
        allOilChanges={[]}
        vehicles={[oneVehicle]}
        setMaintenanceVehicle={setVehicle}
        setIsMaintenanceOpen={setOpen}
        isOilLoading={false}
      />,
    );
    fireEvent.click(screen.getByText('+ تسجيل غيار زيت لسيارة'));
    expect(setVehicle).toHaveBeenCalledWith(oneVehicle);
    expect(setOpen).toHaveBeenCalledWith(true);
    expect(mockToastWarning).not.toHaveBeenCalled();
  });
});
