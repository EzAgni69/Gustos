/**
 * Shared handling for actions that need main-branch approval.
 *
 * When a service throws ApprovalRequiredError the route answers 409 with
 * `code: "APPROVAL_REQUESTED"` after filing the request, so every client —
 * including older POS / Captain builds that only show `message` — tells the
 * user what happened instead of a generic failure.
 */

import type { Request, Response } from "express";
import {
  ApprovalRequiredError,
  requestDeletionApproval,
  type RequestInput,
} from "../services/deletion-approval.service.js";

export function respondIfApprovalRequired(
  err: unknown,
  req: Request,
  res: Response,
  input: Omit<RequestInput, "user"> = {}
): boolean {
  if (!(err instanceof ApprovalRequiredError)) return false;

  const user = req.currentUser ? { id: req.currentUser.id, name: req.currentUser.name, role: req.currentUser.role } : null;
  const { request, created } = requestDeletionApproval(err.details, { ...input, user });
  const what = request.targetLabel ? `${request.targetLabel} on order ${request.orderNumber}` : `order ${request.orderNumber}`;
  res.status(409).json({
    success: false,
    code: "APPROVAL_REQUESTED",
    pendingApproval: true,
    data: request,
    message: created
      ? `Sent to the main branch for approval. ${what} stays as it is until the owner approves.`
      : `Already waiting for main-branch approval (${what}).`,
  });
  return true;
}
