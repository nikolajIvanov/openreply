import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/app/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as PrismaClient,
  session: "ws" as string | null,
  queue: vi.fn(),
  send: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ get prisma() { return mocks.db; } }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: async () => mocks.session }));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mocks.queue }),
  MESSAGE_JOB_NAME: "process-message",
  POSTBACK_JOB_NAME: "process-postback",
  FOLLOWUP_JOB_NAME: "process-followup",
}));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({ provider: "META" }),
  hasInstagramCredentials: () => true,
  sendDirectMessage: mocks.send,
}));

import { GET } from "@/app/api/leads/route";
import { MESSAGING_WINDOW_MS, recordLeadInbound, recordLeadOutbound } from "@/lib/leads/record";
import { deliverFollowUp, scheduleFollowUp } from "@/lib/queue/follow-up-delivery";
import { processInstagramWebhook } from "@/lib/queue/process-webhook";
import { normalizeZernioEvent } from "@/lib/zernio/normalize-event";

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `lead_test_${randomUUID().replaceAll("-", "")}`;
const migrations = path.resolve(__dirname, "../prisma/migrations");
let sql: Client;

const lead = (igsid: string, instagramAccountId = "meta", workspaceId = "ws") => ({ workspaceId, instagramAccountId, igsid });
const get = (query = "") => GET(new NextRequest(`http://localhost/api/leads?${query}`));
const readLead = (igsid: string, instagramAccountId = "meta") => mocks.db.lead.findUniqueOrThrow({
  where: { instagramAccountId_igsid: { igsid, instagramAccountId } },
});
const campaign = {
  id: "campaign", workspaceId: "ws", instagramAccountId: "meta", version: 1,
  followUpEnabled: true, followUpMessage: "Thanks {username}!", followUpDelayMinutes: 0,
  instagramAccount: { instagramId: "meta-native" },
};

