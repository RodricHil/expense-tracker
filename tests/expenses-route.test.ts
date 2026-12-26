vi.mock("@/lib/api-limit", () => ({ checkApiLimit: vi.fn() }));
vi.mock("@/lib/card-transaction", () => ({ withCardTransaction: (_id: string, write: () => Promise<Response>) => write() }));
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ET-H2 / §E positive control — OWNERSHIP SCOPING ON ALL FOUR EXPENSE VERBS.
 *
 * "No IDOR — ownership enforced server-side on every operation" is the single
 * most important thing this application gets right, and until now nothing
 * defended it. These tests are the regression gate: they assert that every verb
 * puts the owner key INSIDE the database filter (not in a check performed after
 * the document has been fetched), and that a forged or borrowed `_id` therefore
 * comes back as a 404, never as somebody else's record.
 *
 * Everything below the route handler is mocked, so the suite needs no MongoDB,
 * no NextAuth secret and no network.
 */

const getServerSession = vi.fn();
const connectDB = vi.fn(async () => undefined);

type QueryChain = {
  sort: ReturnType<typeof vi.fn>;
  skip: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  lean: ReturnType<typeof vi.fn>;
};

/** A stand-in for the chainable Mongoose query builder `find()` returns. */
function queryChain(rows: unknown[]): QueryChain {
  const chain: QueryChain = {
    sort: vi.fn(() => chain),
    skip: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    lean: vi.fn(async () => rows),
  };
  return chain;
}

const expenseModel = {
  find: vi.fn(),
  exists: vi.fn(),
  aggregate: vi.fn(),
  create: vi.fn(),
  findOneAndUpdate: vi.fn(),
  findOneAndDelete: vi.fn(),
};

vi.mock("next-auth", () => ({
  default: vi.fn(() => vi.fn()),
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));

vi.mock("next-auth/providers/google", () => ({
  default: vi.fn(() => ({ id: "google", name: "Google", type: "oauth" })),
}));

vi.mock("@/lib/mongodb", () => ({ connectDB: () => connectDB() }));
vi.mock("@/models/Expense", () => ({ default: expenseModel }));
vi.mock("@/models/User", () => ({ default: { findOneAndUpdate: vi.fn() } }));
const optionModel = { exists: vi.fn(), find: vi.fn() };
vi.mock("@/models/ExpenseOption", () => ({ default: optionModel }));
const cardModel = { exists: vi.fn() };
vi.mock("@/models/Card", () => ({ default: cardModel }));

const { DELETE, GET, POST, PUT, PATCH } = await import("@/app/api/expenses/route");

/** The stable Google `sub` (ET-M1) and the legacy email key for the same user. */
const OWNER_SUB = "108000000000000000001";
const OWNER_EMAIL = "owner@example.test";

/** A different, real user — used to prove one session cannot read another's rows. */
const OTHER_SUB = "108000000000000000002";
const OTHER_EMAIL = "other@example.test";

const VICTIM_EXPENSE_ID = "507f1f77bcf86cd799439011";

function signIn(id = OWNER_SUB, email = OWNER_EMAIL) {
  getServerSession.mockResolvedValue({ user: { id, email, legacyExpenseEmail: email, name: "Owner" } });
}

/** The filter every verb is expected to scope by (Round 5 transitional `$in`). */
function ownerFilter(id = OWNER_SUB, email = OWNER_EMAIL) {
  return { userId: { $in: [id, email] } };
}

function emptyFacets() {
  return [
    {
      allTime: [{ _id: null, amount: 0 }],
      rangeTotal: [],
      byType: [],
      byMode: [],
      byDay: [],
    },
  ];
}

function jsonRequest(method: string, body: unknown) {
  return new Request("https://example.test/api/expenses", {
    method,
    headers: { "Content-Type": "application/json", Origin: "https://example.test" },
    body: JSON.stringify(body),
  });
}

const validBody = {
  date: "2026-08-01T00:00:00.000Z",
  description: "Groceries",
  quantity: 1,
  mode: "cash",
  type: `custom:${VICTIM_EXPENSE_ID}`,
  amount: "42.50",
};

beforeEach(() => {
  vi.clearAllMocks();
  optionModel.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });
  optionModel.exists.mockResolvedValue({ _id: VICTIM_EXPENSE_ID });
  connectDB.mockResolvedValue(undefined);
  expenseModel.find.mockReturnValue(queryChain([]));
  expenseModel.aggregate.mockResolvedValue(emptyFacets());
});

