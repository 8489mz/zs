import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';
import { RequirePermissions, RequireAnyPermission } from '../../core/auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../core/auth/guards/permissions.guard';
import { SessionAuthGuard } from '../../core/auth/guards/session-auth.guard';
import { RequestWithAuth } from '../../core/auth/interfaces/request-with-auth.interface';
import { UpsertServiceDto } from './dto/upsert-service.dto';
import { ServicesService } from './services.service';
import { RequireFeature } from '../../core/auth/decorators/feature.decorator';

@Controller('api')
@UseGuards(SessionAuthGuard, PermissionsGuard)
@UseInterceptors(IdempotencyInterceptor)
@RequireFeature('services')
export class ServicesController {
  constructor(private readonly servicesService: ServicesService) {}

  @Get(['services', 'v1/services'])
  @RequireAnyPermission('services', 'sales')
  listServices(@Query() query: Record<string, unknown>, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.servicesService.listServices(query, req.authContext!);
  }

  @Post(['services', 'v1/services'])
  @RequirePermissions('services')
  createService(@Body() payload: UpsertServiceDto, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.servicesService.createService(payload, req.authContext!);
  }

  @Put(['services/:id', 'v1/services/:id'])
  @RequirePermissions('services')
  updateService(
    @Param('id', ParseIntPipe) id: number,
    @Body() payload: UpsertServiceDto,
    @Req() req: RequestWithAuth,
  ): Promise<Record<string, unknown>> {
    return this.servicesService.updateService(id, payload, req.authContext!);
  }

  // Prompt 8 [X12]: deleting a financial service reverses its journal
  // and treasury legs, so it requires canDelete, not plain services.
  @Delete(['services/:id', 'v1/services/:id'])
  @RequirePermissions('canDelete')
  deleteService(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithAuth): Promise<Record<string, unknown>> {
    return this.servicesService.deleteService(id, req.authContext!);
  }
}
