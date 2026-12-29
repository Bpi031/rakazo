import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { forgetDoctorSession, HospitalAccessError, hospitalApi } from "./api";

vi.mock("../../lib/query/rpc", () => ({ withSpaceHeaders: (headers: Headers) => headers }));

const spaceId = "clinic";
const input = { spaceId, corpId: "EX-1", password: "example-password" };
afterEach(() => {
  forgetDoctorSession(spaceId);
  vi.unstubAllGlobals();
});

it("ignores a late sign-in response after a different doctor starts using the tab", async () => {
  const late = deferred<Response>();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(
      Response.json(
        { doctorId: "two", mustChange: false },
        { headers: { "x-leave-session": "second" } },
      ),
    )
    .mockResolvedValueOnce(Response.json({ requests: [] }));
  vi.stubGlobal("fetch", fetch);
  const first = hospitalApi("doctorLogin", input);
  forgetDoctorSession(spaceId);
  await hospitalApi("doctorLogin", { ...input, corpId: "EX-2" });
  late.resolve(
    Response.json(
      { doctorId: "one", mustChange: false },
      { headers: { "x-leave-session": "first" } },
    ),
  );
  await expect(first).rejects.toBeInstanceOf(HospitalAccessError);
  await hospitalApi("doctorDuties", { spaceId });
  const options = fetch.mock.calls[2]![1]!;
  expect(options.credentials).toBe("omit");
  expect(new Headers(options.headers).get("authorization")).toBe("Bearer second");
});

it("rotates the initial token on password change and never reuses it after logout", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { doctorId: "one", mustChange: true },
        { headers: { "x-leave-session": "initial" } },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ ok: true }, { headers: { "x-leave-session": "personal" } }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await hospitalApi("doctorLogin", input);
  await hospitalApi("doctorPassword", { spaceId, password: "fixture-new-password" });
  await hospitalApi("logout", { spaceId });
  await hospitalApi("doctorLogin", input);
  expect(fetch.mock.calls.map(([, options]) => options?.credentials)).toEqual([
    "same-origin",
    "omit",
    "omit",
    "same-origin",
  ]);
  expect(
    fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get("authorization")),
  ).toEqual([null, "Bearer initial", "Bearer personal", null]);
});
