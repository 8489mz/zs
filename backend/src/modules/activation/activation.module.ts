import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ActivationController } from './activation.controller';
import { ActivationService } from './activation.service';
import { DesktopActivationGuard } from './desktop-activation.guard';

@Module({
  controllers: [ActivationController],
  providers: [
    ActivationService,
    {
      provide: APP_GUARD,
      useClass: DesktopActivationGuard,
    },
  ],
  exports: [ActivationService],
})
export class ActivationModule {}
