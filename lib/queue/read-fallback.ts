import type { Prisma } from "@/app/generated/prisma/client";

export function confirmedOpeningDelivery(
  workspaceId: string,
  instagramAccountId: string,
  recipientId: string,
): Prisma.DeliveryEventWhereInput {
  return {
    workspaceId,
    instagramAccountId,
    recipientId,
    stage: "OPENING_DM",
    status: "SENT",
    sentAt: { not: null },
  };
}
