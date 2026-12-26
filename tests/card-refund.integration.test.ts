import { expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { withCardTransaction } from "@/lib/card-transaction";
import { checkApiLimit } from "@/lib/api-limit";
import User from "@/models/User";
import Card from "@/models/Card";
import Expense from "@/models/Expense";
import { connectDB } from "@/lib/mongodb";
import { PATCH, GET } from "@/app/api/expenses/route";
import { GET as compare } from "@/app/api/expenses/comparison/route";
import { POST } from "@/app/api/cards/route";

vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "test", email: "test@example.org" } }) }));

// Explicit opt-in. Only use a fresh database on a loopback replica set.
const port = process.env.TEST_REPLICA_PORT;
it.skipIf(!port)("serializes card writes, rolls back failures and deduplicates refunds", async () => {
  if (!port || !/^\d{4,5}$/.test(port)) throw new Error("Expected local test port");
  const uri = `mongodb://127.0.0.1:${port}/test_${crypto.randomUUID()}?replicaSet=rs0`;
  vi.stubEnv("MONGODB_URI", uri);
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  try {
    await connectDB();
    await User.create({ googleId: "test", name: "Test", email: "test@example.org" });
    const card = { name: "Test", last4: "1234", type: "credit", userId: "test" };
    await Card.insertMany(Array.from({ length: 25 }, () => ({ ...card })));
    const request = (method: string, body: object) => new Request("https://example.test/api", {
      method, headers: { origin: "https://example.test", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const create = () => POST(request("POST", { name: card.name, last4: card.last4, type: card.type }));
    expect((await Promise.all([create(), create()])).map(r => r.status).sort()).toEqual([201, 409]);
    await expect(withCardTransaction("test", async () => {
      await Card.deleteOne({ userId: "test" });
      throw new Error("cleanup failed");
    })).rejects.toThrow("cleanup failed");
    expect(await Card.countDocuments()).toBe(26);

    const row = await Expense.create({ userId: "test", mode: "cash", type: "food", description: "Test", date: new Date(), amount: "12.35" });
    const refund = { requestId: crypto.randomUUID(), id: String(row._id), amount: "0.15", date: "2026-10-09", source: "Store" };
    const retry = () => PATCH(request("PATCH", refund));
    expect((await Promise.all([retry(), retry()])).map(r => r.status)).toEqual([200, 200]);
    const day = row.date.toISOString().slice(0, 10);
    await Expense.create({ userId: "other", mode: "cash", type: "food", description: "Private", date: row.date, amount: "20.50" });
    const response = await compare(new Request(`https://example.test/api/expenses/comparison?from=${day}&to=${day}T23:59:59.999Z&mode=cash`));
    expect(await response.json()).toEqual([{ date: day, gross: 1235, refunds: 15 }]);
    const page = await GET(new Request("https://example.test/api?mode=cash"));
    expect((await page.json()).summary).toMatchObject({ allTimeTotal: 12.35, refundTotal: 0.15, netRangeTotal: 12.2 });
    const current = async () => (await (await GET(new Request("https://example.test/api?mode=cash"))).json());
    const snapshot = ({ _id, requestId, cents, date, source }: { _id: string; requestId: string; cents: number; date: string; source: string }) =>
      ({ _id, requestId, cents, date, source });
    const previous = snapshot((await current()).expenses[0].refunds[0]);
    const edit = (amount: string) => PATCH(request("PATCH", {
      action: "edit", id: refund.id, previous, amount, source: "Updated", date: refund.date,
    }));
    expect((await edit("12.36")).status).toBe(409);
    expect((await Promise.all([edit("12.35"), edit("12.35")])).map(r => r.status).sort()).toEqual([200, 409]);
    const full = await current();
    expect(full.summary.netRangeTotal).toBe(0);
    const remove = (entry: typeof previous) => PATCH(request("PATCH", { action: "remove", id: refund.id, previous: entry }));
    expect((await remove(previous)).status).toBe(409);
    expect((await remove(snapshot(full.expenses[0].refunds[0]))).status).toBe(200);
    expect((await retry()).status).toBe(400);
    expect((await current()).summary.netRangeTotal).toBe(12.35);
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    for (let i = 0; i < 5; i++) await checkApiLimit("test", "import");
    await expect(checkApiLimit("test", "import")).rejects.toMatchObject({ status: 429 });
  } finally {
    vi.restoreAllMocks();
    await mongoose.disconnect();
    vi.unstubAllEnvs();
  }
}, 30000);
