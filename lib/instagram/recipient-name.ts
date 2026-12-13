import { prisma } from "@/lib/db/client";
import { getUserUsername } from "@/lib/meta/client";
import type { InstagramContext } from "./context";

export async function resolveRecipientName({
  workspaceId,
  instagramAccountId,
  recipientId,
  context,
  allowLiveLookup = true,
}: {
  workspaceId: string;
  instagramAccountId: string;
  recipientId: string;
  context: InstagramContext;
  allowLiveLookup?: boolean;
}): Promise<string | null> {
  // Reuse a handle across campaigns for the same connected account. An
  // Instagram-scoped ID must not be resolved from another account's history.
  const log = await prisma.dmLog.findFirst({
    where: {
      workspaceId,
      instagramAccountId,
      commenterId: recipientId,
      commenterName: { not: "" },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: { commenterName: true },
  });
  const storedName = log?.commenterName?.trim();
  if (storedName) return storedName;

  return allowLiveLookup && context.provider === "META"
    ? getUserUsername(context.accessToken, recipientId)
    : null;
}
