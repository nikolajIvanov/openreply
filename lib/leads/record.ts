import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";

export const MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000;

type LeadRef = {
  workspaceId: string;
  instagramAccountId: string;
  igsid: string;
};

/** Serialize receipt of a reply with the claim of a pending follow-up. */
export async function lockLeadActivity(
  tx: Prisma.TransactionClient,
  instagramAccountId: string,
  igsid: string,
) {
  const key = `lead-activity:${JSON.stringify([instagramAccountId, igsid])}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

type LeadActivity = {
  at: Date;
  inboundAt?: Date | null;
  repliedAt?: Date | null;
  outboundAt?: Date;
  followUpAt?: Date;
  username?: string | null;
  automationId?: string;
};

function latest(previous: Date | null | undefined, incoming: Date | null | undefined): Date | null {
  return incoming && (!previous || incoming > previous) ? incoming : previous ?? null;
}

async function recordActivity(lead: LeadRef, activity: LeadActivity) {
  const key = { instagramAccountId: lead.instagramAccountId, igsid: lead.igsid };
  await prisma.$transaction(async (tx) => {
    await lockLeadActivity(tx, lead.instagramAccountId, lead.igsid);
    const where = { instagramAccountId_igsid: key };
    const previous = await tx.lead.findUnique({ where });
    if (previous && previous.workspaceId !== lead.workspaceId) {
      throw new Error("Lead account is outside the workspace");
    }

    const username = activity.username?.trim();
    const previousOutboundAt = previous?.lastOutboundAt;
    const canUpdateUsername = username && (
      !previous?.username || !previousOutboundAt ||
      (activity.outboundAt && activity.outboundAt >= previousOutboundAt)
    );
    // The per-lead lock keeps this read/modify/write atomic across retries,
    // concurrent deliveries and events that arrive out of order.
    const fields = {
      username: canUpdateUsername ? username : previous?.username ?? null,
      sourceAutomationId: previous?.sourceAutomationId ?? activity.automationId ?? null,
      firstSeenAt: previous && previous.firstSeenAt < activity.at ? previous.firstSeenAt : activity.at,
      lastInboundAt: latest(previous?.lastInboundAt, activity.inboundAt),
      lastRepliedAt: latest(previous?.lastRepliedAt, activity.repliedAt),
      lastOutboundAt: latest(previousOutboundAt, activity.outboundAt),
      lastFollowUpSentAt: latest(previous?.lastFollowUpSentAt, activity.followUpAt),
      updatedAt: latest(previous?.updatedAt, activity.at) ?? activity.at,
    };
    await tx.lead.upsert({ where, create: { workspaceId: lead.workspaceId, ...key, ...fields }, update: fields });
  });
}

export async function recordLeadInbound(
  lead: LeadRef,
  interaction: { kind: "message" | "postback"; interactionAt?: string; receivedAt: Date },
) {
  const inboundAt = interaction.interactionAt ? new Date(interaction.interactionAt) : null;
  const at = inboundAt ?? interaction.receivedAt;
  // Without a provider timestamp a message still counts as a reply, but its
  // arrival time cannot be used to infer a messaging window.
  await recordActivity(lead, {
    at,
    inboundAt,
    repliedAt: interaction.kind === "message" ? at : null,
  });
}

export async function recordLeadOutbound(
  lead: LeadRef & { username?: string | null; automationId: string; followUp?: boolean },
  at: Date,
) {
  // A lead write after a confirmed external send must never cause send retry.
  await recordActivity(lead, {
    at, outboundAt: at, followUpAt: lead.followUp ? at : undefined,
    username: lead.username, automationId: lead.automationId,
  }).catch((error: unknown) => {
    console.warn("[Leads] Could not record confirmed outbound activity", error instanceof Error ? error.name : "Unknown error");
  });
}
