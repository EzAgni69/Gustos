"use client";

import { useToast } from "@/lib/toast";

import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Package,
  Plus,
  MoreHorizontal,
  AlertTriangle,
  Loader2,
  Edit,
  Trash2,
  BookOpen,
  Clock,
  Truck,
  ShoppingCart,
  ClipboardList,
  ArrowRightLeft,
} from "lucide-react";
import { formResolver } from "@/lib/form";
import { useFormRefused } from "@/lib/use-form-refused";
import { useLatest } from "@/lib/use-latest";
import { apiFetch } from "@/lib/api-client";
import { fetchAll } from "@/lib/fetch-all";
import { useCurrentUser } from "@/lib/use-current-user";
import {
  InventoryItem,
  createInventoryItemSchema,
  MenuItem,
  Outlet,
  Recipe,
  StockTransaction,
  Vendor,
} from "@gusto/api-contracts";
import { RecipeManagerModal } from "@/components/inventory/RecipeManagerModal";
import { EmptyState } from "@/components/shared/EmptyState";
import { PurchaseOrdersTab, GrnTab } from "@/components/inventory/ProcurementTabs";

// ─── Vendor form schema ───
const vendorFormSchema = z.object({
  name: z
    .string()
    .min(1, "Name is required")
    .max(100, "Name must be 100 characters or less"),
  contactName: z.string().optional(),
  phone: z
    .string()
    .max(20, "Phone must be 20 characters or less")
    .optional(),
  email: z
    .union([z.string().email("Invalid email format"), z.literal("")])
    .optional(),
  address: z.string().optional(),
});

type VendorFormValues = z.infer<typeof vendorFormSchema>;

