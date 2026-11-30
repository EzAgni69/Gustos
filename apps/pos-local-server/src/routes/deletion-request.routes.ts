/**
 * Gusto POS Local Server — Deletion approval requests
 *
 * GET /api/deletion-requests          — requests on this POS (?orderId=&status=&limit=)
 * GET /api/deletion-requests/settings — { required } whether the main branch has locked deletions
 */

import { Router } from "express";
import { isDeletionApprovalRequired, listDeletionRequests } from "../services/deletion-approval.service.js";

const router = Router();

router.get("/settings", (_req, res) => {
  res.json({ success: true, data: { required: isDeletionApprovalRequired() } });
});

router.get("/", (req, res) => {
  const { orderId, status, limit } = req.query as { orderId?: string; status?: string; limit?: string };
  const data = listDeletionRequests({
    orderId: typeof orderId === "string" && orderId ? orderId : undefined,
    status: typeof status === "string" && status ? status.toUpperCase() : undefined,
    limit: limit ? Number(limit) || undefined : undefined,
  });
  res.json({ success: true, data });
});

export { router as deletionRequestRoutes };