const { GET: compare } = await import("@/app/api/expenses/comparison/route");
describe("Spending comparison access", () => {
  const request = (query: string) => new Request("https://example.test/api/expenses/comparison?" + query);
  it("requires authentication and a bounded date interval", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await compare(request(""))).status).toBe(401);
    signIn();
    for (const query of ["", "from=2025-01-01", "from=2024-01-01&to=2026-01-01", "from=bad&to=2025-01-01"]) {
      expect((await compare(request(query))).status).toBe(400);
    }
    expect(expenseModel.aggregate).not.toHaveBeenCalled();
  });
  it("applies ownership, category and payment and returns private aggregates", async () => {
    signIn();
    expenseModel.aggregate.mockResolvedValue([]);
    const res = await compare(request("from=2025-01-01&to=2026-12-31&mode=cash&category=food&userId=other"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(expenseModel.aggregate.mock.calls[0][0][0].$match).toEqual({
      ...ownerFilter(), mode: "cash", type: "food",
      date: { $gte: new Date("2025-01-01"), $lte: new Date("2026-12-31") },
    });
    expect(expenseModel.find).not.toHaveBeenCalled();
  });
});

describe("GET /api/expenses — ownership", () => {
  it("returns 401 without a session and never touches the database", async () => {
    getServerSession.mockResolvedValue(null);

    const res = await GET(new Request("https://example.test/api/expenses"));

    expect(res.status).toBe(401);
    expect(expenseModel.find).not.toHaveBeenCalled();
    expect(connectDB).not.toHaveBeenCalled();
  });

  it("scopes the row query AND the aggregation to the signed-in owner", async () => {
    signIn();

    await GET(new Request("https://example.test/api/expenses"));

    expect(expenseModel.find).toHaveBeenCalledWith(
      expect.objectContaining(ownerFilter())
    );

    const pipeline = expenseModel.aggregate.mock.calls[0][0];
    // The ownership match must be the FIRST stage, so every `$facet`
    // sub-pipeline inherits it and none can widen the scope.
    expect(pipeline[0]).toEqual({ $match: ownerFilter() });
  });

  it("uses a different filter for a different session — no cross-user read", async () => {
    signIn(OTHER_SUB, OTHER_EMAIL);

    await GET(new Request("https://example.test/api/expenses"));

    const filter = expenseModel.find.mock.calls[0][0];
    expect(filter).toEqual(expect.objectContaining(ownerFilter(OTHER_SUB, OTHER_EMAIL)));
    expect(JSON.stringify(filter)).not.toContain(OWNER_SUB);
    expect(JSON.stringify(filter)).not.toContain(OWNER_EMAIL);
  });

  it("cannot be tricked into a different owner via a query parameter", async () => {
    signIn();

    await GET(
      new Request(
        `https://example.test/api/expenses?userId=${OTHER_EMAIL}&user=${OTHER_SUB}`
      )
    );

    expect(expenseModel.find).toHaveBeenCalledWith(
      expect.objectContaining(ownerFilter())
    );
    expect(JSON.stringify(expenseModel.find.mock.calls[0][0])).not.toContain(
      OTHER_EMAIL
    );
  });
});

