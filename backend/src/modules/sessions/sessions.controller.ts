import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import {
  SessionService,
  SESSION_TTL_MS,
  isMfaChallenge,
  type AuthenticatedSessionResult,
} from '../../core/auth/services/session.service';
import { AuditService } from '../../core/audit/audit.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { LoginDto } from './dto/login.dto';
import {
  ConfirmPasswordResetDto,
  RequestPasswordResetDto,
  ValidatePasswordResetTokenDto,
} from './dto/password-reset.dto';
import { PasswordResetService } from './password-reset.service';
import { MfaService } from './mfa.service';
import { DisableMfaDto, MfaCodeDto, MfaLoginDto } from './dto/mfa.dto';
import { resolveClientIp } from '../../common/middleware/storefront-public-rate-limit.middleware';
import { createCsrfToken } from '../../core/auth/utils/csrf-token';
import {
  isLocalAuthCookieHost,
  clearKnownAuthCookies,
  IMPERSONATION_RETURN_COOKIE,
} from '../../core/auth/utils/auth-cookie-cleanup';
import { ActivationService } from '../activation/activation.service';
import { isDesktopRuntimeMode } from '../../config/app-mode';

@Controller(['api/auth', 'api/v1/auth'])
export class SessionsController {
  constructor(
    private readonly sessionService: SessionService,
    private readonly auditService: AuditService,
    private readonly configService: ConfigService,
    private readonly activationService: ActivationService,
    private readonly passwordResetService: PasswordResetService,
    private readonly mfaService: MfaService,
  ) {}

  /**
   * عنوان العميل الحقيقي خلف nginx/Cloudflare. `req.ip` وحده هو عنوان البروكسي، فكان كل
   * الزوار يقعون في دلو واحد لحدود المحاولات (O69). نفس الدالة التي تستعملها حدود المتجر.
   */
  private clientIp(req: RequestWithAuth): string {
    return resolveClientIp(req.ip || req.socket?.remoteAddress, req.headers['x-real-ip']);
  }

  /** أصل الطلب كما وصل عبر البروكسي — يُستخدم كبديل حين لا يُضبط `APP_PUBLIC_URL`. */
  private requestOrigin(req: RequestWithAuth): string | undefined {
    const proto =
      String(req.headers['x-forwarded-proto'] || '')
        .split(',')[0]
        .trim() || 'https';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim();
    return host ? `${proto}://${host}` : undefined;
  }

  private sharedCookieDomain(req?: RequestWithAuth): string | undefined {
    if (req) {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      if (isLocalAuthCookieHost(this.configService.get('APP_MODE') || process.env.APP_MODE, host)) {
        return undefined;
      }
    }
    const domain = this.configService.get<string>('SESSION_COOKIE_DOMAIN')?.trim();
    return domain || undefined;
  }

  private cookieOptions(expiresAt?: Date, req?: RequestWithAuth) {
    const isLoopback = isLocalAuthCookieHost(
      this.configService.get('APP_MODE') || process.env.APP_MODE,
      req?.headers['x-forwarded-host'] || req?.headers.host,
    );
    const domain = isLoopback ? undefined : this.sharedCookieDomain(req);
    const secure = isLoopback ? false : this.configService.get<boolean>('SESSION_COOKIE_SECURE') === true;

    return {
      httpOnly: true,
      sameSite: isLoopback
        ? 'lax'
        : (this.configService.get<'lax' | 'strict' | 'none'>('SESSION_COOKIE_SAME_SITE') ?? 'lax'),
      secure,
      expires: expiresAt,
      path: '/',
      ...(domain ? { domain } : {}),
    };
  }

  private csrfCookieOptions(expiresAt?: Date, req?: RequestWithAuth) {
    const isLoopback = isLocalAuthCookieHost(
      this.configService.get('APP_MODE') || process.env.APP_MODE,
      req?.headers['x-forwarded-host'] || req?.headers.host,
    );
    const domain = isLoopback ? undefined : this.sharedCookieDomain(req);
    const secure = isLoopback ? false : this.configService.get<boolean>('SESSION_COOKIE_SECURE') === true;

    return {
      httpOnly: false,
      sameSite: isLoopback
        ? 'lax'
        : (this.configService.get<'lax' | 'strict' | 'none'>('SESSION_COOKIE_SAME_SITE') ?? 'lax'),
      secure,
      expires: expiresAt,
      path: '/',
      ...(domain ? { domain } : {}),
    };
  }

