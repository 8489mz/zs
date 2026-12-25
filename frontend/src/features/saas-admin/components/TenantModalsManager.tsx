import { useTranslation } from 'react-i18next';
import React from 'react';
import { CreateTrialTenantModal } from './CreateTrialTenantModal';
import { ResetTenantPasswordModal } from './ResetTenantPasswordModal';
import { UpgradeTenantModal } from './UpgradeTenantModal';
import { RenewTenantModal } from './RenewTenantModal';
import { RecordPaymentModal } from './RecordPaymentModal';
import { TenantDetailsModal } from './TenantDetailsModal';
import { UpdateTenantPlanModal } from './UpdateTenantPlanModal';
import { TenantSubscriptionsModal } from './TenantSubscriptionsModal';
import { TenantWelcomeShareModal } from './TenantWelcomeShareModal';
import { TenantActionHubModal, TENANT_SUSPEND_REASONS } from './TenantActionHubModal';
import { EditTenantSlugModal } from './EditTenantSlugModal';
import { SeedTenantDemoModal } from './SeedTenantDemoModal';
import { WipeTenantDataModal } from './WipeTenantDataModal';
import { DeleteTenantModal } from './DeleteTenantModal';
import { PermanentDeleteTenantModal } from './PermanentDeleteTenantModal';
import { ImportTenantPackageModal } from './ImportTenantPackageModal';
import { systemConfirm } from '@/shared/components/system-alert';
import { useSaasTenants } from '../hooks/useSaasTenants';

type UseSaasTenantsReturn = ReturnType<typeof useSaasTenants>;

interface TenantModalsManagerProps {
  vm: UseSaasTenantsReturn;
}

