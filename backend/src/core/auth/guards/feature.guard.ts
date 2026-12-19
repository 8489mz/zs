import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { REQUIRED_FEATURE_KEY } from '../decorators/feature.decorator';
import { RequestWithAuth } from '../interfaces/request-with-auth.interface';
import { PlanFeatureService } from '../services/plan-feature.service';
import { isPlatformTenantId } from '../utils/tenant-boundary';

/**
 * Feature-only gate for controllers that deliberately carry no
 * permission markers (session-authenticated module surfaces). It
 * enforces the same @RequireFeature decision PermissionsGuard makes,
 * without inventing permission semantics those routes never had:
 * class-level @AllowAuthenticated is a shrink-only exception list, so
 * these controllers use this guard instead. Fail-closed: a missing
 * identity or a missing feature metadata on a guarded route refuses.
 */
@Injectable()
export class FeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly planFeatureService: PlanFeatureService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredFeature = this.reflector.getAllAndOverride<string>(REQUIRED_FEATURE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredFeature) {
      throw new Error(
        `Endpoint ${context.getClass().name}.${context.getHandler().name} is protected by FeatureGuard but lacks @RequireFeature.`,
      );
    }
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const auth = request.authContext;
    if (!auth) throw new ForbiddenException('Authentication required');
    const isSuperAdmin = auth.role === 'super_admin' && isPlatformTenantId(auth.tenantId);
    if (isSuperAdmin) return true;
    if (
      !this.planFeatureService.hasFeature(
        auth.planId,
        auth.extraFeatures,
        requiredFeature,
        auth.pillar,
        auth.activityType,
        auth.featureOverrides,
      )
    ) {
      throw new ForbiddenException('هذه الميزة غير متاحة في باقتك الحالية أو نشاط منشأتك. يرجى مراجعة إدارة المنظومة.');
    }
    return true;
  }
}
