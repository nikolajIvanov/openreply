import { afterEach, expect, it, vi } from "vitest";
import {
  PermissionError,
  RateLimitError,
  TokenExpiredError,
  sendPrivateReply,
} from "@/lib/meta/client";

afterEach(() => vi.unstubAllGlobals());

it.each([
  [613, 2534040, RateLimitError],
  [80002, 2534040, RateLimitError],
  [4, 123, RateLimitError],
  [100, 2534001, PermissionError],
  [200, 2534025, PermissionError],
  [190, 458, TokenExpiredError],
] as const)("preserves structured Meta error %i/%i", async (code, subcode, ErrorClass) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ error: { code, error_subcode: subcode, fbtrace_id: "meta-trace" } }),
    { status: 400 },
  )));

  const send = sendPrivateReply("test-token", "account", "comment", "hello");
  await expect(send).rejects.toBeInstanceOf(ErrorClass);
  await expect(send).rejects.toMatchObject({ code, subcode, fbTraceId: "meta-trace" });
});
