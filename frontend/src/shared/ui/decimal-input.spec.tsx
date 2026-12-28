import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  DecimalInput,
  DecimalTextInput,
  parseDecimalInput,
} from "./decimal-input";

function typeCharByChar(input: HTMLInputElement, text: string) {
  for (const ch of text) {
    fireEvent.change(input, { target: { value: input.value + ch } });
  }
}

function NumberHarness({ initial = 0 }: { initial?: number }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <DecimalInput
        aria-label="amount"
        value={value}
        onValueChange={setValue}
        emptyWhenZero
      />
      <output data-testid="value">{value}</output>
      <button type="button" onClick={() => setValue(50)}>
        preset
      </button>
      <button type="button" onClick={() => setValue(0)}>
        reset
      </button>
    </>
  );
}

function TextHarness() {
  const [value, setValue] = useState("");
  return (
    <>
      <DecimalTextInput
        aria-label="paid"
        value={value}
        onValueChange={setValue}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

// INV-VAN-DECIMAL-INPUT-DRAFT: a number-state decimal field must keep the
// typed draft, so "2.5" can never collapse to 25 when the dot is rendered
// back through Number. Commas are refused, never guessed.
describe("DecimalInput (INV-VAN-DECIMAL-INPUT-DRAFT)", () => {
  it.each([
    ["2.5", "2.5"],
    ["12.75", "12.75"],
    ["0.5", "0.5"],
    ["٢٫٥", "2.5"],
  ])("typing %s char by char yields %s", (typed, expected) => {
    render(<NumberHarness />);
    const input = screen.getByLabelText("amount") as HTMLInputElement;
    fireEvent.focus(input);
    typeCharByChar(input, typed);
    expect(input.value).toBe(expected);
    expect(screen.getByTestId("value").textContent).toBe(expected);
  });

  it("clearing emits 0 and preset/reset sync from outside", () => {
    render(<NumberHarness initial={12.75} />);
    const input = screen.getByLabelText("amount") as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    expect(screen.getByTestId("value").textContent).toBe("0");
    fireEvent.click(screen.getByText("preset"));
    expect(input.value).toBe("50");
    fireEvent.click(screen.getByText("reset"));
    expect(input.value).toBe("");
  });

  it("comma is refused with a clear message, value unchanged", () => {
    render(<NumberHarness />);
    const input = screen.getByLabelText("amount") as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "1,250" } });
    expect(input.value).toBe("");
    expect(screen.getByTestId("value").textContent).toBe("0");
    expect(screen.getByRole("alert").textContent).toContain("من غير فاصلة");
  });

  it("string-state paid field keeps trailing dot and refuses comma", () => {
    render(<TextHarness />);
    const input = screen.getByLabelText("paid") as HTMLInputElement;
    typeCharByChar(input, "1250.");
    expect(input.value).toBe("1250.");
    fireEvent.change(input, { target: { value: "1,250" } });
    expect(input.value).toBe("1250.");
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("strict parser never truncates at a comma", () => {
    expect(parseDecimalInput("1,250")).toMatchObject({ ok: false });
    expect(parseDecimalInput("12,75")).toMatchObject({ ok: false });
    expect(parseDecimalInput("١٢٫٧٥")).toEqual({ ok: true, value: 12.75 });
    expect(parseDecimalInput("")).toEqual({ ok: true, value: null });
    expect(parseDecimalInput("-5")).toMatchObject({ ok: false });
    expect(parseDecimalInput("1.2.3")).toMatchObject({ ok: false });
  });
});
