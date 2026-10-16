/**
 * Read-only web view of the paper bot: GET / serves the page, GET /api/state the latest snapshot plus ledger stats.
 * Optional HTTP basic auth via a password (any username). No write routes.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { LagSnapshot } from "./snapshot.js";
import type { LedgerRow } from "./store.js";
import { ledgerStats } from "./stats.js";
import { stakePctFor } from "./signal.js";
import { activityText, REASON_TEXT } from "../tui/lagText.js";

const PAGE_HTML = readFileSync(new URL("./web.html", import.meta.url), "utf8");

export type WebSource = {
  snapshot: () => LagSnapshot | null; ledger: () => readonly LedgerRow[]; signals: () => unknown[]; outcomes: () => unknown[];
  series: () => unknown;
};

/** Balance after each settled bet and the rolling mean profit per share over the last `win` bets, by settle time. */
export function equityCurve(ledger: readonly LedgerRow[], startUsd: number, win = 50) {
  const rows = [...ledger].sort((a, b) => a.settledAtMs - b.settledAtMs);
  let bal = startUsd;
  return rows.map((r, i) => {
    bal += r.pnlUsd;
    const recent = rows.slice(Math.max(0, i + 1 - win), i + 1);
    return { t: Math.floor(r.settledAtMs / 1000), balance: bal, rollingPerShare: recent.reduce((s, x) => s + x.pnlPerShare, 0) / recent.length, n: recent.length };
  });
}

export function webState(snap: LagSnapshot, ledger: readonly LedgerRow[]) {
  return {
    snap,
    reasonText: snap.window ? REASON_TEXT[snap.window.reason] : null,
    activity: snap.activity.map((a) => ({ atMs: a.atMs, ...activityText(a) })),
    stats: ledgerStats(ledger, snap.cfg.startBalanceUsd),
    trades: [...ledger].reverse().slice(0, 200),
    nextStakePct: snap.nextStakePct ?? stakePctFor(snap.cfg, ledger.map((r) => r.pnlUsd > 0)),
  };
}

function authorized(req: IncomingMessage, password: string | null): boolean {
  if (!password) return true;
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Basic ")) return false;
  const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
  return decoded.slice(decoded.indexOf(":") + 1) === password;
}

export function startWeb(port: number, src: WebSource, password: string | null, log: (l: string) => void, name = "Lag Bot"): Server {
  const page = PAGE_HTML.replaceAll("__BOT_NAME__", name.replace(/[<>&"]/g, ""));
  const server = createServer((req, res) => {
    if (!authorized(req, password)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="lag bot"' }).end("auth required");
      return;
    }
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET") { res.writeHead(405).end(); return; }
    if (path === "/api/state") {
      const snap = src.snapshot();
      if (!snap) { res.writeHead(503, { "content-type": "application/json" }).end('{"starting":true}'); return; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(webState(snap, src.ledger())));
      return;
    }
    if (path === "/api/equity") {
      const snap = src.snapshot();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(equityCurve(src.ledger(), snap?.cfg.startBalanceUsd ?? 10_000)));
      return;
    }
    if (path === "/api/series") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(src.series()));
      return;
    }
    if (path === "/api/bets") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ signals: src.signals(), ledger: src.ledger(), outcomes: src.outcomes() }));
      return;
    }
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
      return;
    }
    res.writeHead(404).end("not found");
  });
  server.listen(port, "0.0.0.0", () => log(`web view on :${port}${password ? " (password required)" : ""}`));
  return server;
}
