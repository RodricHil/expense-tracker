import { expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { connectDB } from "@/lib/mongodb";
import User from "@/models/User";
import Investment from "@/models/Investment";
import { GET, PUT, PATCH, DELETE } from "@/app/api/investments/route";

vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "owner" } }) }));
const port = process.env.TEST_REPLICA_PORT;
it.skipIf(!port)("confirms a single premium per due date and protects history from stale writes", async () => {
  if (!port || !/^\d{4,5}$/.test(port)) throw new Error("Expected local test port");
  vi.stubEnv("MONGODB_URI", `mongodb://127.0.0.1:${port}/test_${crypto.randomUUID()}?replicaSet=rs0`);
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  try {
    await connectDB();
    await User.create({ googleId: "owner", name: "Test", email: "owner@example.test" });
    const record = { name: "Life", type: "life-insurance", currency: "₹", status: "active", frequency: "yearly",
      investedCents: 10000, contributionCents: 10000, startDate: "2023-01-01", maturityDate: "2024-12-04", currentValueCents: null };
    const id = String((await Investment.create({ ...record, userId: "owner" }))._id);
    const other = String((await Investment.create({ ...record, userId: "other" }))._id);
    const url = "https://example.test/api/investments?currency=%E2%82%B9";
    const request = (method: string, body: object) => new Request(url, { method, headers: {
      origin: "https://example.test", "content-type": "application/json" }, body: JSON.stringify(body) });
    const confirm = (changes = {}) => PATCH(request("PATCH", { id, currency: "₹", version: 0,
      amountCents: 9500, paidOn: "2024-12-10", due: record.maturityDate, ...changes }));
    expect((await confirm({ id: other })).status).toBe(409);
    expect((await confirm({ amountCents: 100_000_000_000 })).status).toBe(400);
    expect((await Promise.all([confirm(), confirm()])).map(r => r.status).sort()).toEqual([200, 409]);
    expect((await confirm()).status).toBe(409);
    expect((await PUT(request("PUT", { id, record }))).status).toBe(404);
    expect((await DELETE(request("DELETE", { id }))).status).toBe(404);
    const page = await (await GET(new Request(url))).json();
    expect(page.summary.premiumsCents).toBe(19500);
    expect(page.records[0]).toMatchObject({ version: 1, maturityDate: "2025-12-04", contributionCents: 10000,
      premiums: [{ amountCents: 9500, due: record.maturityDate, paidOn: "2024-12-10" }] });
    const edit = (changes: object) => PUT(request("PUT", { id, version: 1, record: { ...record, investedCents: 19500, ...changes } }));
    expect((await edit({})).status).toBe(404);
    expect((await edit({ status: "paused", maturityDate: "2025-12-04" })).status).toBe(200);
    expect((await confirm({ version: 2, due: "2025-12-04" })).status).toBe(409);
  } finally {
    await mongoose.disconnect();
    vi.unstubAllEnvs();
  }
}, 30000);
