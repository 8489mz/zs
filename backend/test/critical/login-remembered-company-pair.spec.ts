// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain-Node ESM spec, see header.
// @ts-nocheck
/*
 * INV-LOGIN-REMEMBERED-COMPANY-PAIR: the remembered company code and
 * name are one pair from one source. The login screen displayed the
 * stored name while a ?c= link code (or a code rewritten by the
 * employee portal / mobile punch without its name) was submitted, so
 * login failed generically against another company (owner, live,
 * 2026-12-23). Every writer now goes through the remembered-company
 * helper, a differing link code clears the stored name, and the
 * server answers an unmatched explicit company code with the specific
 * COMPANY_CODE_NOT_FOUND instead of a generic credentials failure.
 *
 * HARNESS: source pins on the writers and the server error; the pair
 * behaviour itself is driven by frontend/src/lib/remembered-company.spec.ts.
 * RED: pre-fix useLoginForm read the name key independently of the
 * link code, both HR writers setItem'd the code alone, and
 * authenticate() fell through with the raw unmatched code.
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/login-remembered-company-pair.spec.ts`
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(__dirname, rel), 'utf8');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.spec\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

async function main(): Promise<void> {
  // 1. No screen writes either key directly; the helper is the only writer.
  const frontendSrc = resolve(__dirname, '../../../frontend/src');
  const directWriters = walk(frontendSrc).filter((file) => {
    if (file.endsWith('lib/remembered-company.ts')) return false;
    const text = readFileSync(file, 'utf8');
    return /localStorage\.(setItem|removeItem)\('zs_last_company_(code|name)'/.test(text);
  });
  assert.deepEqual(directWriters, [], `direct remembered-company writers remain: ${directWriters.join(', ')}`);

  // 2. The three known writers go through the pair helper.
  for (const rel of [
    '../../../frontend/src/features/auth/hooks/useLoginForm.ts',
    '../../../frontend/src/features/hr/components/portal/EmployeePortalLogin.tsx',
    '../../../frontend/src/features/hr/pages/MobilePunchPage.tsx',
  ]) {
    assert.ok(read(rel).includes("from '@/lib/remembered-company'"), `${rel} must use the pair helper`);
  }
  const loginForm = read('../../../frontend/src/features/auth/hooks/useLoginForm.ts');
  assert.ok(loginForm.includes('readRememberedCompany('), 'login reads code+name as one pair');
  assert.ok(!loginForm.includes("getItem('zs_last_company_name')"), 'login never reads the name alone');

  // 3. Server: an explicit code matching no tenant is a specific error.
  const session = read('../../src/core/auth/services/session.service.ts');
  assert.ok(session.includes("code: 'COMPANY_CODE_NOT_FOUND'"), 'specific unmatched-code error');
  assert.ok(session.includes('لا يطابق أي منشأة مسجلة'), 'Arabic message names the problem');
  assert.ok(
    session.includes('if (error instanceof UnauthorizedException) throw error;'),
    'the specific error is not swallowed by the lookup fallback',
  );

  console.log('login-remembered-company-pair: OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
