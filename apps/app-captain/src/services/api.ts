/**
 * Gusto Captain — API Client
 *
 * HTTP client for communicating with pos-local-server over LAN.
 * Attaches the session token from PIN login to every request.
 */

import { API } from "../config/constants";
import { enqueueOfflineAction, mustWaitForQueue, resolveLocalIds } from "../lib/offlineQueue";
import type { MenuAddOn } from "@gusto/core-logic";

let baseUrl = "";
let currentUserId: string | null = null;
let authToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

/** How long to wait for the POS server before treating the request as offline. */
const REQUEST_TIMEOUT_MS = 10_000;

// ─── Configuration ───

/**
 * The branch needs the main branch's approval for this deletion: the POS
 * filed the request instead of doing it. Show it as information, not failure.
 */
export class ApprovalRequestedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalRequestedError";
  }
}

export function setBaseUrl(serverIp: string): void {
  // Ensure no trailing slash
  baseUrl = serverIp.startsWith("http")
    ? serverIp.replace(/\/$/, "")
    : `http://${serverIp}`;
}

export function setCurrentUserId(userId: string | null): void {
  currentUserId = userId;
}

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

/** Called when the server rejects our session (expired, or the user was deactivated). */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

export function getBaseUrl(): string {
  return baseUrl;
}

