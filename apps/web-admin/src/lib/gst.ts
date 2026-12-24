import { getStateCodeFromGSTIN } from "@gusto/core-logic";

const STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
  "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};

/**
 * "24-Gujarat" for the branches of a GST return, from their GST numbers
 * (the company's number where a branch has none). A return is filed per state,
 * so branches of two states cannot share one file.
 */
export function placeOfSupply(gstNumbers: (string | null | undefined)[], companyGst?: string | null): { place: string } | { problem: string } {
  const codes = new Set(gstNumbers.map((gst) => getStateCodeFromGSTIN(gst?.trim() || companyGst?.trim() || "") ?? ""));
  if (codes.size > 1 && !codes.has("")) return { problem: "These outlets are in different states. Pick one outlet: GST returns are filed per state." };
  const [code = ""] = codes;
  if (codes.size !== 1 || !STATES[code]) return { problem: "Enter the GST number of the outlet (Outlets page) or the company (Settings) first." };
  return { place: `${code}-${STATES[code]}` };
}

/** The GST rate behind these totals, or null when dishes with different rates are mixed. */
export function singleGstRate(taxable: number, tax: number): string | null {
  if (taxable <= 0) return "5.00";
  const actual = (tax / taxable) * 100;
  const rate = [0, 5, 12, 18, 28].find((r) => Math.abs(r - actual) < 0.05);
  return rate === undefined ? null : rate.toFixed(2);
}