describe("GET /api/expenses — §G.4 pagination and date filtering", () => {
  it("defaults to page 1 with the default page size", async () => {
    signIn();
    const chain = queryChain([]);
    expenseModel.find.mockReturnValue(chain);

    await GET(new Request("https://example.test/api/expenses"));

    expect(chain.skip).toHaveBeenCalledWith(0);
    expect(chain.limit).toHaveBeenCalledWith(20);
  });

  it("translates page/limit into skip/limit", async () => {
    signIn();
    const chain = queryChain([]);
    expenseModel.find.mockReturnValue(chain);

    await GET(new Request("https://example.test/api/expenses?page=3&limit=50"));

    expect(chain.skip).toHaveBeenCalledWith(100);
    expect(chain.limit).toHaveBeenCalledWith(50);
  });

  it("rejects a limit above the cap with a 400 and issues no query", async () => {
    signIn();

    const res = await GET(
      new Request("https://example.test/api/expenses?limit=1000000")
    );

    expect(res.status).toBe(400);
    expect(expenseModel.find).not.toHaveBeenCalled();
  });

  it("rejects an unparseable date range with a 400", async () => {
    signIn();

    const res = await GET(
      new Request("https://example.test/api/expenses?from=not-a-date")
    );

    expect(res.status).toBe(400);
    expect(expenseModel.find).not.toHaveBeenCalled();
  });

  it("applies from/to as a $gte/$lte date filter alongside the owner filter", async () => {
    signIn();

    await GET(
      new Request(
        "https://example.test/api/expenses?from=2026-08-01T00:00:00.000Z&to=2026-08-31T23:59:59.999Z"
      )
    );

    const filter = expenseModel.find.mock.calls[0][0];
    expect(filter.userId).toEqual(ownerFilter().userId);
    expect(filter.date.$gte.toISOString()).toBe("2026-08-01T00:00:00.000Z");
    expect(filter.date.$lte.toISOString()).toBe("2026-08-31T23:59:59.999Z");
  });

  it("returns the paginated envelope with server-computed totals", async () => {
    signIn();
    expenseModel.find.mockReturnValue(
      queryChain([
        {
          _id: VICTIM_EXPENSE_ID,
          description: "Groceries",
          type: "food",
          mode: "cash",
          amount: { toString: () => "42.50" },
        },
      ])
    );
    expenseModel.aggregate.mockResolvedValue([
      {
        net: 39.17,
        refunds: [{ _id: null, amount: 3.33 }],
        rangeTotal: [{ _id: null, amount: 42.5, count: 137 }],
        byType: [{ _id: "food", amount: 42.5 }],
        byMode: [{ _id: "cash", amount: 42.5 }],
        byDay: [{ _id: "2026-08-01", amount: 42.5 }],
      },
    ]);

    const res = await GET(
      new Request("https://example.test/api/expenses?page=2&limit=20")
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.expenses).toHaveLength(1);
    // Decimal128 still arrives as a JSON number, exactly as before §G.4.
    expect(body.expenses[0].amount).toBe(42.5);
    expect(body.pagination).toEqual({
      page: 2,
      limit: 20,
      total: 137,
      totalPages: 7,
      hasMore: true,
    });
    expect(body.summary.rangeTotal).toBe(42.5);
    expect(body.summary.refundTotal).toBe(3.33);
    expect(body.summary.netRangeTotal).toBe(39.17);
    expect(body.summary.allTimeTotal).toBe(42.5);
    expect(body.summary.byType).toEqual([{ type: "food", amount: 42.5 }]);
    expect(body.summary.byDay).toEqual([{ date: "2026-08-01", amount: 42.5 }]);
  });

  it("keeps the response bounded: never more rows than the page size", async () => {
    signIn();
    const chain = queryChain([]);
    expenseModel.find.mockReturnValue(chain);

    await GET(new Request("https://example.test/api/expenses?limit=100"));

    expect(chain.limit).toHaveBeenCalledWith(100);
    // 100 is the documented ceiling; anything above it is a 400 (tested above),
    // so no request can produce an unbounded response.
  });
});