export default function InventoryPage() {
  const { toast } = useToast();
  const refused = useFormRefused();

  // ─── Data States ───
  const [inventoryItems, setInventoryItems] = useState<InventoryItem[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [stockTransactions, setStockTransactions] = useState<StockTransaction[]>([]);

  // ─── Vendor States ───
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [vendorsLoaded, setVendorsLoaded] = useState(false);
  const [vendorsLoading, setVendorsLoading] = useState(false);
  const [vendorsError, setVendorsError] = useState<string | null>(null);
  const [isVendorModalOpen, setIsVendorModalOpen] = useState(false);
  const [isSubmittingVendor, setIsSubmittingVendor] = useState(false);
  const [editingVendor, setEditingVendor] = useState<Vendor | null>(null);

  // ─── UI States ───
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("materials");

  // ─── Branch ───
  // Every branch keeps its own stock. "all" shows the total of every branch
  // (owner / head office only — a branch user only gets their own branch).
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [stockOutletId, setStockOutletId] = useState<string>("all");
  const branchQuery = (id: string) => (id === "all" ? "" : `outletId=${id}`);
  const outletName = (id: string | null | undefined) => outlets.find((o) => o.id === id)?.name ?? "—";

  const { seesAllBranches } = useCurrentUser();

  // ─── Recipes ───
  // Every branch has its own menu, so also its own recipes
  const [recipeOutletId, setRecipeOutletId] = useState("");
  const startRecipeMenu = useLatest();
  const loadRecipeMenu = async (id: string) => {
    const stillWanted = startRecipeMenu();
    setRecipeOutletId(id);
    setMenuItems([]);
    const res = await fetchAll<MenuItem>(`/menu/items?outletId=${id}`);
    if (!stillWanted()) return;
    if (res.success && res.data) setMenuItems(res.data);
    else toast({ title: "Could not load the menu", description: res.message, variant: "error" });
  };

  // ─── Transfer ───
  // Open branches stock can be sent to; a branch user cannot list them through /outlets
  const [transferTargets, setTransferTargets] = useState<{ id: string; name: string }[]>([]);
  const [isTransferOpen, setIsTransferOpen] = useState(false);
  const [transferSaving, setTransferSaving] = useState(false);
  const [transfer, setTransfer] = useState({ fromOutletId: "", toOutletId: "", inventoryItemId: "", quantity: "", notes: "" });

  // ─── Material Modal State ───
  const [isMaterialModalOpen, setIsMaterialModalOpen] = useState(false);
  const [isSubmittingMaterial, setIsSubmittingMaterial] = useState(false);
  const [editingMaterial, setEditingMaterial] = useState<InventoryItem | null>(null);

  // ─── Recipe Modal State ───
  const [isRecipeModalOpen, setIsRecipeModalOpen] = useState(false);
  const [selectedMenuItem, setSelectedMenuItem] = useState<{
    id: string;
    name: string;
  } | null>(null);

  // ─── Forms ───
  const materialForm = useForm<any>({
    resolver: formResolver(createInventoryItemSchema),
    defaultValues: {
      name: "",
      unit: "kg",
      currentStock: 0,
      minimumStock: 0,
      costPerUnit: 0,
      outletId: "",
    },
  });

  const vendorForm = useForm<VendorFormValues>({
    resolver: formResolver(vendorFormSchema),
    defaultValues: {
      name: "",
      contactName: "",
      phone: "",
      email: "",
      address: "",
    },
  });

  // ─── Data Loaders ───
  const startMaterials = useLatest();
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const loadData = async () => {
    setLoading(true);

    const outletsRes = await apiFetch<Outlet[]>("/outlets");
    const branchList = outletsRes.success && outletsRes.data ? outletsRes.data : [];
    setOutlets(branchList);
    const initialBranch = branchList.length === 1 ? branchList[0]!.id : "all";
    setStockOutletId(initialBranch);

    const invRes = await fetchAll<InventoryItem>(`/inventory?${branchQuery(initialBranch)}`);
    if (invRes.success && invRes.data) {
      setInventoryItems(invRes.data);
    } else {
      // Never show an empty stock list as if it were real — say that loading failed
      toast({
        title: "Could not load inventory",
        description: invRes.message ?? "Check your connection and reload the page.",
        variant: "error",
      });
    }

    if (
      outletsRes.success &&
      outletsRes.data &&
      outletsRes.data.length > 0
    ) {
      await loadRecipeMenu((outletsRes.data.find((o) => o.isActive) ?? outletsRes.data[0]!).id);
    }
    apiFetch<{ id: string; name: string }[]>("/inventory/transfer-targets").then((res) => {
      if (res.success && res.data) setTransferTargets(res.data);
    });

    await loadRecipes();

    const txRes = await apiFetch<StockTransaction[]>(
      `/stock/transactions?limit=50&${branchQuery(initialBranch)}`
    );
    if (txRes.success && txRes.data) {
      setStockTransactions(
        Array.isArray(txRes.data)
          ? txRes.data
          : (txRes.data as any)?.data || []
      );
    }

    setLoading(false);
  };

  /** Refresh stock levels and the audit trail (e.g. after goods are received). */
  const reloadMaterials = async (branchId: string = stockOutletId) => {
    const stillWanted = startMaterials();
    const [invRes, txRes] = await Promise.all([
      fetchAll<InventoryItem>(`/inventory?${branchQuery(branchId)}`),
      apiFetch<StockTransaction[]>(`/stock/transactions?limit=50&${branchQuery(branchId)}`),
    ]);
    if (!stillWanted()) return; // another branch was picked meanwhile
    setMaterialsLoading(false);
    if (invRes.success && invRes.data) setInventoryItems(invRes.data);
    else toast({ title: "Could not load inventory", description: invRes.message, variant: "error" });
    if (txRes.success && Array.isArray(txRes.data)) setStockTransactions(txRes.data);
  };

  const loadRecipes = async () => {
    const recRes = await apiFetch<Recipe[]>("/recipes");
    if (recRes.success && recRes.data) {
      setRecipes(recRes.data);
    }
  };

  const loadVendors = async () => {
    setVendorsLoading(true);
    setVendorsError(null);
    const res = await apiFetch<Vendor[]>("/vendors");
    if (res.success && res.data) {
      setVendors(res.data);
      setVendorsLoaded(true);
    } else {
      setVendorsError(res.message ?? "Failed to load vendors.");
    }
    setVendorsLoading(false);
  };

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Lazy-load vendors when the tab is first activated
  useEffect(() => {
    if (activeTab === "vendors" && !vendorsLoaded) {
      loadVendors();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, vendorsLoaded]);

  const changeBranch = (id: string) => {
    setStockOutletId(id);
    // Never the last branch's figures under this one's name
    setInventoryItems([]);
    setStockTransactions([]);
    setMaterialsLoading(true);
    void reloadMaterials(id);
  };

  // ─── Material Handlers ───
  const openCreateMaterialModal = () => {
    setEditingMaterial(null);
    materialForm.reset({
      name: "",
      unit: "kg",
      currentStock: 0,
      minimumStock: 0,
      costPerUnit: 0,
      outletId: stockOutletId === "all" ? outlets[0]?.id ?? "" : stockOutletId,
    });
    setIsMaterialModalOpen(true);
  };

  const openEditMaterialModal = (item: InventoryItem) => {
    setEditingMaterial(item);
    // Stock numbers are edited for one branch: the selected one, or the first
    const branchId = stockOutletId === "all" ? outlets[0]?.id ?? "" : stockOutletId;
    const atBranch = item.byOutlet?.find((b) => b.outletId === branchId);
    materialForm.reset({
      name: item.name,
      unit: item.unit,
      currentStock: stockOutletId === "all" ? atBranch?.currentStock ?? 0 : item.currentStock,
      minimumStock: stockOutletId === "all" ? atBranch?.minimumStock ?? item.minimumStock : item.minimumStock,
      costPerUnit: item.costPerUnit,
      outletId: branchId,
    });
    setIsMaterialModalOpen(true);
  };

  const handleSaveMaterial = async (data: any) => {
    setIsSubmittingMaterial(true);
    const payload = { ...data, outletId: data.outletId || undefined };

    if (editingMaterial) {
      // Only send what changed, so a branch manager adjusting stock does not
      // also "rename" the shared catalogue item
      const changed: Record<string, unknown> = { outletId: payload.outletId };
      for (const key of ["name", "unit", "costPerUnit", "currentStock", "minimumStock"] as const) {
        const before =
          key === "currentStock" || key === "minimumStock"
            ? materialForm.formState.defaultValues?.[key]
            : (editingMaterial as any)[key];
        if (payload[key] !== before) changed[key] = payload[key];
      }
      const res = await apiFetch<InventoryItem>(
        `/inventory/${editingMaterial.id}`,
        { method: "PUT", body: JSON.stringify(changed) }
      );
      if (res.success && res.data) {
        await reloadMaterials();
        setIsMaterialModalOpen(false);
      } else {
        toast({
          title: "Update failed",
          description: res.message,
          variant: "error",
        });
      }
    } else {
      const res = await apiFetch<InventoryItem>("/inventory", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (res.success && res.data) {
        await reloadMaterials();
        setIsMaterialModalOpen(false);
      } else {
        toast({
          title: "Creation failed",
          description: res.message,
          variant: "error",
        });
      }
    }

    setIsSubmittingMaterial(false);
  };

  const handleDeleteMaterial = async (id: string) => {
    if (!confirm("Are you sure you want to delete this material?")) return;
    const res = await apiFetch(`/inventory/${id}`, { method: "DELETE" });
    if (res.success) {
      setInventoryItems((prev) => prev.filter((item) => item.id !== id));
    } else {
      toast({
        title: "Delete failed",
        description: res.message,
        variant: "error",
      });
    }
  };

  // ─── Vendor Handlers ───
  const openCreateVendorModal = () => {
    setEditingVendor(null);
    vendorForm.reset({
      name: "",
      contactName: "",
      phone: "",
      email: "",
      address: "",
    });
    setIsVendorModalOpen(true);
  };

  const openEditVendorModal = (vendor: Vendor) => {
    setEditingVendor(vendor);
    vendorForm.reset({
      name: vendor.name,
      contactName: vendor.contactName ?? "",
      phone: vendor.phone ?? "",
      email: vendor.email ?? "",
      address: vendor.address ?? "",
    });
    setIsVendorModalOpen(true);
  };

  const handleSaveVendor = async (data: VendorFormValues) => {
    setIsSubmittingVendor(true);
    const payload = {
      name: data.name,
      contactName: data.contactName || null,
      phone: data.phone || null,
      email: data.email || null,
      address: data.address || null,
    };

    if (editingVendor) {
      const res = await apiFetch<Vendor>(`/vendors/${editingVendor.id}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      if (res.success && res.data) {
        setVendors(
          (prev) => prev.map((v) => (v.id === editingVendor.id ? res.data! : v))
        );
        setIsVendorModalOpen(false);
        toast({ title: "Vendor updated" });
      } else {
        toast({
          title: "Update failed",
          description: res.message,
          variant: "error",
        });
      }
    } else {
      const res = await apiFetch<Vendor>("/vendors", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (res.success && res.data) {
        const created = res.data;
        setVendors((prev) => [...prev, created]);
        setIsVendorModalOpen(false);
        toast({ title: "Vendor created" });
      } else {
        toast({
          title: "Creation failed",
          description: res.message,
          variant: "error",
        });
      }
    }
    setIsSubmittingVendor(false);
  };

  const handleDeleteVendor = async (id: string) => {
    if (!confirm("Are you sure you want to delete this vendor?")) return;
    const res = await apiFetch(`/vendors/${id}`, { method: "DELETE" });
    if (res.success) {
      setVendors((prev) => prev.filter((v) => v.id !== id));
      toast({ title: "Vendor deleted" });
    } else {
      toast({
        title: "Delete failed",
        description: res.message,
        variant: "error",
      });
    }
  };

  // ─── Transfer between branches ───
  const openTransfer = (item?: InventoryItem) => {
    const from = stockOutletId === "all" ? outlets[0]?.id ?? "" : stockOutletId;
    setTransfer({
      fromOutletId: from,
      toOutletId: transferTargets.find((o) => o.id !== from)?.id ?? "",
      inventoryItemId: item?.id ?? inventoryItems[0]?.id ?? "",
      quantity: "",
      notes: "",
    });
    setIsTransferOpen(true);
  };

  const submitTransfer = async () => {
    const quantity = Number(transfer.quantity);
    if (!transfer.inventoryItemId || !transfer.fromOutletId || !transfer.toOutletId || !(quantity > 0)) {
      toast({ title: "Pick an item, both branches and a quantity", variant: "error" });
      return;
    }
    setTransferSaving(true);
    const res = await apiFetch<{ quantity: number }>("/inventory/transfer", {
      method: "POST",
      body: JSON.stringify({ ...transfer, quantity, notes: transfer.notes || undefined }),
    });
    setTransferSaving(false);
    if (res.success) {
      toast({ title: res.message ?? "Stock moved", variant: "success" });
      setIsTransferOpen(false);
      await reloadMaterials();
    } else {
      toast({ title: "Transfer failed", description: res.message, variant: "error" });
    }
  };

  // ─── Recipe Handlers ───
  const openRecipeModal = (menuItem: MenuItem) => {
    setSelectedMenuItem({ id: menuItem.id, name: menuItem.name });
    setIsRecipeModalOpen(true);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900">
            Inventory &amp; Recipes
          </h1>
          <p className="text-gray-500">
            Track raw materials, build recipes, and audit automated deductions.
          </p>
        </div>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="mb-4">
          <TabsTrigger value="materials" className="flex items-center gap-2">
            <Package className="w-4 h-4" />
            Raw Materials
          </TabsTrigger>
          <TabsTrigger value="recipes" className="flex items-center gap-2">
            <BookOpen className="w-4 h-4" />
            Recipes
          </TabsTrigger>
          <TabsTrigger value="audit" className="flex items-center gap-2">
            <Clock className="w-4 h-4" />
            Audit Trail
          </TabsTrigger>
          <TabsTrigger value="vendors" className="flex items-center gap-2">
            <Truck className="w-4 h-4" />
            Vendors
          </TabsTrigger>
          <TabsTrigger
            value="purchase_orders"
            className="flex items-center gap-2"
          >
            <ShoppingCart className="w-4 h-4" />
            Purchase Orders
          </TabsTrigger>
          <TabsTrigger value="grns" className="flex items-center gap-2">
            <ClipboardList className="w-4 h-4" />
            GRNs
          </TabsTrigger>
        </TabsList>

        {/* ─── RAW MATERIALS TAB ─── */}
        <TabsContent value="materials">
          <Card className="shadow-xs border-gray-100">
            <CardHeader className="bg-gray-50/50 border-b border-gray-100 flex flex-row flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Package className="w-5 h-5 text-blue-600" />
                <div>
                  <CardTitle className="text-lg">Raw Materials</CardTitle>
                  <CardDescription>
                    {stockOutletId === "all"
                      ? "Total stock of every branch. Pick a branch to see or change its own stock."
                      : `Stock held at ${outletName(stockOutletId)}.`}
                  </CardDescription>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {outlets.length > 1 ? (
                  <select
                    aria-label="Branch"
                    className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                    value={stockOutletId}
                    onChange={(e) => changeBranch(e.target.value)}
                  >
                    <option value="all">All branches</option>
                    {outlets.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  outlets[0] && <span className="text-sm font-medium text-gray-700">{outlets[0].name}</span>
                )}
                <Button variant="outline" onClick={() => openTransfer()} disabled={inventoryItems.length === 0}>
                  <ArrowRightLeft className="w-4 h-4 mr-2" />
                  Transfer
                </Button>
                <Button
                  onClick={openCreateMaterialModal}
                  className="bg-blue-600 hover:bg-blue-700"
                >
                  <Plus className="w-4 h-4 mr-2" />
                  Add Material
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {loading || materialsLoading ? (
                <div className="p-8 text-center text-gray-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
                  Loading inventory...
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="bg-gray-50 hover:bg-gray-50">
                      <TableHead className="w-[300px]">Item Name</TableHead>
                      <TableHead>Stock Level</TableHead>
                      <TableHead>Min. Threshold</TableHead>
                      <TableHead>Cost/Unit</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {inventoryItems.map((item) => {
                      // With all branches shown, an item is low when any branch is low
                      const lowBranches = (item.byOutlet ?? []).filter((b) => b.currentStock <= b.minimumStock);
                      const isLowStock =
                        stockOutletId === "all" && item.byOutlet
                          ? lowBranches.length > 0 || (!item.byOutlet?.length && item.currentStock <= item.minimumStock)
                          : item.currentStock <= item.minimumStock;
                      return (
                        <TableRow key={item.id}>
                          <TableCell className="font-medium text-gray-900">
                            {item.name}
                          </TableCell>
                          <TableCell className="text-gray-900 font-medium">
                            {item.currentStock} {item.unit}
                            {stockOutletId === "all" && (item.byOutlet?.length ?? 0) > 0 && (
                              <div className="mt-0.5 text-xs font-normal text-gray-500">
                                {item.byOutlet!.map((b) => `${b.outletName} ${b.currentStock}`).join(" · ")}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-gray-500">
                            {item.minimumStock} {item.unit}
                          </TableCell>
                          <TableCell className="text-gray-500">
                            ₹{item.costPerUnit}
                          </TableCell>
                          <TableCell>
                            {isLowStock ? (
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800">
                                <AlertTriangle className="w-3.5 h-3.5" />
                                {stockOutletId === "all" && lowBranches.length > 0
                                  ? `Low at ${lowBranches.map((b) => b.outletName).join(", ")}`
                                  : "Low Stock"}
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800">
                                In Stock
                              </span>
                            )}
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
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={() => openEditMaterialModal(item)}
                                >
                                  <Edit className="w-4 h-4 mr-2" />
                                  Edit
                                </DropdownMenuItem>
                                {transferTargets.some((o) => outlets.length > 1 || o.id !== outlets[0]?.id) && (
                                  <DropdownMenuItem onClick={() => openTransfer(item)}>
                                    <ArrowRightLeft className="w-4 h-4 mr-2" />
                                    Transfer to another branch
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem
                                  className="text-red-600"
                                  onClick={() =>
                                    handleDeleteMaterial(item.id)
                                  }
                                >
                                  <Trash2 className="w-4 h-4 mr-2" />
                                  Delete
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                    {inventoryItems.length === 0 && (
                      <TableRow>
                        <TableCell
                          colSpan={6}
                          className="text-center text-gray-500 py-8"
                        >
                          No inventory items found.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── RECIPES TAB ─── */}
        <TabsContent value="recipes">
          <Card className="shadow-xs border-gray-100">
            <CardHeader className="bg-gray-50/50 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-blue-600" />
                <div>
                  <CardTitle className="text-lg">Recipe Builder</CardTitle>
                  <CardDescription>
                    Link raw materials to menu items for automatic deduction
                    upon sale.
                  </CardDescription>
                </div>
                {outlets.length > 1 && (
                  <select
                    aria-label="Branch whose recipes are shown"
                    className="ml-auto h-9 rounded-md border border-input bg-background px-3 text-sm"
                    value={recipeOutletId}
                    onChange={(e) => loadRecipeMenu(e.target.value)}
                  >
                    {outlets.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {loading ? (
                <div className="p-8 text-center text-gray-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
                  Loading recipes...
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="bg-gray-50 hover:bg-gray-50">
                      <TableHead className="w-[300px]">Menu Item</TableHead>
                      <TableHead>Recipe Status</TableHead>
                      <TableHead>Ingredients Count</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {menuItems.map((item) => {
                      const recipe = recipes.find(
                        (r) => r.menuItemId === item.id
                      );
                      return (
                        <TableRow key={item.id}>
                          <TableCell className="font-medium text-gray-900">
                            {item.name}
                          </TableCell>
                          <TableCell>
                            {recipe ? (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800">
                                Configured
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600">
                                Unconfigured
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-gray-500">
                            {recipe
                              ? `${recipe.ingredients.length} ingredients`
                              : "-"}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openRecipeModal(item)}
                            >
                              {recipe ? "Edit Recipe" : "Build Recipe"}
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                    {menuItems.length === 0 && (
                      <TableRow>
                        <TableCell
                          colSpan={4}
                          className="text-center text-gray-500 py-8"
                        >
                          No menu items found. Please create menu items first.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── AUDIT TRAIL TAB ─── */}
        <TabsContent value="audit">
          <Card className="shadow-xs border-gray-100">
            <CardHeader className="bg-gray-50/50 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <Clock className="w-5 h-5 text-blue-600" />
                <div>
                  <CardTitle className="text-lg">
                    Inventory Audit Trail
                  </CardTitle>
                  <CardDescription>
                    History of automated stock deductions and manual
                    adjustments.
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {loading || materialsLoading ? (
                <div className="p-8 text-center text-gray-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
                  Loading audit trail...
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="bg-gray-50 hover:bg-gray-50">
                      <TableHead>Date &amp; Time</TableHead>
                      <TableHead>Branch</TableHead>
                      <TableHead>Material</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Quantity Change</TableHead>
                      <TableHead>Balance After</TableHead>
                      <TableHead>Notes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(stockTransactions || []).map((tx) => (
                      <TableRow key={tx.id}>
                        <TableCell className="text-sm text-gray-500">
                          {new Date(tx.createdAt).toLocaleString()}
                        </TableCell>
                        <TableCell className="text-sm text-gray-600">
                          {tx.outletName ?? outletName(tx.outletId)}
                        </TableCell>
                        <TableCell className="font-medium text-gray-900">
                          {tx.inventoryItemName}
                        </TableCell>
                        <TableCell>
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium uppercase ${
                              tx.type === "ORDER_DEDUCTION"
                                ? "bg-purple-100 text-purple-700"
                                : tx.type === "MANUAL_ADD"
                                ? "bg-emerald-100 text-emerald-700"
                                : "bg-gray-100 text-gray-700"
                            }`}
                          >
                            {tx.type.replace("_", " ")}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span
                            className={
                              tx.quantityChange < 0
                                ? "text-red-600 font-medium"
                                : "text-emerald-600 font-medium"
                            }
                          >
                            {tx.quantityChange > 0 ? "+" : ""}
                            {tx.quantityChange}
                          </span>
                        </TableCell>
                        <TableCell className="text-gray-900 font-medium">
                          {tx.balanceAfter}
                        </TableCell>
                        <TableCell className="text-sm text-gray-500">
                          {tx.notes || "-"}
                        </TableCell>
                      </TableRow>
                    ))}
                    {(!stockTransactions ||
                      stockTransactions.length === 0) && (
                      <TableRow>
                        <TableCell
                          colSpan={6}
                          className="text-center text-gray-500 py-8"
                        >
                          No transactions recorded yet.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── VENDORS TAB ─── */}
        <TabsContent value="vendors">
          <Card className="shadow-xs border-gray-100">
            <CardHeader className="bg-gray-50/50 border-b border-gray-100 flex flex-row flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Truck className="w-5 h-5 text-blue-600" />
                <div>
                  <CardTitle className="text-lg">Vendors</CardTitle>
                  <CardDescription>
                    Manage your suppliers and vendors.
                  </CardDescription>
                </div>
              </div>
              <Button
                onClick={openCreateVendorModal}
                className="bg-blue-600 hover:bg-blue-700"
              >
                <Plus className="w-4 h-4 mr-2" />
                New Vendor
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              {vendorsLoading ? (
                <div className="p-8 text-center text-gray-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
                  Loading vendors...
                </div>
              ) : vendorsError ? (
                <div className="m-4 flex items-center gap-3 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{vendorsError}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="ml-auto text-red-700 border-red-300 hover:bg-red-100"
                    onClick={loadVendors}
                  >
                    Retry
                  </Button>
                </div>
              ) : vendors.length === 0 ? (
                <EmptyState
                  icon={Truck}
                  title="No vendors yet"
                  description="Add your first vendor to start tracking suppliers."
                  action={{ label: "Add Vendor", onClick: openCreateVendorModal }}
                />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow className="bg-gray-50 hover:bg-gray-50">
                      <TableHead className="w-[220px]">Name</TableHead>
                      <TableHead>Contact Person</TableHead>
                      <TableHead>Phone</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {vendors.map((vendor) => (
                      <TableRow key={vendor.id}>
                        <TableCell className="font-medium text-gray-900">
                          {vendor.name}
                        </TableCell>
                        <TableCell className="text-gray-500">
                          {vendor.contactName ?? "—"}
                        </TableCell>
                        <TableCell className="text-gray-500">
                          {vendor.phone ?? "—"}
                        </TableCell>
                        <TableCell className="text-gray-500">
                          {vendor.email ?? "—"}
                        </TableCell>
                        <TableCell className="text-right">
                          {/* Vendors are shared by every branch */}
                          {seesAllBranches && (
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
                                onClick={() => openEditVendorModal(vendor)}
                              >
                                <Edit className="w-4 h-4 mr-2" />
                                Edit
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="text-red-600"
                                onClick={() => handleDeleteVendor(vendor.id)}
                              >
                                <Trash2 className="w-4 h-4 mr-2" />
                                Delete
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── PURCHASE ORDERS TAB ─── */}
        <TabsContent value="purchase_orders">
          <PurchaseOrdersTab active={activeTab === "purchase_orders"} />
        </TabsContent>

        {/* ─── GRNS TAB ─── */}
        <TabsContent value="grns">
          <GrnTab active={activeTab === "grns"} onStockChanged={reloadMaterials} />
        </TabsContent>
      </Tabs>

      {/* ─── TRANSFER DIALOG ─── */}
      <Dialog open={isTransferOpen} onOpenChange={setIsTransferOpen}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>Move stock between branches</DialogTitle>
            <DialogDescription>
              The quantity leaves the first branch and arrives at the second. Both show it in their audit trail.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="tr-item">Material</Label>
              <select
                id="tr-item"
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                value={transfer.inventoryItemId}
                onChange={(e) => setTransfer({ ...transfer, inventoryItemId: e.target.value })}
              >
                {inventoryItems.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name} ({i.unit})
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="tr-from">From</Label>
                <select
                  id="tr-from"
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  value={transfer.fromOutletId}
                  onChange={(e) => {
                    const fromOutletId = e.target.value;
                    // The branch it leaves cannot also be the one it goes to
                    const toOutletId =
                      transfer.toOutletId !== fromOutletId
                        ? transfer.toOutletId
                        : transferTargets.find((o) => o.id !== fromOutletId)?.id ?? "";
                    setTransfer({ ...transfer, fromOutletId, toOutletId });
                  }}
                >
                  {outlets.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="tr-to">To</Label>
                <select
                  id="tr-to"
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  value={transfer.toOutletId}
                  onChange={(e) => setTransfer({ ...transfer, toOutletId: e.target.value })}
                >
                  {transferTargets
                    .filter((o) => o.id !== transfer.fromOutletId)
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                </select>
              </div>
            </div>
            {!transfer.toOutletId && (
              <p className="text-xs text-amber-700">There is no other open branch to send stock to.</p>
            )}
            <div className="space-y-2">
              <Label htmlFor="tr-qty">Quantity</Label>
              <Input
                id="tr-qty"
                type="number"
                min="0"
                step="0.01"
                value={transfer.quantity}
                onChange={(e) => setTransfer({ ...transfer, quantity: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="tr-notes">Note (optional)</Label>
              <Input
                id="tr-notes"
                placeholder="e.g. Weekend top-up"
                value={transfer.notes}
                onChange={(e) => setTransfer({ ...transfer, notes: e.target.value })}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsTransferOpen(false)}>
              Cancel
            </Button>
            <Button
              className="bg-blue-600 hover:bg-blue-700"
              disabled={transferSaving || !transfer.toOutletId}
              onClick={submitTransfer}
            >
              {transferSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Move stock
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── MATERIAL DIALOG ─── */}
      <Dialog open={isMaterialModalOpen} onOpenChange={setIsMaterialModalOpen}>
        <DialogContent className="sm:max-w-[425px]">
          <form onSubmit={materialForm.handleSubmit(handleSaveMaterial, refused)}>
            <DialogHeader>
              <DialogTitle>
                {editingMaterial ? "Edit Raw Material" : "Add Raw Material"}
              </DialogTitle>
              <DialogDescription>
                {editingMaterial
                  ? "Update details for this material."
                  : "Register a new ingredient or material in your inventory."}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="grid grid-cols-3 gap-4">
                <div className="col-span-2 space-y-2">
                  <Label htmlFor="mat-name">Material Name</Label>
                  <Input
                    id="mat-name"
                    placeholder="e.g. Olive Oil"
                    {...materialForm.register("name")}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="mat-unit">Unit</Label>
                  <select
                    id="mat-unit"
                    className="flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-sm"
                    {...materialForm.register("unit")}
                  >
                    <option value="kg">kg</option>
                    <option value="g">g</option>
                    <option value="L">L</option>
                    <option value="ml">ml</option>
                    <option value="pcs">pcs</option>
                  </select>
                </div>
              </div>
              {outlets.length > 1 && (
                <div className="space-y-2">
                  <Label htmlFor="mat-branch">Stock at branch</Label>
                  <select
                    id="mat-branch"
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    {...materialForm.register("outletId", {
                      onChange: (e) => {
                        if (!editingMaterial) return;
                        const b = editingMaterial.byOutlet?.find((x) => x.outletId === e.target.value);
                        if (editingMaterial.byOutlet) {
                          materialForm.setValue("currentStock", b?.currentStock ?? 0);
                          materialForm.setValue("minimumStock", b?.minimumStock ?? editingMaterial.minimumStock);
                        }
                      },
                    })}
                  >
                    {outlets.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-gray-500">
                    Stock and alert level below are for this branch only. Changing the stock records a stock count.
                  </p>
                </div>
              )}
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="mat-current-stock">Current Stock</Label>
                  <Input
                    id="mat-current-stock"
                    type="number"
                    min="0"
                    step="0.01"
                    {...materialForm.register("currentStock", {
                      valueAsNumber: true,
                    })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="mat-min-stock">Min. Alert Level</Label>
                  <Input
                    id="mat-min-stock"
                    type="number"
                    min="0"
                    step="0.01"
                    {...materialForm.register("minimumStock", {
                      valueAsNumber: true,
                    })}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="mat-cost">Cost Per Unit (₹)</Label>
                <Input
                  id="mat-cost"
                  type="number"
                  min="0"
                  step="0.01"
                  {...materialForm.register("costPerUnit", {
                    valueAsNumber: true,
                  })}
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsMaterialModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="bg-blue-600 hover:bg-blue-700"
                disabled={isSubmittingMaterial}
              >
                {isSubmittingMaterial && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                {editingMaterial ? "Save Changes" : "Save Material"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ─── VENDOR DIALOG ─── */}
      <Dialog open={isVendorModalOpen} onOpenChange={setIsVendorModalOpen}>
        <DialogContent className="sm:max-w-[480px]">
          <form onSubmit={vendorForm.handleSubmit(handleSaveVendor, refused)}>
            <DialogHeader>
              <DialogTitle>
                {editingVendor ? "Edit Vendor" : "New Vendor"}
              </DialogTitle>
              <DialogDescription>
                {editingVendor
                  ? "Update vendor details."
                  : "Add a new supplier or vendor."}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="vendor-name">
                  Name <span className="text-red-500">*</span>
                </Label>
                <Input
                  id="vendor-name"
                  placeholder="e.g. Fresh Farms Ltd."
                  {...vendorForm.register("name")}
                />
                {vendorForm.formState.errors.name && (
                  <p className="text-xs text-red-500">
                    {vendorForm.formState.errors.name.message}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="vendor-contact">Contact Person</Label>
                <Input
                  id="vendor-contact"
                  placeholder="e.g. Ravi Kumar"
                  {...vendorForm.register("contactName")}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="vendor-phone">Phone</Label>
                  <Input
                    id="vendor-phone"
                    placeholder="+91 98765 43210"
                    {...vendorForm.register("phone")}
                  />
                  {vendorForm.formState.errors.phone && (
                    <p className="text-xs text-red-500">
                      {vendorForm.formState.errors.phone.message}
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="vendor-email">Email</Label>
                  <Input
                    id="vendor-email"
                    type="email"
                    placeholder="vendor@example.com"
                    {...vendorForm.register("email")}
                  />
                  {vendorForm.formState.errors.email && (
                    <p className="text-xs text-red-500">
                      {vendorForm.formState.errors.email.message}
                    </p>
                  )}
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="vendor-address">Address</Label>
                <Input
                  id="vendor-address"
                  placeholder="Street, City, State"
                  {...vendorForm.register("address")}
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsVendorModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="bg-blue-600 hover:bg-blue-700"
                disabled={isSubmittingVendor}
              >
                {isSubmittingVendor && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                {editingVendor ? "Save Changes" : "Add Vendor"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {selectedMenuItem && (
        <RecipeManagerModal
          isOpen={isRecipeModalOpen}
          onClose={() => setIsRecipeModalOpen(false)}
          menuItemId={selectedMenuItem.id}
          menuItemName={selectedMenuItem.name}
          existingRecipe={recipes.find(
            (r) => r.menuItemId === selectedMenuItem.id
          )}
          onSave={loadRecipes}
        />
      )}
    </div>
  );
}
