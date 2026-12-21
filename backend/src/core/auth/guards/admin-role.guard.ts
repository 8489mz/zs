import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { RequestWithAuth } from '../interfaces/request-with-auth.interface';
import { isPlatformTenantId } from '../utils/tenant-boundary';

@Injectable()
export class AdminRoleGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const auth = request.authContext;

    if (!auth) {
      throw new ForbiddenException('Authentication required');
    }

    const permissions = auth.permissions ?? [];
    const canManage =
      (auth.role === 'super_admin' && isPlatformTenantId(auth.tenantId)) ||
      permissions.includes('settings') ||
      permissions.includes('canManageSettings');

    if (!canManage) {
      throw new ForbiddenException('Missing required permissions');
    }

    return true;
  }
}
