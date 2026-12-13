import { afterEach, expect, it, vi } from "vitest";
import { getUserUsername } from "@/lib/meta/client";

afterEach(() => vi.unstubAllGlobals());

it("requests only the handle with the account token in the authorization header", async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ username: "known_handle" }));
  vi.stubGlobal("fetch", request);

  expect(await getUserUsername("test-token", "123456")).toBe("known_handle");
  const [url, options] = request.mock.calls[0];
  expect(url.hostname).toBe("graph.instagram.com");
  expect(url.pathname).toMatch(/\/123456$/);
  expect([...url.searchParams]).toEqual([["fields", "username"]]);
  expect(options.headers).toEqual({ Authorization: "Bearer test-token" });
  expect(options.signal).toBeInstanceOf(AbortSignal);
});

it.each([
  [403, { error: "Profile unavailable" }],
  [200, {}],
  [200, { username: "  " }],
])("returns a fallback for response %i with body %o", async (status, body) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body, { status })));
  expect(await getUserUsername("test-token", "123456")).toBeNull();
});

it("keeps the send path available if the profile request fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unavailable")));
  expect(await getUserUsername("test-token", "123456")).toBeNull();
});