describe.skipIf(!databaseUrl)("lead activity and follow-up delivery on PostgreSQL", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const migrationDirs = readdirSync(migrations, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    for (const dir of migrationDirs) {
      await sql.query(readFileSync(path.join(migrations, dir, "migration.sql"), "utf8"));
    }
    mocks.db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, max: 6 }, { schema }) });
    await mocks.db.user.createMany({ data: [{ id: "owner", email: "one@example.test" }, { id: "other", email: "two@example.test" }] });
    await mocks.db.workspace.createMany({
      data: [{ id: "ws", ownerId: "owner", name: "One" }, { id: "other-ws", ownerId: "other", name: "Two" }],
    });
    await mocks.db.instagramAccount.createMany({ data: [
      { id: "meta", workspaceId: "ws", username: "meta", instagramId: "meta-native", accessToken: "test" },
      { id: "zernio", workspaceId: "ws", username: "zernio", instagramId: "zernio-native", zernioAccountId: "z1", accessToken: "test", provider: "ZERNIO" },
      { id: "other-meta", workspaceId: "other-ws", username: "second", instagramId: "other-native", accessToken: "test" },
    ] });
    await mocks.db.automation.create({ data: {
      id: campaign.id, workspaceId: campaign.workspaceId, instagramAccountId: campaign.instagramAccountId,
      name: "Test campaign", keywords: ["link"], dmMessage: "Test", followUpEnabled: true,
    } });
  }, 30_000);

  beforeEach(async () => {
    mocks.session = "ws";
    mocks.queue.mockReset();
    mocks.send.mockReset();
    await mocks.db.deliveryEvent.deleteMany();
    await mocks.db.lead.deleteMany();
  });

  afterAll(async () => {
    await mocks.db?.$disconnect();
    await sql?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sql?.end();
  });

  it("tracks Meta audio and taps, while only real text enqueues a keyword job", async () => {
    const want = Date.now() - 3_000;
    mocks.queue.mockImplementationOnce(async () => {
      expect(await readLead("text")).toMatchObject({ lastRepliedAt: new Date(want) });
    });
    await processInstagramWebhook({ provider: "META", payload: {
      object: "instagram", entry: [{ id: "meta-native", time: want, messaging: [
        { sender: { id: "voice" }, timestamp: want, message: { mid: "audio", attachments: [{ type: "audio" }] } },
        { sender: { id: "tap" }, timestamp: want, postback: { mid: "tap", payload: "reveal:campaign" } },
        { sender: { id: "text" }, timestamp: want, message: { mid: "text", text: "LINK" } },
        { sender: { id: "reader" }, read: { watermark: want } },
      ] }],
    } });
    expect(await readLead("voice")).toMatchObject({ lastRepliedAt: new Date(want), lastInboundAt: new Date(want) });
    expect(await readLead("tap")).toMatchObject({ lastRepliedAt: null, lastInboundAt: new Date(want) });
    expect(await readLead("text")).toMatchObject({ lastRepliedAt: new Date(want) });
    expect(await mocks.db.lead.count()).toBe(3);
    expect(mocks.queue.mock.calls.map(([job]) => job)).toEqual(["process-postback", "process-message"]);
  });

  it("normalizes a Zernio attachment with the original timestamp and workspace", async () => {
    const sentAt = new Date(Date.now() - 10_000);
    const payload = normalizeZernioEvent({
      account: { instagramId: "zernio-native", zernioAccountId: "z1" },
      payload: {
        id: "event", event: "message.received", account: { id: "z1", platform: "instagram" },
        message: { platformMessageId: "voice", direction: "incoming", text: null,
          attachments: [{ type: "audio" }], sender: { id: "recipient" }, sentAt: sentAt.toISOString() },
      },
    });
    expect(payload).not.toBeNull();
    await processInstagramWebhook({ payload: payload!, provider: "ZERNIO", workspaceId: "other-ws" });
    expect(await mocks.db.lead.count()).toBe(0);
    await processInstagramWebhook({ payload: payload!, provider: "ZERNIO", workspaceId: "ws" });
    expect(await readLead("recipient", "zernio")).toMatchObject({ workspaceId: "ws", lastRepliedAt: sentAt });
    expect(mocks.queue).not.toHaveBeenCalled();
  });

  it("keeps activity monotonic across concurrent writes and timestamps receipts without opening an unknown window", async () => {
    const initial = new Date(Date.now() - 40_000);
    const latest = new Date(Date.now() - 10_000);
    await Promise.all([
      recordLeadOutbound({ ...lead("shared"), automationId: campaign.id, username: "Latest", followUp: true }, latest),
      recordLeadOutbound({ ...lead("shared"), automationId: campaign.id, username: "Older" }, initial),
      recordLeadInbound(lead("shared"), { kind: "message", receivedAt: initial, interactionAt: initial.toISOString() }),
      recordLeadInbound(lead("shared"), { kind: "postback", receivedAt: latest, interactionAt: latest.toISOString() }),
    ]);
    expect(await readLead("shared")).toMatchObject({
      username: "Latest", sourceAutomationId: campaign.id, firstSeenAt: initial,
      lastInboundAt: latest, lastRepliedAt: initial, lastOutboundAt: latest, lastFollowUpSentAt: latest,
    });
    await recordLeadInbound(lead("unknown-time"), { kind: "message", receivedAt: latest });
    expect(await readLead("unknown-time")).toMatchObject({ lastInboundAt: null, lastRepliedAt: latest });
  });

  it("lists only the current workspace and applies account, reply and window filters", async () => {
    const now = new Date(Date.now() - 1_000);
    const expired = new Date(now.getTime() - MESSAGING_WINDOW_MS - 1);
    const receive = (ref: ReturnType<typeof lead>, at: Date, kind: "message" | "postback") =>
      recordLeadInbound(ref, { kind, receivedAt: now, interactionAt: at.toISOString() });
    await receive(lead("replied"), now, "message");
    await receive(lead("tap", "zernio"), now, "postback");
    await receive(lead("old"), expired, "message");
    await receive(lead("replied", "other-meta", "other-ws"), now, "message");

    const all = await (await get("filter=window&limit=1")).json();
    expect(all.data.pagination).toMatchObject({ total: 2, totalPages: 2 });
    const replied = await (await get("filter=replied&instagramAccountId=meta")).json();
    expect(replied.data.leads.map((item: { igsid: string }) => item.igsid)).toEqual(["replied", "old"]);
    expect(replied.data.leads[0].windowClosesAt).toBe(new Date(now.getTime() + MESSAGING_WINDOW_MS).toISOString());
    const notReplied = await (await get("filter=not_replied")).json();
    expect(notReplied.data.leads.map((item: { igsid: string }) => item.igsid)).toEqual(["tap"]);
    const anotherAccount = await (await get("instagramAccountId=other-meta")).json();
    expect(anotherAccount.data.leads).toEqual([]);
    mocks.session = null;
    expect((await get()).status).toBe(401);
  });

  it("suppresses follow-ups after a new reply, while preserving the trigger's own send", async () => {
    const anchor = new Date(Date.now() - 5_000);
    for (const [userId, repliedAt] of [["replied", new Date(anchor.getTime() + 1)], ["same", anchor]] as const) {
      await recordLeadInbound(lead(userId), { kind: "message", receivedAt: repliedAt, interactionAt: repliedAt.toISOString() });
      await scheduleFollowUp(campaign, { userId, commenterName: userId, sourceId: userId, interactionAt: anchor });
      const event = await mocks.db.deliveryEvent.findFirstOrThrow({ where: { recipientId: userId } });
      await deliverFollowUp({
        automationId: campaign.id, userId, accountConnectionId: "meta",
        instagramAccountId: "meta-native", deliveryEventId: event.id,
      }, event.id);
      expect((await mocks.db.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })).status)
        .toBe(userId === "replied" ? "SKIPPED" : "SENT");
    }
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(await readLead("same")).toMatchObject({ lastFollowUpSentAt: expect.any(Date) });
    expect(await readLead("replied")).toMatchObject({ lastFollowUpSentAt: null });
  });
});
