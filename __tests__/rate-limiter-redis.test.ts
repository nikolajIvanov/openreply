import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCurrentDMCount,
  MAX_COMMENT_DM_PAUSE_REQUEUES,
  recordMetaCommentDmRefusal,
  reserveDMSlot,
  resetMetaCommentDmRefusals,
} from "@/lib/utils/rate-limiter";

const redisUrl = process.env.TEST_REDIS_URL;
const redis = vi.hoisted(() => ({ connection: undefined as Redis | undefined }));
vi.mock("ioredis", async (importOriginal) => {
  const { default: RealRedis } = await importOriginal<typeof import("ioredis")>();
  return {
    default: class extends RealRedis {
      constructor() {
        super(process.env.TEST_REDIS_URL!);
        redis.connection = this;
      }
    },
  };
});

describe.skipIf(!redisUrl)("comment DM pauses on Redis", () => {
  let account: string;
  let otherAccount: string;

  beforeEach(() => {
    account = randomUUID();
    otherAccount = randomUUID();
  });

  afterEach(async () => {
    await redis.connection?.del(
      `rate:dm:${account}`, `rate:dm:${otherAccount}`,
      `rate:dm:pause:${account}`, `rate:dm:refused:${account}`,
    );
  });
  afterAll(async () => {
    await redis.connection?.quit();
  });

  it("blocks only the affected account without consuming hourly slots and resumes after expiry", async () => {
    expect(await recordMetaCommentDmRefusal(account, { kind: "throttle" })).toBe(900_000);
    const held = await reserveDMSlot(account, 3);
    expect(held).toMatchObject({ accountPaused: true, shouldRequeue: true, reserved: false });
    expect(held.requeueDelayMs).toBeGreaterThan(890_000);
    expect(await getCurrentDMCount(account)).toBe(0);
    expect(await reserveDMSlot(otherAccount)).toMatchObject({ allowed: true, reserved: true });
    expect(await reserveDMSlot(account, 0, MAX_COMMENT_DM_PAUSE_REQUEUES)).toMatchObject({
      shouldSkip: true, shouldRequeue: false, reserved: false,
    });
    await redis.connection!.pexpire(`rate:dm:pause:${account}`, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await reserveDMSlot(account)).toMatchObject({ allowed: true, reserved: true });
  });

  it("requires three different recipients after the most recent success and never shortens a pause", async () => {
    const refuse = (recipientId: string) => recordMetaCommentDmRefusal(account, { kind: "thread", recipientId });
    expect(await refuse("old-recipient")).toBe(0);
    await resetMetaCommentDmRefusals(account);
    expect(await refuse("one")).toBe(0);
    expect(await refuse("one")).toBe(0);
    expect(await refuse("two")).toBe(0);
    expect(await refuse("three")).toBe(1_800_000);
    expect(await recordMetaCommentDmRefusal(account, { kind: "throttle" })).toBeGreaterThan(1_790_000);
    expect(await reserveDMSlot(account)).toMatchObject({ accountPaused: true, reserved: false });
  });
});
