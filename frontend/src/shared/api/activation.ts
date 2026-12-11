import { http } from '@/lib/http';
import type { ActivationInitializePayload, ActivationStatusResponse } from '@/types/activation';
import type { TenantImportReport, TenantPackagePreviewReport } from '@/shared/api/settings.api';

const FIRST_RUN_IMPORT_TIMEOUT_MS = 600_000;

export const activationApi = {
  status() {
    return http<ActivationStatusResponse>('/api/activation/status');
  },
  activate(activationCode: string) {
    return http<{ ok: boolean } & ActivationStatusResponse>('/api/activation/activate', {
      method: 'POST',
      body: JSON.stringify({ activationCode }),
    });
  },
  initialize(payload: ActivationInitializePayload) {
    return http<{ ok: boolean } & ActivationStatusResponse>('/api/activation/initialize', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  previewPackage(file: File, options?: { passphrase?: string; pick?: string }) {
    const formData = new FormData();
    formData.append('file', file);
    if (options?.passphrase) formData.append('passphrase', options.passphrase);
    if (options?.pick) formData.append('pick', options.pick);
    return http<{ ok: boolean; preview: TenantPackagePreviewReport }>('/api/activation/preview-package', {
      method: 'POST',
      body: formData,
      timeoutMs: FIRST_RUN_IMPORT_TIMEOUT_MS,
    });
  },
  importPackage(file: File, options: { confirmation: string; passphrase?: string; pick?: string }) {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('confirmation', options.confirmation);
    if (options.passphrase) formData.append('passphrase', options.passphrase);
    if (options.pick) formData.append('pick', options.pick);
    return http<{ ok: boolean; report: TenantImportReport; status: ActivationStatusResponse }>(
      '/api/activation/import-package',
      {
        method: 'POST',
        body: formData,
        timeoutMs: FIRST_RUN_IMPORT_TIMEOUT_MS,
      },
    );
  },
};
