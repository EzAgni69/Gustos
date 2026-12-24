import { createCustomerSchema, createUserSchema } from "@gusto/api-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toCsv } from "../csv";
import { localDay } from "../day";
import { formProblem, formResolver } from "../form";
import { placeOfSupply, singleGstRate } from "../gst";
import { pageAfterLogin } from "../outlet-context";

const check = async (schema: Parameters<typeof formResolver>[0], values: Record<string, unknown>) =>
  formResolver(schema)(values, undefined, { fields: {}, shouldUseNativeValidation: false });

describe("forms", () => {
  it("saves a guest without an e-mail address", async () => {
    const { errors, values } = await check(createCustomerSchema, { name: "Walk in", phone: "98", email: "", notes: "" });
    expect(errors).toEqual({});
    expect(values).toMatchObject({ name: "Walk in", email: undefined });
  });

  it("saves a staff member whose PIN, e-mail and branch stay blank", async () => {
    const { errors } = await check(createUserSchema, { name: "Asha", role: "MANAGER", email: "", pin: "", phone: "", outletId: "" });
    expect(errors).toEqual({});
  });

  it("still refuses what is wrong, and names the field", async () => {
    const wrong = await check(createCustomerSchema, { name: "Asha", phone: "98", email: "not-an-address" });
    expect(formProblem(wrong.errors)).toBe("Email: Invalid email");
    const blank = await check(createCustomerSchema, { name: "  ", phone: "98" });
    expect(formProblem(blank.errors)).toBe("Name: please fill this in.");
  });
});

describe("files", () => {
  it("keeps commas, quotes and line breaks in one cell, and never starts a formula", () => {
    const csv = toCsv([["A, B", 'say "hi"', "two\nlines", "=1+1", "+919800000000", -5, null]]);
    expect(csv).toBe('\uFEFF"A, B","say ""hi""","two\nlines",\'=1+1,+919800000000,-5,\r\n');
  });

  it("files GST under the state of the GST number", () => {
    expect(placeOfSupply(["24AAACH7409R1ZZ", null], "24AAACH7409R1ZZ")).toEqual({ place: "24-Gujarat" });
    expect(placeOfSupply(["24AAACH7409R1ZZ", "27AAACH7409R1ZZ"])).toHaveProperty("problem");
    expect(placeOfSupply([null], null)).toHaveProperty("problem");
    expect(singleGstRate(1000, 50)).toBe("5.00");
    expect(singleGstRate(1000, 90)).toBeNull();
  });
});

describe("days", () => {
  afterEach(() => vi.useRealTimers());
  it("is today by the clock on the wall, also just after midnight", () => {
    expect(localDay(new Date(2026, 11, 25, 0, 10))).toBe("2026-12-25");
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});

describe("after signing in", () => {
  it("goes back to the page asked for, but never to another site", () => {
    expect(pageAfterLogin("?next=%2Freports%3Fa%3D1")).toBe("/reports?a=1");
    for (const bad of ["", "?next=https%3A%2F%2Fevil.test", "?next=%2F%2Fevil.test", "?next=%2F%5Cevil.test", "?next=%2Flogin"]) {
      expect(pageAfterLogin(bad)).toBe("/");
    }
  });
});
