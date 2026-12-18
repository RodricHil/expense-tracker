import { connectDB } from "@/lib/mongodb";
import User from "@/models/User";
import { HttpError } from "@/lib/validation";

// One bounded counter per account and operation class, shared across instances.
export async function checkApiLimit(userId: string | undefined, bucket: "read" | "write" | "import") {
  if (!userId) return;
  await connectDB();
  const minute = Math.floor(Date.now() / 60000);
  const limit = { read: 120, write: 60, import: 5 }[bucket];
  const field = `apiLimits.${bucket}`;
  const result = await User.collection.updateOne({
    googleId: userId,
    $or: [{ [field + ".minute"]: { $ne: minute } }, { [field + ".count"]: { $lt: limit } }],
  }, [{ $set: { [field]: { minute, count: { $cond: [
    { $eq: ["$" + field + ".minute", minute] }, { $add: ["$" + field + ".count", 1] }, 1,
  ] } } } }]);
  if (!result.matchedCount) throw new HttpError(429, "Request limit reached. Try again next minute.");
}
