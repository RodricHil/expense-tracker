import { checkApiLimit } from "@/lib/api-limit";
import { connectDB } from "@/lib/mongodb";
import User from "@/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { DEFAULT_CURRENCY, getPreferredCurrency } from "@/lib/preferences";
import {
  currencyUpdateSchema,
  handleRouteError,
  notFound,
  parseJsonBody,
  unauthorized,
} from "@/lib/validation";

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "read");
    if (!session?.user?.email || !session.user.id) {
      return unauthorized();
    }

    const currency = await getPreferredCurrency(session.user.id);

    if (!currency) {
      return notFound();
    }

    return Response.json({ currency });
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

    const { currency } = currencyUpdateSchema.parse(await parseJsonBody(req));

    await connectDB();
    const user = await User.findOneAndUpdate(
      { googleId: session.user.id },
      { preferredCurrency: currency },
      { returnDocument: "after" }
    ).lean();

    if (!user) {
      return notFound();
    }

    return Response.json({
      currency: user.preferredCurrency || DEFAULT_CURRENCY,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
