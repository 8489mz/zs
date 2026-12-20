import { Controller, Get } from '@nestjs/common';
import * as os from 'os';
import { isDesktopRuntimeMode } from '../../config/app-mode';

@Controller(['api/runtime/health', 'api/v1/runtime/health'])
export class RuntimeHealthController {
  @Get()
  getRuntimeHealth() {
    const appMode = String(process.env.APP_MODE || '')
      .trim()
      .toUpperCase();
    const runtimeMode = process.env.ELECTRON_RUNTIME_MODE || 'standalone';
    return {
      ok: true,
      runtimeMode,
      appMode: appMode || null,
      desktop: isDesktopRuntimeMode(appMode),
      lanServer: runtimeMode === 'lan_server',
      // Desktop health never depends on cloud reachability: a shop with no
      // internet is healthy as long as this local backend answers.
      cloudRequired: false,
      serverName: os.hostname(),
      version: process.env.APP_VERSION || process.env.npm_package_version || 'dev',
    };
  }
}
