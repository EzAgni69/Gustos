"use client";

/**
 * Menu add-on manager (Cloud ERP).
 *
 * Add-on groups ("Regular Vegetable Add-Ons", "Cheese Upgrades", ...) hold the
 * extras a captain or cashier can add to an item. A group is offered on every
 * item in its categories plus any items picked individually. Each add-on has a
 * base price and, optionally, a price per size (8" / 12") — sizes are taken
 * from the outlet's menu. Saving syncs to every POS terminal and captain app.
 */

import { useEffect, useMemo, useState } from "react";
import type { MenuCategory, MenuItem } from "@gusto/api-contracts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, Edit, Loader2, Plus, Search, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api-client";
import { useToast } from "@/lib/toast";

export interface AddOnOptionDto {
  id: string;
  name: string;
  price: number;
  variantPrices: Record<string, number> | null;
  maxQty: number;
  isAvailable: boolean;
  sortOrder: number;
}

export interface AddOnGroupDto {
  id: string;
  outletId: string;
  name: string;
  categoryIds: string[];
  menuItemIds: string[];
  /** Sizes the group is offered on; empty = every size */
  variantNames: string[];
  /** Most add-ons a guest can pick from the group per item; null = no limit */
  maxSelections: number | null;
  sortOrder: number;
  isActive: boolean;
  options: AddOnOptionDto[];
}

/** Editable row: prices are strings so a field can be blank while typing. */
interface OptionDraft {
  key: string;
  id?: string;
  name: string;
  price: string;
  sizePrices: Record<string, string>;
  maxQty: string;
  isAvailable: boolean;
}

interface GroupDraft {
  id?: string;
  name: string;
  isActive: boolean;
  categoryIds: string[];
  menuItemIds: string[];
  variantNames: string[];
  /** Blank = no limit */
  maxSelections: string;
  options: OptionDraft[];
}

let draftKey = 0;
const nextKey = () => `row-${++draftKey}`;

function emptyOption(): OptionDraft {
  return { key: nextKey(), name: "", price: "", sizePrices: {}, maxQty: "1", isAvailable: true };
}

function toDraft(group: AddOnGroupDto | null): GroupDraft {
  if (!group) {
    return { name: "", isActive: true, categoryIds: [], menuItemIds: [], variantNames: [], maxSelections: "", options: [emptyOption()] };
  }
  return {
    id: group.id,
    name: group.name,
    isActive: group.isActive,
    categoryIds: [...group.categoryIds],
    menuItemIds: [...group.menuItemIds],
    variantNames: [...(group.variantNames ?? [])],
    maxSelections: group.maxSelections != null ? String(group.maxSelections) : "",
    options: group.options.map((o) => ({
      key: nextKey(),
      id: o.id,
      name: o.name,
      price: String(o.price),
      sizePrices: Object.fromEntries(Object.entries(o.variantPrices ?? {}).map(([k, v]) => [k, String(v)])),
      maxQty: String(o.maxQty),
      isAvailable: o.isAvailable,
    })),
  };
}

/** Sizes used by the outlet's items, e.g. ['8"', '12"'], in first-seen order. */
function menuSizes(items: MenuItem[]): string[] {
  const sizes: string[] = [];
  for (const item of items) {
    if (!item.variants) continue;
    try {
      const parsed = JSON.parse(item.variants);
      if (!Array.isArray(parsed)) continue;
      for (const v of parsed) {
        const name = typeof v?.name === "string" ? v.name.trim() : "";
        if (name && !sizes.includes(name)) sizes.push(name);
      }
    } catch {
      // ignore malformed variants
    }
  }
  return sizes;
}

function formatPrice(o: AddOnOptionDto, sizes: string[]): string {
  const sized = sizes.filter((s) => o.variantPrices?.[s] !== undefined);
  if (sized.length === 0) return `₹${o.price}`;
  return sized.map((s) => `₹${o.variantPrices![s]}`).join(" / ");
}

