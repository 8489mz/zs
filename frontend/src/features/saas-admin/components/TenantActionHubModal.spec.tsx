/*
 * Pins the Neon tenant-actions redesign on TenantActionHubModal:
 * - Two routine tabs only: subscription/billing (merged manage entry,
 *   payments/receipts, extend-trial for trial tenants only) and
 *   account/support (details, export backup, reset password immediately
 *   followed by WhatsApp share, suspend/reactivate, unlock only when the
 *   owner is actually locked).
 * - Danger zone is a red accordion, collapsed by default, holding demo
 *   seed (trial only), import, slug, factory reset and archive.
 * - No routine action is duplicated across sections.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SaasTenantRow } from '../api/saas-admin.api';
import { TenantActionHubModal } from './TenantActionHubModal';

function tenant(overrides: Partial<SaasTenantRow> = {}): SaasTenantRow {
  return {
    id: 'tenant-1',
    slug: 'al-noor',
    businessName: 'متجر النور',
    ownerName: 'أحمد',
    ownerPhone: '01000000000',
    ownerEmail: '',
    activityType: 'supermarket',
    status: 'active',
    trialStartsAt: null,
    trialEndsAt: null,
    activatedAt: null,
    createdAt: null,
    updatedAt: null,
    trialDaysRemaining: null,
    usersCount: 1,
    activeUsersCount: 1,
    ownerLocked: false,
    ownerIsActive: true,
    ownerUsername: 'ahmed',
    planName: null,
    planId: null,
    extraFeatures: [],
    subscriptionStatus: null,
    subscriptionEndDate: null,
    graceEndDate: null,
    ...overrides,
  };
}

function renderHub(overrides: Partial<SaasTenantRow> = {}) {
  const callbacks = {
    onClose: vi.fn(),
    onImpersonate: vi.fn(),
    onShowDetails: vi.fn(),
    onShowSubscriptions: vi.fn(),
    onShareWelcome: vi.fn(),
    onUpgrade: vi.fn(),
    onUpdatePlan: vi.fn(),
    onRenew: vi.fn(),
    onRecordPayment: vi.fn(),
    onExtendTrial: vi.fn(),
    onEditSlug: vi.fn(),
    onResetPassword: vi.fn(),
    onUnlockOwner: vi.fn(),
    onSuspend: vi.fn(),
    onExpire: vi.fn(),
    onDelete: vi.fn(),
    onArchive: vi.fn(),
    onExportPackage: vi.fn(),
    onSeedDemo: vi.fn(),
    onWipeData: vi.fn(),
    onImportPackage: vi.fn(),
  };
  render(<TenantActionHubModal tenant={tenant(overrides)} platformTenantId="zs" currentTenantId="zs" {...callbacks} />);
  return callbacks;
}

function openDangerZone() {
  fireEvent.click(screen.getByRole('button', { name: /منطقة الخطر/ }));
}

describe('TenantActionHubModal (Neon tenant actions redesign)', () => {
  it('shows billing and account tabs, with billing selected by default', () => {
    renderHub();

    const billingTab = screen.getByRole('tab', { name: 'الاشتراك والفوترة' });
    const accountTab = screen.getByRole('tab', { name: 'الحساب والدعم' });
    expect(billingTab).toHaveAttribute('aria-selected', 'true');
    expect(accountTab).toHaveAttribute('aria-selected', 'false');

    // Merged subscription/plan entry + payments/receipts, each exactly once.
    expect(screen.getAllByText('إدارة الاشتراك والباقة')).toHaveLength(1);
    expect(screen.getAllByText('سجل الاشتراكات والإيصالات')).toHaveLength(1);
    expect(screen.getAllByText('تسجيل دفعة مالية')).toHaveLength(1);
    // Account/support actions are not rendered until their tab is opened,
    // and routine duplicates (renew/plan/share/slug) do not reappear.
    expect(screen.queryByText('إعادة تعيين كلمة المرور')).not.toBeInTheDocument();
    expect(screen.queryByText('مشاركة الدخول عبر واتساب')).not.toBeInTheDocument();
    expect(screen.queryByText('تعديل معرّف النسخة (Slug)')).not.toBeInTheDocument();
    expect(screen.queryByText('تجديد الاشتراك')).not.toBeInTheDocument();
  });

  it('routes the merged manage entry to onUpdatePlan for an active tenant', () => {
    const callbacks = renderHub({ status: 'active' });

    fireEvent.click(screen.getByText('إدارة الاشتراك والباقة'));

    expect(callbacks.onUpdatePlan).toHaveBeenCalledTimes(1);
    expect(callbacks.onRenew).not.toHaveBeenCalled();
  });

  it('routes the merged manage entry to onRenew for an expired tenant', () => {
    const callbacks = renderHub({ status: 'expired' });

    fireEvent.click(screen.getByText('إدارة الاشتراك والباقة'));

    expect(callbacks.onRenew).toHaveBeenCalledTimes(1);
    expect(callbacks.onUpdatePlan).not.toHaveBeenCalled();
  });

  it('shows extend-trial only for trial tenants', () => {
    renderHub({ status: 'active' });
    expect(screen.queryByText('تمديد التجربة (+7 أيام)')).not.toBeInTheDocument();
  });

  it('shows extend-trial in billing for a trial tenant', () => {
    const callbacks = renderHub({ status: 'trial' });

    fireEvent.click(screen.getByText('تمديد التجربة (+7 أيام)'));

    expect(callbacks.onExtendTrial).toHaveBeenCalledWith('tenant-1');
  });

  it('keeps reset password and WhatsApp share adjacent in account/support', () => {
    renderHub();
    fireEvent.click(screen.getByRole('tab', { name: 'الحساب والدعم' }));

    expect(screen.getByText('سجل النشاط والتفاصيل')).toBeInTheDocument();
    expect(screen.getByText('تصدير نسخة احتياطية (.zsbak)')).toBeInTheDocument();
    expect(screen.getByText('إيقاف النسخة مؤقتاً')).toBeInTheDocument();

    const buttons = screen.getAllByRole('button');
    const resetIndex = buttons.findIndex((b) => b.textContent?.includes('إعادة تعيين كلمة المرور'));
    const shareIndex = buttons.findIndex((b) => b.textContent?.includes('مشاركة الدخول عبر واتساب'));
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(shareIndex).toBe(resetIndex + 1);
  });

  it('hides unlock-owner unless the owner is locked', () => {
    renderHub({ ownerLocked: false });
    fireEvent.click(screen.getByRole('tab', { name: 'الحساب والدعم' }));

    expect(screen.queryByText('فك قفل حساب المالك')).not.toBeInTheDocument();
  });

  it('shows unlock-owner only when tenant.ownerLocked', () => {
    const callbacks = renderHub({ ownerLocked: true });
    fireEvent.click(screen.getByRole('tab', { name: 'الحساب والدعم' }));

    fireEvent.click(screen.getByText('فك قفل حساب المالك'));

    expect(callbacks.onUnlockOwner).toHaveBeenCalledWith('tenant-1');
  });

  it('passes the chosen suspend reason to onSuspend', () => {
    const callbacks = renderHub({ status: 'active' });
    fireEvent.click(screen.getByRole('tab', { name: 'الحساب والدعم' }));

    fireEvent.change(screen.getByLabelText(/سبب الإيقاف/), { target: { value: 'customer_request' } });
    fireEvent.click(screen.getByText('إيقاف النسخة مؤقتاً'));

    expect(callbacks.onSuspend).toHaveBeenCalledWith('tenant-1', 'customer_request');
  });

  it('offers reactivate instead of suspend for a suspended tenant', () => {
    const callbacks = renderHub({ status: 'suspended' });
    fireEvent.click(screen.getByRole('tab', { name: 'الحساب والدعم' }));

    expect(screen.queryByText('إيقاف النسخة مؤقتاً')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('إعادة تفعيل النسخة'));
    expect(callbacks.onUpgrade).toHaveBeenCalledTimes(1);
  });

  it('keeps the danger zone collapsed by default', () => {
    renderHub();

    const toggle = screen.getByRole('button', { name: /منطقة الخطر/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('أرشفة النسخة')).not.toBeInTheDocument();
    expect(screen.queryByText('تصفير قاعدة البيانات (Factory Reset)')).not.toBeInTheDocument();
    expect(screen.queryByText('تعديل معرّف النسخة (Slug)')).not.toBeInTheDocument();
    expect(screen.queryByText('استيراد حزمة بيانات (.zsbak)')).not.toBeInTheDocument();

    openDangerZone();

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('أرشفة النسخة')).toBeInTheDocument();
    expect(screen.getByText('تصفير قاعدة البيانات (Factory Reset)')).toBeInTheDocument();
    expect(screen.getByText('تعديل معرّف النسخة (Slug)')).toBeInTheDocument();
    expect(screen.getByText('استيراد حزمة بيانات (.zsbak)')).toBeInTheDocument();
  });

  it('hides demo seed for an active tenant even inside the danger zone', () => {
    renderHub({ status: 'active' });
    openDangerZone();

    expect(screen.queryByText('سكب بيانات تجريبية')).not.toBeInTheDocument();
  });

  it('shows demo seed inside the danger zone only for a trial tenant', () => {
    const callbacks = renderHub({ status: 'trial' });
    openDangerZone();

    fireEvent.click(screen.getByText('سكب بيانات تجريبية'));

    expect(callbacks.onSeedDemo).toHaveBeenCalledTimes(1);
  });

  it('shows permanent delete instead of archive for an archived tenant', () => {
    const callbacks = renderHub({ status: 'suspended', archived: true });
    openDangerZone();

    expect(screen.queryByText('أرشفة النسخة')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('حذف نهائي'));
    expect(callbacks.onArchive).toHaveBeenCalledTimes(1);
  });

  it('routes archive through onArchive from the danger zone', () => {
    const callbacks = renderHub();
    openDangerZone();

    fireEvent.click(screen.getByText('أرشفة النسخة'));

    expect(callbacks.onArchive).toHaveBeenCalledTimes(1);
    expect(callbacks.onDelete).not.toHaveBeenCalled();
  });
});
