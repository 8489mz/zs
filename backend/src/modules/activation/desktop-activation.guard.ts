import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ActivationService } from './activation.service';

const PUBLIC_ACTIVATION_ALLOWLIST: readonly RegExp[] = [
  /^\/api\/(?:v1\/)?activation(?:\/|$)/i,
  /^\/api\/(?:v1\/)?runtime(?:\/|$)/i,
  /^\/api\/(?:v1\/)?health(?:\/|$)/i,
  /^\/health(?:\/|$)/i,
  /^\/api\/(?:v1\/)?updates\/version(?:\/|$)/i,
  /^\/api\/(?:v1\/)?logs\/(?:frontend-error|desktop-lan-relay)(?:\/|$)/i,
];

/**
 * Global fail-closed desktop activation guard.
 * Zero-cost pass-through in CLOUD_SAAS or when ACTIVATION_ENFORCED is false.
 * When desktop activation is enforced, blocks all business API endpoints (even
 * with an existing session cookie/header) until a valid Ed25519-signed license
 * or active legacy exemption/grace is verified.
 */
@Injectable()
export class DesktopActivationGuard implements CanActivate {
  constructor(private readonly activationService: ActivationService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.activationService.isEnforcedDesktopRuntime()) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const urlPath = String(request?.url || request?.originalUrl || '').split('?')[0];
    if (PUBLIC_ACTIVATION_ALLOWLIST.some((pattern) => pattern.test(urlPath))) {
      return true;
    }

    await this.activationService.assertRequestAllowed();
    return true;
  }
}
