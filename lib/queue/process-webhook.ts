import { prisma } from '@/lib/db/client';
import { recordLeadInbound } from '@/lib/leads/record';
import { getDMQueue, MESSAGE_JOB_NAME, POSTBACK_JOB_NAME } from '@/lib/queue/client';
import { parseCommentEvents, parseMessageEvents, parsePostbackEvents, parseReadEvents } from '@/lib/meta/webhook';
import { Prisma, type InstagramProvider } from '@/app/generated/prisma/client';
import { confirmedOpeningDelivery } from './read-fallback';

const OPENING_DM_READ_FALLBACK_DELAY_MS = 5 * 60 * 1000;
type InstagramPayload = Parameters<typeof parseCommentEvents>[0];

export async function processInstagramWebhook({ payload: incoming, provider, workspaceId }: {
  payload: InstagramPayload; provider: InstagramProvider; workspaceId?: string;
}) {
  if (incoming.object !== 'instagram' || !Array.isArray(incoming.entry)) return;
  const accounts = await prisma.instagramAccount.findMany({
    where: { instagramId: { in: incoming.entry.map(e => e.id) }, provider, ...(workspaceId ? { workspaceId } : {}) },
    select: { id: true, instagramId: true, workspaceId: true },
  });
  const accountMap = new Map(accounts.map(a => [a.instagramId, a]));
  const allowed = new Set(accountMap.keys());
  const payload = { ...incoming, entry: incoming.entry.filter(e => allowed.has(e.id)) };
  if (!payload.entry.length) return;
  const webhookEvent = await prisma.webhookEvent.create({
    data: {
      object:
        typeof payload === "object" && payload && "object" in payload
          ? String(payload.object)
          : null,
      payload: payload as unknown as Prisma.InputJsonValue,
      ...(workspaceId ? { workspaceId } : {}),
      status: "PENDING",
    },
  });

  try {
    const commentEvents = parseCommentEvents(
      payload as Parameters<typeof parseCommentEvents>[0]
    );
    const queue = getDMQueue();

    for (const event of commentEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      await queue.add(
        "process-comment",
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          commentId: event.commentId,
          commentText: event.commentText,
          commenterId: event.commenterId,
          commenterName: event.commenterName,
          mediaId: event.mediaId,
          originalMediaId: event.originalMediaId,
          source: "WEBHOOK",
        },
        {
          jobId: `comment_${event.instagramAccountId}_${event.commentId}`,
        }
      );

      if (account) {
        await prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { workspaceId: account.workspaceId },
        });
      }
    }

    const receivedAt = webhookEvent.createdAt;
    const postbackEvents = parsePostbackEvents(payload);
    const messageEvents = parseMessageEvents(payload);
    // Persist the whole batch of user interactions before releasing any DM
    // jobs. A reply in the same delivery can suppress an immediate follow-up.
    for (const event of postbackEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;
      await recordLeadInbound({
        workspaceId: account.workspaceId,
        instagramAccountId: account.id,
        igsid: event.userId,
      }, { kind: "postback", interactionAt: event.interactionAt, receivedAt });
    }
    for (const event of messageEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;
      await recordLeadInbound({
        workspaceId: account.workspaceId,
        instagramAccountId: account.id,
        igsid: event.senderId,
      }, { kind: "message", interactionAt: event.interactionAt, receivedAt });
    }

    for (const event of postbackEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;
      await queue.add(
        POSTBACK_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: account.id,
          userId: event.userId,
          payload: event.payload,
          mid: event.mid,
          ...(event.interactionAt ? { interactionAt: event.interactionAt } : {}),
        },
        {
          // BullMQ forbids ":" in custom job IDs.
          jobId: `postback_${event.instagramAccountId}_${event.userId}_${(
            event.mid ?? event.payload
          ).replace(/:/g, "_")}`,
        }
      );
    }

    for (const event of messageEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;
      // Attachment-only messages are replies, never keyword triggers.
      if (event.messageText) {
        await queue.add(
          MESSAGE_JOB_NAME,
          {
            instagramAccountId: event.instagramAccountId,
            accountConnectionId: account.id,
            messageId: event.messageId,
            messageText: event.messageText,
            senderId: event.senderId,
            ...(event.interactionAt ? { interactionAt: event.interactionAt } : {}),
          },
          {
            // Encoding preserves distinct IDs and excludes forbidden colons.
            jobId: `message_${event.instagramAccountId}_${Buffer.from(event.messageId).toString("base64url")}`,
          }
        );
      }

      await prisma.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: { workspaceId: account.workspaceId },
      });
    }

    // If a user reads the opening DM and never taps the button, deliver the
    // same next-step DM after five minutes. The worker no-ops this delayed job
    // if a real button tap has already delivered the reveal.
    const readEvents = parseReadEvents(
      payload as Parameters<typeof parseReadEvents>[0]
    );

    for (const event of readEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      const openings = await prisma.deliveryEvent.findMany({
        where: {
          ...confirmedOpeningDelivery(account.workspaceId, account.id, event.userId),
          automation: {
            workspaceId: account.workspaceId,
            instagramAccountId: account.id,
            isActive: true,
            lifecycle: "ACTIVE",
            openingDmEnabled: true,
          },
        },
        orderBy: [{ sentAt: "desc" }, { id: "desc" }],
        distinct: ["automationId"],
        select: { id: true, automationId: true },
      });

      for (const opening of openings) {
        await queue.add(
          POSTBACK_JOB_NAME,
          {
            instagramAccountId: event.instagramAccountId,
            accountConnectionId: account.id,
            userId: event.userId,
            payload: `reveal:${opening.automationId}`,
            fallback: true,
            openingDeliveryId: opening.id,
          },
          {
            delay: OPENING_DM_READ_FALLBACK_DELAY_MS,
            jobId: `read_fallback_${event.instagramAccountId}_${event.userId}_${opening.automationId}`,
          }
        );
      }
    }

    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
      },
    });

    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "FAILED",
        errorMessage: message,
        processedAt: new Date(),
      },
    });

    throw error;
  }
}
