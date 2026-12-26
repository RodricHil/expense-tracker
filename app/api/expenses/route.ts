import { expenseCents } from "@/lib/money";
import { withCardTransaction } from "@/lib/card-transaction";
import { checkApiLimit } from "@/lib/api-limit";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import mongoose from "mongoose";
import { connectDB } from "@/lib/mongodb";
import ExpenseOption from "@/models/ExpenseOption";
import { EXPENSE_TYPES, refundSchema } from "@/lib/validation";
import Expense from "@/models/Expense";
import { loadExpensePage, ownerFilter, ownerId } from "@/lib/expenses";
import { ownsCard } from "@/lib/cards";
import {
  HttpError,
  expenseCreateSchema,
  expenseDeleteSchema,
  expenseUpdateSchema,
  handleRouteError,
  notFound,
  parseExpenseQuery,
  parseJsonBody,
  unauthorized,
} from "@/lib/validation";

/**
 * The four expense verbs.
 *
 * Every one of them authenticates first and then scopes the database operation
 * by `ownerFilter(session)` INSIDE the query filter — never by checking
 * ownership after a fetch. That is the §E "no IDOR" positive control, and
 * tests/expenses-route.test.ts is its regression gate.
 *
 * A card payment may reference one of the caller's saved cards by id. The id
 * is checked against the caller's own cards before the write, so an expense
 * can never point at somebody else's card.
 *
 * The read query itself lives in `lib/expenses.ts` because the dashboard and
 * analytics server components run the same one directly (§G.3).
 */

/** 400 unless `cardId` is absent or one of the caller's own saved cards. */
async function assertOwnCard(
  session: Parameters<typeof ownsCard>[0],
  cardId: string | null,
  rupayCredit = false
): Promise<void> {
  if (cardId && !(await ownsCard(session, cardId, rupayCredit))) {
    throw new HttpError(400, "Selected card was not found");
  }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");

    if (!session?.user?.email || !session.user.id) {
      return unauthorized();
    }

    // Validate before touching the database. Unknown keys (_id, createdAt,
    // updatedAt, userId, ...) are dropped by the schema, and the fields below
    // are destructured explicitly — the request body is never spread.
    const { date, description, quantity, mode, type, amount, cardId, ...details } =
      expenseCreateSchema.parse(await parseJsonBody(req));

    await connectDB();
    const write = async () => {
      await assertOwnCard(session, cardId, mode === "online" && details.onlineMethod === "upi" && details.upiSource === "rupay-credit");
      await assertCategory(session, type);

      const expense = await Expense.create({
        // Stable id: new rows never carry an email as their owner key.
        userId: ownerId(session),
        date,
        description,
        quantity: quantity ?? null,
        mode,
        cardId,
        type,
        ...details,
        amount: mongoose.Types.Decimal128.fromString(amount),
      });

      return Response.json({
        ...expense.toObject(),
        amount: parseFloat(expense.amount.toString()),
      });
    };
    return await (cardId ? withCardTransaction(session.user.id, write) : write());
  } catch (error) {
    return handleRouteError(error);
  }
}

/**
 * §G.4 — GET /api/expenses
 *
 * This handler used to take no input and return `Expense.find(owner)` in full:
 * every row a user had ever created, on every dashboard and analytics page
 * load. The browser then did the filtering and the aggregation, so the response
 * grew linearly with account age — a multi-year account downloaded thousands of
 * documents to draw one chart.
 *
 * It now returns AT MOST `limit` rows (hard cap: MAX_PAGE_SIZE) plus a
 * MongoDB-computed summary. `expenses[]` items are byte-for-byte what this
 * route always returned (all document fields, `amount` as a JSON number); they
 * now sit in an envelope alongside `pagination` and `summary`, because a single
 * page can no longer answer "total spent". Both callers
 * (app/dashboard/dashboardclient.tsx, app/analytics/analytics.tsx) read it.
 */
export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "read");

    if (!session?.user?.email || !session.user.id) {
      return unauthorized();
    }

    // Validated before it can reach `skip`, `limit` or a date filter.
    const query = parseExpenseQuery(req.url);

    return Response.json(await loadExpensePage(session, query));
  } catch (error) {
    return handleRouteError(error);
  }
}