describe("POST /api/expenses — ownership", () => {
  it("returns 401 without a session", async () => {
    getServerSession.mockResolvedValue(null);

    const res = await POST(jsonRequest("POST", validBody));

    expect(res.status).toBe(401);
    expect(expenseModel.create).not.toHaveBeenCalled();
  });

  it("ET-M1 — writes the immutable Google sub as the owner key", async () => {
    signIn();
    expenseModel.create.mockResolvedValue({
      toObject: () => ({ _id: VICTIM_EXPENSE_ID }),
      amount: { toString: () => "42.50" },
    });

    await POST(jsonRequest("POST", validBody));

    expect(expenseModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER_SUB })
    );
  });

  it("ET-H5 — ignores a userId supplied in the body", async () => {
    signIn();
    expenseModel.create.mockResolvedValue({
      toObject: () => ({ _id: VICTIM_EXPENSE_ID }),
      amount: { toString: () => "42.50" },
    });

    await POST(
      jsonRequest("POST", {
        ...validBody,
        userId: OTHER_EMAIL,
        _id: VICTIM_EXPENSE_ID,
      })
    );

    const written = expenseModel.create.mock.calls[0][0];
    expect(written.userId).toBe(OWNER_SUB);
    expect(written).not.toHaveProperty("_id");
  });

  it("returns 400 and writes nothing when the body fails validation", async () => {
    signIn();

    const res = await POST(
      jsonRequest("POST", { ...validBody, amount: "not-a-number" })
    );

    expect(res.status).toBe(400);
    expect(expenseModel.create).not.toHaveBeenCalled();
  });
});

describe("PUT /api/expenses — ownership", () => {
  it("returns 401 without a session", async () => {
    getServerSession.mockResolvedValue(null);

    const res = await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID }));

    expect(res.status).toBe(401);
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("puts the owner key inside the update filter, next to the _id", async () => {
    signIn();
    expenseModel.findOneAndUpdate.mockResolvedValue({
      toObject: () => ({ _id: VICTIM_EXPENSE_ID }),
      amount: { toString: () => "42.50" },
    });

    await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID }));

    expect(expenseModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: VICTIM_EXPENSE_ID, ...ownerFilter() }),
      expect.any(Object),
      expect.objectContaining({ returnDocument: "after" })
    );
  });

  it("NO IDOR — another user's _id yields 404, never their record", async () => {
    signIn(OTHER_SUB, OTHER_EMAIL);
    // The ownership clause in the filter means Mongo matches nothing.
    expenseModel.findOneAndUpdate.mockResolvedValue(null);

    const res = await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not Found" });
    expect(expenseModel.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: VICTIM_EXPENSE_ID,
      ...ownerFilter(OTHER_SUB, OTHER_EMAIL),
    });
  });

  it("ET-H5 — a userId in the body cannot re-key the record", async () => {
    signIn();
    expenseModel.findOneAndUpdate.mockResolvedValue({
      toObject: () => ({ _id: VICTIM_EXPENSE_ID }),
      amount: { toString: () => "42.50" },
    });

    await PUT(
      jsonRequest("PUT", {
        ...validBody,
        id: VICTIM_EXPENSE_ID,
        userId: OTHER_EMAIL,
      })
    );

    const update = expenseModel.findOneAndUpdate.mock.calls[0][1];
    expect(update).not.toHaveProperty("userId");
    expect(update).not.toHaveProperty("_id");
  });

  it("ET-M5 — an operator object as the id is a 400, not a query", async () => {
    signIn();

    const res = await PUT(
      jsonRequest("PUT", { ...validBody, id: { $ne: null } })
    );

    expect(res.status).toBe(400);
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/expenses — ownership", () => {
  it("returns 401 without a session", async () => {
    getServerSession.mockResolvedValue(null);

    const res = await DELETE(jsonRequest("DELETE", { id: VICTIM_EXPENSE_ID }));

    expect(res.status).toBe(401);
    expect(expenseModel.findOneAndDelete).not.toHaveBeenCalled();
  });

  it("puts the owner key inside the delete filter, next to the _id", async () => {
    signIn();
    expenseModel.findOneAndDelete.mockResolvedValue({ _id: VICTIM_EXPENSE_ID });

    const res = await DELETE(jsonRequest("DELETE", { id: VICTIM_EXPENSE_ID }));

    expect(res.status).toBe(200);
    expect(expenseModel.findOneAndDelete).toHaveBeenCalledWith({
      _id: VICTIM_EXPENSE_ID,
      ...ownerFilter(),
    });
  });

  it("NO IDOR — another user's _id yields 404 and deletes nothing", async () => {
    signIn(OTHER_SUB, OTHER_EMAIL);
    expenseModel.findOneAndDelete.mockResolvedValue(null);

    const res = await DELETE(jsonRequest("DELETE", { id: VICTIM_EXPENSE_ID }));

    expect(res.status).toBe(404);
    expect(expenseModel.findOneAndDelete.mock.calls[0][0]).toEqual({
      _id: VICTIM_EXPENSE_ID,
      ...ownerFilter(OTHER_SUB, OTHER_EMAIL),
    });
  });

  it("ET-M5 — {\"$ne\": null} as the id is a 400, not a mass delete", async () => {
    signIn();

    const res = await DELETE(jsonRequest("DELETE", { id: { $ne: null } }));

    expect(res.status).toBe(400);
    expect(expenseModel.findOneAndDelete).not.toHaveBeenCalled();
  });

  it("ET-H4 — a malformed JSON body is a 400, not an unhandled 500", async () => {
    signIn();

    const res = await DELETE(
      new Request("https://example.test/api/expenses", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", Origin: "https://example.test" },
        body: "{not json",
      })
    );

    expect(res.status).toBe(400);
    expect(expenseModel.findOneAndDelete).not.toHaveBeenCalled();
  });
});

