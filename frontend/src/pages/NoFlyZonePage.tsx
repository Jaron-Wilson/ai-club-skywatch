// NO-FLY-ZONE TEAM page: a live airspace-incursion console.
//
//   - Map: the 16 zones the live detector loads (public/airspace/*.geojson),
//     colored by type, plus one marker per incursion episode. Dashed outline =
//     part-time (scheduled / NOTAM) zone; solid = always active.
//   - Filters: time window, severity, zone type, ongoing-only, and a search box
//     (aircraft hex, zone, severity or demo scenario).
//   - Side panel: the selected incursion's explanation, or the selected zone's
//     details, or a searchable list of zones ranked by incursion count.
//   - Demo walkthrough: when the rows came from the demo loader, the scenarios
//     in presenter order with the narrative to read aloud.
//   - Table: every incursion in the window; click a row (or Enter) to fly to it.
//     On phones the rows stack as cards.
//
// Data refreshes on the app-wide interval (config.refreshIntervalMs).
// Helpers live in ./nfz/; styles in ./nfz/nfz.css (scoped under .nfz).
import { Fragment, Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import * as L from "leaflet";
import { config } from "../config";
import { useNoFlyZoneDetections } from "../api/hooks";
import type { Detection } from "../api/types";
import { MapView } from "../map/MapView";
import { SeverityBadge } from "../components/SeverityBadge";
import { EmptyState } from "../components/EmptyState";
import { FlyTo, IncursionLayer, ZoneLayer } from "./nfz/NfzMapLayers";
// MapLibre is ~800 kB, so the 3D view loads only when it's first opened.
const Nfz3DMap = lazy(() => import("./nfz/Nfz3DMap").then((m) => ({ default: m.Nfz3DMap })));
import {
  ZONE_TYPES,
  durationSeconds,
  fmtAgo,
  fmtAltBand,
  fmtDuration,
  isOngoing,
  matchesQuery,
  meta,
  shortEntity,
  useAirspace,
  zoneColor,
  zoneIdOf,
  zoneMatchesQuery,
  zoneNameOf,
  zoneTypeOf,
  type ZoneFeature,
} from "./nfz/zones";
import {
  confidencePhrase,
  demoScenario,
  evidenceRefs,
  lineageOf,
  ruleName,
  rulesVersion,
} from "./nfz/evidence";
import { NfzHealth } from "./nfz/NfzHealth";
import { TrackSketch } from "./nfz/TrackSketch";
import "./nfz/nfz.css";

const WINDOWS = [
  { hours: 1, label: "1h" },
  { hours: 6, label: "6h" },
  { hours: 24, label: "24h" },
  { hours: 72, label: "3d" },
  { hours: 168, label: "7d" },
];

const SEVERITIES = ["critical", "high", "medium", "low", "info"];
const SEV_RANK: Record<string, number> = Object.fromEntries(
  SEVERITIES.map((s, i) => [s, SEVERITIES.length - i]),
);
const sevRank = (d: Detection) => SEV_RANK[String(d.severity).toLowerCase()] ?? 0;

function toggle<T>(set: Set<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export function NoFlyZonePage() {
  const [windowHours, setWindowHours] = useState(24);
  const [severities, setSeverities] = useState<Set<string>>(new Set());
  const [zoneTypes, setZoneTypes] = useState<Set<string>>(new Set());
  const [ongoingOnly, setOngoingOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [showAircraft, setShowAircraft] = useState(true);
  const [view, setView] = useState<"2d" | "3d">("3d");
  const [selectedZone, setSelectedZone] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [flyTarget, setFlyTarget] = useState<L.LatLngExpression | L.LatLngBounds | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [now, setNow] = useState(Date.now());
  const sideRef = useRef<HTMLElement | null>(null);

  const { data, loading, error, reload } = useNoFlyZoneDetections({
    since_hours: windowHours,
    limit: 2000,
  });
  const { zones, error: zoneError } = useAirspace();

  // Live refresh on the shared interval; also ticks "now" for ongoing durations.
  useEffect(() => {
    const id = window.setInterval(() => {
      reload();
      setNow(Date.now());
    }, config.refreshIntervalMs);
    return () => window.clearInterval(id);
  }, [reload]);
  useEffect(() => {
    if (data) setLastUpdated(new Date());
  }, [data]);

  const all = data ?? [];

  // Everything except the zone selection — zone counts on the map/list use this
  // so picking a zone doesn't zero out every other zone.
  const filtered = useMemo(
    () =>
      all.filter(
        (d) =>
          (!severities.size || severities.has(String(d.severity).toLowerCase())) &&
          (!zoneTypes.size || zoneTypes.has(zoneTypeOf(d))) &&
          (!ongoingOnly || isOngoing(d)) &&
          matchesQuery(d, query),
      ),
    [all, severities, zoneTypes, ongoingOnly, query],
  );

  const visible = useMemo(
    () =>
      (selectedZone ? filtered.filter((d) => zoneIdOf(d) === selectedZone) : filtered)
        .slice()
        .sort(
          (a, b) =>
            Number(isOngoing(b)) - Number(isOngoing(a)) ||
            sevRank(b) - sevRank(a) ||
            Date.parse(b.temporal_bounds_end ?? b.last_detected_at) -
              Date.parse(a.temporal_bounds_end ?? a.last_detected_at),
        ),
    [filtered, selectedZone],
  );

  const hitCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of filtered) m.set(zoneIdOf(d), (m.get(zoneIdOf(d)) ?? 0) + 1);
    return m;
  }, [filtered]);

  const stats = useMemo(() => {
    const longest = Math.max(0, ...visible.map((d) => durationSeconds(d, now) ?? 0));
    return {
      ongoing: visible.filter(isOngoing).length,
      total: visible.length,
      aircraft: new Set(visible.map((d) => d.entity_id)).size,
      zones: new Set(visible.map(zoneIdOf)).size,
      severe: visible.filter((d) => sevRank(d) >= SEV_RANK.high).length,
      longest,
    };
  }, [visible, now]);

  const zoneById = useMemo(
    () => new Map(zones.map((z) => [z.properties.zone_id, z])),
    [zones],
  );
  const selected = visible.find((d) => d.detection_id === selectedId) ?? null;
  const firstLoad = loading && !data;
  // With no response yet every count would read 0, which looks like a quiet
  // sky: show a placeholder while loading and "n/a" when the API is down.
  const kpi = (v: string | number) => (data ? v : firstLoad ? "…" : "n/a");
  const demoRows = useMemo(() => all.filter((d) => demoScenario(d) !== null), [all]);

  // On a phone the detail panel sits below the map; bring it into view when an
  // incursion is picked from the table or the map, or the click looks like it
  // did nothing.
  useEffect(() => {
    if (!selectedId || !sideRef.current) return;
    if (window.matchMedia("(max-width: 900px)").matches) {
      sideRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [selectedId]);

  const selectZone = (zoneId: string | null) => {
    setSelectedZone(zoneId);
    setSelectedId(null);
    const z = zoneId ? zoneById.get(zoneId) : null;
    if (z) setFlyTarget(L.geoJSON(z as unknown as GeoJSON.Feature).getBounds());
  };

  const selectIncursion = (id: string) => {
    setSelectedId(id);
    const d = all.find((x) => x.detection_id === id);
    if (d && typeof d.latitude === "number" && typeof d.longitude === "number") {
      setFlyTarget([d.latitude, d.longitude]);
    }
  };

  const clearFilters = () => {
    setSeverities(new Set());
    setZoneTypes(new Set());
    setOngoingOnly(false);
    setQuery("");
    setSelectedZone(null);
    setSelectedId(null);
  };
  const anyFilter =
    severities.size > 0 ||
    zoneTypes.size > 0 ||
    ongoingOnly ||
    query.trim() !== "" ||
    selectedZone !== null;

  return (
    <div className="nfz">
      <header className="nfz-head">
        <div>
          <p className="nfz-eyebrow">
            SkyWatch <span aria-hidden="true">/</span> SENTINEL air domain
            <span className="nfz-eyebrow-by">LU AI Club with Xenith Solutions</span>
          </p>
          <h1>
            No-fly zone monitor
            {demoRows.length > 0 && (
              <span
                className="nfz-demo-tag"
                title="These rows were written by the demo loader (scripts/add_no_fly_zone_detections.py), not the live runner"
              >
                Demo data
              </span>
            )}
          </h1>
          <p className="nfz-sub">
            Aircraft entering prohibited, restricted and special-use airspace around KLYH
          </p>
        </div>
        <div className="nfz-live" role="status" aria-live="polite">
          <span className={`nfz-dot ${error ? "bad" : ""}`} aria-hidden="true" />
          {error
            ? lastUpdated
              ? `Offline, showing data from ${lastUpdated.toLocaleTimeString()}`
              : "Offline"
            : lastUpdated
              ? `Updated ${lastUpdated.toLocaleTimeString()}`
              : "Loading…"}
          <button className="btn ghost" onClick={reload} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      <NfzHealth />

      {error && (
        <EmptyState
          kind="error"
          message={`Couldn't load incursions (${error}). Check that the API is running, then press Refresh.${data ? " Showing the last data received." : ""}`}
        />
      )}
      {zoneError && (
        <EmptyState kind="error" message={`Couldn't load airspace polygons: ${zoneError}`} />
      )}

      <section className="nfz-kpis">
        <Kpi label="Ongoing now" value={kpi(stats.ongoing)} alert={stats.ongoing > 0} />
        <Kpi label="Incursions" value={kpi(stats.total)} />
        <Kpi label="Aircraft" value={kpi(stats.aircraft)} />
        <Kpi label="Zones breached" value={kpi(stats.zones)} />
        <Kpi label="High / critical" value={kpi(stats.severe)} alert={stats.severe > 0} />
        <Kpi label="Longest dwell" value={kpi(fmtDuration(stats.longest || null))} />
      </section>

      <section className="nfz-filters">
        <div className="nfz-seg" role="group" aria-label="Map view">
          <button
            className={view === "2d" ? "on" : ""}
            aria-pressed={view === "2d"}
            onClick={() => setView("2d")}
          >
            2D map
          </button>
          <button
            className={view === "3d" ? "on" : ""}
            aria-pressed={view === "3d"}
            onClick={() => setView("3d")}
          >
            3D airspace
          </button>
        </div>
        <div className="nfz-seg" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button
              key={w.hours}
              className={windowHours === w.hours ? "on" : ""}
              aria-pressed={windowHours === w.hours}
              onClick={() => setWindowHours(w.hours)}
            >
              {w.label}
            </button>
          ))}
        </div>

        <div className="nfz-chips" role="group" aria-label="Severity">
          <span className="nfz-group-label" aria-hidden="true">Severity</span>
          {SEVERITIES.map((s) => (
            <button
              key={s}
              className={`nfz-chip ${severities.has(s) ? "on" : ""}`}
              aria-pressed={severities.has(s)}
              style={{ ["--chip" as string]: `var(--sev-${s})` }}
              onClick={() => setSeverities((cur) => toggle(cur, s))}
            >
              {s}
            </button>
          ))}
        </div>

        <div className="nfz-chips" role="group" aria-label="Zone type">
          <span className="nfz-group-label" aria-hidden="true">Zone</span>
          {ZONE_TYPES.map((z) => (
            <button
              key={z.type}
              className={`nfz-chip ${zoneTypes.has(z.type) ? "on" : ""}`}
              aria-pressed={zoneTypes.has(z.type)}
              style={{ ["--chip" as string]: z.color }}
              onClick={() => setZoneTypes((cur) => toggle(cur, z.type))}
            >
              {z.label}
            </button>
          ))}
        </div>

        <label className="nfz-check">
          <input
            type="checkbox"
            checked={ongoingOnly}
            onChange={(e) => setOngoingOnly(e.target.checked)}
          />
          Ongoing only
        </label>
        <label className="nfz-check">
          <input
            type="checkbox"
            checked={showAircraft}
            onChange={(e) => setShowAircraft(e.target.checked)}
          />
          Live aircraft
        </label>
        {anyFilter && (
          <button className="nfz-link" onClick={clearFilters}>
            Clear filters
          </button>
        )}
      </section>

      <section className="nfz-main">
        {view === "3d" ? (
          <div className="nfz-map">
            <Suspense fallback={<div className="nfz-3d-loading">Loading 3D view…</div>}>
              <Nfz3DMap
                zones={zones}
                detections={visible}
                showAircraft={showAircraft}
                selectedZone={selectedZone}
                selectedId={selectedId}
                onSelectZone={selectZone}
                onSelect={selectIncursion}
              />
            </Suspense>
          </div>
        ) : (
        <div className="nfz-map">
          <MapView showAircraft={showAircraft}>
            <ZoneLayer
              zones={zones}
              hitCounts={hitCounts}
              selectedZone={selectedZone}
              onSelectZone={selectZone}
            />
            <IncursionLayer
              detections={visible}
              selectedId={selectedId}
              onSelect={selectIncursion}
            />
            <FlyTo target={flyTarget} />
          </MapView>
          <div className="nfz-legend">
            {ZONE_TYPES.filter((z) => zones.some((f) => f.properties.zone_type === z.type)).map(
              (z) => (
                <span key={z.type}>
                  <i style={{ background: z.color }} />
                  {z.label}
                </span>
              ),
            )}
            <span className="nfz-legend-note">dashed = part-time zone</span>
          </div>
        </div>
        )}

        <aside className="nfz-side" ref={sideRef} aria-label="Details">
          {selected ? (
            <IncursionDetail
              d={selected}
              zone={zoneById.get(zoneIdOf(selected))}
              now={now}
              onClose={() => setSelectedId(null)}
            />
          ) : selectedZone ? (
            <ZoneDetail
              zoneId={selectedZone}
              zone={zoneById.get(selectedZone)}
              count={hitCounts.get(selectedZone) ?? 0}
              onClose={() => selectZone(null)}
            />
          ) : (
            <ZoneList
              zones={zones}
              hitCounts={hitCounts}
              loading={!zones.length && !zoneError}
              onSelect={selectZone}
            />
          )}
        </aside>
      </section>

      {demoRows.length > 0 && (
        <DemoWalkthrough rows={demoRows} selectedId={selectedId} onSelect={selectIncursion} />
      )}

      <section className="nfz-table-wrap">
        <div className="nfz-table-head">
          <h2>
            Incursions
            {selectedZone && <span className="nfz-pill">{selectedZone}</span>}
          </h2>
          <div className="nfz-table-tools">
            <input
              type="search"
              className="nfz-search"
              placeholder="Search aircraft, zone, severity, scenario"
              aria-label="Search incursions"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <span className="nfz-muted">
              {visible.length} of {all.length} · last{" "}
              {WINDOWS.find((w) => w.hours === windowHours)?.label}
            </span>
          </div>
        </div>
        {visible.length === 0 ? (
          error && !data ? (
            <EmptyState message="No incursions to show while the API is unreachable." />
          ) : (
            <EmptyState
              message={
                firstLoad
                  ? "Loading incursions…"
                  : all.length
                    ? "No incursions match these filters."
                    : "No incursions in this window. Quiet skies: see the detector status line above to confirm it is running."
              }
            />
          )
        ) : (
          <div className="nfz-scroll">
            <table className="table nfz-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Severity</th>
                  <th>Aircraft</th>
                  <th>Zone</th>
                  <th>Altitude</th>
                  <th>Dwell</th>
                  <th>Started</th>
                  <th>Left zone</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((d) => {
                  const alt = meta(d).extras?.altitude_ft;
                  const demo = demoScenario(d);
                  const isSel = d.detection_id === selectedId;
                  return (
                    <tr
                      key={d.detection_id}
                      className={isSel ? "sel" : ""}
                      tabIndex={0}
                      aria-selected={isSel}
                      onClick={() => selectIncursion(d.detection_id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectIncursion(d.detection_id);
                        }
                      }}
                    >
                      <td data-label="Status">
                        <Status d={d} />
                      </td>
                      <td data-label="Severity">
                        <SeverityBadge severity={d.severity} />
                      </td>
                      <td data-label="Aircraft">
                        <span className="mono" title={d.entity_id}>
                          {shortEntity(d.entity_id)}
                        </span>
                        {demo && <div className="nfz-muted small">{demo.name}</div>}
                      </td>
                      <td data-label="Zone">
                        <span
                          className="nfz-type"
                          style={{ background: zoneColor(zoneTypeOf(d)) }}
                          title={zoneTypeOf(d)}
                        />
                        {zoneIdOf(d)}
                      </td>
                      <td data-label="Altitude">
                        {typeof alt === "number" ? `${Math.round(alt).toLocaleString()} ft` : "—"}
                      </td>
                      <td data-label="Dwell">{fmtDuration(durationSeconds(d, now))}</td>
                      <td data-label="Started">{fmtStart(d.temporal_bounds_start, now)}</td>
                      {/* When it left the zone, not last_detected_at: that column is
                          when the row was last written, which for a batch load
                          is the same moment for every row. */}
                      <td data-label="Left zone">
                        {isOngoing(d) ? "still inside" : fmtAgo(d.temporal_bounds_end, now)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

// ---- pieces --------------------------------------------------------------------

function Kpi({ label, value, alert }: { label: string; value: string | number; alert?: boolean }) {
  return (
    <div className={`nfz-kpi ${alert ? "alert" : ""}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
    </div>
  );
}

// Today's starts as a time only; older ones with the date, so the column stays narrow.
function fmtStart(iso: string, now: number): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "unknown";
  return t.toDateString() === new Date(now).toDateString()
    ? t.toLocaleTimeString()
    : t.toLocaleString();
}

// Presenter view of the demo loader's scenarios: what each one shows, newest
// first (the loader writes them in manifest order, newest first), with the
// narrative from SCENARIOS.json to read aloud. Only stored fields are shown.
function DemoWalkthrough({
  rows,
  selectedId,
  onSelect,
}: {
  rows: Detection[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  // One entry per scenario; a scenario that fires in more than one zone (the
  // Fort Pickett pass) lists its zones together.
  const scenarios = useMemo(() => {
    const by = new Map<string, { name: string; narrative: string | null; rows: Detection[] }>();
    for (const d of rows) {
      const s = demoScenario(d);
      if (!s) continue;
      const cur = by.get(s.name) ?? { name: s.name, narrative: s.narrative, rows: [] };
      cur.rows.push(d);
      by.set(s.name, cur);
    }
    const end = (d: Detection) => Date.parse(d.temporal_bounds_end ?? d.temporal_bounds_start);
    return [...by.values()]
      .map((s) => ({ ...s, rows: s.rows.slice().sort((a, b) => sevRank(b) - sevRank(a)) }))
      .sort((a, b) => Math.max(...b.rows.map(end)) - Math.max(...a.rows.map(end)));
  }, [rows]);

  return (
    <details className="nfz-walk">
      <summary>
        <span className="nfz-walk-title">Demo walkthrough</span>
        <span className="nfz-muted nfz-walk-sub">
          {scenarios.length} scenario{scenarios.length === 1 ? "" : "s"} loaded by the demo
          loader. Pick one to read its story and focus it on the map.
        </span>
      </summary>
      <ol>
        {scenarios.map((s) => {
          const top = s.rows[0];
          const on = s.rows.some((d) => d.detection_id === selectedId);
          return (
            <li key={s.name} className={on ? "on" : ""}>
              <button onClick={() => onSelect(top.detection_id)} aria-pressed={on}>
                <span className="nfz-walk-head">
                  <SeverityBadge severity={top.severity} />
                  <b className="mono">{s.name}</b>
                  <span className="nfz-muted small">
                    {s.rows.map((d) => zoneIdOf(d)).join(", ")}
                  </span>
                </span>
                {s.narrative && <span className="nfz-walk-text">{s.narrative}</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function Status({ d }: { d: Detection }) {
  return isOngoing(d) ? (
    <span className="nfz-status live">● Ongoing</span>
  ) : (
    <span className="nfz-status">Ended</span>
  );
}

function ZoneList({
  zones,
  hitCounts,
  loading,
  onSelect,
}: {
  zones: ZoneFeature[];
  hitCounts: Map<string, number>;
  loading: boolean;
  onSelect: (id: string) => void;
}) {
  const [q, setQ] = useState("");
  const ranked = zones.filter((z) => zoneMatchesQuery(z.properties, q)).sort(
    (a, b) =>
      (hitCounts.get(b.properties.zone_id) ?? 0) - (hitCounts.get(a.properties.zone_id) ?? 0) ||
      ZONE_TYPES.findIndex((z) => z.type === a.properties.zone_type) -
        ZONE_TYPES.findIndex((z) => z.type === b.properties.zone_type) ||
      a.properties.zone_id.localeCompare(b.properties.zone_id),
  );
  return (
    <>
      <h3 className="nfz-side-title">Monitored zones ({zones.length})</h3>
      <p className="nfz-muted nfz-hint">Click a zone here or on the map to focus it.</p>
      <input
        type="search"
        className="nfz-search nfz-zone-search"
        placeholder="Find a zone (P-56, MOA, Fort Pickett)"
        aria-label="Find a zone"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      {loading ? (
        <p className="nfz-muted">Loading airspace…</p>
      ) : ranked.length === 0 ? (
        <p className="nfz-muted">No zone matches "{q}".</p>
      ) : (
        <ul className="nfz-zones">
          {ranked.map((z) => {
            const p = z.properties;
            const n = hitCounts.get(p.zone_id) ?? 0;
            return (
              <li key={p.zone_id}>
                <button
                  onClick={() => onSelect(p.zone_id)}
                  aria-label={`${p.zone_id}, ${p.zone_type}, ${n} incursion${n === 1 ? "" : "s"}`}
                >
                  <span className="nfz-type" style={{ background: zoneColor(p.zone_type) }} />
                  <span className="nfz-zone-name">
                    {p.zone_id}
                    {/* The long name helps with real places (Fort Pickett) but
                        repeats the id for P-56 #2, so skip it when it does. */}
                    {p.name && !p.zone_id.startsWith(p.name) && (
                      <small className="nfz-zone-long" title={p.name}>
                        {p.name}
                      </small>
                    )}
                    <small>
                      {p.zone_type} · {fmtAltBand(p)}
                    </small>
                  </span>
                  <span className={`nfz-count ${n ? "hot" : ""}`}>{n}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function ZoneDetail({
  zoneId,
  zone,
  count,
  onClose,
}: {
  zoneId: string;
  zone: ZoneFeature | undefined;
  count: number;
  onClose: () => void;
}) {
  const p = zone?.properties;
  return (
    <>
      <div className="nfz-side-bar">
        <button className="nfz-link" onClick={onClose}>
          ← All zones
        </button>
      </div>
      <h3 className="nfz-side-title">
        <span className="nfz-type" style={{ background: zoneColor(p?.zone_type) }} />
        {zoneId}
      </h3>
      {p?.name && p.name !== zoneId && <p className="nfz-muted">{p.name}</p>}
      <dl className="nfz-dl">
        <dt>Incursions</dt>
        <dd>{count}</dd>
        {p && (
          <>
            <dt>Type</dt>
            <dd>{p.zone_type}</dd>
            <dt>Altitudes</dt>
            <dd>{fmtAltBand(p)}</dd>
            <dt>Active</dt>
            <dd>{p.activation === "ALWAYS" ? "Always" : (p.times_of_use ?? p.activation ?? "—")}</dd>
            {p.controlling_agency && (
              <>
                <dt>Controlled by</dt>
                <dd>{p.controlling_agency}</dd>
              </>
            )}
            <dt>Source</dt>
            <dd>
              {p.source === "demo" ? "Demo zone (not real airspace)" : (p.source ?? "—")}
              {p.source_asof ? ` · as of ${p.source_asof}` : ""}
            </dd>
          </>
        )}
      </dl>
    </>
  );
}

function IncursionDetail({
  d,
  zone,
  now,
  onClose,
}: {
  d: Detection;
  zone: ZoneFeature | undefined;
  now: number;
  onClose: () => void;
}) {
  // Week 15, Item 3: why it fired, how sure, where it came from. Everything
  // below is read from the stored row (plus the zone's published limits from
  // the same GeoJSON the detector loaded); nothing is recomputed here.
  const m = meta(d);
  const ex = m.extras ?? {};
  const demo = demoScenario(d);
  const phrase = confidencePhrase(d.confidence);
  const rules = rulesVersion(d);
  const lineage = lineageOf(d);
  const refs = evidenceRefs(d);
  const dwell = durationSeconds(d, now);
  return (
    <>
      <div className="nfz-side-bar">
        <button className="nfz-link" onClick={onClose}>
          ← Back
        </button>
        <Status d={d} />
      </div>
      <h3 className="nfz-side-title mono">{d.entity_id}</h3>
      <p className="nfz-muted">
        in <b style={{ color: zoneColor(zoneTypeOf(d)) }}>{zoneNameOf(d)}</b> ({zoneTypeOf(d)})
      </p>

      {demo && (
        <div className="nfz-demo">
          <b>Demo scenario · {demo.name}</b>
          {demo.narrative && <p>{demo.narrative}</p>}
        </div>
      )}

      <h4>What fired</h4>
      <dl className="nfz-dl">
        <dt>Rule</dt>
        <dd>
          {ruleName(d)}
          <div className="nfz-muted mono small">{String(d.detection_type)}</div>
        </dd>
        <dt>Detector</dt>
        <dd>
          <span className="mono">{d.detector_id}</span> {d.detector_version}
          {/* Pins the rules AND the airspace publication cycle the zone came from. */}
          {rules && <div className="nfz-muted mono small">{rules}</div>}
        </dd>
      </dl>

      <h4>Measured against the zone</h4>
      <div className="nfz-measure">
        <div>
          <span>Altitude</span>
          <b>{typeof ex.altitude_ft === "number" ? `${Math.round(ex.altitude_ft).toLocaleString()} ft` : "—"}</b>
          <small>zone {zone ? fmtAltBand(zone.properties) : "limits unknown"}</small>
        </div>
        <div>
          <span>Inside the boundary</span>
          <b>{typeof ex.penetration_nm === "number" ? `${Math.abs(ex.penetration_nm).toFixed(2)} nm` : "—"}</b>
          <small>deepest point</small>
        </div>
        <div>
          <span>Time inside</span>
          <b>{fmtDuration(dwell)}</b>
          <small>
            {typeof ex.report_count === "number"
              ? `${ex.report_count} report${ex.report_count === 1 ? "" : "s"}`
              : "reports —"}
          </small>
        </div>
      </div>

      <h4>How sure</h4>
      <dl className="nfz-dl">
        <dt>Severity</dt>
        <dd>
          <SeverityBadge severity={d.severity} />
        </dd>
        <dt>Confidence</dt>
        <dd>
          {typeof d.confidence === "number" ? `${Math.round(d.confidence * 100)}%` : "—"}
          {phrase && <div className="nfz-muted small">{phrase}</div>}
        </dd>
        {typeof m.anomaly_score === "number" && (
          <>
            <dt>Anomaly score</dt>
            <dd>
              {m.anomaly_score.toFixed(3)}
              <div className="nfz-muted small">how unusual, 0 to 1; lowered when it looks authorised</div>
            </dd>
          </>
        )}
      </dl>

      {m.explanation_facts?.length ? (
        <>
          <h4>Why it fired</h4>
          <ul className="nfz-facts">
            {m.explanation_facts.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </>
      ) : null}
      {m.limitations?.length ? (
        <>
          <h4>What this does not tell you</h4>
          <ul className="nfz-facts muted">
            {m.limitations.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </>
      ) : null}

      <h4>Track</h4>
      <TrackSketch
        entityId={d.entity_id}
        zone={zone}
        start={d.temporal_bounds_start}
        end={d.temporal_bounds_end}
      />

      <h4>Where this came from</h4>
      <dl className="nfz-dl">
        <dt>Started</dt>
        <dd>{new Date(d.temporal_bounds_start).toLocaleString()}</dd>
        <dt>Ended</dt>
        <dd>{d.temporal_bounds_end ? new Date(d.temporal_bounds_end).toLocaleString() : "still inside"}</dd>
        <dt>Source</dt>
        <dd>{lineage.system ?? "—"}</dd>
        <dt>Peak report</dt>
        <dd className="mono small">{lineage.sourceRef ?? "—"}</dd>
        {lineage.steps.map((s, i) => (
          <Fragment key={i}>
            <dt>Processed by</dt>
            <dd>
              <span className="mono small">{s.name}</span>
              {s.version && <div className="nfz-muted mono small">{s.version}</div>}
            </dd>
          </Fragment>
        ))}
        {refs.length > 0 && (
          <>
            <dt>Evidence</dt>
            <dd>
              <ul className="nfz-refs">
                {refs.map((r, i) => (
                  <li key={i} className="mono small">
                    {r}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {typeof d.detection_run_id === "string" && (
          <>
            <dt>Run</dt>
            <dd className="mono small">{d.detection_run_id}</dd>
          </>
        )}
      </dl>
    </>
  );
}