export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");

    if (!session?.user?.email || !session.user.id) {
      return unauthorized();
    }

    // `id` is validated as a real ObjectId string, so a query operator such as
    // {"$ne": null} is rejected with a 400 before it reaches the filter.
    const { id } = expenseDeleteSchema.parse(await parseJsonBody(req));

    await connectDB();

    const expense = await Expense.findOneAndDelete({
      _id: id,
      ...ownerFilter(session), // ownership check, still enforced in the query
    });

    if (!expense) {
      return notFound();
    }

    return Response.json({ message: "Deleted successfully" });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");

    if (!session?.user?.email || !session.user.id) {
      return unauthorized();
    }

    const { id, date, description, quantity, mode, type, amount, cardId, ...details } =
      expenseUpdateSchema.parse(await parseJsonBody(req));

    await connectDB();
    const write = async () => {
      await assertOwnCard(session, cardId, mode === "online" && details.onlineMethod === "upi" && details.upiSource === "rupay-credit");
      await assertCategory(session, type, id);

      const updatedExpense = await Expense.findOneAndUpdate(
        {
          _id: id,
          $expr: { $lte: [{ $sum: "$refunds.cents" }, expenseCents(amount)] },
          ...ownerFilter(session), // ownership check, still enforced in the query
        },
        {
          date,
          description,
          quantity: quantity ?? null,
          mode,
          cardId,
          type,
          ...details,
          amount: mongoose.Types.Decimal128.fromString(amount),
        },
        { returnDocument: "after" }
      );

      if (!updatedExpense) {
        if (await Expense.exists({ _id: id, ...ownerFilter(session) })) {
          throw new HttpError(409, "Expense amount cannot be lower than recorded refunds.");
        }
        return notFound();
      }

      return Response.json({
        ...updatedExpense.toObject(),
        amount: parseFloat(updatedExpense.amount.toString()),
      });
    };
    return await (cardId ? withCardTransaction(session.user.id, write) : write());
  } catch (error) {
    return handleRouteError(error);
  }
}

async function assertCategory(session: Parameters<typeof ownerId>[0], type: string, expenseId?: string) {
  if ((EXPENSE_TYPES as readonly string[]).includes(type)) {
    if (expenseId && await Expense.exists({ _id: expenseId, ...ownerFilter(session), type })) return;
    throw new HttpError(400, "Create and select your own category in Categories first");
  }
  if (!await ExpenseOption.exists({ _id: type.slice(7), userId: ownerId(session), kind: "category", archived: { $ne: true } })) {
    if (expenseId && await Expense.exists({ _id: expenseId, ...ownerFilter(session), type })) return;
    throw new HttpError(400, "Selected category was not found");
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");
    if (!session?.user?.email || !session.user.id) return unauthorized();
    const input = refundSchema.parse(await parseJsonBody(req));
    await connectDB();
    const target = { _id: input.id, ...ownerFilter(session) };
    const withinPurchase = (delta: number) => ({
      $lte: [
        { $add: [{ $sum: "$refunds.cents" }, delta] },
        { $round: [{ $multiply: [{ $toDecimal: "$amount" }, 100] }, 0] },
      ],
    });
    if ("action" in input) {
      // Match the original entry atomically so stale forms cannot overwrite another edit.
      const { requestId: originalId } = input.previous;
      const filter = { ...target, refunds: { $elemMatch: {
        ...input.previous, requestId: originalId ?? { $exists: false },
      } } };
      const options = { returnDocument: "after" as const, runValidators: true };
      const updated = input.action === "remove"
        ? await Expense.findOneAndUpdate(filter, {
            $pull: { refunds: { _id: input.previous._id } },
            // Retain only the deduplication key so delayed retries cannot restore a removed refund.
            ...(originalId && { $addToSet: { removedRefundIds: originalId } }),
          }, options)
        : await Expense.findOneAndUpdate({
            ...filter, $expr: withinPurchase(expenseCents(input.amount) - input.previous.cents),
          }, { $set: {
            "refunds.$.cents": expenseCents(input.amount),
            "refunds.$.date": input.date,
            "refunds.$.source": input.source,
          } }, options);
      if (!updated) throw new HttpError(409, "Refund changed or amount exceeds the purchase. Refresh and try again.");
      return Response.json({ message: "Refund updated" });
    }
    const { requestId, id, amount, date, source } = input;
    const cents = expenseCents(amount);
    const updated = await Expense.findOneAndUpdate({
      ...target, removedRefundIds: { $ne: requestId }, "refunds.requestId": { $ne: requestId }, $expr: withinPurchase(cents),
    }, { $push: { refunds: { requestId, cents, date, source } } }, { returnDocument: "after", runValidators: true });
    if (!updated && !await Expense.exists({
      _id: id, ...ownerFilter(session), refunds: { $elemMatch: { requestId, cents, date, source } },
    })) throw new HttpError(400, "Check the remaining amount or start a new refund.");
    return Response.json({ message: "Refund recorded" });
  } catch (error) { return handleRouteError(error); }
}