describe("error handling (ET-H4)", () => {
  it("turns an unexpected database failure into a generic 500 with no internals", async () => {
    signIn();
    expenseModel.find.mockImplementation(() => {
      throw new Error("connection to db.internal:27017 refused (user=svc_prod)");
    });

    const res = await GET(new Request("https://example.test/api/expenses"));
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Internal Server Error");
    expect(JSON.stringify(body)).not.toContain("db.internal");
    expect(JSON.stringify(body)).not.toContain("svc_prod");
    expect(typeof body.errorId).toBe("string");
  });
});

describe("card payments — saved card references", () => {
  const CARD_ID = "65a1b2c3d4e5f60718293a4b";

  it("stores the card id when it belongs to the caller", async () => {
    signIn();
    cardModel.exists.mockResolvedValue({ _id: CARD_ID });
    expenseModel.create.mockResolvedValue({ toObject: () => ({}), amount: "42.50" });

    const res = await POST(jsonRequest("POST", { ...validBody, mode: "card", cardId: CARD_ID }));

    expect(res.status).toBe(200);
    expect(cardModel.exists).toHaveBeenCalledWith({ _id: CARD_ID, userId: OWNER_SUB });
    expect(expenseModel.create).toHaveBeenCalledWith(expect.objectContaining({ mode: "card", cardId: CARD_ID }));
  });

  it("NO IDOR — refuses a card that belongs to somebody else", async () => {
    signIn();
    cardModel.exists.mockResolvedValue(null);

    const res = await POST(jsonRequest("POST", { ...validBody, mode: "card", cardId: CARD_ID }));

    expect(res.status).toBe(400);
    expect(expenseModel.create).not.toHaveBeenCalled();
  });

  it("drops a card id sent with a cash payment without looking it up", async () => {
    signIn();
    expenseModel.create.mockResolvedValue({ toObject: () => ({}), amount: "42.50" });

    await POST(jsonRequest("POST", { ...validBody, mode: "cash", cardId: CARD_ID }));

    expect(cardModel.exists).not.toHaveBeenCalled();
    expect(expenseModel.create).toHaveBeenCalledWith(expect.objectContaining({ mode: "cash", cardId: null }));
  });

  it("checks card ownership on update as well", async () => {
    signIn();
    cardModel.exists.mockResolvedValue(null);

    const res = await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID, mode: "card", cardId: CARD_ID }));

    expect(res.status).toBe(400);
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("GET /api/expenses — payment filter", () => {
  const CARD_ID = "65a1b2c3d4e5f60718293a4b";

  it("narrows the rows and every range facet, but not the all-time total", async () => {
    signIn();

    await GET(new Request(`https://example.test/api/expenses?mode=card&cardId=${CARD_ID}`));

    expect(expenseModel.find).toHaveBeenCalledWith(
      expect.objectContaining({ ...ownerFilter(), cardId: CARD_ID })
    );
    const pipeline = expenseModel.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toEqual({ ...ownerFilter(), cardId: CARD_ID });
    expect(expenseModel.aggregate.mock.calls[1][0][0].$match).toEqual(ownerFilter());
  });

  it("applies a method-only filter without a card condition", async () => {
    signIn();

    await GET(new Request("https://example.test/api/expenses?mode=cash"));

    const filter = expenseModel.find.mock.calls[0][0];
    expect(filter.mode).toBe("cash");
    expect(filter).not.toHaveProperty("cardId");
  });

  it("rejects an invalid mode with a 400 and issues no query", async () => {
    signIn();

    const res = await GET(new Request("https://example.test/api/expenses?mode=crypto"));

    expect(res.status).toBe(400);
    expect(expenseModel.find).not.toHaveBeenCalled();
  });

  it("refuses a card payment with no card", async () => {
    signIn();

    const res = await POST(jsonRequest("POST", { ...validBody, mode: "card" }));

    expect(res.status).toBe(400);
    expect(expenseModel.create).not.toHaveBeenCalled();
  });
});


describe("refunds and personal categories — ownership and amount protection", () => {
  it("rejects refunds without a session before querying", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await PATCH(jsonRequest("PATCH", { requestId: "a15c4f8c-7324-4db6-a665-51c9ad7a2531", id: VICTIM_EXPENSE_ID, amount: "10", date: "2026-10-09", source: "Store" }))).status).toBe(401);
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("scopes refund corrections to the owner and the exact previous entry", async () => {
    signIn();
    expenseModel.findOneAndUpdate.mockResolvedValue({});
    const previous = { _id: "123456789012345678901234", cents: 1000, date: "2026-10-09", source: "Store" };
    const target = { id: VICTIM_EXPENSE_ID, previous };
    const edit = { ...target, action: "edit", amount: "4.25", date: previous.date, source: "Bank" };
    expect((await PATCH(jsonRequest("PATCH", edit))).status).toBe(200);
    expect((await PATCH(jsonRequest("PATCH", { ...target, action: "remove" }))).status).toBe(200);
    for (const [filter] of expenseModel.findOneAndUpdate.mock.calls) {
      expect(filter).toMatchObject({ _id: target.id, ...ownerFilter(), refunds: {
        $elemMatch: { ...previous, date: new Date(previous.date) },
      } });
    }
    const [[filter, update], [, removal]] = expenseModel.findOneAndUpdate.mock.calls;
    expect(filter.$expr.$lte[0].$add).toContain(-575);
    expect(update.$set["refunds.$.cents"]).toBe(425);
    expect(removal).toEqual({ $pull: { refunds: { _id: previous._id } } });
  });

  it("rejects incomplete removal targets and unknown refund actions", async () => {
    signIn();
    for (const action of ["remove", "replace"]) {
      expect((await PATCH(jsonRequest("PATCH", { id: VICTIM_EXPENSE_ID, action }))).status).toBe(400);
    }
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("records refunds with an owner and atomic remaining-amount condition", async () => {
    signIn(); expenseModel.findOneAndUpdate.mockResolvedValue({});
    const res = await PATCH(jsonRequest("PATCH", { requestId: "a15c4f8c-7324-4db6-a665-51c9ad7a2531", id: VICTIM_EXPENSE_ID, amount: "10.25", date: "2026-10-09", source: "Store" }));
    expect(res.status).toBe(200);
    const [filter, update] = expenseModel.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ _id: VICTIM_EXPENSE_ID, ...ownerFilter() });
    expect(filter["refunds.requestId"]).toEqual({ $ne: update.$push.refunds.requestId });
    expect(filter.$expr.$lte[0].$add).toContain(1025);
    expect(update).toMatchObject({ $push: { refunds: { cents: 1025, source: "Store" } } });
    expect(update).not.toHaveProperty("amount");
  });
  it("rejects an excessive refund when the conditional update matches nothing", async () => {
    signIn(); expenseModel.findOneAndUpdate.mockResolvedValue(null);
    expect((await PATCH(jsonRequest("PATCH", { requestId: "a15c4f8c-7324-4db6-a665-51c9ad7a2531", id: VICTIM_EXPENSE_ID, amount: "100", date: "2026-10-09", source: "Store" }))).status).toBe(400);
  });
  it("rejects negative refunds and operator ids without a write", async () => {
    signIn();
    for (const body of [{ id: VICTIM_EXPENSE_ID, amount: "-10" }, { id: { $ne: null }, amount: "10" }]) {
      expect((await PATCH(jsonRequest("PATCH", { requestId: "a15c4f8c-7324-4db6-a665-51c9ad7a2531", ...body, date: "2026-10-09", source: "Store" }))).status).toBe(400);
    }
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("will not use another user's personal category", async () => {
    signIn(); optionModel.exists.mockResolvedValue(null);
    const res = await POST(jsonRequest("POST", { ...validBody, type: `custom:${VICTIM_EXPENSE_ID}` }));
    expect(res.status).toBe(400); expect(expenseModel.create).not.toHaveBeenCalled();
    expect(optionModel.exists).toHaveBeenCalledWith({ _id: VICTIM_EXPENSE_ID, userId: OWNER_SUB, kind: "category", archived: { $ne: true } });
  });
  it("restricts RuPay UPI to the caller's saved RuPay credit cards", async () => {
    signIn(); cardModel.exists.mockResolvedValue(null);
    const res = await POST(jsonRequest("POST", { ...validBody, mode: "online", onlineMethod: "upi", upiSource: "rupay-credit", cardId: VICTIM_EXPENSE_ID }));
    expect(res.status).toBe(400);
    expect(cardModel.exists).toHaveBeenCalledWith({ _id: VICTIM_EXPENSE_ID, userId: OWNER_SUB, type: "credit", network: "rupay" });
  });
  it("prevents edits reducing a purchase below its recorded refunds", async () => {
    signIn(); expenseModel.findOneAndUpdate.mockResolvedValue(null);
    expenseModel.exists.mockResolvedValueOnce({ _id: VICTIM_EXPENSE_ID });
    const response = await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID }));
    expect(response.status).toBe(409);
    expect(expenseModel.findOneAndUpdate.mock.calls[0][0].$expr).toEqual({ $lte: [{ $sum: "$refunds.cents" }, 4250] });
  });
});


