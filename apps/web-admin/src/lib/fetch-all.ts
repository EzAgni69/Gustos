import { apiFetch, type ApiResponse } from "./api-client";

const PAGE = 500;

/**
 * Every row of a paginated list, for pickers and totals. The API answers with
 * 20 rows unless told otherwise, which silently hides the rest of a long list.
 */
export async function fetchAll<T>(endpoint: string): Promise<ApiResponse<T[]>> {
  const url = (page: number) => `${endpoint}${endpoint.includes("?") ? "&" : "?"}page=${page}&limit=${PAGE}`;
  const first = await apiFetch<T[]>(url(1));
  if (!first.success || !first.data) return first;
  const rows = [...first.data];
  const pages = first.pagination?.totalPages ?? 1;
  for (let page = 2; page <= pages; page++) {
    const next = await apiFetch<T[]>(url(page));
    // Half a list must not look like a whole one
    if (!next.success || !next.data) return next;
    rows.push(...next.data);
  }
  return { ...first, data: rows };
}