export const TenantModalsManager: React.FC<TenantModalsManagerProps> = ({ vm }) => {
  const { t } = useTranslation();
  return (
    <>
      <CreateTrialTenantModal
        open={vm.isCreateOpen}
        onClose={() => vm.setIsCreateOpen(false)}
        featurePlans={vm.featurePlans}
        onShareWelcome={(data) => vm.setWelcomeShareTenant(data)}
        onSuccessFeedback={(msg) => vm.setFeedback(msg)}
      />

      <ResetTenantPasswordModal
        tenant={vm.resetTenant}
        password={vm.resetPassword}
        onChangePassword={vm.setResetPassword}
        onClose={() => vm.setResetTenant(null)}
        onSubmit={() => {
          if (vm.resetTenant) {
            vm.resetOwnerPasswordMutation.mutate({
              tenantId: vm.resetTenant.id,
              tenantName: vm.resetTenant.name,
              newPassword: vm.resetPassword,
            });
            vm.setResetTenant(null);
          }
        }}
        isPending={vm.resetOwnerPasswordMutation.isPending}
      />

      <UpgradeTenantModal
        tenant={vm.upgradeTenant}
        onClose={() => vm.setUpgradeTenant(null)}
        plans={vm.plans}
        planId={vm.upgradePlanId}
        onChangePlanId={vm.setUpgradePlanId}
        duration={vm.upgradeDuration}
        onChangeDuration={vm.setUpgradeDuration}
        paymentAmount={vm.upgradePaymentAmount}
        onChangePaymentAmount={vm.setUpgradePaymentAmount}
        paymentMethod={vm.upgradePaymentMethod}
        onChangePaymentMethod={vm.setUpgradePaymentMethod}
        onSubmit={() => {
          if (vm.upgradeTenant) {
            vm.tenantActionMutation.mutate({
              action: 'activate',
              tenantId: vm.upgradeTenant.id,
              durationMonths: vm.upgradeDuration,
              planId: vm.upgradePlanId || undefined,
              paymentAmount: vm.upgradePaymentAmount ? Number(vm.upgradePaymentAmount) : undefined,
              paymentMethod: vm.upgradePaymentMethod,
            });
            vm.setUpgradeTenant(null);
          }
        }}
        isPending={vm.tenantActionMutation.isPending}
      />

      <RenewTenantModal
        tenant={vm.renewTenant}
        onClose={() => vm.setRenewTenant(null)}
        plans={vm.plans}
        planId={vm.renewPlanId}
        onChangePlanId={vm.setRenewPlanId}
        duration={vm.renewDuration}
        onChangeDuration={vm.setRenewDuration}
        paymentAmount={vm.renewPaymentAmount}
        onChangePaymentAmount={vm.setRenewPaymentAmount}
        paymentMethod={vm.renewPaymentMethod}
        onChangePaymentMethod={vm.setRenewPaymentMethod}
        onSubmit={() => {
          if (vm.renewTenant) {
            vm.renewMutation.mutate({
              tenantId: vm.renewTenant.id,
              durationMonths: vm.renewDuration,
              planId: Number(vm.renewPlanId),
              paymentAmount: vm.renewPaymentAmount ? Number(vm.renewPaymentAmount) : undefined,
              paymentMethod: vm.renewPaymentMethod,
            });
            vm.setRenewTenant(null);
          }
        }}
        isPending={vm.renewMutation.isPending}
      />

      <RecordPaymentModal
        tenant={vm.recordPaymentTenant}
        onClose={() => vm.setRecordPaymentTenant(null)}
        amount={vm.paymentAmount}
        onChangeAmount={vm.setPaymentAmount}
        currency={vm.paymentCurrency}
        onChangeCurrency={vm.setPaymentCurrency}
        method={vm.paymentMethod}
        onChangeMethod={vm.setPaymentMethod}
        reference={vm.paymentReference}
        onChangeReference={vm.setPaymentReference}
        onSubmit={() => {
          if (vm.recordPaymentTenant) {
            vm.recordPaymentMutation.mutate({
              tenantId: vm.recordPaymentTenant.id,
              amount: Number(vm.paymentAmount),
              currency: vm.paymentCurrency,
              method: vm.paymentMethod,
              reference: vm.paymentReference,
            });
            vm.setRecordPaymentTenant(null);
          }
        }}
        isPending={vm.recordPaymentMutation.isPending}
      />

      {vm.detailsTenantId && (
        <TenantDetailsModal
          tenantId={vm.detailsTenantId}
          onClose={() => vm.setDetailsTenantId(null)}
        />
      )}

      {vm.updatePlanTenant && (
        <UpdateTenantPlanModal
          tenant={vm.updatePlanTenant}
          onClose={() => vm.setUpdatePlanTenant(null)}
          onSuccess={(msg) => {
            vm.setFeedback(msg);
            vm.setUpdatePlanTenant(null);
          }}
        />
      )}

      {vm.subscriptionsTenant && (
        <TenantSubscriptionsModal
          tenant={vm.subscriptionsTenant}
          onClose={() => vm.setSubscriptionsTenant(null)}
          onRenew={(r) => {
            vm.setSubscriptionsTenant(null);
            vm.setRenewTenant({ id: r.id, name: r.businessName || r.slug });
            vm.setRenewPlanId('');
            vm.setRenewPaymentAmount('');
          }}
          onRecordPayment={(r) => {
            vm.setSubscriptionsTenant(null);
            vm.setRecordPaymentTenant({ id: r.id, name: r.businessName || r.slug });
            vm.setPaymentAmount('');
            vm.setPaymentReference('');
          }}
        />
      )}

      {vm.welcomeShareTenant && (
        <TenantWelcomeShareModal
          tenant={vm.welcomeShareTenant.tenant}
          temporaryPassword={vm.welcomeShareTenant.temporaryPassword}
          username={vm.welcomeShareTenant.username}
          onClose={() => vm.setWelcomeShareTenant(null)}
        />
      )}

      {vm.actionHubTenant && (
        <TenantActionHubModal
          tenant={vm.actionHubTenant}
          platformTenantId={vm.platformTenantId}
          currentTenantId={vm.currentTenantId}
          onClose={() => vm.setActionHubTenant(null)}
          onImpersonate={async (id, name) => {
            vm.setActionHubTenant(null);
            const confirmed = await systemConfirm({
              title: t('saas_admin.tenant_modals_manager.s0', "تسجيل الدخول كمالك للنسخة"),
              message: `هل تريد تسجيل الدخول وتصفح نسخة (${name}) كمالك؟`,
              variant: 'info',
              confirmText: t('saas_admin.tenant_modals_manager.s1', "تصفح كمالك"),
              cancelText: t('saas_admin.tenant_modals_manager.s2', "إلغاء"),
            });
            if (confirmed) {
              vm.impersonateMutation.mutate(id);
            }
          }}
          onShowDetails={(id) => {
            vm.setActionHubTenant(null);
            vm.setDetailsTenantId(id);
          }}
          onShowSubscriptions={(r) => {
            vm.setActionHubTenant(null);
            vm.setSubscriptionsTenant(r);
          }}
          onShareWelcome={(r) => {
            vm.setActionHubTenant(null);
            vm.setWelcomeShareTenant({ tenant: r });
          }}
          onUpgrade={(r) => {
            vm.setActionHubTenant(null);
            vm.setUpgradeTenant({ id: r.id, name: r.businessName || r.slug });
            vm.setUpgradePlanId('');
            vm.setUpgradePaymentAmount('');
          }}
          onUpdatePlan={(r) => {
            vm.setActionHubTenant(null);
            vm.setUpdatePlanTenant(r);
          }}
          onRenew={(r) => {
            vm.setActionHubTenant(null);
            vm.setRenewTenant({ id: r.id, name: r.businessName || r.slug });
            vm.setRenewPlanId('');
            vm.setRenewPaymentAmount('');
          }}
          onRecordPayment={(r) => {
            vm.setActionHubTenant(null);
            vm.setRecordPaymentTenant({ id: r.id, name: r.businessName || r.slug });
            vm.setPaymentAmount('');
            vm.setPaymentReference('');
          }}
          onExtendTrial={(id) => {
            vm.setActionHubTenant(null);
            vm.extendTrialMutation.mutate({ tenantId: id, days: 7 });
          }}
          onResetPassword={(r) => {
            vm.setActionHubTenant(null);
            vm.setResetTenant({ id: r.id, name: r.businessName || r.slug });
            vm.setResetPassword('');
          }}
          onUnlockOwner={(id) => {
            vm.setActionHubTenant(null);
            vm.tenantActionMutation.mutate({ action: 'unlockOwner', tenantId: id });
          }}
          onSuspend={async (id, reason) => {
            vm.setActionHubTenant(null);
            // systemConfirm has no select input, so the reason is chosen in
            // the action hub and only echoed here before it is sent to the API.
            const reasonLabel = reason
              ? TENANT_SUSPEND_REASONS.find((item) => item.value === reason)?.label
              : undefined;
            const confirmed = await systemConfirm({
              title: t('saas_admin.tenant_modals_manager.s3', "إيقاف النسخة مؤقتاً"),
              message: `${t('saas_admin.tenant_modals_manager.s4', "هل تريد إيقاف هذه النسخة مؤقتاً؟ لن يتمكن المستخدمون من الدخول حتى إعادة التفعيل.")}${reasonLabel ? ` ${t('saas_admin.tenant_modals_manager.suspend_reason_prefix', "سبب الإيقاف:")} ${reasonLabel}.` : ''}`,
              variant: 'warning',
              confirmText: t('saas_admin.tenant_modals_manager.s5', "إيقاف مؤقت"),
              cancelText: t('saas_admin.tenant_modals_manager.s6', "تراجع"),
            });
            if (confirmed) {
              vm.tenantActionMutation.mutate({ action: 'suspend', tenantId: id, reason });
            }
          }}
          onExpire={(id) => {
            vm.setActionHubTenant(null);
            vm.tenantActionMutation.mutate({ action: 'expire', tenantId: id });
          }}
          onEditSlug={(r) => {
            vm.setActionHubTenant(null);
            vm.setEditingSlugTenant(r);
          }}
          onDelete={(r) => {
            vm.setActionHubTenant(null);
            vm.setDeleteTenant(r);
          }}
          onArchive={(r) => {
            vm.setActionHubTenant(null);
            vm.setDeleteTenant(r);
          }}
          onExportPackage={(r) => {
            vm.setActionHubTenant(null);
            vm.exportPackageMutation.mutate(r);
          }}
          onSeedDemo={(r) => {
            vm.setActionHubTenant(null);
            vm.setSeedDemoTenant(r);
          }}
          onImportPackage={(r) => {
            vm.setActionHubTenant(null);
            vm.setImportPackageState({ open: true, targetTenant: r });
          }}
          onWipeData={(r) => {
            vm.setActionHubTenant(null);
            vm.setWipeDataTenant(r);
          }}
        />
      )}

      {vm.editingSlugTenant && (
        <EditTenantSlugModal
          tenant={vm.editingSlugTenant}
          onClose={() => vm.setEditingSlugTenant(null)}
          onSuccess={(msg) => {
            vm.setFeedback(msg);
            vm.setEditingSlugTenant(null);
          }}
        />
      )}

      {vm.seedDemoTenant && (
        <SeedTenantDemoModal
          tenant={vm.seedDemoTenant}
          onClose={() => vm.setSeedDemoTenant(null)}
          onSuccess={(msg) => {
            vm.setFeedback(msg);
            vm.setSeedDemoTenant(null);
          }}
        />
      )}

      
      {vm.deleteTenant && vm.deleteTenant.archived && (
        <PermanentDeleteTenantModal
          tenant={vm.deleteTenant}
          onClose={() => vm.setDeleteTenant(null)}
          onSuccess={(msg) => {
            vm.setFeedback(msg);
            vm.setDeleteTenant(null);
          }}
        />
      )}
      {vm.deleteTenant && !vm.deleteTenant.archived && (
        <DeleteTenantModal
          tenant={vm.deleteTenant}
          onClose={() => vm.setDeleteTenant(null)}
          onSuccess={(msg) => {
            vm.setFeedback(msg);
            vm.setDeleteTenant(null);
          }}
        />
      )}
      <ImportTenantPackageModal
        open={vm.importPackageState.open}
        targetTenant={vm.importPackageState.targetTenant}
        plans={vm.plans}
        featurePlans={vm.featurePlans}
        onClose={() => vm.setImportPackageState({ open: false, targetTenant: null })}
        onSuccessFeedback={(msg) => vm.setFeedback(msg)}
      />
      {vm.wipeDataTenant && (
        <WipeTenantDataModal
          tenant={vm.wipeDataTenant}
          onClose={() => vm.setWipeDataTenant(null)}
          onSuccess={(msg) => {
            vm.setFeedback(msg);
            vm.setWipeDataTenant(null);
          }}
        />
      )}
    </>
  );
};