describe("archived categories on existing expenses", () => {
  it("lets an expense retain its existing archived category", async () => {
    signIn(); optionModel.exists.mockResolvedValue(null); expenseModel.exists.mockResolvedValue({ _id: VICTIM_EXPENSE_ID });
    expenseModel.findOneAndUpdate.mockResolvedValue({ toObject: () => ({}), amount: "42.50" });
    expect((await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID, type: `custom:${VICTIM_EXPENSE_ID}` }))).status).toBe(200);
    expect(expenseModel.exists).toHaveBeenCalledWith({ _id: VICTIM_EXPENSE_ID, ...ownerFilter(), type: `custom:${VICTIM_EXPENSE_ID}` });
  });
  it("does not let a different expense adopt an archived category", async () => {
    signIn(); optionModel.exists.mockResolvedValue(null); expenseModel.exists.mockResolvedValue(null);
    expect((await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID, type: `custom:${VICTIM_EXPENSE_ID}` }))).status).toBe(400);
    expect(expenseModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});


describe("legacy default categories", () => {
  it("rejects defaults for new expenses", async () => {
    signIn();
    expect((await POST(jsonRequest("POST", { ...validBody, type: "food" }))).status).toBe(400);
    expect(expenseModel.create).not.toHaveBeenCalled();
  });
  it("keeps a legacy category when editing its original expense", async () => {
    signIn(); expenseModel.exists.mockResolvedValue({ _id: VICTIM_EXPENSE_ID });
    expenseModel.findOneAndUpdate.mockResolvedValue({ toObject: () => ({}), amount: "42.50" });
    expect((await PUT(jsonRequest("PUT", { ...validBody, id: VICTIM_EXPENSE_ID, type: "food" }))).status).toBe(200);
  });
});


