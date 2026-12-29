import type { HospitalDoctor } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import {
  authenticateDoctor,
  changeInitialPassword,
  doctorAccount,
  personalDoctor,
  provisionDoctorAccounts,
  revokeDoctorAccount,
} from "./doctor-account.js";
import type { HospitalStore } from "./hospital-store.js";
import { hashKey, initialState } from "./hospital-store.js";

const source = { ip: "127.0.0.1", browserId: "a".repeat(32) };

function directory() {
  const state = initialState();
  const base: HospitalDoctor = {
    id: "staff",
    name: "Example Doctor",
    corpId: "A1",
    email: "",
    aliases: [],
    position: "",
    specialty: "",
    employee: true,
    senior: false,
    active: true,
    verified: true,
  };
  state.doctors.push(
    base,
    { ...base, id: "guest", corpId: "A2", rotating: true },
    { ...base, id: "inactive", corpId: "A3", active: false },
    { ...base, id: "unverified", corpId: "A4", verified: false },
  );
  const records = new Map<string, unknown>();
  const store = {
    spaceId: "clinic",
    read: async () => state,
    get: async (key: string) => records.get(key) ?? null,
    put: async (key: string, value: unknown) => {
      records.set(key, value);
    },
    remove: async (key: string) => {
      records.delete(key);
    },
  } as unknown as HospitalStore;
  const provision = () =>
    provisionDoctorAccounts(
      store,
      state,
      state.doctors.map((d) => d.id),
    );
  const login = (password: string) =>
    authenticateDoctor(store, "synthetic", source, {
      spaceId: "clinic",
      corpId: base.corpId,
      password,
    });
  return { store, state, records, provision, login, base };
}

it("returns the longest remaining cooldown without changing counters or issuing a login", async () => {
  const { records, login } = directory();
  const now = Date.now();
  const key = (scope: string) => `doctor-failures:${hashKey("synthetic", scope)}`;
  records.set(key(`browser:clinic:${source.browserId}`), { start: now - 120_000, count: 10 });
  records.set(key(`ip:${source.ip}`), { start: now - 30_000, count: 50 });
  records.set(key("space"), { start: now - 60_000, count: 180 });
  const before = structuredClone(records);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await expect(login("fixture")).rejects.toMatchObject({ status: 429, retryAfterSeconds: 570 });
    clock.mockReturnValue(now + 15_000);
    await expect(login("fixture")).rejects.toMatchObject({ status: 429, retryAfterSeconds: 555 });
    expect(records).toEqual(before);
  } finally {
    clock.mockRestore();
  }
});

it("issues initial credentials once, skips guests and pending profiles, and expires activation even after sign-in", async () => {
  const { store, state, records, provision, login } = directory();
  const issued = await provision();
  expect(issued.map((x) => x.doctorId)).toEqual(["staff"]);
  const { password } = issued[0]!;
  expect(JSON.stringify([...records.values()])).not.toContain(password);
  expect(await provision()).toEqual([]);
  const signed = await login(password);
  expect(signed?.mustChange).toBe(true);
  const { doctor, credential } = await personalDoctor(store, state, signed!.binding);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86400000);
  try {
    expect(await login(password)).toBeNull();
    await expect(
      changeInitialPassword(store, doctor, credential, "a replacement password"),
    ).rejects.toMatchObject({ status: 401 });
  } finally {
    clock.mockRestore();
  }
});

it("does not revive a personal session or permit email fallback when a profile is restored", async () => {
  const { store, state, base, provision, login } = directory();
  const signed = await login((await provision())[0]!.password);
  const { credential } = await personalDoctor(store, state, signed!.binding);
  const binding = await changeInitialPassword(store, base, credential, "a replacement password");
  await revokeDoctorAccount(store, base.id);
  expect(await doctorAccount(store, base.id)).toMatchObject({ personalOnly: true, login: null });
  expect(await login("a replacement password")).toBeNull();
  expect(await provision()).toHaveLength(1);
  await expect(personalDoctor(store, state, binding)).rejects.toMatchObject({ status: 401 });
});
