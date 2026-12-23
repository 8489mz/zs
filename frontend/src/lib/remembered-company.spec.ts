import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRememberedCompany,
  readRememberedCompany,
  rememberCompany,
} from "./remembered-company";

// INV-LOGIN-REMEMBERED-COMPANY-PAIR: code and name move together.
describe("remembered company pair", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("stores code and name together from one source", () => {
    rememberCompany("emad", "عماد فخري");
    expect(readRememberedCompany()).toEqual({
      code: "emad",
      name: "عماد فخري",
    });
  });

  it("changing the code without a name clears the old name", () => {
    rememberCompany("emad", "عماد فخري");
    rememberCompany("other-co");
    expect(readRememberedCompany()).toEqual({ code: "other-co", name: null });
    expect(localStorage.getItem("zs_last_company_name")).toBeNull();
  });

  it("rewriting the same code without a name keeps its name", () => {
    rememberCompany("emad", "عماد فخري");
    rememberCompany("emad");
    expect(readRememberedCompany()).toEqual({
      code: "emad",
      name: "عماد فخري",
    });
  });

  it("a link code differing from the stored code clears the stored name", () => {
    rememberCompany("emad", "عماد فخري");
    expect(readRememberedCompany("other-co")).toEqual({
      code: "other-co",
      name: null,
    });
    expect(localStorage.getItem("zs_last_company_name")).toBeNull();
  });

  it("a link code equal to the stored code keeps the pair", () => {
    rememberCompany("emad", "عماد فخري");
    expect(readRememberedCompany("emad")).toEqual({
      code: "emad",
      name: "عماد فخري",
    });
  });

  it("a name without a code never survives a read", () => {
    localStorage.setItem("zs_last_company_name", "عماد فخري");
    expect(readRememberedCompany()).toEqual({ code: null, name: null });
    expect(localStorage.getItem("zs_last_company_name")).toBeNull();
  });

  it("clear removes both keys", () => {
    rememberCompany("emad", "عماد فخري");
    clearRememberedCompany();
    expect(readRememberedCompany()).toEqual({ code: null, name: null });
  });
});
