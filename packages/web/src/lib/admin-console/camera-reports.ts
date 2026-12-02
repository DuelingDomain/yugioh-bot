import { createCameraReportService } from "@yugidraft/shared/services";
import { getDb } from "../db";
import { ok, type SectionLoader } from "./section";

/** The 50 newest camera reports and the count of the last 24 hours. Owners only (sectionRoute checks). */
export const loadCameraReports: SectionLoader<"camera-reports"> = async ({ now }) => {
  const reports = createCameraReportService(getDb());
  return ok({ reports: reports.recent(50), lastDay: reports.countSince(now - 86_400_000) }, now);
};
