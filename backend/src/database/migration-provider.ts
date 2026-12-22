import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Migration, MigrationProvider as KyselyMigrationProvider } from 'kysely';

export class FileMigrationProvider implements KyselyMigrationProvider {
  constructor(private readonly migrationsPath: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    // Prompt 3 [F11]: fail closed. A missing/empty migrations path
    // used to return {} silently, so a broken deploy package looked
    // like "no migrations pending" and shipped code against an old
    // schema. Throwing stops the deploy instead.
    if (!this.migrationsPath || !existsSync(this.migrationsPath)) {
      throw new Error(
        `Migrations path is missing or does not exist: ${this.migrationsPath || '(empty)'} — refusing to continue with an unknown schema`,
      );
    }

    const isTsRuntime = __filename.endsWith('.ts');

    const files = readdirSync(this.migrationsPath)
      .filter(
        (name) =>
          !name.endsWith('.d.ts') &&
          !name.endsWith('.map') &&
          (isTsRuntime ? name.endsWith('.ts') || name.endsWith('.js') : name.endsWith('.js')),
      )
      .sort();

    if (files.length === 0) {
      throw new Error(
        `Migrations path contains no migration files: ${this.migrationsPath} — refusing to continue with an unknown schema`,
      );
    }

    const migrations: Record<string, Migration> = {};

    for (const fileName of files) {
      const fullPath = join(this.migrationsPath, fileName);
      if (!existsSync(fullPath)) continue;
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- dynamic migration path: require() is the only sync loader that reads both .ts (ts-node) and .js (compiled) migration files; await import() cannot load .ts under ts-node CJS.
        const migrationModule = require(fullPath) as {
          migration?: Migration;
          default?: Migration;
          up?: Migration['up'];
          down?: Migration['down'];
        };
        const key = fileName.replace(/\.(ts|js)$/, '');
        if (migrationModule.migration && typeof migrationModule.migration.up === 'function') {
          migrations[key] = migrationModule.migration;
        } else if (migrationModule.default && typeof migrationModule.default.up === 'function') {
          migrations[key] = migrationModule.default;
        } else if (typeof migrationModule.up === 'function') {
          migrations[key] = {
            up: migrationModule.up,
            down: migrationModule.down,
          };
        } else {
          // Runtime-invalid migration file (no up/migration/default
          // export): fail closed instead of silently skipping it,
          // which would leave the schema behind the code.
          throw new Error(
            `Migration file ${fullPath} does not export a valid migration (expected migration, default, or up) — refusing to continue`,
          );
        }
      } catch (err) {
        // If a file is being written or missing during hot reload, throw clear error
        throw new Error(
          `Failed to load migration file at ${fullPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return migrations;
  }
}
