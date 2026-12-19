import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { RequestWithAuth } from '../interfaces/request-with-auth.interface';
import { isPlatformTenantId } from '../utils/tenant-boundary';

@Injectable()
export class SuperAdminRoleGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const auth = request.authContext;

    if (!auth) {
      throw new ForbiddenException('Authentication required');
    }

    const isPlatformTenant = isPlatformTenantId(auth.tenantId);

    // The one route an impersonation session itself must reach: exiting.
    // Its auth is the tenant owner (role admin, tenant = visited tenant), so
    // the platform check below would trap the admin inside the visit. The
    // exit handler still requires the HttpOnly return cookie to resolve to
    // the very platform admin stamped in sessions.impersonated_by.
    const path = String(request.url || request.originalUrl || '').split('?')[0];
    const isExitImpersonation =
      String(request.method || '').toUpperCase() === 'POST' &&
      /\/api\/(?:v1\/)?saas-admin\/exit-impersonation$/.test(path);
    if (isExitImpersonation && auth.impersonatedBy) {
      return true;
    }

    if (auth.role !== 'super_admin' || !isPlatformTenant) {
      throw new ForbiddenException('Only SaaS Platform Super Admin can access this resource');
    }

    return true;
  }
}
