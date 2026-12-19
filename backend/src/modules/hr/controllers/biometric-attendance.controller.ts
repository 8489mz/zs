import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SessionAuthGuard } from '../../../core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../../core/auth/guards/permissions.guard';
import { RequireFeature } from '../../../core/auth/decorators/feature.decorator';
import { RequirePermissions } from '../../../core/auth/decorators/permissions.decorator';
import { RequestWithAuth } from '../../../core/auth/interfaces/request-with-auth.interface';
import { BiometricAttendanceService } from '../services/biometric-attendance.service';
import {
  AssignEmployeeBiometricPinDto,
  BulkCreateEmployeesDto,
  CreateEmployeeFromBiometricPinDto,
  ImportBiometricLogDto,
  PreviewBiometricLogDto,
  UpsertBiometricDeviceDto,
} from '../dto/hr-biometric-write.dto';
import { BiometricStagingService } from '../services/biometric-staging.service';
import {
  normalizeGenericJsonPushToAttlogLines,
  parseHikvisionWebhookPayload,
} from '../services/http-biometric-lan.client';

@Controller(['api/hr/biometric', 'api/v1/hr/biometric'])
@UseGuards(SessionAuthGuard, PermissionsGuard)
@RequireFeature('hr')
export class BiometricAttendanceController {
  constructor(
    private readonly biometricService: BiometricAttendanceService,
    private readonly stagingService: BiometricStagingService,
  ) {}

  @Get('devices')
  @RequirePermissions('hrAttendance')
  async listDevices(@Req() req: RequestWithAuth) {
    return this.biometricService.listDevices(req.authContext!);
  }

  @Post('devices')
  @RequirePermissions('hrAttendance')
  async createDevice(@Body() body: UpsertBiometricDeviceDto, @Req() req: RequestWithAuth) {
    return this.biometricService.upsertDevice(null, body, req.authContext!);
  }

  @Put('devices/:id')
  @RequirePermissions('hrAttendance')
  async updateDevice(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpsertBiometricDeviceDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.biometricService.upsertDevice(id, body, req.authContext!);
  }

  @Delete('devices/:id')
  @RequirePermissions('hrAttendance')
  async deleteDevice(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.biometricService.deleteDevice(id, req.authContext!);
  }

  @Post('devices/:id/test-lan')
  @RequirePermissions('hrAttendance')
  async testLanConnection(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.biometricService.testLanDeviceConnection(id, req.authContext!);
  }

  @Post('devices/:id/pull-lan')
  @RequirePermissions('hrAttendance')
  async pullLanAttendance(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth) {
    return this.biometricService.pullAttendanceFromLanDevice(id, req.authContext!);
  }

  @Post('employee-pin/:employeeId')
  @RequirePermissions('hrAttendance')
  async assignEmployeePin(
    @Param('employeeId', ParseIntPipe) employeeId: number,
    @Body() body: AssignEmployeeBiometricPinDto,
    @Req() req: RequestWithAuth,
  ) {
    return this.biometricService.assignEmployeeBiometricPin(employeeId, body?.biometricPin ?? null, req.authContext!);
  }

  @Post('preview-log')
  @RequirePermissions('hrAttendance')
  async previewLog(@Body() body: PreviewBiometricLogDto, @Req() req: RequestWithAuth) {
    return this.biometricService.previewBiometricLog(body, req.authContext!);
  }

  @Post('import-log')
  @RequirePermissions('hrAttendance')
  async importLog(@Body() body: ImportBiometricLogDto, @Req() req: RequestWithAuth) {
    return this.biometricService.importBiometricLog(body, req.authContext!);
  }

  @Get('pending-punches')
  @RequirePermissions('hrAttendance')
  async listPendingPunches(@Req() req: RequestWithAuth) {
    return this.stagingService.listPendingUnmatchedPunches(req.authContext!);
  }

  @Post('create-employee')
  @RequirePermissions('hrAttendance')
  async createEmployeeFromPin(@Body() body: CreateEmployeeFromBiometricPinDto, @Req() req: RequestWithAuth) {
    return this.stagingService.createEmployeeFromBiometricPin(body, req.authContext!);
  }

  @Post('bulk-create-employees')
  @RequirePermissions('hrAttendance')
  async bulkCreateEmployees(@Body() body: BulkCreateEmployeesDto, @Req() req: RequestWithAuth) {
    return this.stagingService.bulkCreateEmployeesFromPins(body?.items || [], req.authContext!);
  }

  @Delete('pending-punches/:pin')
  @RequirePermissions('hrAttendance')
  async dismissPendingPin(@Param('pin') pin: string, @Req() req: RequestWithAuth) {
    return this.stagingService.dismissPendingPin(pin, req.authContext!);
  }
}

/**
 * ZKTeco ADMS / iClock Cloud Push Protocol Receiver — Axis 5 FULL LOCK
 * (owner-approved; no live device client). The path is tenant-paired and
 * every call must present the device's push secret
 * (x-device-push-secret header or ?key=):
 * - GET  /api/hr/biometric/iclock/:tenantId/cdata?SN=...&options=all
 * - POST /api/hr/biometric/iclock/:tenantId/cdata?SN=...&table=ATTLOG
 * - GET  /api/hr/biometric/iclock/:tenantId/getrequest?SN=...
 * The old un-paired paths (serial-number-only auth) are removed.
 * Bodies are capped at 64KB while streaming, before any parsing.
 */
const BIOMETRIC_PUSH_BODY_CAP_BYTES = 64 * 1024;

