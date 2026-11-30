"use client";

/**
 * Approvals — deletions a branch asked the main branch for.
 *
 * Branches with "Deletion approval" switched on (Outlets page) cannot cancel
 * an order the kitchen has, void items / KOTs or void a paid bill on their
 * own. Their requests land here for the owner to approve or reject; the
 * decision is carried out on the branch POS automatically.
 *
 * "Removed without approval" lists removals the cloud refused because nobody
 * approved them (an outdated POS build). The sale stays in the ERP until the
 * owner accepts the removal.
 */

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Loader2, RefreshCw, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import type { DeletionRequest, DeletionRequestStatus } from "@gusto/api-contracts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/shared/EmptyState";
import { apiFetch } from "@/lib/api-client";
import { useToast } from "@/lib/toast";
import { useRealtimeEvent } from "@/lib/socket-context";

const ACTION_LABEL: Record<DeletionRequest["action"], string> = {
  CANCEL_ORDER: "Cancel order",
  VOID_ITEM: "Void item",
  CANCEL_KOT: "Cancel KOT",
  VOID_SETTLED_BILL: "Void paid bill",
};

const TABS: { value: DeletionRequestStatus; label: string }[] = [
  { value: "PENDING", label: "Waiting for you" },
  { value: "UNAUTHORIZED", label: "Removed without approval" },
  { value: "APPROVED", label: "Approved" },
  { value: "REJECTED", label: "Rejected" },
];

const inr = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");

function Outcome({ r }: { r: DeletionRequest }) {
  if (r.status === "APPROVED") {
    if (r.executionStatus === "APPLIED") return <span className="text-emerald-700">Done on the POS</span>;
    if (r.executionStatus === "FAILED")
      return <span className="text-rose-700" title={r.executionMessage ?? undefined}>Could not be done: {r.executionMessage}</span>;
    return <span className="text-gray-500">Waiting for the branch POS</span>;
  }
  if (r.status === "REJECTED") return <span className="text-gray-600">{r.decisionNote || "Rejected"}</span>;
  return null;
}

