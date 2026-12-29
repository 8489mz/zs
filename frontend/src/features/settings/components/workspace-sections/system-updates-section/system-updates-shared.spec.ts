import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/http';
import { formatUpdaterSupportReport, parseUpdateApiError } from './system-updates-shared';

describe('parseUpdateApiError', () => {
  it('unwraps ApiError.details and nested GlobalExceptionFilter error metadata without falling back to UPDATE_UNKNOWN', () => {
    const err = new ApiError('كود تفعيل التحديث غير صحيح.', 400, {
      code: 'UPDATE_PASSCODE_INVALID',
      details: {
        statusCode: 400,
        code: 'UPDATE_PASSCODE_INVALID',
        message: 'كود تفعيل التحديث غير صحيح.',
        error: {
          code: 'UPDATE_PASSCODE_INVALID',
          stage: 'checking',
          stageLabelAr: 'التحقق من الإصدار وسجل الأمان والصلاحيات',
          errorMessageAr: 'كود تفعيل التحديث غير صحيح. يرجى التواصل مع إدارة النظام للحصول على كود التفعيل المعتمد.',
          technicalDetails: 'Passcode verification failed',
          requiresElevation: false,
          logPath: 'D:\\ZSystems\\runtime\\logs\\updater.log',
        },
      },
    });

    const parsed = parseUpdateApiError(err, 'checking', { fromVersion: '1.1.43', targetVersion: '1.1.45' });
    expect(parsed.errorCode).toBe('UPDATE_PASSCODE_INVALID');
    expect(parsed.stage).toBe('checking');
    expect(parsed.errorMessageAr).toContain('كود تفعيل التحديث غير صحيح');
    expect(parsed.technicalError).toBe('Passcode verification failed');
    expect(parsed.logPath).toBe('D:\\ZSystems\\runtime\\logs\\updater.log');

    const report = formatUpdaterSupportReport(parsed);
    expect(report).toContain('كود الخطأ: UPDATE_PASSCODE_INVALID');
    expect(report).not.toContain('UPDATE_UNKNOWN');
    expect(report).toContain('التفاصيل التقنية: Passcode verification failed');
  });

  it('extracts UPDATE_REGISTRY_INVALID Arabic message and English technicalDetails cleanly', () => {
    const err = new ApiError('بيانات الإصدار في سجل التحديثات غير مكتملة أو غير مطابقة لقناة التحديث المعتمدة.', 400, {
      code: 'UPDATE_REGISTRY_INVALID',
      details: {
        statusCode: 400,
        code: 'UPDATE_REGISTRY_INVALID',
        error: {
          code: 'UPDATE_REGISTRY_INVALID',
          stage: 'checking',
          errorMessageAr:
            'فشل التحديث في مرحلة (التحقق من الإصدار وسجل الأمان والصلاحيات): بيانات الإصدار في سجل التحديثات غير مكتملة أو غير مطابقة لقناة التحديث المعتمدة.',
          technicalDetails: 'Registry release has no valid SHA-256 pin',
        },
      },
    });

    const parsed = parseUpdateApiError(err, 'checking', { fromVersion: '1.1.43', targetVersion: '1.1.45' });
    expect(parsed.errorCode).toBe('UPDATE_REGISTRY_INVALID');
    expect(parsed.errorMessageAr).toContain('بيانات الإصدار في سجل التحديثات غير مكتملة');
    expect(parsed.technicalError).toBe('Registry release has no valid SHA-256 pin');
  });
});
