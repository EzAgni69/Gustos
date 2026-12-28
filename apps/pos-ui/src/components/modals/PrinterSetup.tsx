/**
 * Printer setup, one question per screen, for someone who has never done it.
 * Nothing is saved until the last step.
 */
import React, { useCallback, useEffect, useState } from "react";
import { apiClient } from "../../api/client";
import { useAuthStore } from "../../store/useAuthStore";

type Printer = { type: "windows"; name: string } | { type: "network"; host: string; port: number };
type Kitchen = "off" | "same" | "other";
type Purpose = "bill" | "kitchen";
type Step = "loading" | "connection" | "choose" | "test" | "trouble" | "kitchen" | "review" | "done";

interface Current {
  bill: { label: string; printer: Printer | null } | null;
  kitchen: { mode: Kitchen; printer: { label: string; printer: Printer | null } | null };
}

const MANAGERS = ["SUPER_ADMIN", "ADMIN", "POS_ADMIN", "OWNER", "MANAGER"];

const nameOf = (p: Printer) => (p.type === "windows" ? p.name : `Network printer ${p.host}`);
const textOf = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong. Try again.");

const primary =
  "w-full bg-primary hover:bg-primary-hover disabled:opacity-50 text-text-inverse font-bold py-3 px-4 rounded-xl text-sm transition-colors";
const secondary =
  "w-full bg-surface-hover hover:bg-border disabled:opacity-50 text-text-main font-bold py-3 px-4 rounded-xl text-sm border border-border-hover transition-colors";
const option = (selected = false) =>
  `w-full text-left rounded-xl border p-3.5 transition-colors ${
    selected ? "border-primary bg-primary/10" : "border-border-hover bg-background hover:bg-surface-hover"
  }`;

