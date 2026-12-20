"use client";

import { CAMERA_REPORT_REASON_LABEL } from "@/lib/remote/camera-safety";
import { Notice, SectionHead, Since, Tag, WatchLink } from "../parts";
import { useAdminSection } from "../use-admin-section";
import styles from "../admin-console.module.css";

function formatDiagnostics(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

const DIAG_PRE_STYLE = {
  marginTop: 6,
  padding: "8px 10px",
  maxHeight: 200,
  overflow: "auto",
  fontSize: 11,
  lineHeight: 1.45,
  fontFamily: "var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  background: "var(--bg1, rgba(0,0,0,0.25))",
  border: "1px solid var(--line)",
  borderRadius: 6,
  whiteSpace: "pre-wrap" as const,
  wordBreak: "break-word" as const,
};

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
              {row.diagnosticsJson ? (
                <details style={{ marginTop: 6 }}>
                  <summary className={styles.muted} style={{ cursor: "pointer", fontSize: 12 }}>Diagnostics</summary>
                  <pre style={DIAG_PRE_STYLE}>{formatDiagnostics(row.diagnosticsJson)}</pre>
                </details>
              ) : null}
            </div>
            <WatchLink href={`/duels/remote/${encodeURIComponent(row.tableSlug)}`} label="Open" />
          </div>
        ))}
    </section>
  );
}
