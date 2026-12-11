import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { isCloudSaasOwnerAlertsRuntime } from '../../../common/utils/owner-alert.port';
import type { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';

@Injectable()
export class CloudSaasOnlyGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    if (!isCloudSaasOwnerAlertsRuntime()) {
      throw new ForbiddenException({
        code: 'SAAS_ONLY_FEATURE',
        message: 'ميزة رادار المالك عبر تليجرام حصرية لنسخة السحابة (Cloud SaaS) فقط.',
      });
    }
    return true;
  }
}

@Injectable()
export class OwnerAlertsAdminOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithAuth>();
    const role = String(req.authContext?.role || '').trim();
    if (role !== 'admin' && role !== 'super_admin') {
      throw new ForbiddenException({
        code: 'OWNER_ALERTS_ADMIN_ONLY',
        message: 'إدارة إعدادات رادار المالك متاحة لصاحب المنشأة أو المدير العام فقط.',
      });
    }
    return true;
  }
}
