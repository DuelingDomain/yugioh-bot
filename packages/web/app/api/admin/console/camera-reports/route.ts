import { sectionRoute } from "@/lib/admin-console/section";
import { loadCameraReports } from "@/lib/admin-console/camera-reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = sectionRoute(loadCameraReports);