  private getSessionCookieName(): string {
    return this.configService.get<string>('SESSION_COOKIE_NAME')?.trim() || 'session_id';
  }

  private getCsrfCookieName(): string {
    return this.configService.get<string>('SESSION_CSRF_COOKIE_NAME')?.trim() || 'csrf_token';
  }

  /** Session id in JSON is an Electron-only fallback (file:// renderer,
   * cross-origin loopback/LAN API, cookie cannot ride). Cloud/web/PWA get
   * the HttpOnly cookie alone; page JS never sees a session id. */
  private exposeSessionIdInBody(): boolean {
    const appMode =
      this.configService.get<string>('app.mode') ||
      this.configService.get<string>('APP_MODE') ||
      process.env.APP_MODE ||
      'CLOUD_SAAS';
    if (!isDesktopRuntimeMode(appMode)) return false;
    if (String(this.configService.get('ALLOW_SESSION_ID_HEADER')).toLowerCase() === 'false') return false;
    return true;
  }

  private setAuthCookies(res: Response, sessionId: string, expiresAt: Date, req?: RequestWithAuth): void {
    const csrfSecret = this.configService.get<string>('SESSION_CSRF_SECRET') || '';
    const csrfToken = createCsrfToken(sessionId, csrfSecret);
    res.cookie(this.getSessionCookieName(), sessionId, this.cookieOptions(expiresAt, req));
    res.cookie(this.getCsrfCookieName(), csrfToken, this.csrfCookieOptions(expiresAt, req));
  }

  private clearAuthCookies(res: Response, req?: RequestWithAuth): void {
    const isLoopback = isLocalAuthCookieHost(
      this.configService.get('APP_MODE') || process.env.APP_MODE,
      req?.headers['x-forwarded-host'] || req?.headers.host,
    );
    clearKnownAuthCookies(res, {
      sessionCookieName: this.getSessionCookieName(),
      csrfCookieName: this.getCsrfCookieName(),
      sameSite: isLoopback
        ? 'lax'
        : (this.configService.get<'lax' | 'strict' | 'none'>('SESSION_COOKIE_SAME_SITE') ?? 'lax'),
      secure: isLoopback ? false : this.configService.get<boolean>('SESSION_COOKIE_SECURE') === true,
      domain: isLoopback ? undefined : this.sharedCookieDomain(req),
    });
  }