export default function ApprovalsPage() {
  const { toast } = useToast();
  const [tab, setTab] = useState<DeletionRequestStatus>("PENDING");
  const [rows, setRows] = useState<DeletionRequest[] | null>(null);
  const [counts, setCounts] = useState({ pending: 0, unauthorized: 0 });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [isOwner, setIsOwner] = useState(false);
  const [deciding, setDeciding] = useState<{ row: DeletionRequest; verb: "approve" | "reject" } | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    apiFetch<{ role: string }>("/auth/me").then((res) =>
      setIsOwner(!!res.success && (res.data?.role === "OWNER" || res.data?.role === "SUPER_ADMIN"))
    );
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    const [list, summary] = await Promise.all([
      apiFetch<DeletionRequest[]>(`/deletion-requests?status=${tab}&limit=100`),
      apiFetch<{ pending: number; unauthorized: number }>("/deletion-requests/summary"),
    ]);
    setLoading(false);
    if (list.success && list.data) {
      setRows(list.data);
      setError(null);
    } else {
      setError(list.message || "Could not load requests");
    }
    if (summary.success && summary.data) setCounts(summary.data);
  }, [tab]);

  useEffect(() => {
    void load();
  }, [load]);

  // New requests and POS results arrive live
  useRealtimeEvent(["DELETION_REQUEST_UPDATED"], () => void load());

  const decide = async () => {
    if (!deciding) return;
    setSaving(true);
    const res = await apiFetch<DeletionRequest>(`/deletion-requests/${deciding.row.id}/${deciding.verb}`, {
      method: "POST",
      body: JSON.stringify(note.trim() ? { note: note.trim() } : {}),
    });
    setSaving(false);
    if (res.success) {
      toast({ title: res.message || "Saved", variant: "success" });
      setDeciding(null);
      setNote("");
      void load();
    } else {
      toast({ title: "Could not save the decision", description: res.message, variant: "error" });
    }
  };

  const unauthorized = deciding?.row.status === "UNAUTHORIZED";

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900">Approvals</h1>
          <p className="text-sm text-gray-500">
            Branches with deletion approval switched on ask here before removing an order the kitchen has, voiding items or voiding a paid bill.
            Switch it on per branch on the Outlets page.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
          Refresh
        </Button>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as DeletionRequestStatus)}>
        <TabsList className="flex-wrap h-auto">
          {TABS.map((t) => {
            const n = t.value === "PENDING" ? counts.pending : t.value === "UNAUTHORIZED" ? counts.unauthorized : 0;
            return (
              <TabsTrigger key={t.value} value={t.value}>
                {t.label}
                {n > 0 && (
                  <span className={`ml-2 rounded-full px-1.5 text-[11px] font-semibold ${t.value === "UNAUTHORIZED" ? "bg-rose-100 text-rose-700" : "bg-blue-100 text-blue-700"}`}>
                    {n}
                  </span>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{TABS.find((t) => t.value === tab)?.label}</CardTitle>
          <CardDescription>
            {tab === "PENDING" && "Nothing changes on the branch until you decide. Approved requests are carried out on the branch POS automatically."}
            {tab === "UNAUTHORIZED" &&
              "These were removed on a branch POS without asking (usually an outdated POS). The ERP still counts the sale. Accept the removal, or keep the sale."}
            {tab === "APPROVED" && "Approved requests and whether the branch POS carried them out."}
            {tab === "REJECTED" && "Requests you turned down, and removals you refused. The orders stay as they were."}
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {error ? (
            <p className="px-6 pb-6 text-sm text-rose-700">{error}</p>
          ) : rows === null ? (
            <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
          ) : rows.length === 0 ? (
            <EmptyState
              icon={tab === "UNAUTHORIZED" ? ShieldAlert : ShieldCheck}
              title={tab === "PENDING" ? "No requests waiting" : "Nothing here"}
              description={tab === "PENDING" ? "Branch requests show up here as soon as they are sent." : "There are no requests in this list."}
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-gray-50/50 hover:bg-gray-50/50">
                    <TableHead>Branch</TableHead>
                    <TableHead>Order</TableHead>
                    <TableHead>Request</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead>Asked by</TableHead>
                    <TableHead>{tab === "PENDING" || tab === "UNAUTHORIZED" ? "When" : "Decision"}</TableHead>
                    {(tab === "PENDING" || tab === "UNAUTHORIZED") && <TableHead className="text-right">Decide</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium text-gray-900">{r.outletName ?? "—"}</TableCell>
                      <TableCell className="font-mono text-sm">#{r.orderNumber}</TableCell>
                      <TableCell>
                        <div className="text-sm text-gray-900">{ACTION_LABEL[r.action] ?? r.action}</div>
                        {r.targetLabel && <div className="text-xs text-gray-500">{r.targetLabel}</div>}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {inr(r.amount)}
                        {r.paymentMode && <div className="text-xs text-gray-500">{r.paymentMode}</div>}
                      </TableCell>
                      <TableCell className="max-w-[240px] text-sm text-gray-700">{r.reason}</TableCell>
                      <TableCell className="text-sm text-gray-600">
                        {r.requestedByName ?? "—"}
                        {r.requestedByRole && <div className="text-xs text-gray-400">{r.requestedByRole}</div>}
                      </TableCell>
                      <TableCell className="text-sm text-gray-600">
                        {tab === "PENDING" || tab === "UNAUTHORIZED" ? (
                          when(r.requestedAt)
                        ) : (
                          <>
                            <div>{r.decidedByName ?? "—"} · {when(r.decidedAt)}</div>
                            <div className="text-xs"><Outcome r={r} /></div>
                          </>
                        )}
                      </TableCell>
                      {(tab === "PENDING" || tab === "UNAUTHORIZED") && (
                        <TableCell className="text-right whitespace-nowrap">
                          {isOwner ? (
                            <div className="flex justify-end gap-2">
                              <Button size="sm" variant="outline" onClick={() => setDeciding({ row: r, verb: "reject" })}>
                                <XCircle className="mr-1 h-4 w-4" />
                                {r.status === "UNAUTHORIZED" ? "Keep sale" : "Reject"}
                              </Button>
                              <Button size="sm" onClick={() => setDeciding({ row: r, verb: "approve" })}>
                                <CheckCircle2 className="mr-1 h-4 w-4" />
                                {r.status === "UNAUTHORIZED" ? "Accept removal" : "Approve"}
                              </Button>
                            </div>
                          ) : (
                            <span className="text-xs text-gray-400">Owner decides</span>
                          )}
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!deciding} onOpenChange={(open) => !open && !saving && (setDeciding(null), setNote(""))}>
        <DialogContent className="sm:max-w-[480px]">
          {deciding && (
            <>
              <DialogHeader>
                <DialogTitle>
                  {deciding.verb === "approve"
                    ? unauthorized ? "Accept this removal?" : "Approve this request?"
                    : unauthorized ? "Keep this sale?" : "Reject this request?"}
                </DialogTitle>
                <DialogDescription>
                  {ACTION_LABEL[deciding.row.action]} on order #{deciding.row.orderNumber} at {deciding.row.outletName ?? "the branch"} —{" "}
                  {inr(deciding.row.amount)}
                  {deciding.row.targetLabel ? ` (${deciding.row.targetLabel})` : ""}.{" "}
                  {deciding.verb === "approve"
                    ? unauthorized
                      ? "The ERP will drop the sale once the branch POS re-sends the order."
                      : "The branch POS will carry it out automatically."
                    : unauthorized
                      ? "The ERP keeps counting this sale."
                      : "The order stays as it is and the branch is told."}
                </DialogDescription>
              </DialogHeader>
              <Textarea
                placeholder="Note for the branch (optional)"
                value={note}
                maxLength={500}
                onChange={(e) => setNote(e.target.value)}
              />
              <DialogFooter>
                <Button variant="outline" onClick={() => (setDeciding(null), setNote(""))} disabled={saving}>
                  Back
                </Button>
                <Button
                  onClick={() => void decide()}
                  disabled={saving}
                  className={deciding.verb === "reject" ? "bg-gray-900 hover:bg-gray-800" : undefined}
                >
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {deciding.verb === "approve" ? (unauthorized ? "Accept removal" : "Approve") : unauthorized ? "Keep sale" : "Reject"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
