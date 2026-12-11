"use client";

import { useEffect, useState, type ReactNode } from "react";
import { duration, plural } from "@/lib/admin-console/format";
import type { DuelCamAnalyticsData } from "@/lib/admin-console/duelcam";
import type { DuelRangePreset, LiveRemoteTable, SectionResult, StatsData } from "@/lib/admin-console/types";
import { HourBars, LineChart, type Series } from "../charts";
import { delta, isNewIssue, okData, shortDay, type Snapshots } from "../model";
import { Icon, Notice, SectionHead, Tag, useNow } from "../parts";
import styles from "../admin-console.module.css";
import { BridgeFeedback } from "./bridge-feedback";

const nf = (n: number | null | undefined) => (n == null ? "-" : n.toLocaleString("en-US"));
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%");

type InsightsTab = "all" | "duelcam" | "web" | "traffic";

function Trend({ label, value, sub, labels, series, area }: { label: string; value: ReactNode; sub: ReactNode; labels: string[]; series: Series[]; area?: boolean }) {
  return (
    <div className={styles.trend}>
      <div className={styles.trendLabel}>{label}</div>
      <div className={styles.trendNum}>{value}</div>
      <div className={styles.trendSub}>{sub}</div>
      <LineChart className={styles.chart} labels={labels} series={series} axis area={area} label={`${label} per day`} />
    </div>
  );
}

function Unavailable({ result, what }: { result: SectionResult<unknown> | null; what: string }) {
  if (!result) return <p className={styles.muted} style={{ marginTop: 14 }}>Loading</p>;
  if (result.state === "ok") return null;
  return <Notice tone={result.state === "error" ? "warn" : "info"} title={result.state === "error" ? `${what} did not answer` : `${what} is not set up`}>{result.message}</Notice>;
}

function useDuelCamData(range: DuelRangePreset, includeBots: boolean) {
  const [state, setState] = useState<{ url: string; data: DuelCamAnalyticsData | null; error: string | null }>({ url: "", data: null, error: null });
  const url = `/api/admin/console/duelcam?range=${range}${includeBots ? "&bots=1" : ""}`;
  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then((res) => res.json())
      .then((body: SectionResult<DuelCamAnalyticsData>) => {
        if (controller.signal.aborted) return;
        if (body.state === "ok") setState({ url, data: body.data, error: null });
        else setState({ url, data: null, error: body.message });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ url, data: null, error: "DuelCam analytics could not be loaded." });
      });
    return () => controller.abort();
  }, [url]);
  return { loading: state.url !== url, data: state.data, error: state.error };
}

function Trends({ stats }: { stats: StatsData }) {
  const labels = stats.days.map(shortDay);
  const signupDelta = stats.previous7Days ? delta(stats.last7Days.signups, stats.previous7Days.signups) : null;
  return (
    <div className={styles.trends}>
      <Trend label="Sign-ups" value={nf(stats.last7Days.signups)} labels={labels} area
        series={[{ name: "Sign-ups", color: "var(--s1)", values: stats.series.signups }]}
        sub={signupDelta ? <span><b data-dir={signupDelta.dir}>{signupDelta.text}</b> vs last week</span> : <span>Web &amp; Discord sign-ins</span>} />
      <Trend label="Active users" value={nf(stats.last7Days.activeUsers)} labels={labels} area
        series={[{ name: "Active users", color: "var(--s1)", values: stats.series.activeUsers }]}
        sub={<span>Web + Discord this week · {nf(stats.today.activeUsers)} today</span>} />
      <Trend label="Duels" value={nf(stats.last7Days.duelsStarted)} labels={labels}
        series={[{ name: "Started", color: "var(--s1)", values: stats.series.duelsStarted }, { name: "Finished", color: "var(--s2)", values: stats.series.duelsFinished }]}
        sub={<><span className={styles.key}><i style={{ background: "var(--s1)" }} />Started {nf(stats.last7Days.duelsStarted)}</span><span className={styles.key}><i style={{ background: "var(--s2)" }} />Finished {nf(stats.last7Days.duelsFinished)}</span></>} />
      <Trend label="Drafts" value={nf(stats.last7Days.draftsStarted)} labels={labels} area
        series={[{ name: "Drafts started", color: "var(--s1)", values: stats.series.draftsStarted }]}
        sub={<span>{nf(stats.last7Days.draftsCompleted)} completed</span>} />
    </div>
  );
}

