import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

interface CommitCategory {
  features: string[];
  fixes: string[];
  database: string[];
  other: string[];
}

/*
 * Per-release random activation passcode (INV-OFFLINE-UPDATE-PASSCODE-RANDOM):
 * the old scheme derived the code deterministically as SHA-256 of a fixed
 * literal + version, so anyone holding the public repo could recompute the
 * code for ANY version. The value is now fresh randomness per call, minted
 * only here at release time and printed once for the seller — it is never
 * written into the published manifest (which is public) and never derived
 * anywhere else. Keep this copy in sync with the service copy in
 * offline-releases.service.ts (same name, same format).
 */
function generateReleasePasscode(version: string): string {
  const clean = version.replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
  const h = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `ZS-UPD-${clean || '100'}-${h.substring(0, 4)}-${h.substring(4, 8)}`;
}

function extractGitChangelog(): { changelogMarkdown: string; commitCount: number } {
  try {
    const rawLogs = execSync('git log -n 40 --pretty=format:"%s"', {
      encoding: 'utf8',
      cwd: path.resolve(__dirname, '../..'),
    });
    const lines = rawLogs
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const categories: CommitCategory = {
      features: [],
      fixes: [],
      database: [],
      other: [],
    };

    for (const line of lines) {
      const lower = line.toLowerCase();
      if (lower.startsWith('feat') || lower.includes('feature') || lower.includes('add') || lower.includes('جديد')) {
        categories.features.push(line);
      } else if (
        lower.startsWith('fix') ||
        lower.includes('bug') ||
        lower.includes('إصلاح') ||
        lower.includes('حل مشكلة')
      ) {
        categories.fixes.push(line);
      } else if (
        lower.includes('migration') ||
        lower.includes('schema') ||
        lower.includes('db') ||
        lower.includes('قاعدة بيانات')
      ) {
        categories.database.push(line);
      } else if (!lower.startsWith('merge') && !lower.startsWith('chore')) {
        categories.other.push(line);
      }
    }

    function cleanCommitMessage(msg: string): string {
      return msg.replace(/^(feat|fix|perf|refactor|docs|style|test|build|ci|chore)(\([^)]+\))?:\s*/i, '').trim();
    }

    const sections: string[] = [];

    if (categories.features.length > 0) {
      sections.push(
        '#### الميزات والتحسينات الجديدة:\n' +
          categories.features
            .slice(0, 8)
            .map((f) => `- ${cleanCommitMessage(f)}`)
            .join('\n'),
      );
    }

    if (categories.fixes.length > 0) {
      sections.push(
        '#### الإصلاحات والاستقرار العام:\n' +
          categories.fixes
            .slice(0, 8)
            .map((f) => `- ${cleanCommitMessage(f)}`)
            .join('\n'),
      );
    }

    if (categories.database.length > 0) {
      sections.push(
        '#### ترقيات قاعدة البيانات والأمان:\n' +
          categories.database
            .slice(0, 5)
            .map((f) => `- ${cleanCommitMessage(f)}`)
            .join('\n'),
      );
    }

    if (sections.length === 0) {
      sections.push('#### تحديثات عامة:\n- تحسينات عامة على أداء واستقرار النظام وترقية الواجهات.');
    }

    return {
      changelogMarkdown: sections.join('\n\n'),
      commitCount: lines.length,
    };
  } catch {
    return {
      changelogMarkdown: '#### تحديثات عامة:\n- تحسينات شاملة على تجربة المستخدم وسرعة استجابة النظام.',
      commitCount: 0,
    };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const targetVersion = (args.find((a) => !a.startsWith('--')) || '1.1.15').trim();
  const zipFlagIndex = args.indexOf('--zip');
  const explicitZipPath = zipFlagIndex >= 0 && args[zipFlagIndex + 1] ? path.resolve(args[zipFlagIndex + 1]) : '';
  const updateRepo = String(process.env.ZS_OFFLINE_UPDATE_REPO || '8489mx/zsupdates').trim() || '8489mx/zsupdates';
  const zipName = `Z-ERP-Patch-v${targetVersion}.zip`;
  const defaultZipPath = path.resolve(__dirname, '../../release/updates', zipName);
  const resolvedZipPath = explicitZipPath || (fs.existsSync(defaultZipPath) ? defaultZipPath : '');

  console.log('===================================================');
  console.log('Z-ERP Enterprise Release Generator');
  console.log(`Target Version: ${targetVersion}`);
  console.log(`Update Channel: ${updateRepo}`);
  console.log('===================================================');

  const { changelogMarkdown, commitCount } = extractGitChangelog();
  const passcode = generateReleasePasscode(targetVersion);

  let sha256: string | undefined;
  let sizeBytes: number | undefined;
  if (resolvedZipPath && fs.existsSync(resolvedZipPath)) {
    const fileBytes = fs.readFileSync(resolvedZipPath);
    sha256 = crypto.createHash('sha256').update(fileBytes).digest('hex').toLowerCase();
    sizeBytes = fileBytes.length;
    console.log(`Computed SHA-256 from ${resolvedZipPath}: ${sha256} (${sizeBytes} bytes)`);
  } else {
    console.warn(
      `WARNING: Patch ZIP not found at ${defaultZipPath}. SA4 requires a valid 64-hex sha256 before promoting/applying — pass --zip <path> or run npm run build:up.`,
    );
  }

  console.log(`\nParsed ${commitCount} recent commits from Git.`);
  console.log(`\nGenerated Activation Passcode: \x1b[32m${passcode}\x1b[0m`);
  console.log(`\nAuto-Generated Arabic Changelog:\n`);
  console.log(changelogMarkdown);
  console.log('\n===================================================');

  const manifest: Record<string, unknown> = {
    version: targetVersion,
    generatedAt: new Date().toISOString(),
    // No passcode here: the manifest is published to the public releases
    // repo, so a code inside it would be public. The seller provisions the
    // printed code into the release row (setReleasePasscode) and gives it to
    // the client out-of-band.
    requiresPasscode: true,
    changelog: changelogMarkdown,
    // Update channel: the public releases-only repo (source of truth:
    // OFFLINE_UPDATE_REPO_DEFAULT in offline-releases.service.ts).
    patchUrl: `https://github.com/${updateRepo}/releases/download/v${targetVersion}/${zipName}`,
    ...(sha256 ? { sha256 } : {}),
    ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
  };

  const outputDir = path.resolve(__dirname, '../runtime/releases');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  const rootReleasesDir = path.resolve(__dirname, '../../releases');
  if (!fs.existsSync(rootReleasesDir)) fs.mkdirSync(rootReleasesDir, { recursive: true });

  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  const manifestPath = path.join(outputDir, `manifest-${targetVersion}.json`);
  fs.writeFileSync(manifestPath, manifestJson, 'utf8');

  const rootManifestPath = path.join(rootReleasesDir, `manifest-${targetVersion}.json`);
  fs.writeFileSync(rootManifestPath, manifestJson, 'utf8');

  const rootLatestManifestPath = path.join(rootReleasesDir, `manifest-latest.json`);
  fs.writeFileSync(rootLatestManifestPath, manifestJson, 'utf8');

  // Seller-only record of the code, kept out of the tracked releases dir:
  // backend/runtime/ is gitignored and never published.
  const passcodeRecordPath = path.join(outputDir, `passcode-${targetVersion}.txt`);
  fs.writeFileSync(
    passcodeRecordPath,
    `Activation passcode for v${targetVersion}: ${passcode}\n` +
      (sha256 ? `SHA-256: ${sha256}\nSize (bytes): ${sizeBytes}\n` : '') +
      `Provision it into the release row (admin: set release passcode) and give it to the client out-of-band. Never publish this file.\n`,
    'utf8',
  );

  console.log(`Release manifest saved to: ${manifestPath}`);
  console.log(`Root Release manifest saved to: ${rootManifestPath}`);
  console.log(`Root Latest manifest saved to: ${rootLatestManifestPath}`);
  console.log(`Seller-only passcode record saved to: ${passcodeRecordPath}`);
}

main().catch(console.error);