function readPushSecret(req: any, queryKey?: string): string {
  const header = req?.headers?.['x-device-push-secret'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return String(queryKey || '').trim();
}

/** Read a raw push body with a hard 64KB cap; null means over-cap. */
async function readCappedRawBody(body: unknown, req: any): Promise<string | null> {
  let rawText = '';
  if (typeof body === 'string') {
    rawText = body;
  } else if (Buffer.isBuffer(body)) {
    rawText = body.toString('utf8');
  } else if (body && typeof body === 'object' && 'rawText' in (body as Record<string, unknown>)) {
    rawText = String((body as Record<string, unknown>).rawText || '');
  } else if (typeof req?.rawBody === 'string' || Buffer.isBuffer(req?.rawBody)) {
    rawText = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : req.rawBody;
  } else if (body && typeof body === 'object' && Object.keys(body as Record<string, unknown>).length > 0) {
    // Sometimes express urlencoded parser turns raw lines into keys of body object
    rawText = Object.keys(body as Record<string, unknown>).join('\n');
  } else if (req && req.readable) {
    // Physical ZKTeco ADMS terminals send Content-Type: text/plain which Express json() skips
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > BIOMETRIC_PUSH_BODY_CAP_BYTES) return null;
      chunks.push(buf);
    }
    rawText = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.byteLength(rawText, 'utf8') > BIOMETRIC_PUSH_BODY_CAP_BYTES) return null;
  return rawText;
}

@Controller(['api/hr/biometric/iclock/:tenantId', 'iclock/:tenantId', 'api/v1/hr/biometric/iclock/:tenantId'])
export class BiometricAdmsWebhookController {
  constructor(private readonly biometricService: BiometricAttendanceService) {}

  @Get('cdata')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async handshake(
    @Param('tenantId') tenantId: string,
    @Query('SN') sn: string | undefined,
    @Query('key') key: string | undefined,
    @Req() req: any,
  ) {
    return this.biometricService.handleAdmsHandshake(tenantId, sn || '', readPushSecret(req, key));
  }

  @Post('cdata')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async receivePush(
    @Param('tenantId') tenantId: string,
    @Query('SN') sn: string | undefined,
    @Query('table') table: string | undefined,
    @Query('key') key: string | undefined,
    @Body() body: unknown,
    @Req() req: any,
  ) {
    const rawText = await readCappedRawBody(body, req);
    if (rawText === null) return 'ERROR: PAYLOAD TOO LARGE';
    return this.biometricService.handleAdmsPush(
      tenantId,
      sn || '',
      table || 'ATTLOG',
      rawText,
      readPushSecret(req, key),
    );
  }

  @Get('getrequest')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async pollCommand(
    @Param('tenantId') tenantId: string,
    @Query('SN') sn: string | undefined,
    @Query('key') key: string | undefined,
    @Req() req: any,
  ) {
    const handshake = await this.biometricService.handleAdmsHandshake(tenantId, sn || '', readPushSecret(req, key));
    return handshake.startsWith('GET OPTION') ? 'OK' : handshake;
  }
}

/**
 * Multi-Brand Hardware Cloud Push Receiver (Hikvision HTTP Listening + Universal JSON Push for Dahua / Anviz / Suprema / Bridges).
 * Axis 5 full lock: tenant-paired path + device push secret, same as ADMS.
 */
@Controller(['api/hr/biometric-push/:tenantId', 'api/v1/hr/biometric-push/:tenantId'])
export class BiometricMultiBrandWebhookController {
  constructor(private readonly biometricService: BiometricAttendanceService) {}

  @Post('hikvision')
  async receiveHikvisionEvent(
    @Param('tenantId') tenantId: string,
    @Query('SN') sn: string | undefined,
    @Query('key') key: string | undefined,
    @Body() body: unknown,
    @Req() req: any,
  ) {
    const rawText = await readCappedRawBody(
      body && typeof body === 'object' && !Buffer.isBuffer(body) && !('rawText' in (body as Record<string, unknown>))
        ? JSON.stringify(body)
        : body,
      req,
    );
    if (rawText === null) {
      return { ok: false, message: 'ERROR: PAYLOAD TOO LARGE' };
    }
    const parsed = parseHikvisionWebhookPayload(rawText);
    const resolvedSn = String(sn || parsed.serialNumber || '').trim();
    if (!resolvedSn) {
      return { ok: false, message: 'ERROR: SN REQUIRED' };
    }
    if (parsed.lines.length === 0) {
      return { ok: true, received: 0 };
    }
    const result = await this.biometricService.handleAdmsPush(
      tenantId,
      resolvedSn,
      'ATTLOG',
      parsed.lines.join('\n'),
      readPushSecret(req, key),
    );
    return { ok: result.startsWith('OK'), result };
  }

  @Post('json')
  async receiveGenericJsonPush(
    @Param('tenantId') tenantId: string,
    @Query('SN') sn: string | undefined,
    @Query('key') key: string | undefined,
    @Body() body: unknown,
    @Req() req: any,
  ) {
    if (Buffer.byteLength(JSON.stringify(body ?? ''), 'utf8') > BIOMETRIC_PUSH_BODY_CAP_BYTES) {
      return { ok: false, message: 'ERROR: PAYLOAD TOO LARGE' };
    }
    const parsed = normalizeGenericJsonPushToAttlogLines(body);
    const resolvedSn = String(sn || parsed.serialNumber || '').trim();
    if (!resolvedSn) {
      return { ok: false, message: 'ERROR: SN REQUIRED' };
    }
    if (parsed.lines.length === 0) {
      return { ok: true, received: 0 };
    }
    const result = await this.biometricService.handleAdmsPush(
      tenantId,
      resolvedSn,
      'ATTLOG',
      parsed.lines.join('\n'),
      readPushSecret(req, key),
    );
    return { ok: result.startsWith('OK'), result };
  }
}
