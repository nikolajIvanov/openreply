import { createHash } from "node:crypto";
import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { recordLeadOutbound } from "@/lib/leads/record";

/** Publish durable stage state and the existing DmLog outcome atomically.
 * The DmLog claim remains the authoritative pre-send ambiguity guard. */
export async function recordDeliveryResult(campaign: {
  id: string; workspaceId: string; instagramAccountId: string; version: number;
}, input: {
  sourceId: string; stage: string; status: "SENT" | "FAILED" | "UNCONFIRMED" | "DEFERRED";
  recipientId: string; message?: string | null; error?: string | null;
  lead?: { username?: string | null };
}, write: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  const operationKey = deliveryOperationKey(campaign.id, input.sourceId, input.stage);
  const sentAt = input.status === "SENT" ? new Date() : null;
  await prisma.$transaction(async (tx) => {
    await write(tx);
    const data = {
      status: input.status, error: input.error ?? null,
      ...(input.message !== undefined ? { message: input.message } : {}),
      sentAt,
    };
    await tx.deliveryEvent.upsert({ where: { operationKey },
      create: { operationKey, workspaceId: campaign.workspaceId, automationId: campaign.id,
        instagramAccountId: campaign.instagramAccountId, stage: input.stage,
        campaignVersion: campaign.version, recipientId: input.recipientId, ...data },
      update: data,
    });
  });
  if (sentAt && input.lead) {
    await recordLeadOutbound({
      workspaceId: campaign.workspaceId,
      instagramAccountId: campaign.instagramAccountId,
      automationId: campaign.id,
      igsid: input.recipientId,
      username: input.lead.username,
    }, sentAt);
  }
}

export function deliveryOperationKey(campaignId: string, sourceId: string, stage: string) {
  return `delivery_${createHash("sha256").update(JSON.stringify([campaignId, sourceId, stage])).digest("hex")}`;
}
