"use client";

import { CAMERA_REPORT_REASON_LABEL } from "@/lib/remote/camera-safety";
import { Notice, SectionHead, Since, Tag, WatchLink } from "../parts";
import { useAdminSection } from "../use-admin-section";
import styles from "../admin-console.module.css";

/** Remote Duels camera reports, newest first. The Watch link opens the table while it is still live. */
export function CameraReports() {
  const snapshot = useAdminSection("camera-reports");
  const result = snapshot.result;
  return (
    <section aria-label="Camera reports">
      <SectionHead title="Camera reports" n={result?.state === "ok" ? `${result.data.lastDay} in 24 h` : undefined} />
      {!result ? <p className={styles.muted}>Loading</p> : result.state !== "ok"
        ? <Notice tone="warn" title="Camera reports are unavailable">{result.message}</Notice>
        : result.data.reports.length === 0 ? <div className={`${styles.empty} ${styles.emptySm}`}>No camera reports.</div>
        : result.data.reports.map(row => (
          <div className={styles.errRow} key={row.id}>
            <div className={styles.minw}>
              <div className={styles.p}>Seat {row.targetSeat + 1}: {row.targetName ?? "Deleted player"}{row.targetUserId ? ` (user ${row.targetUserId})` : ""}</div>
              <div className={styles.errM}><Tag tone={row.reason === "other" || row.reason === "not_game" ? "warn" : "crit"}>{CAMERA_REPORT_REASON_LABEL[row.reason]}</Tag>
                <span>by {row.reporterName ?? "Player"} (user {row.reporterUserId})</span><span><Since at={row.createdAt} suffix=" ago" /></span></div>
              {row.details ? <p className={styles.muted}>{row.details}</p> : null}
            </div>
            <WatchLink href={`/duels/remote/${encodeURIComponent(row.tableSlug)}`} label="Open" />
          </div>
        ))}
    </section>
  );
}
