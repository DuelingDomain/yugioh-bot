import { createCameraReportService } from "@yugidraft/shared/services";
import { getDb } from "../db";
import { ok, type SectionLoader } from "./section";

/** The 50 newest camera reports and the count of the last 24 hours. Owners only (sectionRoute checks). */
export const loadCameraReports: SectionLoader<"camera-reports"> = async ({ now }) => {
  const reports = createCameraReportService(getDb()).recent(50);
  return ok({ reports, lastDay: reports.filter(report => report.createdAt > now - 86_400_000).length }, now);
};
