import { checkApiLimit } from "@/lib/api-limit";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/mongodb";
import Investment from "@/models/Investment";
import { investmentSchema, investmentUpdateSchema, investmentDeleteSchema, investmentQuerySchema, EMPTY_INVESTMENT_SUMMARY } from "@/lib/investments";
import { premiumSchedule } from "@/lib/premiums";
import { MAX_CENTS, premiumSchema } from "@/lib/investments";
import { HttpError, parseJsonBody, handleRouteError, unauthorized, notFound } from "@/lib/validation";
const PRIVATE = { "Cache-Control": "private, no-store" };
const fields = "name type status currency investedCents currentValueCents contributionCents frequency startDate maturityDate premiums __v";
const insurance = { $in: ["$type", ["health-insurance", "life-insurance"]] };
export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "read");
    if (!session?.user?.id) return unauthorized();
    const query = investmentQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));
    const escaped = query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const filter = { userId: session.user.id, currency: query.currency, ...(query.type ? { type: query.type } : {}), ...(query.status ? { status: query.status } : {}), ...(escaped ? { name: { $regex: escaped, $options: "i" } } : {}) };
    await connectDB();
    const [aggregate] = await Investment.aggregate([
      { $match: filter },
      { $facet: {
        count: [{ $count: "total" }],
        summary: [{ $group: { _id: null,
          investedCents: { $sum: { $cond: [insurance, 0, "$investedCents"] } },
          premiumsCents: { $sum: { $cond: [insurance, "$investedCents", 0] } },
          currentValueCents: { $sum: { $cond: [insurance, 0, { $ifNull: ["$currentValueCents", 0] }] } },
          valuedInvestedCents: { $sum: { $cond: [{ $and: [{ $not: [insurance] }, { $ne: ["$currentValueCents", null] }] }, "$investedCents", 0] } },
          valuedCount: { $sum: { $cond: [{ $and: [{ $not: [insurance] }, { $ne: ["$currentValueCents", null] }] }, 1, 0] } },
          investmentCount: { $sum: { $cond: [insurance, 0, 1] } }, insuranceCount: { $sum: { $cond: [insurance, 1, 0] } },
        } }],
      } },
    ]);
    const total = aggregate?.count?.[0]?.total ?? 0;
    const pages = Math.max(1, Math.ceil(total / 20));
    const page = Math.min(query.page, pages);
    const rows = await Investment.find(filter).select(fields).sort({ startDate: -1, _id: -1 }).skip((page - 1) * 20).limit(20).lean();
    const summary = { ...EMPTY_INVESTMENT_SUMMARY };
    for (const key of Object.keys(summary) as (keyof typeof summary)[]) summary[key] = aggregate?.summary?.[0]?.[key] ?? 0;
    return Response.json({ currency: query.currency, records: rows.map(({ _id, __v, ...row }) => ({ ...row, version: __v ?? 0, id: String(_id) })), total, page, pages, summary }, { headers: PRIVATE });
  } catch (error) { return handleRouteError(error); }
}
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");
    if (!session?.user?.id) return unauthorized();
    const record = investmentSchema.parse(await parseJsonBody(req));
    await connectDB();
    await Investment.create({ ...record, userId: session.user.id });
    return Response.json({ message: "Investment added" }, { status: 201, headers: PRIVATE });
  } catch (error) { return handleRouteError(error); }
}
export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");
    if (!session?.user?.id) return unauthorized();
    const { id, version, record } = investmentUpdateSchema.parse(await parseJsonBody(req));
    await connectDB();
    // A stale editor must never undo a payment. Keep the historical balance
    // and insurance type intact after the first confirmed premium.
    const updated = await Investment.findOneAndUpdate({
      _id: id, userId: session.user.id, currency: record.currency, __v: version,
      $or: [
        { "premiums.0": { $exists: false } },
        { type: record.type, investedCents: record.investedCents,
          ...(record.maturityDate && { "premiums.due": { $not: { $gte: record.maturityDate } } }),
          "premiums.paidOn": { $not: { $lt: record.startDate } },
        },
      ],
    }, { $set: record, $inc: { __v: 1 } }, { returnDocument: "after", runValidators: true });
    if (!updated) return notFound();
    return Response.json({ message: "Investment updated" }, { headers: PRIVATE });
  } catch (error) { return handleRouteError(error); }
}
export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");
    if (!session?.user?.id) return unauthorized();
    const { id, version } = investmentDeleteSchema.parse(await parseJsonBody(req));
    await connectDB();
    if (!await Investment.findOneAndDelete({ _id: id, userId: session.user.id, __v: version })) return notFound();
    return Response.json({ message: "Investment deleted" }, { headers: PRIVATE });
  } catch (error) { return handleRouteError(error); }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "write");
    if (!session?.user?.id) return unauthorized();
    const { id, version, currency, due, paidOn, amountCents } = premiumSchema.parse(await parseJsonBody(req));
    await connectDB();
    const filter = { _id: id, userId: session.user.id, currency, __v: version,
      status: "active", maturityDate: due, "premiums.due": { $ne: due } };
    const policy = await Investment.findOne(filter).select(fields).lean();
    if (!policy) throw new HttpError(409, "Record changed or unavailable. Refresh and check payment history.");
    const schedule = premiumSchedule(policy);
    if (!schedule || schedule.next > "2200-12-31") throw new HttpError(400, "Check the premium schedule.");
    // The latest possible local calendar date is UTC+14.
    const latest = new Date(Date.now() + 14 * 3600000).toISOString().slice(0, 10);
    if (paidOn < policy.startDate || paidOn > latest) throw new HttpError(400, "Check the payment date.");
    if (amountCents > MAX_CENTS - policy.investedCents) throw new HttpError(400, "Payment exceeds the maximum total.");
    const { next, anchor } = schedule;
    // Every investment write checks the same revision. A retry, competing
    // payment or intervening edit cannot apply to the following cycle.
    const result = await Investment.updateOne(filter, {
      $inc: { investedCents: amountCents, __v: 1 },
      $set: { maturityDate: next },
      $push: { premiums: { due, paidOn, amountCents, next, anchor } },
    }, { runValidators: true });
    if (!result.modifiedCount) throw new HttpError(409, "Record changed. Refresh and check payment history.");
    return Response.json({ next }, { headers: PRIVATE });
  } catch (error) { return handleRouteError(error); }
}