interface AddOnManagerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  outletId: string;
  outletName: string;
  categories: MenuCategory[];
  menuItems: MenuItem[];
  groups: AddOnGroupDto[];
  onGroupsChange: (groups: AddOnGroupDto[]) => void;
}

export function AddOnManager({
  open,
  onOpenChange,
  outletId,
  outletName,
  categories,
  menuItems,
  groups,
  onGroupsChange,
}: AddOnManagerProps) {
  const { toast } = useToast();
  const [draft, setDraft] = useState<GroupDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [itemSearch, setItemSearch] = useState("");

  const sizes = useMemo(() => menuSizes(menuItems), [menuItems]);
  const categoryName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const itemName = useMemo(() => new Map(menuItems.map((i) => [i.id, i.name])), [menuItems]);

  // Leaving the dialog drops any unsaved edit
  useEffect(() => {
    if (!open) {
      setDraft(null);
      setItemSearch("");
    }
  }, [open]);

  const itemMatches = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    if (!q) return [];
    return menuItems.filter((i) => i.name.toLowerCase().includes(q)).slice(0, 8);
  }, [itemSearch, menuItems]);

  const updateOption = (key: string, patch: Partial<OptionDraft>) =>
    setDraft((d) => d && { ...d, options: d.options.map((o) => (o.key === key ? { ...o, ...patch } : o)) });

  const toggleId = (field: "categoryIds" | "menuItemIds" | "variantNames", id: string) =>
    setDraft((d) => {
      if (!d) return d;
      const list = d[field];
      return { ...d, [field]: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] };
    });

  /** Validates the draft and builds the API body, or returns an error message. */
  const buildBody = (d: GroupDraft): { body: Record<string, unknown> } | { problem: string } => {
    if (!d.name.trim()) return { problem: "Give the group a name." };
    const rows = d.options.filter((o) => o.name.trim() || o.price.trim());
    if (rows.length === 0) return { problem: "Add at least one add-on." };
    let maxSelections: number | null = null;
    if (d.maxSelections.trim() !== "") {
      maxSelections = Number(d.maxSelections);
      if (!Number.isInteger(maxSelections) || maxSelections < 1 || maxSelections > 50) {
        return { problem: "Max picks per item must be a whole number from 1 to 50, or blank for no limit." };
      }
    }
    const seen = new Set<string>();
    const options = [];
    for (const [i, o] of rows.entries()) {
      const name = o.name.trim();
      if (!name) return { problem: "Every add-on needs a name." };
      const key = name.toLowerCase();
      if (seen.has(key)) return { problem: `"${name}" is listed twice.` };
      seen.add(key);
      const price = Number(o.price);
      if (o.price.trim() === "" || !Number.isFinite(price) || price < 0) return { problem: `Enter a valid price for "${name}".` };
      const variantPrices: Record<string, number> = {};
      for (const size of sizes) {
        const raw = (o.sizePrices[size] ?? "").trim();
        if (!raw) continue;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return { problem: `Enter a valid ${size} price for "${name}".` };
        variantPrices[size] = n;
      }
      const maxQty = Number(o.maxQty);
      if (!Number.isInteger(maxQty) || maxQty < 1 || maxQty > 20) return { problem: `Max per item for "${name}" must be 1–20.` };
      options.push({
        ...(o.id ? { id: o.id } : {}),
        name,
        price,
        variantPrices: Object.keys(variantPrices).length > 0 ? variantPrices : null,
        maxQty,
        isAvailable: o.isAvailable,
        sortOrder: i + 1,
      });
    }
    return {
      body: {
        name: d.name.trim(),
        isActive: d.isActive,
        categoryIds: d.categoryIds,
        menuItemIds: d.menuItemIds,
        variantNames: d.variantNames,
        maxSelections,
        options,
      },
    };
  };

  const handleSave = async () => {
    if (!draft) return;
    const built = buildBody(draft);
    if ("problem" in built) {
      toast({ title: "Check the add-on group", description: built.problem, variant: "error" });
      return;
    }
    setSaving(true);
    try {
      const res = draft.id
        ? await apiFetch<AddOnGroupDto>(`/menu/addon-groups/${draft.id}`, { method: "PUT", body: JSON.stringify(built.body) })
        : await apiFetch<AddOnGroupDto>("/menu/addon-groups", {
            method: "POST",
            body: JSON.stringify({ ...built.body, outletId, sortOrder: groups.length + 1 }),
          });
      if (res.success && res.data) {
        const saved = res.data;
        onGroupsChange(draft.id ? groups.map((g) => (g.id === saved.id ? saved : g)) : [...groups, saved]);
        toast({ title: "Add-ons saved", description: `"${saved.name}" is syncing to POS and captain apps.`, variant: "success" });
        setDraft(null);
      } else {
        toast({ title: "Could not save", description: res.message || "Please try again.", variant: "error" });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (group: AddOnGroupDto) => {
    if (!confirm(`Delete "${group.name}" and its ${group.options.length} add-ons? Past bills are not affected.`)) return;
    const res = await apiFetch<null>(`/menu/addon-groups/${group.id}`, { method: "DELETE" });
    if (res.success) {
      onGroupsChange(groups.filter((g) => g.id !== group.id));
      toast({ title: "Add-on group deleted", variant: "success" });
    } else {
      toast({ title: "Could not delete", description: res.message || "Please try again.", variant: "error" });
    }
  };

  const handleToggleActive = async (group: AddOnGroupDto, isActive: boolean) => {
    onGroupsChange(groups.map((g) => (g.id === group.id ? { ...g, isActive } : g)));
    const res = await apiFetch<AddOnGroupDto>(`/menu/addon-groups/${group.id}`, {
      method: "PUT",
      body: JSON.stringify({ isActive }),
    });
    if (!res.success) {
      onGroupsChange(groups.map((g) => (g.id === group.id ? { ...g, isActive: !isActive } : g)));
      toast({ title: "Update failed", description: res.message || "Please try again.", variant: "error" });
    }
  };

  const appliesTo = (g: AddOnGroupDto) => {
    const parts = [
      ...g.categoryIds.map((id) => categoryName.get(id)).filter(Boolean),
      ...g.menuItemIds.map((id) => itemName.get(id)).filter(Boolean),
    ] as string[];
    return parts.length > 0 ? parts.join(", ") : "Not offered on any item yet";
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[860px] max-h-[90vh] overflow-y-auto">
        {!draft ? (
          <>
            <DialogHeader>
              <DialogTitle>Add-ons</DialogTitle>
              <DialogDescription>
                Extras captains and cashiers can add to an item at {outletName}. Changes sync to every POS terminal and captain app.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3 py-2">
              {groups.length === 0 && (
                <div className="text-sm text-gray-500 border border-dashed rounded-lg p-6 text-center">
                  No add-ons yet. Create a group below, or use “Load Menu from menu.md” to import the standard add-ons.
                </div>
              )}
              {groups.map((g) => (
                <div key={g.id} className="border rounded-lg p-3.5 bg-white">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-gray-900">{g.name}</span>
                        <Badge variant="muted" className="text-xs">{g.options.length} add-ons</Badge>
                        {(g.variantNames ?? []).length > 0 && (
                          <Badge variant="muted" className="text-xs">{g.variantNames.join(" / ")} only</Badge>
                        )}
                        {g.maxSelections != null && <Badge variant="muted" className="text-xs">Pick up to {g.maxSelections}</Badge>}
                        {!g.isActive && <Badge variant="warning" className="text-xs">Hidden</Badge>}
                      </div>
                      <p className="text-xs text-gray-500 mt-1 truncate" title={appliesTo(g)}>
                        Offered on: {appliesTo(g)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Switch
                        checked={g.isActive}
                        onCheckedChange={(checked) => handleToggleActive(g, checked)}
                        aria-label={`Offer ${g.name}`}
                      />
                      <Button variant="ghost" size="icon" onClick={() => setDraft(toDraft(g))} title="Edit group">
                        <Edit className="w-4 h-4 text-gray-500" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => handleDelete(g)} title="Delete group">
                        <Trash2 className="w-4 h-4 text-gray-500 hover:text-red-600" />
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 mt-2.5">
                    {g.options.map((o) => (
                      <span
                        key={o.id}
                        className={`text-xs px-2 py-0.5 rounded-md border ${
                          o.isAvailable ? "bg-gray-50 border-gray-200 text-gray-700" : "bg-gray-50 border-gray-200 text-gray-400 line-through"
                        }`}
                      >
                        {o.name} · {formatPrice(o, sizes)}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <DialogFooter>
              <Button onClick={() => setDraft(toDraft(null))} className="bg-blue-600 hover:bg-blue-700 text-white">
                <Plus className="w-4 h-4 mr-2" />
                New add-on group
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Button variant="ghost" size="icon" onClick={() => setDraft(null)} title="Back to add-on groups">
                  <ArrowLeft className="w-4 h-4" />
                </Button>
                {draft.id ? "Edit add-on group" : "New add-on group"}
              </DialogTitle>
              <DialogDescription>
                Prices left blank for a size use the base price. Items without sizes always use the base price.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-5 py-2">
              <div className="flex flex-col sm:flex-row gap-4 sm:items-end">
                <div className="flex-1 space-y-2">
                  <Label htmlFor="addon-group-name">Group name</Label>
                  <Input
                    id="addon-group-name"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    placeholder="e.g. Cheese Upgrades"
                  />
                </div>
                <label className="flex items-center gap-2 text-sm text-gray-700 pb-2">
                  <Switch checked={draft.isActive} onCheckedChange={(checked) => setDraft({ ...draft, isActive: checked })} />
                  Offered to guests
                </label>
              </div>

              {/* Size and limit, e.g. "Veg 8\" Add On", pick up to 4 */}
              <div className="flex flex-col sm:flex-row gap-4">
                {sizes.length > 0 && (
                  <div className="flex-1 space-y-2">
                    <Label>Offered on sizes</Label>
                    <div className="flex flex-wrap gap-1.5">
                      {sizes.map((size) => {
                        const on = draft.variantNames.includes(size);
                        return (
                          <button
                            key={size}
                            type="button"
                            onClick={() => toggleId("variantNames", size)}
                            aria-pressed={on}
                            className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                              on ? "bg-blue-600 border-blue-600 text-white" : "bg-white border-gray-200 text-gray-700 hover:bg-gray-50"
                            }`}
                          >
                            {size}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-xs text-gray-500">
                      {draft.variantNames.length === 0
                        ? "None picked: offered on every size, and on items without sizes."
                        : `Shown only when ${draft.variantNames.join(" or ")} is chosen.`}
                    </p>
                  </div>
                )}
                <div className="sm:w-48 space-y-2">
                  <Label htmlFor="addon-group-max">Max picks per item</Label>
                  <Input
                    id="addon-group-max"
                    type="number"
                    min={1}
                    max={50}
                    inputMode="numeric"
                    value={draft.maxSelections}
                    onChange={(e) => setDraft({ ...draft, maxSelections: e.target.value })}
                    placeholder="No limit"
                  />
                </div>
              </div>

              {/* Where it is offered */}
              <div className="space-y-2">
                <Label>Offered on these categories</Label>
                <div className="flex flex-wrap gap-1.5">
                  {categories.map((c) => {
                    const on = draft.categoryIds.includes(c.id);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => toggleId("categoryIds", c.id)}
                        aria-pressed={on}
                        className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                          on ? "bg-blue-600 border-blue-600 text-white" : "bg-white border-gray-200 text-gray-700 hover:bg-gray-50"
                        }`}
                      >
                        {c.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="addon-item-search">…and these individual items</Label>
                {draft.menuItemIds.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {draft.menuItemIds.map((id) => (
                      <span key={id} className="text-xs pl-2.5 pr-1 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-800 flex items-center gap-1">
                        {itemName.get(id) ?? "Removed item"}
                        <button
                          type="button"
                          onClick={() => toggleId("menuItemIds", id)}
                          className="px-1 text-blue-500 hover:text-blue-800"
                          aria-label={`Remove ${itemName.get(id) ?? "item"}`}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="relative">
                  <Search className="w-4 h-4 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <Input
                    id="addon-item-search"
                    value={itemSearch}
                    onChange={(e) => setItemSearch(e.target.value)}
                    placeholder="Search a dish to add it…"
                    className="pl-8"
                  />
                </div>
                {itemMatches.length > 0 && (
                  <div className="border rounded-md divide-y max-h-48 overflow-y-auto">
                    {itemMatches.map((i) => {
                      const on = draft.menuItemIds.includes(i.id);
                      return (
                        <button
                          key={i.id}
                          type="button"
                          onClick={() => toggleId("menuItemIds", i.id)}
                          className="w-full text-left text-sm px-3 py-1.5 hover:bg-gray-50 flex items-center justify-between"
                        >
                          <span>
                            {i.name} <span className="text-xs text-gray-400">· {categoryName.get(i.categoryId)}</span>
                          </span>
                          <span className={`text-xs ${on ? "text-blue-600 font-medium" : "text-gray-400"}`}>{on ? "Added ✓" : "Add"}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Options */}
              <div className="space-y-2">
                <Label>Add-ons</Label>
                <div className="border rounded-md overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 text-xs text-gray-500">
                      <tr>
                        <th className="text-left font-medium px-2 py-2">Name</th>
                        <th className="text-left font-medium px-2 py-2 w-24">Base ₹</th>
                        {sizes.map((s) => (
                          <th key={s} className="text-left font-medium px-2 py-2 w-24">{s} ₹</th>
                        ))}
                        <th className="text-left font-medium px-2 py-2 w-20" title="Most of this add-on on one item">Max</th>
                        <th className="text-center font-medium px-2 py-2 w-20">In stock</th>
                        <th className="w-10" />
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {draft.options.map((o) => (
                        <tr key={o.key}>
                          <td className="px-2 py-1.5">
                            <Input value={o.name} onChange={(e) => updateOption(o.key, { name: e.target.value })} placeholder="e.g. Mushroom" className="h-8" />
                          </td>
                          <td className="px-2 py-1.5">
                            <Input type="number" min={0} inputMode="decimal" value={o.price} onChange={(e) => updateOption(o.key, { price: e.target.value })} className="h-8" />
                          </td>
                          {sizes.map((s) => (
                            <td key={s} className="px-2 py-1.5">
                              <Input
                                type="number"
                                min={0}
                                inputMode="decimal"
                                value={o.sizePrices[s] ?? ""}
                                placeholder={o.price || "—"}
                                onChange={(e) => updateOption(o.key, { sizePrices: { ...o.sizePrices, [s]: e.target.value } })}
                                className="h-8"
                                aria-label={`${o.name || "Add-on"} price for ${s}`}
                              />
                            </td>
                          ))}
                          <td className="px-2 py-1.5">
                            <Input type="number" min={1} max={20} value={o.maxQty} onChange={(e) => updateOption(o.key, { maxQty: e.target.value })} className="h-8" />
                          </td>
                          <td className="px-2 py-1.5 text-center">
                            <Switch
                              checked={o.isAvailable}
                              onCheckedChange={(checked) => updateOption(o.key, { isAvailable: checked })}
                              aria-label={`${o.name || "Add-on"} in stock`}
                            />
                          </td>
                          <td className="px-1 py-1.5">
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => setDraft({ ...draft, options: draft.options.filter((x) => x.key !== o.key) })}
                              title="Remove add-on"
                            >
                              <Trash2 className="w-4 h-4 text-gray-400 hover:text-red-600" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Button variant="outline" size="sm" onClick={() => setDraft({ ...draft, options: [...draft.options, emptyOption()] })}>
                  <Plus className="w-4 h-4 mr-1" />
                  Add a row
                </Button>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setDraft(null)} disabled={saving}>
                Cancel
              </Button>
              <Button onClick={handleSave} disabled={saving} className="bg-blue-600 hover:bg-blue-700 text-white">
                {saving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Save group
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
