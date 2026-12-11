import { duelCamAnalyticsResponse } from "@/lib/admin-console/duelcam";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return duelCamAnalyticsResponse(request);
}
