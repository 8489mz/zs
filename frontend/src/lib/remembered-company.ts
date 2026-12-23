/**
 * INV-LOGIN-REMEMBERED-COMPANY-PAIR (2026-12-23): the remembered
 * company code and name are one pair from one source. They used to be
 * two independent localStorage keys written by different screens —
 * the employee portal and mobile punch changed the code without the
 * name, and a ?c= link code won over the stored code while the old
 * name stayed on screen — so the login page displayed one company
 * while submitting another company's code and login failed with a
 * generic message. Every writer goes through here: changing the code
 * without a matching name clears the name, and a link code that
 * differs from the stored code clears the stored name.
 */

export const REMEMBERED_COMPANY_CODE_KEY = "zs_last_company_code";
export const REMEMBERED_COMPANY_NAME_KEY = "zs_last_company_name";

export interface RememberedCompany {
  code: string | null;
  name: string | null;
}

function storage(): Storage | null {
  return typeof localStorage !== "undefined" ? localStorage : null;
}

/**
 * Read the remembered pair. A link code (?c= / ?tenant=) wins over the
 * stored code; when it differs, the stored name belongs to another
 * company, so it is cleared and never displayed beside the link code.
 */
export function readRememberedCompany(
  linkCode?: string | null,
): RememberedCompany {
  const store = storage();
  const storedCode =
    store?.getItem(REMEMBERED_COMPANY_CODE_KEY)?.trim() || null;
  const storedName =
    store?.getItem(REMEMBERED_COMPANY_NAME_KEY)?.trim() || null;
  const fromLink = linkCode?.trim() || null;

  if (fromLink) {
    if (storedCode && fromLink !== storedCode) {
      store?.removeItem(REMEMBERED_COMPANY_NAME_KEY);
      return { code: fromLink, name: null };
    }
    return {
      code: fromLink,
      name: storedCode === fromLink ? storedName : null,
    };
  }

  // A name without its code is meaningless and must never render alone.
  if (!storedCode && storedName) store?.removeItem(REMEMBERED_COMPANY_NAME_KEY);
  return { code: storedCode, name: storedCode ? storedName : null };
}

/**
 * Store the pair together. Passing a name stores both from the same
 * source; omitting it keeps the stored name only when the code is
 * unchanged, otherwise the old name is cleared with the code change.
 */
export function rememberCompany(code: string, name?: string | null): void {
  const store = storage();
  const nextCode = code.trim();
  if (!store || !nextCode) return;
  const previousCode =
    store.getItem(REMEMBERED_COMPANY_CODE_KEY)?.trim() || null;
  store.setItem(REMEMBERED_COMPANY_CODE_KEY, nextCode);
  const nextName = name?.trim() || null;
  if (nextName) {
    store.setItem(REMEMBERED_COMPANY_NAME_KEY, nextName);
  } else if (previousCode !== nextCode) {
    store.removeItem(REMEMBERED_COMPANY_NAME_KEY);
  }
}

export function clearRememberedCompany(): void {
  const store = storage();
  store?.removeItem(REMEMBERED_COMPANY_CODE_KEY);
  store?.removeItem(REMEMBERED_COMPANY_NAME_KEY);
}