export const PrinterSetup: React.FC<{ waiting: number; onClose: () => void }> = ({ waiting, onClose }) => {
  const canSetUp = useAuthStore((s) => MANAGERS.includes(s.user?.role ?? ""));
  const [step, setStep] = useState<Step>("loading");
  const [purpose, setPurpose] = useState<Purpose>("bill");
  const [connection, setConnection] = useState<Printer["type"]>("windows");
  const [picked, setPicked] = useState<Printer | null>(null);
  const [bill, setBill] = useState<Printer | null>(null);
  const [kitchen, setKitchen] = useState<Kitchen>("off");
  const [kitchenPrinter, setKitchenPrinter] = useState<Printer | null>(null);
  const [printWaiting, setPrintWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canSetUp) return;
    apiClient<{ data: Current }>("/print/setup")
      .then(({ data }) => {
        setKitchen(data.kitchen.mode === "other" && !data.kitchen.printer?.printer ? "off" : data.kitchen.mode);
        setKitchenPrinter(data.kitchen.printer?.printer ?? null);
      })
      .catch((err) => setError(textOf(err)))
      .finally(() => setStep("connection"));
  }, [canSetUp]);

  const go = (next: Step) => {
    setError(null);
    setStep(next);
  };

  const testPrint = async (printer: Printer) => {
    setPicked(printer);
    setBusy(true);
    setError(null);
    try {
      await apiClient("/print/setup/test", { method: "POST", body: JSON.stringify({ printer, purpose }) });
      setStep("test");
    } catch (err) {
      setError(textOf(err));
      setStep("trouble");
    } finally {
      setBusy(false);
    }
  };

  const accept = () => {
    if (!picked) return;
    if (purpose === "bill") {
      setBill(picked);
      go("kitchen");
    } else {
      setKitchenPrinter(picked);
      setKitchen("other");
      go("review");
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiClient("/print/setup", {
        method: "PUT",
        body: JSON.stringify({ bill, kitchen: kitchen === "other" ? kitchenPrinter : kitchen, printWaiting }),
      });
      setStep("done");
    } catch (err) {
      setError(textOf(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseFor = (next: Purpose) => {
    setPurpose(next);
    setPicked(null);
    go("connection");
  };

  const back: Partial<Record<Step, () => void>> = {
    connection: purpose === "kitchen" ? () => go("kitchen") : undefined,
    choose: () => go("connection"),
    test: () => go("choose"),
    trouble: () => go("choose"),
    kitchen: () => chooseFor("bill"),
    review: () => go("kitchen"),
  };
  const number = step === "kitchen" || purpose === "kitchen" ? 4 : step === "connection" || step === "loading" ? 1 : step === "choose" ? 2 : 3;
  const progress = step === "review" ? 5 : number;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 select-none">
      <div role="dialog" aria-modal="true" aria-label="Printer setup" className="bg-surface border border-border-hover rounded-2xl w-full max-w-md max-h-full shadow-2xl overflow-hidden flex flex-col">
        <div className="flex justify-between items-center px-5 py-4 border-b border-border bg-background">
          <div>
            <h2 className="text-base font-black text-text-main">{purpose === "kitchen" ? "Kitchen printer setup" : "Printer setup"}</h2>
            {canSetUp && step !== "done" && <p className="text-xs text-text-muted mt-0.5">Step {progress} of 5</p>}
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="w-9 h-9 flex items-center justify-center rounded-xl bg-surface-hover hover:bg-border text-text-muted hover:text-text-main font-bold text-sm"
          >
            ✕
          </button>
        </div>

        <div className="p-5 overflow-y-auto">
          {!canSetUp ? (
            <>
              <Title text="A manager needs to do this" hint="Sign in with a manager or owner PIN to set up the printer. The current bill stays open." />
              <div className="space-y-2.5">
                {/* The printer window is still open after signing in */}
                <button className={primary} onClick={() => useAuthStore.getState().logout()}>Sign in as manager</button>
                <button className={secondary} onClick={onClose}>Close</button>
              </div>
            </>
          ) : (
            <>
              {step === "loading" && <p className="text-center text-sm text-text-muted py-8">Loading…</p>}

              {step === "connection" && (
                <>
                  <Title
                    text={purpose === "kitchen" ? "How is the kitchen printer connected?" : "How is your bill printer connected?"}
                    hint="Turn the printer on and check that it has paper."
                  />
                  <div className="space-y-2.5">
                    <button className={option()} onClick={() => { setConnection("windows"); go("choose"); }}>
                      <OptionText title="🔌 USB cable to this computer" hint="Also choose this if other programs on this computer already print on it." />
                    </button>
                    <button className={option()} onClick={() => { setConnection("network"); go("choose"); }}>
                      <OptionText title="🌐 Network cable or Wi-Fi" hint="The printer is connected to the internet router." />
                    </button>
                  </div>
                </>
              )}

              {step === "choose" && connection === "windows" && <InstalledPrinters busy={busy} onPick={testPrint} />}
              {step === "choose" && connection === "network" && <NetworkPrinters busy={busy} initial={picked} onPick={testPrint} />}

              {step === "test" && picked && (
                <>
                  <Title text="Did a test page come out?" hint={`It was sent to ${nameOf(picked)}. It can take a few seconds.`} />
                  <div className="space-y-2.5">
                    <button className={primary} onClick={accept}>Yes, it printed</button>
                    <button className={secondary} onClick={() => go("trouble")}>No, nothing came out</button>
                    <button className={secondary} disabled={busy} onClick={() => testPrint(picked)}>{busy ? "Printing…" : "Print it again"}</button>
                  </div>
                </>
              )}

              {step === "trouble" && picked && (
                <>
                  <Title text="Let's check the printer" hint={nameOf(picked)} />
                  <ol className="list-decimal pl-5 space-y-1.5 text-sm text-text-main mb-4">
                    <li>The printer is on and shows no red light.</li>
                    <li>It has paper, the shiny side is the right way round, and the lid is closed.</li>
                    {picked.type === "windows" ? (
                      <>
                        <li>The USB cable is firmly in on both ends.</li>
                        <li>You chose the right printer. If two names look alike, try the other one.</li>
                      </>
                    ) : (
                      <>
                        <li>The network cable is in, or the printer is on the same Wi-Fi as this computer.</li>
                        <li>The address matches the one on the printer's own test page.</li>
                      </>
                    )}
                    <li>Turn the printer off, wait 10 seconds, and turn it on again.</li>
                  </ol>
                  <div className="space-y-2.5">
                    <button className={primary} disabled={busy} onClick={() => testPrint(picked)}>{busy ? "Printing…" : "Try the test page again"}</button>
                    <button className={secondary} disabled={busy} onClick={() => go("choose")}>Choose another printer</button>
                  </div>
                </>
              )}

              {step === "kitchen" && (
                <>
                  <Title text="Should kitchen orders print on paper too?" hint="The kitchen screen shows every order either way." />
                  <div className="space-y-2.5">
                    <button className={option(kitchen === "off")} onClick={() => { setKitchen("off"); go("review"); }}>
                      <OptionText title="No, only show them on the kitchen screen" />
                    </button>
                    <button className={option(kitchen === "same")} onClick={() => { setKitchen("same"); go("review"); }}>
                      <OptionText title="Yes, on the bill printer" hint={bill ? nameOf(bill) : undefined} />
                    </button>
                    {kitchenPrinter && (
                      <button className={option(kitchen === "other")} onClick={() => { setKitchen("other"); go("review"); }}>
                        <OptionText title="Yes, on the kitchen printer" hint={nameOf(kitchenPrinter)} />
                      </button>
                    )}
                    <button className={option()} onClick={() => chooseFor("kitchen")}>
                      <OptionText title={kitchenPrinter ? "Yes, on a different kitchen printer" : "Yes, on a separate kitchen printer"} />
                    </button>
                  </div>
                </>
              )}

              {step === "review" && bill && (
                <>
                  <Title text="Save this printer setup?" />
                  <dl className="rounded-xl border border-border bg-background divide-y divide-border mb-4 text-sm">
                    <Row label="Bills" value={nameOf(bill)} />
                    <Row label="Kitchen orders" value={kitchen === "off" ? "Kitchen screen only" : kitchen === "same" ? "Bill printer" : kitchenPrinter ? nameOf(kitchenPrinter) : ""} />
                  </dl>
                  {waiting > 0 && (
                    <label className="flex items-start gap-2.5 text-sm text-text-main mb-4 cursor-pointer">
                      <input type="checkbox" className="mt-1" checked={printWaiting} onChange={(e) => setPrintWaiting(e.target.checked)} />
                      <span>Also print the {waiting} older {waiting === 1 ? "print that is" : "prints that are"} still waiting</span>
                    </label>
                  )}
                  <button className={primary} disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button>
                </>
              )}

              {step === "done" && (
                <>
                  <Title text="✅ The printer is ready" hint="Bills print on it from now on. You do not need to restart the POS." />
                  <button className={primary} onClick={onClose}>Finish</button>
                </>
              )}

              {error && step !== "choose" && <Problem text={error} />}
              {back[step] && (
                <button className="mt-4 text-sm font-bold text-text-muted hover:text-text-main disabled:opacity-50" disabled={busy} onClick={back[step]}>
                  ← Back
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

const Title: React.FC<{ text: string; hint?: string }> = ({ text, hint }) => (
  <div className="mb-4">
    <h3 className="text-lg font-black text-text-main leading-snug">{text}</h3>
    {hint && <p className="text-sm text-text-muted mt-1 break-words">{hint}</p>}
  </div>
);

const OptionText: React.FC<{ title: string; hint?: string }> = ({ title, hint }) => (
  <>
    <span className="block text-sm font-bold text-text-main whitespace-pre-wrap break-words">{title}</span>
    {hint && <span className="block text-xs text-text-muted mt-0.5 break-words">{hint}</span>}
  </>
);

const Row: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex justify-between gap-4 px-3.5 py-3">
    <dt className="text-text-muted shrink-0">{label}</dt>
    <dd className="font-bold text-text-main text-right break-words min-w-0">{value}</dd>
  </div>
);

const Problem: React.FC<{ text: string }> = ({ text }) => (
  <p role="alert" className="mt-4 p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-sm text-rose-700">{text}</p>
);

/** Loads a list when shown, and again on request. */
function useList<T>(endpoint: string) {
  const [list, setList] = useState<T[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setList(null);
    setError(null);
    apiClient<{ data: T[] }>(endpoint)
      .then((res) => setList(res.data))
      .catch((err) => {
        setError(textOf(err));
        setList([]);
      });
  }, [endpoint]);
  useEffect(load, [load]);
  return { list, error, load };
}

const InstalledPrinters: React.FC<{ busy: boolean; onPick: (p: Printer) => void }> = ({ busy, onPick }) => {
  const { list, error, load } = useList<{ name: string; isDefault: boolean; isVirtual: boolean }>("/print/setup/installed");
  return (
    <>
      <Title text="Which one is it?" hint="Press your printer. A test page prints straight away." />
      {list === null && <p className="text-center text-sm text-text-muted py-6">Looking for printers…</p>}
      <div className="space-y-2.5">
        {list?.map((p) => (
          <button key={p.name} className={`${option()} disabled:opacity-50`} disabled={busy} onClick={() => onPick({ type: "windows", name: p.name })}>
            <OptionText title={p.name} hint={p.isVirtual ? "Not a paper printer" : p.isDefault ? "Main printer of this computer" : undefined} />
          </button>
        ))}
      </div>
      {list?.length === 0 && !error && (
        <p className="text-sm text-text-main">
          No printer was found. Connect the cable, turn the printer on and install the software that came with it. Then press "Look again".
        </p>
      )}
      {error && <Problem text={error} />}
      {busy && <p className="mt-3 text-center text-sm text-text-muted">Printing a test page…</p>}
      {list !== null && <button className={`${secondary} mt-3`} disabled={busy} onClick={load}>Look again</button>}
    </>
  );
};

const NetworkPrinters: React.FC<{ busy: boolean; initial: Printer | null; onPick: (p: Printer) => void }> = ({ busy, initial, onPick }) => {
  const { list, error, load } = useList<string>("/print/setup/network");
  const [host, setHost] = useState(initial?.type === "network" ? initial.host : "");
  const pick = (address: string) => onPick({ type: "network", host: address.trim(), port: 9100 });
  return (
    <>
      <Title text="Which one is it?" hint="Press your printer. A test page prints straight away." />
      {list === null && <p className="text-center text-sm text-text-muted py-4">Searching your network. This takes about 10 seconds…</p>}
      <div className="space-y-2.5">
        {list?.map((address) => (
          <button key={address} className={`${option()} disabled:opacity-50`} disabled={busy} onClick={() => pick(address)}>
            <OptionText title={`Printer at ${address}`} />
          </button>
        ))}
      </div>
      {list?.length === 0 && !error && <p className="text-sm text-text-main">No printer answered. Check that it is on, or type its address below.</p>}
      {error && <Problem text={error} />}
      {list !== null && <button className={`${secondary} mt-3`} disabled={busy} onClick={load}>Search again</button>}

      <form
        className="mt-5 pt-4 border-t border-border"
        onSubmit={(e) => {
          e.preventDefault();
          if (host.trim() && !busy) pick(host);
        }}
      >
        <label className="block text-sm font-bold text-text-main" htmlFor="printer-address">Or type the printer's address</label>
        <p className="text-xs text-text-muted mt-0.5 mb-2">
          To find it: turn the printer off, hold its FEED button, and turn it on. The paper shows an "IP address" like 192.168.1.200.
        </p>
        <div className="flex gap-2">
          <input
            id="printer-address"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="192.168.1.200"
            inputMode="decimal"
            autoComplete="off"
            className="flex-1 min-w-0 bg-background border border-border-hover rounded-xl px-3 py-2.5 text-sm text-text-main"
          />
          <button type="submit" disabled={busy || !host.trim()} className="bg-primary hover:bg-primary-hover disabled:opacity-50 text-text-inverse font-bold px-4 rounded-xl text-sm">
            {busy ? "Printing…" : "Test"}
          </button>
        </div>
      </form>
    </>
  );
};
