import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkApiLimit } from "@/lib/api-limit";
import { loadComparison } from "@/lib/expenses";
import { inclusiveDays } from "@/lib/format";
import { handleRouteError, HttpError, parseExpenseQuery, unauthorized } from "@/lib/validation";

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    await checkApiLimit(session?.user?.id, "read");
    if (!session?.user?.email || !session.user.id) return unauthorized();
    const query = parseExpenseQuery(req.url);
    const { from, to } = query;
    if (!from || !to || from > to || inclusiveDays(from, to) > 731) {
      throw new HttpError(400, "Select up to two calendar years.");
    }
    return Response.json(await loadComparison(session, query), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) { return handleRouteError(error); }
}
