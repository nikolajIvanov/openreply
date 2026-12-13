import { beforeEach, expect, it, vi } from "vitest";
import type { Prisma } from "@/app/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  accounts: vi.fn(),
  openings: vi.fn(),
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  enqueue: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: {
    instagramAccount: { findMany: mocks.accounts },
    deliveryEvent: { findMany: mocks.openings },
    webhookEvent: { create: mocks.createEvent, update: mocks.updateEvent },
  },
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mocks.enqueue }),
  MESSAGE_JOB_NAME: "process-message",
  POSTBACK_JOB_NAME: "process-postback",
}));

import { processInstagramWebhook } from "@/lib/queue/process-webhook";

const originalOpening = {
  id: "opening-original", automationId: "campaign", instagramAccountId: "connection-original",
  workspaceId: "workspace", recipientId: "same-user", stage: "OPENING_DM", status: "SENT", sentAt: new Date(),
};
const targetOpening = {
  ...originalOpening, id: "opening-target", instagramAccountId: "connection-target",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.accounts.mockResolvedValue([
    { id: "connection-target", instagramId: "target-native", workspaceId: "workspace" },
  ]);
  mocks.createEvent.mockResolvedValue({ id: "webhook", createdAt: new Date() });
});

async function receiveReadReceipt() {
  await processInstagramWebhook({
    provider: "META",
    payload: {
      object: "instagram", entry: [{
        id: "target-native", time: Date.now(),
        messaging: [{ sender: { id: "same-user" }, read: { watermark: Date.now() } }],
      }],
    },
  });
}

it("does not enqueue a fallback for an old-account or unconfirmed opening", async () => {
  const candidates = [
    originalOpening, { ...targetOpening, status: "UNCONFIRMED", sentAt: null },
  ];
  mocks.openings.mockImplementation(async ({ where }: { where: Prisma.DeliveryEventWhereInput }) =>
    candidates.filter((candidate) =>
      candidate.instagramAccountId === where.instagramAccountId && candidate.status === where.status),
  );

  await receiveReadReceipt();

  expect(mocks.openings).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      workspaceId: "workspace", instagramAccountId: "connection-target", recipientId: "same-user",
      stage: "OPENING_DM", status: "SENT", sentAt: { not: null },
      automation: {
        workspaceId: "workspace", instagramAccountId: "connection-target",
        isActive: true, lifecycle: "ACTIVE", openingDmEnabled: true,
      },
    },
  }));
  expect(mocks.enqueue).not.toHaveBeenCalled();
});

it("binds the queued fallback to the confirmed opening and account", async () => {
  mocks.openings.mockResolvedValue([targetOpening]);

  await receiveReadReceipt();

  expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
    "process-postback",
    {
      accountConnectionId: "connection-target", instagramAccountId: "target-native",
      userId: "same-user", payload: "reveal:campaign", fallback: true, openingDeliveryId: "opening-target",
    },
    { delay: 300_000, jobId: "read_fallback_target-native_same-user_campaign" },
  );
});
