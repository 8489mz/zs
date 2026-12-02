/*
 * WHAT THIS PINS (INV-CUSTOMER-CODE-HONORED-ON-CREATE, P8 — supervisor-sweep:
 * "customer code ignored", live trial emad 2026-12-02): the create mutation
 * used to build its payload from the scalar fields only, so the shop code
 * typed in the form (metadata.customer_code) never reached the server and
 * the customer was saved under the generated C-<id>. The payload builder
 * now carries the form's metadata through.
 *
 * WHAT IS DRIVEN (pure helper, no rendering): buildCreateCustomerPayload.
 * - Case 1: metadata with a typed code -> the payload carries it.
 * - Case 2: no metadata -> the payload carries no metadata key.
 *
 * NOT DRIVEN: the full CustomerForm render; the backend honor itself
 * (proven by the backend customer-code-honored spec + createCustomer).
 */
import { describe, expect, it } from "vitest";
import {
  buildCreateCustomerPayload,
  type CustomerFormValues,
} from "./useCreateCustomerMutation";

describe("buildCreateCustomerPayload", () => {
  it("carries the typed shop code in metadata", () => {
    const payload = buildCreateCustomerPayload({
      name: "محل اختبار",
      phone: "",
      address: "",
      balance: 0,
      type: "cash",
      creditLimit: 0,
      metadata: { customer_code: "CUST-TEST-99", route: "خط 1" },
    } as CustomerFormValues);
    expect(
      (payload as { metadata?: Record<string, unknown> }).metadata
        ?.customer_code,
    ).toBe("CUST-TEST-99");
  });

  it("carries no metadata key when the form has none", () => {
    const payload = buildCreateCustomerPayload({
      name: "محل اختبار",
      phone: "",
      address: "",
      balance: 0,
      type: "cash",
      creditLimit: 0,
    } as CustomerFormValues);
    expect("metadata" in payload).toBe(false);
  });
});