function DuelCamDeepDive({ data, loading, error, liveTables, discordOnline, now }: {
  data: DuelCamAnalyticsData | null; loading: boolean; error: string | null;
  liveTables: LiveRemoteTable[]; discordOnline: number; now: number;
}) {
  if (error && !data) return <Notice tone="warn" title="DuelCam analytics unavailable">{error}</Notice>;
  if (!data) return <p className={styles.muted} style={{ marginTop: 18 }}>Loading DuelCam analytics…</p>;

  const { summary, funnel, modes, features, perHour, recentDiscordSignups } = data;
  const maxFunnel = Math.max(1, funnel.activityOpens);
  const maxHour = Math.max(1, ...perHour);
  const peakHour = Math.max(...perHour);
  const denom = Math.max(1, summary.activePlayersDiscord);

  const funnelSteps = [
    { label: "Activity opens", value: funnel.activityOpens, rate: "100%" },
    { label: "Lobbies created", value: funnel.lobbiesCreated, rate: pct(funnel.lobbiesCreated, funnel.activityOpens) },
    { label: "Duels started", value: funnel.duelsStarted, rate: pct(funnel.duelsStarted, funnel.lobbiesCreated) },
    { label: "Duels completed", value: funnel.duelsCompleted, rate: pct(funnel.duelsCompleted, funnel.duelsStarted) },
  ];

  const telemetryRows = [
    { label: "Auto-detect enabled", value: features.autodetectUsers, share: pct(features.autodetectUsers, denom) },
    { label: "Remembered PC webcams", value: features.rememberedWebcams, share: pct(features.rememberedWebcams, denom) },
    { label: "Webcam companion", value: features.webcamCompanionUsers, share: pct(features.webcamCompanionUsers, denom) },
    { label: "Phone companion", value: features.phoneCompanionUsers, share: pct(features.phoneCompanionUsers, denom) },
    { label: "PiP popout used", value: features.pipUsers, share: pct(features.pipUsers, denom) },
  ];

  return (
    <div className={styles.studioGrid} data-loading={loading ? "1" : undefined}>
      <div className={styles.studioMain}>
        <div className={styles.studioKpis}>
          <div className={styles.studioCard}>
            <span className={styles.studioLbl}>DuelCam players</span>
            <b className={styles.studioVal}>{nf(summary.activePlayersDiscord)}</b>
            <small className={styles.studioSub}>{nf(summary.discordSignups)} new Discord-only</small>
          </div>
          <div className={styles.studioCard}>
            <span className={styles.studioLbl}>Discord servers</span>
            <b className={styles.studioVal}>{nf(summary.uniqueDiscordServers)}</b>
            <small className={styles.studioSub}>{nf(summary.activityOpens)} Activity opens</small>
          </div>
          <div className={styles.studioCard}>
            <span className={styles.studioLbl}>DuelCam duels</span>
            <b className={styles.studioVal}>{nf(summary.duelcamDuels)}</b>
            <small className={styles.studioSub}>{nf(modes.oneVsOne)} 1v1 · {nf(modes.multi)} multi</small>
          </div>
          <div className={styles.studioCard}>
            <span className={styles.studioLbl}>Solo demos</span>
            <b className={styles.studioVal}>{nf(summary.duelcamSolo)}</b>
            <small className={styles.studioSub}>Launched in Discord</small>
          </div>
        </div>

        <div className={styles.studioPanel}>
          <div className={styles.studioPanelH}>
            <h3>Activity launch → duel completion funnel</h3>
            <span>{pct(funnel.duelsCompleted, funnel.activityOpens)} end-to-end</span>
          </div>
          <div className={styles.funnelList}>
            {funnelSteps.map((step) => (
              <div key={step.label} className={styles.funnelRow}>
                <div className={styles.funnelMeta}>
                  <span>{step.label}</span>
                  <b>{nf(step.value)} <small>({step.rate})</small></b>
                </div>
                <div className={styles.funnelTrack}>
                  <span style={{ width: `${Math.max(step.value > 0 ? 4 : 0, (step.value / maxFunnel) * 100)}%` }} />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className={styles.studioTwo}>
          <div className={styles.studioPanel}>
            <div className={styles.studioPanelH}>
              <h3>Busiest hours (ET)</h3>
              <span>{nf(summary.duelcamDuels + summary.duelcamSolo)} starts</span>
            </div>
            <div className={styles.hours} role="img" aria-label="DuelCam starts by hour Eastern time">
              {perHour.map((n, h) => (
                <span key={h} className={styles.hourCol} title={`${h}:00 ET · ${n} starts`}>
                  <i data-peak={n > 0 && n === peakHour ? "1" : undefined} style={{ height: `${Math.max(n > 0 ? 8 : 2, (n / maxHour) * 100)}%`, background: "var(--discord)" }} />
                </span>
              ))}
            </div>
            <div className={styles.hourAxis}><span>12 AM</span><span>6 AM</span><span>12 PM</span><span>6 PM</span><span>11 PM</span></div>
          </div>

          <div className={styles.studioPanel}>
            <div className={styles.studioPanelH}>
              <h3>DuelCam feature telemetry</h3>
              <span>Unique players</span>
            </div>
            <div className={styles.teleList}>
              {telemetryRows.map((row) => (
                <div key={row.label} className={styles.teleRow}>
                  <div className={styles.teleTop}><span>{row.label}</span><b>{nf(row.value)} <small>{row.share}</small></b></div>
                  <div className={styles.hb}><span style={{ width: `${Math.min(100, (row.value / denom) * 100)}%`, background: "var(--discord)" }} /></div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <aside className={styles.studioRail}>
        <div className={styles.studioPanel}>
          <div className={styles.studioPanelH}>
            <h3><span className={styles.pulse} style={{ marginRight: 8 }} />Live in Discord now</h3>
            <span>{plural(discordOnline, "player", "players")}</span>
          </div>
          {liveTables.length === 0 ? (
            <p className={styles.muted} style={{ fontSize: 13.5, marginTop: 10 }}>No active Discord DuelCam tables right now.</p>
          ) : (
            <ul className={styles.railList}>
              {liveTables.slice(0, 6).map((t) => (
                <li key={t.slug} className={styles.railRow}>
                  <div>
                    <b>{t.solo ? "Solo demo" : t.seatCount > 2 ? `${t.seatCount}-way DuelCam` : "1v1 DuelCam"}</b>
                    <small>{t.seats.map((seat) => seat.name).join(" vs ") || "Waiting for players"}</small>
                  </div>
                  <div className={styles.railRight}>
                    <Tag tone={t.status === "active" ? "gold" : undefined}>{t.status === "active" ? "Live" : "Lobby"}</Tag>
                    <small>{duration(now - (t.startedAt ?? t.createdAt))}</small>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className={styles.studioPanel}>
          <div className={styles.studioPanelH}>
            <h3>Recent Discord sign-ups</h3>
            <span>{nf(summary.discordSignups)} in range</span>
          </div>
          {recentDiscordSignups.length === 0 ? (
            <p className={styles.muted} style={{ fontSize: 13.5, marginTop: 10 }}>No Discord-only accounts yet.</p>
          ) : (
            <ul className={styles.railList}>
              {recentDiscordSignups.map((u) => (
                <li key={u.userId} className={styles.railRow}>
                  <b>{u.name}</b>
                  <small>{duration(Math.max(0, now - u.joinedAt))} ago</small>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className={styles.studioPanel}>
          <div className={styles.studioPanelH}>
            <h3>Camera safety</h3>
            <Tag tone={summary.cameraReports > 0 ? "warn" : undefined}>{summary.cameraReports === 0 ? "Clear" : `${summary.cameraReports} reports`}</Tag>
          </div>
          <p className={styles.muted} style={{ fontSize: 13, marginTop: 8 }}>
            {plural(summary.cameraReports, "camera report", "camera reports")} filed in this range. Full review queue is in Duels.
          </p>
        </div>
      </aside>
    </div>
  );
}

export function InsightsView({ s }: { s: Snapshots }) {
  const now = useNow();
  const [tab, setTab] = useState<InsightsTab>("duelcam");
  const [range, setRange] = useState<DuelRangePreset>("7d");
  const [includeBots, setIncludeBots] = useState(false);

  const stats = okData(s.stats);
  const errors = okData(s.errors);
  const usage = okData(s.usage);
  const live = okData(s.live);
  const online = okData(s.online);
  const duelcam = useDuelCamData(range, includeBots);

  const fresh = errors?.issues.filter((issue) => isNewIssue(issue, now)).length ?? 0;
  const pages = usage?.topPages ?? [];
  const maxPage = Math.max(1, ...pages.map((p) => p.views));
  const views7d = usage?.pageviews7d ?? null;
  const liveDiscordTables = (live?.remoteTables ?? []).filter((t) => t.source === "discord_activity");
  const discordOnline = (online?.users ?? []).filter((u) => u.label.startsWith("DuelCam")).length;
  const perDayLabels = (duelcam.data?.perDay ?? []).map((d) => shortDay(d.day));

  return (
    <>
      <div className={styles.studioTop}>
        <div className={styles.subTabs} role="tablist" aria-label="Insights views">
          <button type="button" role="tab" aria-selected={tab === "all"} className={styles.subTab} onClick={() => setTab("all")}>All Platform</button>
          <button type="button" role="tab" aria-selected={tab === "duelcam"} className={styles.subTab} onClick={() => setTab("duelcam")}>
            DuelCam (Discord){liveDiscordTables.length > 0 ? <span className={styles.subBadge}>{liveDiscordTables.length}</span> : null}
          </button>
          <button type="button" role="tab" aria-selected={tab === "web"} className={styles.subTab} onClick={() => setTab("web")}>Web &amp; Engine</button>
          <button type="button" role="tab" aria-selected={tab === "traffic"} className={styles.subTab} onClick={() => setTab("traffic")}>
            Traffic &amp; Errors{fresh > 0 ? <span className={styles.subBadgeCrit}>{fresh}</span> : null}
          </button>
        </div>
        <div className={styles.studioControls}>
          <div className={styles.seg} role="group" aria-label="Date range">
            {(["today", "7d", "30d"] as const).map((preset) => (
              <button key={preset} type="button" aria-pressed={range === preset} onClick={() => setRange(preset)}>
                {preset === "today" ? "Today" : preset}
              </button>
            ))}
          </div>
          <label className={styles.dsToggle}>
            <input type="checkbox" checked={includeBots} onChange={(e) => setIncludeBots(e.target.checked)} />
            <span>Include bots</span>
          </label>
        </div>
      </div>

      {tab === "duelcam" ? (
        <DuelCamDeepDive data={duelcam.data} loading={duelcam.loading} error={duelcam.error} liveTables={liveDiscordTables} discordOnline={discordOnline} now={now} />
      ) : null}

      {tab === "all" ? (
        <>
          {duelcam.data ? (
            <div className={styles.studioKpis} style={{ marginBottom: 28 }}>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Active players ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.activePlayersDiscord + duelcam.data.summary.activePlayersWeb)}</b>
                <small className={styles.studioSub}>{nf(duelcam.data.summary.activePlayersDiscord)} Discord · {nf(duelcam.data.summary.activePlayersWeb)} Web</small>
              </div>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Duels played ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.duelcamDuels + duelcam.data.summary.duelcamSolo + duelcam.data.summary.webRemoteDuels + duelcam.data.summary.engineDuels)}</b>
                <small className={styles.studioSub}>{nf(duelcam.data.summary.duelcamDuels + duelcam.data.summary.duelcamSolo)} DuelCam · {nf(duelcam.data.summary.engineDuels)} Engine · {nf(duelcam.data.summary.webRemoteDuels)} Web Remote</small>
              </div>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>New sign-ups ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.discordSignups + duelcam.data.summary.webSignups)}</b>
                <small className={styles.studioSub}>{nf(duelcam.data.summary.discordSignups)} Discord · {nf(duelcam.data.summary.webSignups)} Web</small>
              </div>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Discord servers ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.uniqueDiscordServers)}</b>
                <small className={styles.studioSub}>{nf(duelcam.data.summary.activityOpens)} Activity opens</small>
              </div>
            </div>
          ) : null}

          {duelcam.data && duelcam.data.perDay.length > 1 ? (
            <div className={styles.studioPanel} style={{ marginBottom: 32 }}>
              <div className={styles.studioPanelH}>
                <h3>Platform split: Discord DuelCam vs Engine &amp; Web Remote ({range}, ET)</h3>
                <span>
                  <span className={styles.key}><i style={{ background: "var(--discord)" }} />DuelCam</span>
                  <span className={styles.key}><i style={{ background: "var(--s1)" }} />Engine</span>
                  <span className={styles.key}><i style={{ background: "var(--s3)" }} />Web Remote</span>
                </span>
              </div>
              <LineChart className={styles.chart} labels={perDayLabels} axis label="Daily duels by platform"
                series={[
                  { name: "Discord DuelCam", color: "var(--discord)", values: duelcam.data.perDay.map((d) => d.duelcam) },
                  { name: "Engine", color: "var(--s1)", values: duelcam.data.perDay.map((d) => d.engine) },
                  { name: "Web Remote", color: "var(--s3)", values: duelcam.data.perDay.map((d) => d.webRemote) },
                ]} />
            </div>
          ) : null}

          <SectionHead title="7-day SQLite trends" n="ET · all channels" flush />
          {stats ? <Trends stats={stats} /> : <Unavailable result={s.stats.result} what="Stats" />}
        </>
      ) : null}

      {tab === "web" ? (
        <>
          {duelcam.data ? (
            <div className={styles.studioKpis} style={{ marginBottom: 28 }}>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Engine duels ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.engineDuels)}</b>
                <small className={styles.studioSub}>{includeBots ? "Bots included" : "Bots hidden"}</small>
              </div>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Web remote duels ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.webRemoteDuels)}</b>
                <small className={styles.studioSub}>Outside Discord</small>
              </div>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Web sign-ups ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.webSignups)}</b>
                <small className={styles.studioSub}>Clerk web accounts</small>
              </div>
              <div className={styles.studioCard}>
                <span className={styles.studioLbl}>Web active players ({range})</span>
                <b className={styles.studioVal}>{nf(duelcam.data.summary.activePlayersWeb)}</b>
                <small className={styles.studioSub}>Distinct web users</small>
              </div>
            </div>
          ) : null}
          {stats ? <Trends stats={stats} /> : <Unavailable result={s.stats.result} what="Stats" />}
          <BridgeFeedback />
        </>
      ) : null}

      {tab === "traffic" ? (
        <div className={styles.insSplit} style={{ marginTop: 12 }}>
          <div>
            <SectionHead title="Errors" n="Sentry · 24 h" flush
              aside={errors?.dashboardUrl ? <a className={styles.link} href={errors.dashboardUrl} target="_blank" rel="noreferrer">Open Sentry <Icon name="ext" /></a> : null} />
            {errors ? (
              <>
                <div className={styles.bigInline}>
                  <b>{nf(errors.last24h)}</b>
                  <span>events · {plural(errors.issues.length, "issue", "issues")}{fresh ? <> · <span style={{ color: "var(--crit)" }}>{fresh} new</span></> : null}</span>
                </div>
                {errors.issues.length === 0 ? <div className={`${styles.empty} ${styles.emptySm}`}>No unresolved issue had an event in the last 24 hours.</div> : errors.issues.map((issue) => {
                  const isNew = isNewIssue(issue, now);
                  return (
                    <div key={issue.id} className={styles.errRow}>
                      <div className={styles.minw}>
                        <a className={styles.errT} href={issue.url} target="_blank" rel="noreferrer" title={issue.title}>{issue.title}</a>
                        <div className={styles.errM}>
                          {issue.project ? <Tag>{issue.project}</Tag> : null}
                          {isNew ? <Tag tone="crit">New</Tag> : null}
                          {issue.level && issue.level !== "error" ? <Tag tone="warn">{issue.level}</Tag> : null}
                          {issue.users ? <span>{plural(issue.users, "person", "people")}</span> : null}
                          {issue.culprit ? <span title={issue.culprit}>{issue.culprit}</span> : null}
                        </div>
                      </div>
                      {issue.hourly ? <HourBars values={issue.hourly} color={isNew ? "var(--crit)" : "var(--t3)"} label={`Events per hour for ${issue.title}`} /> : <span />}
                      <div className={styles.errN}><b>{nf(issue.count)}</b><small>events</small></div>
                    </div>
                  );
                })}
              </>
            ) : <Unavailable result={s.errors.result} what="Sentry" />}
          </div>
          <div>
            <SectionHead title="Usage" n="PostHog · 7 days" flush
              aside={usage?.dashboardUrl ? <a className={styles.link} href={usage.dashboardUrl} target="_blank" rel="noreferrer">Open PostHog <Icon name="ext" /></a> : null} />
            {usage ? (
              <>
                <div className={styles.uNums}>
                  <div><small>Visitors (7d)</small><b>{nf(usage.wau)}</b></div>
                  <div><small>Page views (7d)</small><b>{nf(views7d)}</b></div>
                  <div><small>Today (DAU)</small><b>{nf(usage.dau)}</b></div>
                  {usage.pageviewsToday != null ? <div><small>Views today</small><b>{nf(usage.pageviewsToday)}</b></div> : null}
                </div>
                {usage.dauSeries && usage.dauSeries.length > 1 ? (
                  <div style={{ margin: "16px 0 22px" }}>
                    <LineChart className={styles.chart} labels={usage.dauSeries.map((_, i) => stats?.days[i] ? shortDay(stats.days[i]) : `D${i + 1}`)} area axis
                      series={[{ name: "Daily visitors", color: "var(--s1)", values: usage.dauSeries }]}
                      label="Daily visitors (PostHog, 7 days)" />
                  </div>
                ) : null}
                <div className={styles.pagesH}><span>Top pages (incl. /discord &amp; /remote)</span><span>Views</span></div>
                {pages.length === 0 ? <div className={`${styles.empty} ${styles.emptySm}`}>No page views yet.</div> : pages.map((page) => (
                  <div key={page.path} className={styles.pageRow} title={`${page.path} · ${nf(page.views)} views${views7d ? ` · ${Math.round((page.views / views7d) * 100)}% of all` : ""}`}>
                    <div className={styles.minw}><div className={styles.p}>{page.path}</div><div className={styles.hb}><span style={{ width: `${(page.views / maxPage) * 100}%` }} /></div></div>
                    <div className={styles.v}>{nf(page.views)}</div>
                  </div>
                ))}
              </>
            ) : <Unavailable result={s.usage.result} what="PostHog" />}
          </div>
        </div>
      ) : null}
    </>
  );
}
