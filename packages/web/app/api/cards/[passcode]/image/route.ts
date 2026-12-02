import { auth } from "@/lib/auth";
import { cardImageResponse } from "@/lib/card-image-response";

export const runtime = "nodejs";

/** Only a cache miss needs the member, to charge the upstream fetch to them. A cache hit must not pay for a session lookup. */
async function memberId(): Promise<number | undefined> {
  try {
    const session = await auth();
    return session ? Number(session.user.id) : undefined;
  } catch { return undefined; }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ passcode: string }> }
) {
  const { passcode } = await params;
  return cardImageResponse(request, passcode, memberId);
}
