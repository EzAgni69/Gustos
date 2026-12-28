import { describe, expect, it } from "vitest";
import { WINDOWS_PRINT_SCRIPT, windowsPrintJob } from "../windows-printer.js";

const NAME = "EPSON TM-T82  Receipt Printer (Copy 1)";

describe("printing to a Windows printer", () => {
  it("passes a name with many spaces on unchanged", () => {
    const job = windowsPrintJob("C:\\Users\\Front Desk\\bill.bin", NAME);
    expect(job.env).toEqual({ GUSTO_PRINT_NAME: NAME, GUSTO_PRINT_FILE: "C:\\Users\\Front Desk\\bill.bin" });
    expect(job.args.join(" ")).not.toContain("EPSON");
  });

  it("sends the script whole and within the Windows command length limit", () => {
    const job = windowsPrintJob("x", NAME);
    expect(Buffer.from(job.args.at(-1)!, "base64").toString("utf16le")).toBe(WINDOWS_PRINT_SCRIPT);
    expect(job.args.join(" ").length).toBeLessThan(32_000);
  });

  it("never puts a printer name on a command line", () => {
    const job = windowsPrintJob("x", "\\\\front\\bill&calc");
    expect(job.command).toBe("powershell.exe");
    expect(job.args.join(" ")).not.toContain("calc");
    expect(job.env.GUSTO_PRINT_NAME).toBe("\\\\front\\bill&calc");
  });
});
