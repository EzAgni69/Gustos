"use client";

import { FEATURES } from "@gusto/core-logic";
import { useToast } from "@/lib/toast";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import {
  createOutletSchema,
  type CreateOutlet,
  type Outlet,
  type Franchise,
} from "@gusto/api-contracts";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Store,
  Plus,
  MoreHorizontal,
  Loader2,
  Edit,
  Trash2,
  Activity,
  Wifi,
  Building2,
  Copy,
  KeyRound,
  DoorClosed,
  DoorOpen,
} from "lucide-react";
import { formResolver } from "@/lib/form";
import { useFormRefused } from "@/lib/use-form-refused";
import { apiFetch } from "@/lib/api-client";
import { FranchiseFormDialog, FranchiseDeleteDialog } from "@/components/outlets/FranchiseDialogs";
import { SyncMonitor } from "@/components/outlets/SyncMonitor";

export default function OutletsPage() {
  const { toast } = useToast();
  const refused = useFormRefused();

  // ─── Data State ───
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [franchises, setFranchises] = useState<Franchise[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // ─── Outlet Modal State ───
  const [isOutletModalOpen, setIsOutletModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [editingOutlet, setEditingOutlet] = useState<Outlet | null>(null);
  // When adding outlet from a franchise card, pre-fill the franchiseId
  const [prefilledFranchiseId, setPrefilledFranchiseId] = useState<string>("");
  // New branch: copy this branch's menu and add-ons ("" = start with an empty menu)
  const [copyMenuFrom, setCopyMenuFrom] = useState<string>("");

  // ─── Franchise Edit/Delete State (dialogs implemented in task 2.2 / 2.3) ───
  const [editingFranchise, setEditingFranchise] = useState<Franchise | null>(null);
  const [isFranchiseModalOpen, setIsFranchiseModalOpen] = useState(false);
  const [deletingFranchise, setDeletingFranchise] = useState<Franchise | null>(null);
  const [activeTab, setActiveTab] = useState("outlets");

  // Only the owner may lock a branch's deletions or issue POS keys. Staff
  // assigned to a branch only ever see that branch.
  const [isOwner, setIsOwner] = useState(false);
  const [seesAllBranches, setSeesAllBranches] = useState(false);
  const [lockSaving, setLockSaving] = useState<string | null>(null);
  useEffect(() => {
    apiFetch<{ role: string; outletId: string | null }>("/auth/me").then((res) => {
      const owner = !!res.success && (res.data?.role === "OWNER" || res.data?.role === "SUPER_ADMIN");
      setIsOwner(owner);
      setSeesAllBranches(owner || (!!res.success && !res.data?.outletId));
    });
  }, []);

  // ─── Branch POS key (shown once) ───
  const [issuedKey, setIssuedKey] = useState<{ outletId: string; outletName: string; posApiKey: string } | null>(null);
  const [keySaving, setKeySaving] = useState<string | null>(null);

  const copyText = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: `${what} copied`, variant: "success" });
    } catch {
      toast({ title: `Could not copy — select the ${what.toLowerCase()} and copy it by hand`, variant: "error" });
    }
  };

  const issuePosKey = async (outlet: Outlet) => {
    const replacing = outlet.hasPosKey
      ? `\n\n${outlet.name} already has a key. The old key stops working at once, so the branch POS will stop syncing until its .env has the new one.`
      : `\n\nAfter this, ${outlet.name} only accepts its own key (the shared key stops working for this branch).`;
    if (!confirm(`Issue a new POS key for ${outlet.name}?${replacing}`)) return;
    setKeySaving(outlet.id);
    const res = await apiFetch<{ outletId: string; outletName: string; posApiKey: string }>(`/outlets/${outlet.id}/pos-key`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    setKeySaving(null);
    if (res.success && res.data) {
      setIssuedKey(res.data);
      setOutlets((prev) => prev.map((o) => (o.id === outlet.id ? { ...o, hasPosKey: true } : o)));
    } else {
      toast({ title: "Could not issue a key", description: res.message, variant: "error" });
    }
  };

  const toggleDeletionLock = async (outlet: Outlet, on: boolean) => {
    setLockSaving(outlet.id);
    const res = await apiFetch<Outlet>(`/outlets/${outlet.id}`, {
      method: "PUT",
      body: JSON.stringify({ requireDeletionApproval: on }),
    });
    setLockSaving(null);
    if (res.success && res.data) {
      setOutlets((prev) => prev.map((o) => (o.id === outlet.id ? res.data! : o)));
      toast({
        title: on ? `${outlet.name}: deletions need your approval` : `${outlet.name}: approval switched off`,
        description: on
          ? "Once the kitchen has an order, the branch must ask you before cancelling it, voiding items or voiding a paid bill. The POS picks this up within a minute."
          : "The branch can cancel and void orders on its own again.",
        variant: "success",
      });
    } else {
      toast({ title: "Could not change the setting", description: res.message, variant: "error" });
    }
  };

  const outletForm = useForm<CreateOutlet & { isActive?: boolean }>({
    resolver: formResolver(createOutletSchema),
    defaultValues: {
      franchiseId: "",
      name: "",
      address: "",
      phone: "",
      gstNumber: "",
      fssaiLicenseNo: "",
      billPrefix: "",
      isActive: true,
    },
  });

  // ─── Load Data ───
  const loadData = async () => {
    setLoading(true);
    setError("");

    const [franchisesRes, outletsRes] = await Promise.all([
      apiFetch<Franchise[]>("/franchises"),
      apiFetch<Outlet[]>("/outlets"),
    ]);

    if (franchisesRes.success && franchisesRes.data) {
      // A branch user only gets their own outlet back: hide the other franchises
      const visibleFranchiseIds = new Set((outletsRes.data ?? []).map((o) => o.franchiseId));
      const branchOnly = outletsRes.success && (outletsRes.data?.length ?? 0) <= 1;
      setFranchises(
        branchOnly && outletsRes.data?.length
          ? franchisesRes.data.filter((f) => visibleFranchiseIds.has(f.id))
          : franchisesRes.data
      );
    } else {
      setError(franchisesRes.message || "Failed to load franchises");
    }

    if (outletsRes.success && outletsRes.data) {
      setOutlets(outletsRes.data);
    } else if (!franchisesRes.success) {
      // already set error above
    } else {
      setError(outletsRes.message || "Failed to load outlets");
    }

    setLoading(false);
  };

  useEffect(() => {
    loadData();
  }, []);

  // ─── Group outlets by franchiseId ───
  const franchiseIdSet = new Set(franchises.map((f) => f.id));

  const outletsByFranchise = outlets.reduce<Map<string, Outlet[]>>((map, outlet) => {
    // Only group outlets that belong to a known franchise
    if (franchiseIdSet.has(outlet.franchiseId)) {
      const list = map.get(outlet.franchiseId) ?? [];
      list.push(outlet);
      map.set(outlet.franchiseId, list);
    }
    return map;
  }, new Map());

  // Outlets whose franchiseId doesn't match any loaded franchise → "Unassigned"
  const unassignedOutlets = outlets.filter(
    (o) => !franchiseIdSet.has(o.franchiseId)
  );

  // ─── Outlet Modal Handlers ───
  const openCreateOutletModal = (franchiseId?: string) => {
    setEditingOutlet(null);
    const fid = franchiseId ?? franchises[0]?.id ?? "";
    setPrefilledFranchiseId(franchiseId ?? "");
    setCopyMenuFrom(outlets[0]?.id ?? "");
    outletForm.reset({
      franchiseId: fid,
      name: "",
      address: "",
      phone: "",
      gstNumber: "",
      fssaiLicenseNo: "",
      billPrefix: "",
      isActive: true,
    });
    setIsOutletModalOpen(true);
  };

  const openEditOutletModal = (outlet: Outlet) => {
    setEditingOutlet(outlet);
    setPrefilledFranchiseId("");
    outletForm.reset({
      franchiseId: outlet.franchiseId,
      name: outlet.name,
      address: outlet.address,
      phone: outlet.phone || "",
      gstNumber: outlet.gstNumber || "",
      fssaiLicenseNo: outlet.fssaiLicenseNo || "",
      billPrefix: outlet.billPrefix || "",
      isActive: outlet.isActive,
    });
    setIsOutletModalOpen(true);
  };

  const handleSaveOutlet = async (data: any) => {
    setIsSubmitting(true);

    if (editingOutlet) {
      const res = await apiFetch<Outlet>(`/outlets/${editingOutlet.id}`, {
        method: "PUT",
        body: JSON.stringify({
          name: data.name,
          address: data.address,
          phone: data.phone || null,
          gstNumber: data.gstNumber || null,
          fssaiLicenseNo: data.fssaiLicenseNo || null,
          ...(seesAllBranches ? { isActive: data.isActive } : {}),
          ...(seesAllBranches && data.billPrefix && data.billPrefix !== (editingOutlet.billPrefix ?? "")
            ? { billPrefix: data.billPrefix }
            : {}),
        }),
      });

      if (res.success && res.data) {
        setOutlets((prev) =>
          prev.map((o) => (o.id === editingOutlet.id ? res.data! : o))
        );
        setIsOutletModalOpen(false);
      } else {
        toast({
          title: "Update failed",
          description: res.message || "Failed to update outlet",
          variant: "error",
        });
      }
    } else {
      const res = await apiFetch<Outlet & { menuCopied?: { categories: number; items: number; addOnGroups: number; recipes?: number } | null; staffAssignedToFirstBranch?: number }>("/outlets", {
        method: "POST",
        body: JSON.stringify({
          franchiseId: data.franchiseId,
          name: data.name,
          address: data.address,
          phone: data.phone || undefined,
          gstNumber: data.gstNumber || undefined,
          fssaiLicenseNo: data.fssaiLicenseNo || undefined,
          billPrefix: data.billPrefix || undefined,
          copyMenuFromOutletId: copyMenuFrom || undefined,
        }),
      });

      if (res.success && res.data) {
        const { menuCopied, staffAssignedToFirstBranch, ...created } = res.data;
        setOutlets((prev) => [...prev, created]);
        setIsOutletModalOpen(false);
        if (staffAssignedToFirstBranch && outlets[0]) {
          toast({
            title: `${staffAssignedToFirstBranch} staff assigned to ${outlets[0].name}`,
            description: `With two branches, cashiers, captains and chefs belong to one branch. Staff who had none were assigned to ${outlets[0].name}; move any who work at ${created.name} from the Staff page.`,
          });
        }
        if (menuCopied) {
          toast({
            title: `${created.name} created with the menu`,
            description: `Copied ${menuCopied.categories} categories, ${menuCopied.items} items${FEATURES.inventory ? `, ${menuCopied.recipes ?? 0} recipes` : ""} and ${menuCopied.addOnGroups} add-on groups. Prices and availability can now be changed for this branch alone.`,
            variant: "success",
          });
        }
      } else {
        toast({
          title: "Creation failed",
          description: res.message || "Failed to create outlet",
          variant: "error",
        });
      }
    }

    setIsSubmitting(false);
  };

  const setOutletOpen = async (outlet: Outlet, open: boolean) => {
    if (
      !open &&
      !confirm(
        `Close ${outlet.name}?\n\nIts orders, stock and reports stay. It takes no new orders, purchase orders or stock from other branches until you reopen it.`
      )
    )
      return;
    const res = await apiFetch<Outlet>(`/outlets/${outlet.id}`, { method: "PUT", body: JSON.stringify({ isActive: open }) });
    if (res.success && res.data) {
      setOutlets((prev) => prev.map((o) => (o.id === outlet.id ? res.data! : o)));
      toast({ title: open ? `${outlet.name} is open again` : `${outlet.name} is closed`, variant: "success" });
    } else {
      toast({ title: open ? "Could not reopen the branch" : "Could not close the branch", description: res.message, variant: "error" });
    }
  };

  const handleDeleteOutlet = async (outlet: Outlet) => {
    if (
      !confirm(
        `Delete ${outlet.name}?\n\nOnly a branch that was never used can be deleted; its menu and tables go with it. A branch with orders, stock, staff or payroll is kept: close it instead.`
      )
    )
      return;

    const res = await apiFetch(`/outlets/${outlet.id}`, { method: "DELETE" });
    if (res.success) {
      setOutlets((prev) => prev.filter((o) => o.id !== outlet.id));
      toast({ title: `${outlet.name} deleted`, variant: "success" });
    } else {
      toast({
        title: `${outlet.name} was not deleted`,
        description: res.message || "Failed to delete outlet",
        variant: "error",
      });
    }
  };

  // ─── Franchise Create / Rename / Delete ───
  const openCreateFranchiseModal = () => {
    setEditingFranchise(null);
    setIsFranchiseModalOpen(true);
  };

  const openEditFranchiseModal = (franchise: Franchise) => {
    setEditingFranchise(franchise);
    setIsFranchiseModalOpen(true);
  };

  const handleDeleteFranchise = (franchise: Franchise) => {
    setDeletingFranchise(franchise);
  };

  // ─── Shared outlet rows renderer ───
  const renderOutletTable = (outletList: Outlet[]) => (
    <Table>
      <TableHeader>
        <TableRow className="bg-gray-50/50 hover:bg-gray-50/50">
          <TableHead className="w-[220px]">Name</TableHead>
          <TableHead>Address</TableHead>
          <TableHead className="w-[100px]">Status</TableHead>
          <TableHead className="w-[170px]" title="When on, this branch must ask the owner before deleting orders that reached the kitchen or voiding paid bills">
            Deletion approval
          </TableHead>
          <TableHead className="w-[180px]">Last Sync</TableHead>
          <TableHead className="text-right w-[80px]">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {outletList.map((outlet) => (
          <TableRow key={outlet.id}>
            <TableCell>
              <div className="font-medium text-gray-900 flex items-center gap-2">
                {outlet.name}
                {outlet.billPrefix && (
                  <span
                    className="rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-semibold text-blue-700"
                    title={`Bills from this branch are numbered INV-${outlet.billPrefix}-…`}
                  >
                    {outlet.billPrefix}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="mt-0.5 flex items-center gap-1 font-mono text-[11px] text-gray-400 hover:text-gray-700"
                title="Copy this branch's ID — it goes in the branch POS .env as OUTLET_ID"
                onClick={() => copyText(outlet.id, "Branch ID")}
              >
                {outlet.id}
                <Copy className="h-3 w-3" />
              </button>
            </TableCell>
            <TableCell className="text-gray-500 text-sm">
              {outlet.address}
            </TableCell>
            <TableCell>
              <span
                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                  outlet.isActive
                    ? "bg-emerald-100 text-emerald-800"
                    : "bg-gray-100 text-gray-800"
                }`}
              >
                {outlet.isActive ? "Open" : "Closed"}
              </span>
            </TableCell>
            <TableCell>
              <div className="flex items-center gap-2">
                <Switch
                  aria-label={`Require owner approval to delete orders at ${outlet.name}`}
                  checked={!!outlet.requireDeletionApproval}
                  disabled={!isOwner || lockSaving === outlet.id}
                  onCheckedChange={(checked: boolean) => toggleDeletionLock(outlet, checked)}
                />
                <span className="text-xs text-gray-500" title={isOwner ? undefined : "Only the owner can change this"}>
                  {outlet.requireDeletionApproval ? "Owner approves" : "Off"}
                </span>
              </div>
            </TableCell>
            <TableCell className="text-gray-400 text-sm">
              {/* Most recent sync timestamp — shown when available */}
              —
            </TableCell>
            <TableCell className="text-right">
              <DropdownMenu>
                <DropdownMenuTrigger>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-gray-400 hover:text-gray-600"
                  >
                    <MoreHorizontal className="w-4 h-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem onClick={() => openEditOutletModal(outlet)}>
                    <Edit className="w-4 h-4 mr-2" />
                    Edit
                  </DropdownMenuItem>
                  {isOwner && (
                    <DropdownMenuItem disabled={keySaving === outlet.id} onClick={() => issuePosKey(outlet)}>
                      <KeyRound className="w-4 h-4 mr-2" />
                      {outlet.hasPosKey ? "Replace POS key" : "Issue POS key"}
                    </DropdownMenuItem>
                  )}
                  {seesAllBranches && (
                    <DropdownMenuItem onClick={() => setOutletOpen(outlet, !outlet.isActive)}>
                      {outlet.isActive ? <DoorClosed className="w-4 h-4 mr-2" /> : <DoorOpen className="w-4 h-4 mr-2" />}
                      {outlet.isActive ? "Close branch" : "Reopen branch"}
                    </DropdownMenuItem>
                  )}
                  {isOwner && (
                    <DropdownMenuItem
                      className="text-red-600"
                      onClick={() => handleDeleteOutlet(outlet)}
                    >
                      <Trash2 className="w-4 h-4 mr-2" />
                      Delete
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );

  return (
    <div className="space-y-6">
      {/* ─── Page Header ─── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900">
            Outlets
          </h1>
          <p className="text-gray-500">
            Manage restaurant brands, franchises, and their outlet locations.
          </p>
        </div>

        <div className={`flex items-center gap-2 ${seesAllBranches ? "" : "hidden"}`}>
          <Button variant="outline" onClick={openCreateFranchiseModal} disabled={!isOwner}>
            <Plus className="w-4 h-4 mr-2" />
            New Franchise
          </Button>
          <Button
            onClick={() => openCreateOutletModal()}
            className="bg-blue-600 hover:bg-blue-700"
            disabled={!loading && franchises.length === 0}
            title={!loading && franchises.length === 0 ? "Create a franchise first" : undefined}
          >
            <Plus className="w-4 h-4 mr-2" />
            Add Outlet
          </Button>
        </div>
      </div>

      {/* ─── Tabs ─── */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(String(v))} className="w-full">
        <TabsList className="mb-4">
          <TabsTrigger value="outlets" className="gap-2">
            <Store className="w-4 h-4" />
            Franchises &amp; Outlets
          </TabsTrigger>
          <TabsTrigger value="sync_monitor" className="gap-2">
            <Activity className="w-4 h-4" />
            Edge Sync Monitor
          </TabsTrigger>
        </TabsList>

        {/* ─── Franchises & Outlets Tab ─── */}
        <TabsContent value="outlets">
          {error && (
            <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm font-medium flex items-center gap-2">
              <span>⚠️</span>
              <span>{error}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={loadData}
                className="ml-auto text-red-700 hover:text-red-900"
              >
                Retry
              </Button>
            </div>
          )}

          {loading ? (
            <div className="p-8 text-center text-gray-500 flex items-center justify-center gap-2">
              <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
              Loading franchises and outlets...
            </div>
          ) : franchises.length === 0 ? (
            <Card className="shadow-xs border-gray-100">
              <CardContent className="p-12 text-center">
                <Building2 className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                <p className="text-gray-600 font-medium">No franchises configured yet.</p>
                <p className="text-gray-400 text-sm mt-1">
                  Create a franchise first, then add outlets beneath it.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {/* ─── One card per franchise ─── */}
              {franchises.map((franchise) => {
                const franchiseOutlets = outletsByFranchise.get(franchise.id) ?? [];

                return (
                  <Card key={franchise.id} className="shadow-xs border-gray-100">
                    {/* ─── Franchise Card Header ─── */}
                    <CardHeader className="bg-gray-50/50 border-b border-gray-100">
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3">
                          <Building2 className="w-5 h-5 text-blue-600 shrink-0" />
                          <div>
                            <CardTitle className="text-base">{franchise.name}</CardTitle>
                            <CardDescription>
                              {franchiseOutlets.length === 0
                                ? "No outlets"
                                : `${franchiseOutlets.length} outlet${franchiseOutlets.length === 1 ? "" : "s"}`}
                            </CardDescription>
                          </div>
                        </div>
                        <div className={`flex items-center gap-2 shrink-0 ${seesAllBranches ? "" : "hidden"}`}>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => openCreateOutletModal(franchise.id)}
                          >
                            <Plus className="w-3.5 h-3.5 mr-1.5" />
                            New Outlet
                          </Button>
                          {isOwner && (
                          <DropdownMenu>
                            <DropdownMenuTrigger>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="text-gray-400 hover:text-gray-600"
                              >
                                <MoreHorizontal className="w-4 h-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem
                                onClick={() => openEditFranchiseModal(franchise)}
                              >
                                <Edit className="w-4 h-4 mr-2" />
                                Edit Franchise
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="text-red-600"
                                onClick={() => handleDeleteFranchise(franchise)}
                              >
                                <Trash2 className="w-4 h-4 mr-2" />
                                Delete Franchise
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                          )}
                        </div>
                      </div>
                    </CardHeader>

                    {/* ─── Outlet Rows ─── */}
                    <CardContent className="p-0 overflow-x-auto">
                      {franchiseOutlets.length === 0 ? (
                        <div className="p-8 text-center">
                          <Store className="w-8 h-8 text-gray-300 mx-auto mb-3" />
                          <p className="text-gray-500 text-sm font-medium">
                            No outlets in this franchise yet.
                          </p>
                          <Button
                            variant="outline"
                            size="sm"
                            className={`mt-3 ${seesAllBranches ? "" : "hidden"}`}
                            onClick={() => openCreateOutletModal(franchise.id)}
                          >
                            <Plus className="w-3.5 h-3.5 mr-1.5" />
                            Add Outlet
                          </Button>
                        </div>
                      ) : (
                        renderOutletTable(franchiseOutlets)
                      )}
                    </CardContent>
                  </Card>
                );
              })}

              {/* ─── Unassigned Outlets Section ─── */}
              {unassignedOutlets.length > 0 && (
                <Card className="shadow-xs border-amber-100">
                  <CardHeader className="bg-amber-50/50 border-b border-amber-100">
                    <div className="flex items-center gap-3">
                      <Store className="w-5 h-5 text-amber-500 shrink-0" />
                      <div>
                        <CardTitle className="text-base text-amber-800">
                          Unassigned
                        </CardTitle>
                        <CardDescription className="text-amber-600">
                          {unassignedOutlets.length} outlet
                          {unassignedOutlets.length === 1 ? "" : "s"} not linked to a franchise
                        </CardDescription>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="p-0 overflow-x-auto">
                    {renderOutletTable(unassignedOutlets)}
                  </CardContent>
                </Card>
              )}
            </div>
          )}
        </TabsContent>

        {/* ─── Edge Sync Monitor Tab ─── */}
        <TabsContent value="sync_monitor">
          <SyncMonitor active={activeTab === "sync_monitor"} />
        </TabsContent>
      </Tabs>

      {/* ─── Outlet Create / Edit Dialog ─── */}
      <Dialog open={isOutletModalOpen} onOpenChange={setIsOutletModalOpen}>
        <DialogContent className="sm:max-w-[425px]">
          <form onSubmit={outletForm.handleSubmit(handleSaveOutlet, refused)}>
            <DialogHeader>
              <DialogTitle>
                {editingOutlet ? "Edit Outlet" : "Add New Outlet"}
              </DialogTitle>
              <DialogDescription>
                {editingOutlet
                  ? "Update the details for this outlet."
                  : "Create a new point-of-sale location for your restaurant."}
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-4 py-4">
              {/* Franchise selector — shown when creating and not pre-filled from a card */}
              {!editingOutlet && (
                <div className="space-y-2">
                  <Label htmlFor="franchise">Franchise / Brand</Label>
                  <select
                    id="franchise"
                    className="flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={!!prefilledFranchiseId}
                    {...outletForm.register("franchiseId")}
                  >
                    <option value="" disabled>
                      Select a franchise...
                    </option>
                    {franchises.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                  {outletForm.formState.errors.franchiseId && (
                    <p className="text-red-500 text-xs font-medium">
                      {outletForm.formState.errors.franchiseId.message}
                    </p>
                  )}
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor="name">Outlet Name</Label>
                <Input
                  id="name"
                  placeholder="e.g. Downtown Express"
                  {...outletForm.register("name")}
                />
                {outletForm.formState.errors.name && (
                  <p className="text-red-500 text-xs font-medium">
                    {outletForm.formState.errors.name.message}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="address">Full Address</Label>
                <Input
                  id="address"
                  placeholder="123 Main St..."
                  {...outletForm.register("address")}
                />
                {outletForm.formState.errors.address && (
                  <p className="text-red-500 text-xs font-medium">
                    {outletForm.formState.errors.address.message}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="phone">Phone</Label>
                  <Input
                    id="phone"
                    placeholder="+91..."
                    {...outletForm.register("phone")}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="gstNumber">GST Number</Label>
                  <Input
                    id="gstNumber"
                    placeholder="Optional"
                    {...outletForm.register("gstNumber")}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="fssaiLicenseNo">FSSAI licence number</Label>
                <Input
                  id="fssaiLicenseNo"
                  inputMode="numeric"
                  placeholder="14 digits"
                  {...outletForm.register("fssaiLicenseNo")}
                />
                <p className="text-xs text-gray-500">Printed on this branch&apos;s bills, below the GST number.</p>
                {outletForm.formState.errors.fssaiLicenseNo && (
                  <p className="text-red-500 text-xs font-medium">{outletForm.formState.errors.fssaiLicenseNo.message}</p>
                )}
              </div>

              {seesAllBranches && (
                <div className="space-y-2">
                  <Label htmlFor="billPrefix">Bill prefix</Label>
                  <Input
                    id="billPrefix"
                    placeholder={editingOutlet ? "" : "Leave empty to use B1, B2, …"}
                    maxLength={8}
                    className="uppercase"
                    {...outletForm.register("billPrefix")}
                  />
                  <p className="text-xs text-gray-500">
                    Bills are numbered INV-{(outletForm.watch("billPrefix") || "B1").toUpperCase()}-20261130-0001, so numbers never
                    repeat across branches. Letters and digits, up to 8.
                  </p>
                  {outletForm.formState.errors.billPrefix && (
                    <p className="text-red-500 text-xs font-medium">
                      {String(outletForm.formState.errors.billPrefix.message)}
                    </p>
                  )}
                </div>
              )}

              {!editingOutlet && outlets.length > 0 && (
                <div className="space-y-2">
                  <Label htmlFor="copyMenuFrom">Start with the menu of</Label>
                  <select
                    id="copyMenuFrom"
                    className="flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                    value={copyMenuFrom}
                    onChange={(e) => setCopyMenuFrom(e.target.value)}
                  >
                    {outlets.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                    <option value="">Empty menu</option>
                  </select>
                  <p className="text-xs text-gray-500">
                    Copies categories, items, sizes{FEATURES.inventory && ", recipes"} and add-ons. The new branch gets its own copy, so later changes at one branch don&apos;t affect the other.
                  </p>
                </div>
              )}

              {editingOutlet && seesAllBranches && (
                <div className="flex items-center space-x-2 pt-2">
                  <Switch
                    id="isActive"
                    checked={outletForm.watch("isActive")}
                    onCheckedChange={(checked) =>
                      outletForm.setValue("isActive", checked)
                    }
                  />
                  <Label htmlFor="isActive" className="font-normal cursor-pointer">
                    Branch is open (a closed branch keeps its history but takes no new orders)
                  </Label>
                </div>
              )}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsOutletModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="bg-blue-600 hover:bg-blue-700"
                disabled={isSubmitting}
              >
                {isSubmitting && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                {editingOutlet ? "Save Changes" : "Save Outlet"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ─── Newly issued POS key (shown once) ─── */}
      <Dialog open={!!issuedKey} onOpenChange={(open) => !open && setIssuedKey(null)}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>POS key for {issuedKey?.outletName}</DialogTitle>
            <DialogDescription>
              Copy it now — it is not shown again. Put these two lines in the .env file of this branch&apos;s POS
              (or in the branches file used to build the POS zips), then restart the POS.
            </DialogDescription>
          </DialogHeader>
          {issuedKey && (
            <div className="space-y-3">
              <pre className="whitespace-pre-wrap break-all rounded-md bg-gray-900 p-3 font-mono text-xs text-gray-100">
                {`OUTLET_ID=${issuedKey.outletId}\nPOS_API_KEY=${issuedKey.posApiKey}`}
              </pre>
              <p className="text-xs text-amber-700">
                Only this branch&apos;s POS can use this key. Any other key — including the shared one — is now refused for
                this branch.
              </p>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() =>
                issuedKey && copyText(`OUTLET_ID=${issuedKey.outletId}\nPOS_API_KEY=${issuedKey.posApiKey}`, "Key")
              }
            >
              <Copy className="w-4 h-4 mr-2" />
              Copy
            </Button>
            <Button onClick={() => setIssuedKey(null)} className="bg-blue-600 hover:bg-blue-700">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Franchise dialogs ─── */}
      <FranchiseFormDialog
        open={isFranchiseModalOpen}
        franchise={editingFranchise}
        onOpenChange={setIsFranchiseModalOpen}
        onSaved={(saved, created) =>
          setFranchises((prev) => (created ? [...prev, saved] : prev.map((f) => (f.id === saved.id ? saved : f))))
        }
      />
      <FranchiseDeleteDialog
        franchise={deletingFranchise}
        outletCount={deletingFranchise ? (outletsByFranchise.get(deletingFranchise.id)?.length ?? 0) : 0}
        onOpenChange={(open) => !open && setDeletingFranchise(null)}
        onDeleted={(removed) => {
          setFranchises((prev) => prev.filter((f) => f.id !== removed.id));
        }}
      />
    </div>
  );
}