describe("GET /api/expenses — shared category filter", () => {
  it("applies the same category, date and payment conditions to rows, counts, totals and refunds", async () => {
    signIn();
    await GET(new Request("https://example.test/api/expenses?category=food&mode=cash&from=2026-10-01&to=2026-10-30"));
    const filter = expenseModel.find.mock.calls[0][0];
    expect(filter).toMatchObject({ ...ownerFilter(), type: "food", mode: "cash" });
    expect(expenseModel.aggregate.mock.calls[0][0][0].$match).toMatchObject({ ...ownerFilter(), type: "food", mode: "cash", date: filter.date });
  });
});

describe("GET /api/expenses — combined legacy and personal category", () => {
  it("uses owner-scoped mappings for both rows and summary facets", async () => {
    signIn();
    optionModel.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: VICTIM_EXPENSE_ID, kind: "category", name: "Bills", legacyType: "bills" }] }) });
    await GET(new Request("https://example.test/api/expenses?category=bills&from=2026-01-01&to=2026-10-30"));
    expect(optionModel.find).toHaveBeenCalledWith({ userId: OWNER_SUB, kind: "category" });
    const type = { $in: ["bills", `custom:${VICTIM_EXPENSE_ID}`] };
    expect(expenseModel.find.mock.calls[0][0]).toMatchObject({ ...ownerFilter(), type });
    expect(expenseModel.aggregate.mock.calls[0][0][0].$match).toMatchObject({ ...ownerFilter(), type });
  });
});

