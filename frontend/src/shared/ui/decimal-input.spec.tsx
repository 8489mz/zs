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
  const [valid, setValid] = useState(true);
  return (
    <>
      <DecimalInput
        aria-label="amount"
        value={value}
        onValueChange={setValue}
        onValidityChange={setValid}
        emptyWhenZero
      />
      <output data-testid="value">{value}</output>
      <button type="button" disabled={!valid}>
        confirm
      </button>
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
  const [valid, setValid] = useState(true);
  return (
    <>
      <DecimalTextInput
        aria-label="paid"
        value={value}
        onValueChange={setValue}
        onValidityChange={setValid}
      />
      <output data-testid="value">{value}</output>
      <button type="button" disabled={!valid}>
        confirm
      </button>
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
    [".5", "0.5", ".5"],
    ["٢٫٥", "2.5"],
  ])("typing %s char by char yields %s", (typed: string, expected: string, shown?: string) => {
    render(<NumberHarness />);
    const input = screen.getByLabelText("amount") as HTMLInputElement;
    fireEvent.focus(input);
    typeCharByChar(input, typed);
    expect(input.value).toBe(shown ?? expected);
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

  it.each(["1,250", "١،٢٥٠", "١٬٢٥٠"])(
    "invalid %s is retained visible, error shown, confirm blocked",
    (typed) => {
      render(<NumberHarness />);
      const input = screen.getByLabelText("amount") as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: typed } });
      expect(input.value).toContain(typed.includes("،") ? "،" : typed.includes("٬") ? "٬" : ",");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(screen.getByRole("alert").textContent).toContain("من غير فاصلة");
      expect(screen.getByText("confirm")).toBeDisabled();
      fireEvent.blur(input);
      expect(input.value).not.toBe("");
      expect(screen.getByRole("alert")).toBeTruthy();
      // Fixing the draft clears the error and unblocks confirm.
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "1250" } });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("confirm")).not.toBeDisabled();
      expect(screen.getByTestId("value").textContent).toBe("1250");
    },
  );

  it("string-state paid field keeps trailing dot, retains comma, blocks confirm", () => {
    render(<TextHarness />);
    const input = screen.getByLabelText("paid") as HTMLInputElement;
    typeCharByChar(input, "1250.");
    expect(input.value).toBe("1250.");
    fireEvent.change(input, { target: { value: "1,250" } });
    expect(input.value).toBe("1,250");
    expect(screen.getByTestId("value").textContent).toBe("1,250");
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("confirm")).toBeDisabled();
  });

  it("strict parser never truncates at a comma", () => {
    expect(parseDecimalInput("1,250")).toMatchObject({ ok: false });
    expect(parseDecimalInput("12,75")).toMatchObject({ ok: false });
    expect(parseDecimalInput("١٢٫٧٥")).toEqual({ ok: true, value: 12.75 });
    expect(parseDecimalInput("")).toEqual({ ok: true, value: null });
    expect(parseDecimalInput("-5")).toMatchObject({ ok: false });
    expect(parseDecimalInput(".5")).toEqual({ ok: true, value: 0.5 });
    expect(parseDecimalInput("١،٢٥٠")).toMatchObject({ ok: false });
    expect(parseDecimalInput("١٬٢٥٠")).toMatchObject({ ok: false });
    expect(parseDecimalInput("1.2.3")).toMatchObject({ ok: false });
  });
});
