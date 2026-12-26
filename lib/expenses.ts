import type { PipelineStage } from "mongoose";
import type { Session } from "next-auth";
import { connectDB } from "@/lib/mongodb";
import ExpenseOption from "@/models/ExpenseOption";
import { categoryFilterTypes } from "@/lib/category-filter";
import Expense from "@/models/Expense";
import type { ExpenseQuery } from "@/lib/validation";

/**
 * §G.3 / §G.4 — the single expense data-access module.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Two consumers now need exactly the same query: the `GET /api/expenses` route
 * handler, and the dashboard/analytics *server components*, which read MongoDB
 * directly on the first render instead of shipping a spinner to the browser and
 * making it fetch (§G.3 — the client-fetch waterfall). Having one module means
 * the two can never drift, and — critically — that the ownership scoping below
 * is written once rather than twice.
 *
 * OWNERSHIP IS ENFORCED HERE, INSIDE THE QUERY FILTER (§E positive control).
 * Not after the fetch, not in the caller. Every read path in the application
 * goes through `ownerFilter()`, so there is exactly one place to audit.
 */

/**
 * ET-M1 — expense ownership.
 *
 * `session.user.id` is the immutable Google `sub`. `session.user.email` is
 * mutable: Google lets a user change their address, and a freed address can be
 * reassigned to somebody else. Ownership must not hang off the mutable one, so
 * every NEW expense is written with the stable id.
 */
export function ownerId(session: Session): string {
  // Old sessions must reauthenticate rather than write under a mutable email.
  if (!session.user?.id) throw new Error("Sign in again to verify your identity.");
  return session.user.id;
}

/** Legacy access is derived server-side from the subject-bound User record. */
export function ownerFilter(session: Session): { userId: { $in: string[] } } {
  const ids = [session.user?.id, session.user?.legacyExpenseEmail].filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );

  return { userId: { $in: Array.from(new Set(ids)) } };
}

/**
 * Shape of an expense document as returned by `.lean()`.
 *
 * `models/Expense.ts` is an untyped Mongoose model, so queries resolve to `any`.
 * This is the minimum contract the read path relies on: an `amount` that can be
 * stringified (it is a `Decimal128`), plus whatever else the document carries
 * and is spread through untouched.
 */
type LeanExpense = Record<string, unknown> & { amount: { toString(): string } };

/** A `$facet` sub-pipeline result row: a grouping key plus its rolled-up totals. */
type FacetBucket = { _id: string | null; amount: number | import("mongoose").Types.Decimal128; count?: number };

type ExpenseFacets = {
  net?: FacetBucket["amount"];
  refunds?: FacetBucket[];
  rangeTotal?: FacetBucket[];
  byType?: FacetBucket[];
  byMode?: FacetBucket[];
  byDay?: FacetBucket[];
};

export type ExpensePage = {
  expenses: Record<string, unknown>[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
  };
  summary: {
    allTimeTotal: number;
    rangeTotal: number;
    refundTotal: number;
    netRangeTotal: number;
    byType: { type: string; amount: number }[];
    byMode: { mode: string; amount: number }[];
    byDay: { date: string; amount: number }[];
  };
};

// Convert only after MongoDB has summed Decimal128 values.
function money(value: FacetBucket["amount"] | undefined): number {
  return Math.round(Number(value ?? 0) * 100) / 100;
}

/**
 * Make the rows structurally cloneable.
 *
 * A `.lean()` document still holds an `ObjectId` in `_id` and `Date`s in
 * `date`/`createdAt`. `Response.json` flattens those to strings on its own, but
 * a SERVER COMPONENT hands its props to React's serializer, which rejects class
 * instances ("Only plain objects can be passed to Client Components"). Running
 * the same JSON round-trip here makes both consumers see byte-identical data —
 * and keeps the HTTP response shape exactly what it was before §G.4.
 */
function toPlainRows(rows: LeanExpense[]): Record<string, unknown>[] {
  const formatted = rows.map((row) => ({
    ...row,
    amount: parseFloat(row.amount.toString()),
  }));

  return JSON.parse(JSON.stringify(formatted)) as Record<string, unknown>[];
}

type RangeQuery = Omit<ExpenseQuery, "mode" | "cardId"> & Partial<Pick<ExpenseQuery, "mode" | "cardId">>;

async function expenseFilters(session: Session, query: RangeQuery) {
  const { from, to, mode = null, cardId = null, category } = query;

  await connectDB();

  const owner = ownerFilter(session);
  const categoryOptions = category ? await ExpenseOption.find({ userId: ownerId(session), kind: "category" }).select("_id kind name legacyType").lean() : [];
  const categoryTypes = category ? categoryFilterTypes(category, categoryOptions.map((option) => ({ _id: String(option._id), kind: String(option.kind), name: String(option.name), legacyType: option.legacyType ? String(option.legacyType) : undefined }))) : [];


  // Built from parsed `Date` objects only — a client cannot inject an operator
  // here, because zod already rejected anything that is not a date.
  const dateRange: { $gte?: Date; $lte?: Date } = {};
  if (from) dateRange.$gte = from;
  if (to) dateRange.$lte = to;
  const dateFilter: PipelineStage.Match["$match"] =
    from || to ? { date: dateRange } : {};

  // Optional payment filter. Values are zod-validated enum members and
  // ObjectId strings, never raw client objects. It narrows the rows and every
  // range facet; `allTime` stays the whole account, as its label says.
  const rangeFilter: PipelineStage.Match["$match"] = {
    ...dateFilter,
    ...(mode && !cardId ? { mode } : {}),
    ...(cardId ? { cardId } : {}),
    ...(category ? { type: categoryTypes.length === 1 ? category : { $in: categoryTypes } } : {}),
  };

  return { owner, rangeFilter };
}

