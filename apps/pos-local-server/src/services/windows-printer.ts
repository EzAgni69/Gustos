/**
 * Gusto POS Local Server — printing to a printer installed in Windows
 *
 * Hands the ESC/POS bytes to the Windows spooler under the printer's own name,
 * so the printer needs no sharing and its name may contain spaces. Printers on
 * another computer (\\computer\printer) work the same way. (The old `print /D:`
 * command reported success even when nothing was printed.)
 *
 * The name and the file travel as environment variables: nothing in a printer
 * name can break, or become part of, the script.
 */

export interface WindowsPrintJob {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const SPOOLER_CLASS = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class GustoRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DocInfo { public string Name; public string Output; public string Type; }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr printer);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int StartDocPrinter(IntPtr printer, int level, [In] DocInfo info);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr printer);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr printer, byte[] data, int count, out int written);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static void Send(string name, byte[] data) {
    IntPtr printer;
    Check(OpenPrinter(name, out printer, IntPtr.Zero));
    try {
      DocInfo info = new DocInfo();
      info.Name = "Gusto POS";
      info.Type = "RAW";
      Check(StartDocPrinter(printer, 1, info) != 0);
      try {
        Check(StartPagePrinter(printer));
        int sent = 0;
        while (sent < data.Length) {
          byte[] rest = new byte[data.Length - sent];
          Array.Copy(data, sent, rest, 0, rest.Length);
          int written;
          Check(WritePrinter(printer, rest, rest.Length, out written));
          if (written <= 0) throw new Exception("The printer took no data");
          sent += written;
        }
        Check(EndPagePrinter(printer));
      } finally { EndDocPrinter(printer); }
    } finally { ClosePrinter(printer); }
  }
}`;

// Names are compared without regard to capitals or the number of spaces: a
// double space, or one at the end, cannot be seen in the Windows printer list.
export const WINDOWS_PRINT_SCRIPT = `$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Drawing
  $installed = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters)
  $wanted = $env:GUSTO_PRINT_NAME
  if (-not $wanted) {
    $name = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName
  } else {
    $name = $installed | Where-Object { $_ -ceq $wanted } | Select-Object -First 1
    if (-not $name) {
      $plain = ($wanted -replace '\\s+', ' ').Trim()
      $same = @($installed | Where-Object { ($_ -replace '\\s+', ' ').Trim() -eq $plain })
      if ($same.Count -eq 1) { $name = $same[0] }
    }
    if (-not $name -and $wanted.StartsWith('\\\\')) { $name = $wanted }
    if (-not $name) { throw ('No printer called [' + $wanted + ']. Installed: [' + ($installed -join '], [') + ']') }
  }
  Add-Type -TypeDefinition @'
${SPOOLER_CLASS}
'@
  [GustoRawPrinter]::Send($name, [System.IO.File]::ReadAllBytes($env:GUSTO_PRINT_FILE))
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

/** The command that prints `file` on the printer called `queue` (empty: the Windows default printer). */
export function windowsPrintJob(file: string, queue?: string): WindowsPrintJob {
  return { ...powershell(WINDOWS_PRINT_SCRIPT), env: { GUSTO_PRINT_NAME: queue ?? "", GUSTO_PRINT_FILE: file } };
}

/** Prints the installed printers as a JSON list of { name, isDefault, port }. */
export const WINDOWS_LIST_SCRIPT = `$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
  $all = @(Get-CimInstance -ClassName Win32_Printer | ForEach-Object {
    @{ name = [string]$_.Name; isDefault = [bool]$_.Default; port = [string]$_.PortName }
  })
  [Console]::Out.Write((ConvertTo-Json -InputObject $all -Compress))
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

export function windowsListJob(): WindowsPrintJob {
  return { ...powershell(WINDOWS_LIST_SCRIPT), env: {} };
}

/** Encoded, so that no quoting rule applies to the script. */
function powershell(script: string): { command: string; args: string[] } {
  return {
    command: "powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  };
}
