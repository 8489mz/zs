import { Type } from 'class-transformer';
import { IsArray, IsNumber, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';

export class DesktopTelemetryBreadcrumbDto {
  @IsOptional()
  @IsString()
  @MaxLength(24)
  kind?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  label?: string;

  @IsOptional()
  @IsNumber()
  status?: number;
}

export class DesktopTelemetryEventDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  eventId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  message?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  stack?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  componentStack?: string;

  @IsOptional()
  @IsString()
  @MaxLength(260)
  route?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  method?: string;

  @IsOptional()
  @IsString()
  @MaxLength(260)
  path?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  code?: string;

  @IsOptional()
  @IsNumber()
  status?: number;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  pgCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  pgTable?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  pgColumn?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  pgConstraint?: string;

  @IsOptional()
  @IsNumber()
  apiStatus?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  apiCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  appVersion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  runtimeMode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  clientNodeId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  activityType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  userSummary?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  requestId?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DesktopTelemetryBreadcrumbDto)
  breadcrumbs?: DesktopTelemetryBreadcrumbDto[];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  occurredAt?: string;
}

export class DesktopTelemetryBatchDto extends DesktopTelemetryEventDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DesktopTelemetryEventDto)
  events?: DesktopTelemetryEventDto[];
}