export async function loadComparison(session: Session, query: ExpenseQuery) {
  const { owner, rangeFilter } = await expenseFilters(session, query);
  // Refunds adjust their purchase day, as in the dashboard net spending total.
  return Expense.aggregate<{ date: string; gross: number; refunds: number }>([
    { $match: { ...owner, ...rangeFilter } },
    { $group: {
      _id: { $dateToString: { format: "%Y-%m-%d", date: "$date", timezone: "UTC" } },
      gross: { $sum: { $multiply: [{ $toDecimal: "$amount" }, 100] } },
      refunds: { $sum: { $sum: "$refunds.cents" } },
    } },
    { $project: { _id: 0, date: "$_id", gross: { $toDouble: { $round: ["$gross", 0] } }, refunds: 1 } },
  ]);
}

/**
 * One page of a user's expenses plus MongoDB-computed totals for the whole
 * selected range.
 *
 * Response size is bounded by `query.limit` (capped in `lib/validation.ts`) and
 * by the length of the date range — never by how many expenses the account has
 * accumulated. That is the whole point of §G.4.
 */
export async function loadExpensePage(
  session: Session,
  query: RangeQuery
): Promise<ExpensePage> {
  const { page, limit } = query;
  const { owner, rangeFilter } = await expenseFilters(session, query);
  const filtered = Object.keys(rangeFilter).length > 0;
  const summaryPipeline: PipelineStage[] = [
    { $match: { ...owner, ...rangeFilter } },
    {
      $facet: {
        refunds: [
          { $group: { _id: null, amount: { $sum: { $divide: [{ $toDecimal: { $sum: "$refunds.cents" } }, 100] } } } },
        ],
        rangeTotal: [
          {
            $group: {
              _id: null,
              amount: { $sum: { $toDecimal: "$amount" } },
              count: { $sum: 1 },
            },
          },
        ],
        byType: [
          {
            $group: { _id: "$type", amount: { $sum: { $toDecimal: "$amount" } } },
          },
          { $sort: { amount: -1 } },
        ],
        byMode: [
          {
            $group: { _id: "$mode", amount: { $sum: { $toDecimal: "$amount" } } },
          },
          { $sort: { amount: -1 } },
        ],
        // One bucket per calendar day in UTC. Bounded by the length of the
        // requested range, not by the number of expenses in it — this is what
        // lets the analytics page draw daily/weekly/monthly/yearly series
        // without ever downloading a single expense row.
        byDay: [
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%d",
                  date: "$date",
                  timezone: "UTC",
                },
              },
              amount: { $sum: { $toDecimal: "$amount" } },
            },
          },
          { $sort: { _id: 1 } },
        ],
      },
    },
    { $set: { net: { $subtract: [
      { $ifNull: [{ $first: "$rangeTotal.amount" }, 0] },
      { $ifNull: [{ $first: "$refunds.amount" }, 0] },
    ] } } },
  ];

  const [rows, facetResult, allTime] = await Promise.all([
    Expense.find({ ...owner, ...rangeFilter })
      .sort({ date: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean() as Promise<LeanExpense[]>,
    Expense.aggregate(summaryPipeline) as Promise<ExpenseFacets[]>,
    filtered ? Expense.aggregate<FacetBucket>([
      { $match: owner },
      { $group: { _id: null, amount: { $sum: { $toDecimal: "$amount" } } } },
    ]) : null,
  ]);

  const facets: ExpenseFacets = facetResult[0] ?? {};
  const total = facets.rangeTotal?.[0]?.count ?? 0;

  return {
    expenses: toPlainRows(rows),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasMore: page * limit < total,
    },
    summary: {
      allTimeTotal: money((allTime ?? facets.rangeTotal)?.[0]?.amount),
      rangeTotal: money(facets.rangeTotal?.[0]?.amount),
      refundTotal: money(facets.refunds?.[0]?.amount),
      netRangeTotal: money(facets.net),
      byType: (facets.byType ?? []).map((bucket) => ({
        type: bucket._id ?? "unknown",
        amount: money(bucket.amount),
      })),
      byMode: (facets.byMode ?? []).map((bucket) => ({
        mode: bucket._id ?? "unknown",
        amount: money(bucket.amount),
      })),
      byDay: (facets.byDay ?? []).map((bucket) => ({
        date: bucket._id ?? "",
        amount: money(bucket.amount),
      })),
    },
  };
}

/**
 * The window both data pages open on: the last 30 days, inclusive, in UTC.
 *
 * Computed on the SERVER so the first render and the client's initial state
 * agree on the same instants. Deriving it independently in the browser (from
 * `new Date()`) would produce a slightly different range, which is both a
 * hydration hazard and an immediate redundant refetch.
 */
export function defaultDateRange(): {
  startDate: string;
  endDate: string;
  label: string;
} {
  const end = new Date();
  end.setUTCHours(23, 59, 59, 999);

  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 29);
  start.setUTCHours(0, 0, 0, 0);

  return {
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    label: "Last 30 Days",
  };
}