  @Post('login')
  async login(
    @Body() payload: LoginDto,
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Record<string, unknown>> {
    await this.activationService.assertLoginAllowed();

    const username = String(payload?.username || '').trim();
    const password = String(payload?.password || '');

    if (!username || !password) {
      throw new UnauthorizedException('Invalid username or password');
    }

    const result = await this.sessionService.authenticate(username, password, {
      ipAddress: this.clientIp(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
      companyCode:
        payload.companyCode ||
        (typeof req.headers['x-tenant-id'] === 'string' ? req.headers['x-tenant-id'] : undefined),
    });

    if (!result) {
      throw new UnauthorizedException('Invalid username or password');
    }

    // MFA-1: كلمة المرور وحدها لم تُنشئ جلسة لهذا الحساب — لا كوكي ولا صف في `sessions`.
    if (isMfaChallenge(result)) {
      return { ok: true, mfaRequired: true, mfaToken: result.mfaToken, username: result.username };
    }

    return this.finishLogin(result, req, res);
  }

  /** الخطوة الثانية لمن فعّل المصادقة الثنائية: التحدي + رمز التطبيق (أو رمز استرداد). */
  @Post('login/mfa')
  async loginMfa(
    @Body() payload: MfaLoginDto,
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Record<string, unknown>> {
    await this.activationService.assertLoginAllowed();

    const result = await this.sessionService.completeMfaLogin(payload.mfaToken, payload.code, {
      ipAddress: this.clientIp(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
    });

    return this.finishLogin(result, req, res);
  }

  /** النصف المشترك بين الدخول العادي والدخول بعد العامل الثاني: الكوكي والتدقيق والحمولة. */
  private async finishLogin(
    result: AuthenticatedSessionResult,
    req: RequestWithAuth,
    res: Response,
  ): Promise<Record<string, unknown>> {
    this.setAuthCookies(res, result.sessionId, result.expiresAt, req);

    await this.auditService.log('تسجيل دخول', `تم تسجيل دخول المستخدم ${result.auth.username}`, result.auth);

    return {
      ok: true,
      ...(await this.sessionService.buildLoginPayload(result.auth)),
      ...(this.exposeSessionIdInBody() ? { sessionId: result.sessionId } : {}),
      expiresAt: result.expiresAt.toISOString(),
    };
  }

  /** إعداد المصادقة الثنائية — محروس بالجلسة: المستخدم يعدّل عامله الثاني وحده. */
  @Get('mfa/status')
  @UseGuards(SessionAuthGuard)
  async mfaStatus(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.mfaService.getStatus(req.authContext!);
  }

  @Post('mfa/setup')
  @UseGuards(SessionAuthGuard)
  async mfaSetup(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.mfaService.beginSetup(req.authContext!);
  }

  @Post('mfa/confirm')
  @UseGuards(SessionAuthGuard)
  async mfaConfirm(@Body() payload: MfaCodeDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.mfaService.confirmSetup(req.authContext!, payload.code);
  }

  @Post('mfa/disable')
  @UseGuards(SessionAuthGuard)
  async mfaDisable(@Body() payload: DisableMfaDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.mfaService.disable(req.authContext!, payload.currentPassword, payload.code);
  }

  @Post('mfa/recovery-codes')
  @UseGuards(SessionAuthGuard)
  async mfaRegenerateRecoveryCodes(
    @Body() payload: MfaCodeDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.mfaService.regenerateRecoveryCodes(req.authContext!, payload.code);
  }

  /**
   * استعادة كلمة المرور — ثلاثة مسارات **عامة** عمداً: من نسي كلمته لا يملك جلسة.
   * الحماية هنا ليست حارساً بل: حدّ محاولات لكل IP ولكل بريد، ورد ثابت لا يكشف وجود الحساب،
   * ورمز ذو حالة يُستهلك مرة واحدة (`password-reset-token.ts`).
   */
  @Post('password-reset/request')
  async requestPasswordReset(
    @Body() payload: RequestPasswordResetDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.passwordResetService.requestReset(payload, {
      ip: this.clientIp(req),
      origin: this.requestOrigin(req),
    });
  }

  @Post('password-reset/validate')
  async validatePasswordResetToken(
    @Body() payload: ValidatePasswordResetTokenDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.passwordResetService.validateToken(payload, { ip: this.clientIp(req) });
  }

  @Post('password-reset/confirm')
  async confirmPasswordReset(
    @Body() payload: ConfirmPasswordResetDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.passwordResetService.confirmReset(payload, { ip: this.clientIp(req) });
  }

  @Post('logout')
  async logout(
    @Req() req: RequestWithAuth,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Record<string, unknown>> {
    const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
    const sessionCookieName = this.getSessionCookieName();
    const rawCookieSession = cookieHeader
      .split(';')
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith(`${sessionCookieName}=`))
      ?.slice(sessionCookieName.length + 1)
      .trim();
    // Mirror the guard's parsing (Bearer first, then x-session-id, then a
    // URI-decoded cookie) so logout revokes every id the guard accepts.
    let sessionFromCookie = '';
    try {
      sessionFromCookie = rawCookieSession ? decodeURIComponent(rawCookieSession) : '';
    } catch {
      sessionFromCookie = '';
    }
    const sessionFromHeader = typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'].trim() : '';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const sessionFromBearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    // Revoke every session id presented: the guard reads the header before
    // the cookie, so when they differ, revoking only one leaves the other
    // session valid after logout.
    const sessionIds = [
      ...new Set(
        [req.authContext?.sessionId, sessionFromBearer, sessionFromHeader, sessionFromCookie]
          .map((value) => String(value || '').trim())
          .filter(Boolean),
      ),
    ];
    for (const sessionId of sessionIds) {
      // Pass the auth context only for its own session: the service scopes
      // deletion and audit by it, which would miss a second session from
      // another tenant and duplicate the logout audit entry.
      await this.sessionService.logout(
        sessionId,
        sessionId === req.authContext?.sessionId ? req.authContext : undefined,
      );
    }

    this.clearAuthCookies(res, req);
    const isLoopback = isLocalAuthCookieHost(
      this.configService.get('APP_MODE') || process.env.APP_MODE,
      req.headers['x-forwarded-host'] || req.headers.host,
    );
    // A stale impersonation return cookie must not survive logout.
    for (const path of ['/api/saas-admin', '/api/v1/saas-admin']) {
      res.clearCookie(IMPERSONATION_RETURN_COOKIE, {
        httpOnly: true,
        sameSite: isLoopback
          ? 'lax'
          : (this.configService.get<'lax' | 'strict' | 'none'>('SESSION_COOKIE_SAME_SITE') ?? 'lax'),
        secure: this.configService.get<boolean>('SESSION_COOKIE_SECURE') === true,
        path,
      });
    }

    if (req.authContext) {
      await this.auditService.log('تسجيل خروج', `تم تسجيل خروج المستخدم ${req.authContext.username}`, req.authContext);
    }

    return { ok: true };
  }

  @Get('sessions')
  @UseGuards(SessionAuthGuard)
  async list(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    const sessions = await this.sessionService.listSessions(req.authContext!);
    return { sessions };
  }

  @Delete('sessions/:id')
  @UseGuards(SessionAuthGuard)
  async revoke(@Param('id') sessionId: string, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    const removed = await this.sessionService.revokeSessionForUser(sessionId, req.authContext!);
    if (!removed) {
      throw new NotFoundException('Session not found');
    }

    const sessions = await this.sessionService.listSessions(req.authContext!);
    await this.auditService.log('إنهاء جلسة', `تم إنهاء جلسة للمستخدم ${req.authContext!.username}`, req.authContext!);
    return { ok: true, sessions };
  }

  @Post('sessions/revoke-others')
  @UseGuards(SessionAuthGuard)
  async revokeOthers(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    const removed = await this.sessionService.revokeOtherSessions(req.authContext!, req.authContext!.sessionId);
    const sessions = await this.sessionService.listSessions(req.authContext!);
    await this.auditService.log('إنهاء الجلسات الأخرى', `تم إنهاء ${removed} جلسة أخرى`, req.authContext!);
    return { ok: true, removed, sessions };
  }

  @Post('change-password')
  @UseGuards(SessionAuthGuard)
  async changePassword(
    @Body() payload: ChangePasswordDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    await this.sessionService.changePassword(req.authContext!, payload.currentPassword, payload.newPassword);
    const removed = await this.sessionService.revokeOtherSessions(req.authContext!, req.authContext!.sessionId);
    await this.auditService.log('تغيير كلمة المرور', `تم تغيير كلمة المرور وإنهاء ${removed} جلسة`, req.authContext!);
    return { ok: true, removedOtherSessions: removed };
  }

  @Post('dismiss-password-change')
  @UseGuards(SessionAuthGuard)
  async dismissPasswordChange(@Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    if (req.authContext) {
      await this.sessionService.dismissPasswordChange(req.authContext);
      await this.auditService.log(
        'تخطي تغيير كلمة المرور',
        `المستخدم ${req.authContext.username} اختار المتابعة بكلمة المرور الحالية`,
        req.authContext,
      );
    }
    return { ok: true };
  }

  @Get('me')
  @UseGuards(SessionAuthGuard)
  me(@Req() req: RequestWithAuth, @Res({ passthrough: true }) res: Response): Promise<Record<string, unknown>> {
    // S2 (INV-SESSION-ME-COOKIE-DB-EXPIRY): the cookie carries the DB row's
    // expiry — as resolved (and possibly renewed) by resolveAuthContext —
    // never a freshly computed value. The old code minted now + 30 days here,
    // so the cookie outlived the DB session on every bootstrap. The guard
    // guarantees resolveAuthContext ran, so expiresAt is always set; the
    // fallback only guards a future construction site that forgets it.
    const expiresAt = req.authContext!.expiresAt ?? new Date(Date.now() + SESSION_TTL_MS);
    this.setAuthCookies(res, req.authContext!.sessionId, expiresAt, req);
    return this.sessionService.buildMePayload(req.authContext!);
  }
}