/** RFC 4122 v4 id — lets the server ignore a line it already saved when a request is replayed. */
export function generateClientId(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

class NetworkError extends TypeError {
  constructor(message = "Network request failed") {
    super(message);
    this.name = "NetworkError";
  }
}

// ─── Core Request ───

interface ApiResponse<T = unknown> {
  success: boolean;
  data: T;
  message?: string;
}

async function request<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  if (!baseUrl) {
    throw new Error("Server not configured. Set baseUrl first.");
  }

  const headers: Record<string, string> = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers as Record<string, string>),
  };

  if (authToken) {
    headers["Authorization"] = `Bearer ${authToken}`;
  }
  if (currentUserId) {
    headers["X-User-Id"] = currentUserId;
  }

  // An order created while offline is known by a temporary id until it syncs
  const resolvedPath = resolveLocalIds(path);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${resolvedPath}`, {
      ...options,
      headers,
      signal: controller.signal,
    });
  } catch {
    // fetch only rejects when no answer came back: unreachable or timed out.
    // Don't look at the error itself — its type and wording differ between
    // React Native's fetch and Expo's, and change between SDK versions.
    throw new NetworkError();
  } finally {
    clearTimeout(timer);
  }

  let json: any = null;
  try {
    json = await response.json();
  } catch {
    // Non-JSON body (proxy error page, empty response)
  }

  if (!response.ok) {
    if (response.status === 401 && authToken) {
      onUnauthorized?.();
      throw new Error("Your session has expired. Please sign in again.");
    }
    if (json?.code === "APPROVAL_REQUESTED") {
      throw new ApprovalRequestedError(json.message || "Sent to the main branch for approval.");
    }
    throw new Error(json?.message || `Request failed: ${response.status}`);
  }

  if (!json) {
    throw new Error("Unexpected response from the POS server");
  }

  return json as ApiResponse<T>;
}

/**
 * Check if an error is a network error (device offline / Wi-Fi dead zone).
 */
function isNetworkError(err: unknown): boolean {
  return err instanceof NetworkError;
}

/**
 * Like request(), for actions on an order that can be queued. If earlier actions
 * on the same order are still queued, this one must line up behind them: sent
 * now it would reach the server before its items, or before the order exists.
 */
async function requestInOrder<T = unknown>(path: string, options: RequestInit = {}): Promise<ApiResponse<T>> {
  if (await mustWaitForQueue(path)) throw new NetworkError("Waiting for earlier actions to sync");
  return request<T>(path, options);
}

// ─── Health Check ───

interface HealthResponse {
  status: string;
  service: string;
  version: string;
  timestamp: string;
}

export async function checkHealth(): Promise<HealthResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(`${baseUrl}${API.HEALTH}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`POS server responded with ${res.status}`);
    return await res.json();
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error("POS server did not respond. Check the IP address and Wi-Fi.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Auth ───

interface AuthUser {
  id: string;
  name: string;
  role: string;
}

export async function getUsers(): Promise<AuthUser[]> {
  const res = await request<AuthUser[]>(API.AUTH.USERS);
  return res.data;
}

export async function pinLogin(
  pin: string,
  userId?: string
): Promise<{ id: string; name: string; role: string; token: string }> {
  const res = (await request<{ id: string; name: string; role: string }>(
    API.AUTH.PIN_LOGIN,
    {
      method: "POST",
      body: JSON.stringify({ pin, userId }),
    }
  )) as ApiResponse<{ id: string; name: string; role: string }> & { token?: string };
  if (!res.token) {
    throw new Error("POS server is out of date — it did not return a session. Update the POS server.");
  }
  return { ...res.data, token: res.token };
}

// ─── Menu ───

export interface MenuCategoryResponse {
  id: string;
  outletId: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
}

export interface MenuItemResponse {
  id: string;
  categoryId: string;
  outletId: string;
  name: string;
  description: string | null;
  variants: string | null;
  price: number;
  gstRate: string;
  isVeg: boolean;
  isAvailable: boolean;
  sortOrder: number;
  /** POS short code (sent by the local server; same code cashiers type) */
  shortCode?: string;
  /** Add-ons this item can be ordered with (managed in the Cloud ERP) */
  addOns?: MenuAddOn[];
  createdAt: string;
  updatedAt: string;
}

export async function getCategories(): Promise<MenuCategoryResponse[]> {
  const res = await request<MenuCategoryResponse[]>(API.MENU.CATEGORIES);
  return res.data;
}

export async function getMenuItems(
  categoryId?: string
): Promise<MenuItemResponse[]> {
  // Include 86'd items: MenuItemCard greys them out so captains can see what's sold out
  const query = categoryId ? `?categoryId=${categoryId}` : "";
  const res = await request<MenuItemResponse[]>(
    `${API.MENU.ITEMS}${query}`
  );
  return res.data;
}

// ─── Tables ───

export interface TableResponse {
  id: string;
  outletId: string;
  name: string;
  capacity: number;
  status: "AVAILABLE" | "OCCUPIED" | "RESERVED" | "CLEANING";
  section: string | null;
  sortOrder: number;
  // Floor plan, set in the ERP (see @gusto/core-logic resolveFloorPlan).
  posX?: number | null;
  posY?: number | null;
  width?: number;
  height?: number;
  shape?: string;
  currentOrderId: string | null;
  currentOrder: {
    id: string;
    orderNumber: string;
    totalAmount: number;
    waiterName: string | null;
    paxCount: number;
    createdAt: string;
  } | null;
}

export async function getTables(): Promise<TableResponse[]> {
  const res = await request<TableResponse[]>(API.TABLES.LIST);
  return res.data;
}

export async function updateTableStatus(
  tableId: string,
  status: string
): Promise<void> {
  await request(API.TABLES.STATUS(tableId), {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

export interface ReservationResponse {
  id: string;
  tableId: string;
  tableName?: string;
  customerName: string | null;
  reservationTime: string;
  durationMins: number;
}

export async function getTableReservations(tableId: string): Promise<ReservationResponse[]> {
  const res = await request<ReservationResponse[]>(`/api/tables/${tableId}/reservations`);
  return res.data;
}

export async function getAllReservations(): Promise<ReservationResponse[]> {
  const res = await request<ReservationResponse[]>("/api/tables/reservations");
  return res.data;
}

export async function createTableReservation(
  tableId: string,
  customerName: string | null,
  reservationTime: string,
  durationMins: number
): Promise<{ id: string }> {
  const res = await request<{ id: string }>(`/api/tables/${tableId}/reservations`, {
    method: "POST",
    body: JSON.stringify({ customerName, reservationTime, durationMins }),
  });
  return res.data;
}

export async function transferOrder(
  fromTableId: string,
  toTableId: string
): Promise<void> {
  await request(API.TABLES.TRANSFER, {
    method: "POST",
    body: JSON.stringify({ fromTableId, toTableId }),
  });
}

/** Exchange the orders on two occupied tables. */
export async function swapTables(tableAId: string, tableBId: string): Promise<void> {
  await request(API.TABLES.SWAP, {
    method: "POST",
    body: JSON.stringify({ tableAId, tableBId }),
  });
}

/**
 * Move every item from the source table's bill onto the target table's bill.
 * The source order becomes MERGED and its table is released. Not reversible.
 */
export async function mergeTables(sourceTableId: string, targetTableId: string): Promise<OrderResponse> {
  const res = await request<OrderResponse>(API.TABLES.MERGE, {
    method: "POST",
    body: JSON.stringify({ sourceTableId, targetTableId }),
  });
  return res.data;
}

export async function updateReservation(
  reservationId: string,
  updates: {
    customerName?: string;
    reservationTime?: string;
    durationMins?: number;
    status?: string;
  }
): Promise<void> {
  await request(`/api/tables/reservations/${reservationId}`, {
    method: "PUT",
    body: JSON.stringify(updates),
  });
}

export async function cancelReservation(reservationId: string): Promise<void> {
  await request(`/api/tables/reservations/${reservationId}`, {
    method: "PUT",
    body: JSON.stringify({ status: "CANCELLED" }),
  });
}


// ─── Orders ───

export interface OrderItemResponse {
  id: string;
  orderId: string;
  menuItemId: string;
  menuItemName: string;
  variantName?: string | null;
  quantity: number;
  unitPrice: number;
  gstRate: string;
  modifiers: string[] | string;
  addOns?: string | null;
  notes: string | null;
  status: string;
  kotId: string | null;
}



export interface OrderResponse {
  id: string;
  outletId: string;
  organizationId: string;
  tableId: string | null;
  orderNumber: string;
  orderMode: string;
  status: string;
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  totalAmount: number;
  paymentMode: string | null;
  waiterId: string | null;
  waiterName: string | null;
  paxCount: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  items: OrderItemResponse[];
  kots: KOTResponse[];
}

export interface CreateOrderInput {
  orderMode: "DINE_IN" | "TAKEAWAY" | "DELIVERY" | "QUICK_BILL";
  tableId?: string;
  waiterId?: string;
  waiterName?: string;
  paxCount?: number;
  notes?: string;
  /** Client-generated UUID for the order; makes a repeated create return the same order */
  clientOrderId?: string;
}

export interface AddItemAddOn {
  name: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

export interface AddItemInput {
  /** Client-generated UUID for the line; makes repeated saves idempotent on the POS */
  clientItemId?: string;
  menuItemId: string;
  menuItemName: string;
  variantName?: string;
  quantity: number;
  unitPrice: number;
  gstRate: string;
  modifiers?: string[];
  addOns?: AddItemAddOn[];
  notes?: string;
}

export async function createOrder(
  rawInput: CreateOrderInput
): Promise<OrderResponse> {
  // If the server saves the order but its answer is lost, the retry carries the
  // same id and gets that order back instead of creating a second one
  const input = { ...rawInput, clientOrderId: rawInput.clientOrderId ?? generateClientId() };
  try {
    const res = await request<OrderResponse>(API.ORDERS.CREATE, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.data;
  } catch (err) {
    if (isNetworkError(err)) {
      const localId = await enqueueOfflineAction(
        "CREATE_ORDER",
        "POST",
        API.ORDERS.CREATE,
        input as unknown as Record<string, unknown>
      );
      // Return optimistic response
      return {
        id: localId,
        orderNumber: `OFFLINE-${localId.slice(-4)}`.toUpperCase(),
        orderMode: input.orderMode,
        status: "DRAFT",
        tableId: input.tableId || null,
        paxCount: input.paxCount || 1,
        waiterName: input.waiterName || null,
        subtotal: 0,
        taxAmount: 0,
        discountAmount: 0,
        totalAmount: 0,
        outletId: "OFFLINE",
        organizationId: "OFFLINE",
        paymentMode: null,
        waiterId: input.waiterId || null,
        notes: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        items: [],
        kots: [],
      };
    }
    throw err;
  }
}

export async function getOrder(id: string): Promise<OrderResponse> {
  const res = await request<OrderResponse>(API.ORDERS.GET(id));
  return res.data;
}

export async function listOrders(filters?: {
  status?: string;
  tableId?: string;
  waiterId?: string;
  limit?: number;
}): Promise<OrderResponse[]> {
  const params = new URLSearchParams();
  if (filters?.status) params.set("status", filters.status);
  if (filters?.tableId) params.set("tableId", filters.tableId);
  if (filters?.waiterId) params.set("waiterId", filters.waiterId);
  if (filters?.limit) params.set("limit", filters.limit.toString());
  const query = params.toString() ? `?${params.toString()}` : "";
  const res = await request<OrderResponse[]>(`${API.ORDERS.LIST}${query}`);
  return res.data;
}

export async function addItemsToOrder(
  orderId: string,
  rawItems: AddItemInput[]
): Promise<OrderResponse> {
  // Each line carries a client id so a replay (offline queue, lost response) cannot duplicate it
  const items = rawItems.map((item) => ({
    ...item,
    clientItemId: (item as AddItemInput & { clientItemId?: string }).clientItemId ?? generateClientId(),
  }));
  try {
    const res = await requestInOrder<OrderResponse>(API.ORDERS.ADD_ITEMS(orderId), {
      method: "POST",
      body: JSON.stringify({ items }),
    });
    return res.data;
  } catch (err) {
    if (isNetworkError(err)) {
      await enqueueOfflineAction(
        "ADD_ITEMS",
        "POST",
        API.ORDERS.ADD_ITEMS(orderId),
        { items }
      );
      // Fallback to getting the current order locally if possible (we just return a dummy wrapper here, actual state comes from store)
      return {
        id: orderId,
        status: "IN_PROGRESS",
      } as any;
    }
    throw err;
  }
}

export async function updateItemQuantity(
  orderId: string,
  itemId: string,
  quantity: number
): Promise<OrderResponse> {
  const res = await request<OrderResponse>(
    API.ORDERS.UPDATE_ITEM(orderId, itemId),
    {
      method: "PATCH",
      body: JSON.stringify({ quantity }),
    }
  );
  return res.data;
}

export async function removeOrderItem(
  orderId: string,
  itemId: string
): Promise<OrderResponse> {
  const res = await request<OrderResponse>(
    API.ORDERS.DELETE_ITEM(orderId, itemId),
    { method: "DELETE" }
  );
  return res.data;
}

export async function voidOrderItem(
  orderId: string,
  itemId: string,
  reason: string,
  approvedBy?: string,
  voidQuantity?: number
): Promise<OrderResponse> {
  const res = await request<OrderResponse>(
    API.ORDERS.VOID_ITEM(orderId, itemId),
    {
      method: "POST",
      body: JSON.stringify({ reason, approvedBy, voidQuantity }),
    }
  );
  return res.data;
}

export interface FireKOTResponse {
  kotId: string;
  kotNumber: string;
  orderId: string;
  station: string | null;
  itemCount: number;
}

export async function fireKOT(
  orderId: string,
  itemIds?: string[],
  station?: string
): Promise<FireKOTResponse> {
  try {
    const res = await requestInOrder<FireKOTResponse>(API.KOT.FIRE(orderId), {
      method: "POST",
      body: JSON.stringify({ itemIds, station }),
    });
    return res.data;
  } catch (err) {
    if (isNetworkError(err)) {
      await enqueueOfflineAction("FIRE_KOT", "POST", API.KOT.FIRE(orderId), { itemIds, station });
      return { kotId: "offline-kot", kotNumber: "OFF", orderId, station: station || null, itemCount: itemIds?.length || 0 };
    }
    throw err;
  }
}

export async function holdOrder(orderId: string): Promise<OrderResponse> {
  try {
    const res = await requestInOrder<OrderResponse>(API.ORDERS.HOLD(orderId), {
      method: "POST",
    });
    return res.data;
  } catch (err) {
    if (isNetworkError(err)) {
      await enqueueOfflineAction("HOLD_ORDER", "POST", API.ORDERS.HOLD(orderId), {});
      return { id: orderId, status: "DRAFT" } as any;
    }
    throw err;
  }
}

export async function cancelOrder(orderId: string): Promise<OrderResponse> {
  const res = await request<OrderResponse>(API.ORDERS.CANCEL(orderId), {
    method: "POST",
  });
  return res.data;
}

export async function printBill(orderId: string): Promise<void> {
  await request(API.PRINT.BILL(orderId), {
    method: "POST",
    body: JSON.stringify({ source: "captain" }),
  });
}

// ─── KOT ───

export interface KOTItemResponse {
  id: string;
  kotId: string;
  orderItemId: string;
  menuItemName: string;
  variantName?: string | null;
  categoryId?: string | null;
  quantity: number;
  modifiers: string[];
  notes: string | null;
}

export interface KOTResponse {
  id: string;
  orderId: string;
  kotNumber: string;
  station: string | null;
  status: "PENDING" | "IN_PROGRESS" | "READY" | "SERVED";
  isRush?: boolean;
  createdAt: string;
  items: KOTItemResponse[];
  orderNumber: string;
  tableName?: string;
}

export async function getKOTs(status?: string): Promise<KOTResponse[]> {
  const url = status ? `${API.KOT.LIST}?status=${status}` : API.KOT.LIST;
  const res = await request<KOTResponse[]>(url);
  return res.data;
}

export async function updateKOTStatus(
  kotId: string,
  status: "PENDING" | "IN_PROGRESS" | "READY" | "SERVED"
): Promise<void> {
  await request(API.KOT.UPDATE_STATUS(kotId), {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

/**
 * Flag a fired KOT as RUSH: KDS sounds the priority alarm + flashing banner
 * and an urgent slip prints. Deliberately NOT queued offline — a rush that
 * lands minutes later is worse than a clear "didn't send" error.
 */
export async function rushKOT(orderId: string, kotId: string): Promise<{ kotNumber: string }> {
  try {
    const res = await request<{ kotNumber: string }>(API.KOT.RUSH(orderId, kotId), { method: "POST" });
    return res.data;
  } catch (err) {
    if (isNetworkError(err)) {
      throw new Error("Not connected to the POS server. Walk over to the kitchen or try again.");
    }
    throw err;
  }
}

// ─── Checkout ───

export type PaymentMode = "CASH" | "CARD" | "UPI" | "ONLINE" | "SPLIT" | "OTHER";

export interface PaymentSplitInput {
  mode: string;
  subMethod?: string;
  amount: number;
  reference?: string;
}

export interface CheckoutInput {
  paymentMode: PaymentMode;
  paymentSubMethod?: string;
  paymentSplits?: PaymentSplitInput[];
  tipAmount?: number;
  tenderedAmount?: number;
  changeDue?: number;
}

export interface CheckoutResponse {
  orderId: string;
  orderNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  totalAmount: number;
  tipAmount: number;
  paymentMode: string;
}

export async function checkoutOrder(
  orderId: string,
  input: CheckoutInput
): Promise<CheckoutResponse> {
  try {
    const res = await requestInOrder<CheckoutResponse>(API.ORDERS.CHECKOUT(orderId), {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.data;
  } catch (err) {
    if (isNetworkError(err)) {
      await enqueueOfflineAction(
        "CHECKOUT",
        "POST",
        API.ORDERS.CHECKOUT(orderId),
        input as unknown as Record<string, unknown>
      );
      return { orderId, orderNumber: "OFFLINE", invoiceId: "OFFLINE", invoiceNumber: "OFFLINE-PENDING", totalAmount: input.tenderedAmount || 0, tipAmount: input.tipAmount || 0, paymentMode: input.paymentMode };
    }
    throw err;
  }
}

export interface InvoiceResponse {
  id: string;
  orderId: string;
  invoiceNumber: string;
  subtotal: number;
  discountAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  totalAmount: number;
  paymentMode: string;
  paymentSubMethod: string | null;
  paymentSplits: string | null;
  tipAmount: number;
  tenderedAmount: number | null;
  changeDue: number | null;
  isPaid: boolean;
  createdAt: string;
  order: OrderResponse | null;
  items: OrderItemResponse[];
}

export async function getInvoice(orderId: string): Promise<InvoiceResponse | null> {
  try {
    const res = await request<InvoiceResponse>(API.ORDERS.INVOICE(orderId));
    return res.data;
  } catch {
    return null;
  }
}