describe("expense ownership without an email fallback", () => {
  it("does not authorize legacy rows from session email alone", async () => {
    getServerSession.mockResolvedValue({ user: { id: OWNER_SUB, email: OTHER_EMAIL } });
    await GET(new Request("https://example.test/api/expenses"));
    expect(expenseModel.find.mock.calls[0][0].userId).toEqual({ $in: [OWNER_SUB] });
  });
  it("rejects foreign-origin JSON writes without a database mutation", async () => {
    signIn();
    const response = await POST(new Request("https://example.test/api/expenses", { method: "POST", headers: { Origin: "https://attacker.test", "Content-Type": "application/json" }, body: JSON.stringify(validBody) }));
    expect(response.status).toBe(403); expect(expenseModel.create).not.toHaveBeenCalled();
  });
});

it("rejects oversized bodies even without a Content-Length header", async () => {
  signIn();
  const response = await POST(jsonRequest("POST", { ...validBody, extra: "a".repeat(65536) }));
  expect(response.status).toBe(413);
  expect(expenseModel.create).not.toHaveBeenCalled();
});

it("accepts a retry only for the same owner and refund payload", async () => {
  signIn();
  const requestId = crypto.randomUUID();
  expenseModel.findOneAndUpdate.mockResolvedValueOnce(null);
  expenseModel.exists.mockResolvedValueOnce({ _id: VICTIM_EXPENSE_ID });
  const response = await PATCH(jsonRequest("PATCH", {
    requestId, id: VICTIM_EXPENSE_ID, amount: "10", date: "2026-10-09", source: "Store",
  }));
  expect(response.status).toBe(200);
  expect(expenseModel.exists).toHaveBeenCalledWith({
    _id: VICTIM_EXPENSE_ID, ...ownerFilter(),
    refunds: { $elemMatch: { requestId, cents: 1000, date: expect.any(Date), source: "Store" } },
  });
});
