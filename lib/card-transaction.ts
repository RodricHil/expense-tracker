import mongoose from "mongoose";
import User from "@/models/User";

// Propagate the transaction session to every Mongoose operation in the callback.
mongoose.set("transactionAsyncLocalStorage", true);

export function withCardTransaction<T>(userId: string, write: () => Promise<T>) {
  return mongoose.connection.transaction(async () => {
    // Serialize quota checks, deletions and referencing writes for one owner.
    // Concurrent transactions conflict here and retry with a fresh snapshot.
    const lock = await User.updateOne({ googleId: userId }, { $inc: { cardRevision: 1 } });
    if (!lock.matchedCount) throw new Error("Missing card owner");
    return write();
  });
}
