/**
 * Typed customer codes (INV-CUSTOMER-CODE-HONORED-ON-CREATE): a code typed
 * on create is the customer's code, stored and displayed verbatim. The
 * system generates C-<id> only when no code was typed. Before this, the
 * typed code was dropped by the create mutation, overwritten with the
 * generated code in createCustomer, and mangled into C-<trailing digits>
 * on every display — so a typed "CUST-TEST-99" never survived to any
 * screen (live trial emad 2026-12-02: saved as "#C-3070", routes table
 * showed "C-0099").
 */

/** Read a typed code from a create/update metadata object, if one was entered. */
export function readTypedCustomerCode(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object') return '';
  const meta = metadata as Record<string, unknown>;
  const raw = meta.customer_code ?? meta.code;
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^#/, '');
}

/** A typed code wins verbatim; only a missing/blank code falls back to the generated one. */
export function resolveEffectiveCustomerCode(typedCode: string, generatedCode: string): string {
  return typedCode ? typedCode : generatedCode;
}
