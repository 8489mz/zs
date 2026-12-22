import { Body, Controller, Get, Headers, Param, Post, Query, Req, Res } from '@nestjs/common';
import { MaritimeCustomerPortalService, CreatePortalQuoteRequestDto } from './maritime-customer-portal.service';
import {
  ApproveQuotationDto,
  MaritimeCustomerLoginDto,
  MaritimeCustomerTokenLoginDto,
  RejectQuotationDto,
} from './dto/customer-portal.dto';
import { resolveClientIp } from '../../common/middleware/storefront-public-rate-limit.middleware';

export const FREIGHT_PORTAL_COOKIE = 'zs_freight_portal_token';

interface PortalResponse {
  setHeader(name: string, value: string): void;
}

function setPortalCookie(res: PortalResponse, token: string): void {
  // F4: the portal session travels only as an HttpOnly cookie; page
  // JS never stores it in localStorage.
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${FREIGHT_PORTAL_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${secure}`,
  );
}

function authFromHeaderOrCookie(authHeader: string | undefined, cookieHeader: string | undefined): string {
  if (authHeader && authHeader.trim() && !authHeader.endsWith('Bearer ')) return authHeader;
  const match = String(cookieHeader || '').match(new RegExp(`${FREIGHT_PORTAL_COOKIE}=([^;]+)`));
  return match ? `Bearer ${decodeURIComponent(match[1])}` : authHeader || '';
}

@Controller([
  'freight-portal',
  'api/freight-portal',
  'api/maritime-freight/portal',
  'api/v1/freight-portal',
  'api/v1/maritime-freight/portal',
])
export class MaritimeCustomerPortalController {
  constructor(private readonly portalService: MaritimeCustomerPortalService) {}

  @Post('auth/login')
  async login(@Body() body: MaritimeCustomerLoginDto, @Res({ passthrough: true }) res: PortalResponse) {
    const session = await this.portalService.customerLogin(body);
    setPortalCookie(res, session.token);
    return { ...session, token: '' };
  }

  @Post('auth/token-login')
  async tokenLogin(@Body() body: MaritimeCustomerTokenLoginDto, @Res({ passthrough: true }) res: PortalResponse) {
    const session = await this.portalService.customerTokenLogin(body.token);
    setPortalCookie(res, session.token);
    return { ...session, token: '' };
  }

  @Get('auth/profile')
  async getProfile(@Headers('authorization') authHeader: string, @Headers('cookie') cookieHeader?: string) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return { ok: true, customer: auth };
  }

  @Get('dashboard')
  async getDashboard(@Headers('authorization') authHeader: string, @Headers('cookie') cookieHeader?: string) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.getDashboard(auth);
  }

  @Get('shipments')
  async getShipments(
    @Headers('authorization') authHeader: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.getShipments(auth, { status, search, page, pageSize });
  }

  @Get('shipments/:id')
  async getShipmentDetails(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.getShipmentDetails(auth, id);
  }

  @Post('quotes/request')
  async requestQuote(
    @Headers('authorization') authHeader: string,
    @Body() dto: CreatePortalQuoteRequestDto,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.requestQuote(auth, dto);
  }

  @Get('quotes')
  async getQuotations(
    @Headers('authorization') authHeader: string,
    @Query('status') status?: string,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.getQuotations(auth, { status });
  }

  @Get('quotes/:id')
  async getQuotationDetails(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.getQuotationDetails(auth, id);
  }

  @Post('quotes/:id/approve')
  async approveQuotation(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: ApproveQuotationDto,
    @Req() req: any,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    // Never trust a raw X-Forwarded-For from the client: it is
    // forgeable and this IP is recorded on the quotation approval.
    // resolveClientIp trusts X-Real-IP only from a proxy peer.
    const resolvedIp = resolveClientIp(req?.ip || req?.socket?.remoteAddress, req?.headers?.['x-real-ip']);
    const clientIp = resolvedIp === 'unknown' ? 'portal' : resolvedIp;
    return this.portalService.approveQuotation(auth, id, { ...body, clientIp });
  }

  @Post('quotes/:id/reject')
  async rejectQuotation(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: RejectQuotationDto,
    @Headers('cookie') cookieHeader?: string,
  ) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.rejectQuotation(auth, id, body);
  }

  @Get('statement')
  async getStatement(@Headers('authorization') authHeader: string, @Headers('cookie') cookieHeader?: string) {
    const auth = await this.portalService.verifyCustomerToken(authFromHeaderOrCookie(authHeader, cookieHeader));
    return this.portalService.getStatement(auth);
  }
}
