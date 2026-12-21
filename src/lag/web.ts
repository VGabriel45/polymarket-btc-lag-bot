/**
 * Read-only web view of the paper bot: GET / serves the page, GET /api/state the latest snapshot plus ledger stats.
 * Several strategies can share one page: GET /api/envs lists them and `?env=<key>` picks one on every other route
 * (the first strategy when omitted). HTTP basic auth via a password (any username);
 * without one it listens on this machine only. No write routes.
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
  key: string; name: string;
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
    return {
      t: Math.floor(r.settledAtMs / 1000), balance: bal, rollingPerShare: recent.reduce((s, x) => s + x.pnlPerShare, 0) / recent.length, n: recent.length,
      gap: r.gap ?? null, won: r.side === r.winner, side: r.side, perShare: r.pnlPerShare, placedT: Math.floor(r.openedAtMs / 1000),
    };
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

/** Tab list: each strategy's name, trigger and results so far. */
export function envList(sources: readonly WebSource[]) {
  return sources.map((s) => {
    const snap = s.snapshot();
    return {
      key: s.key, name: s.name, theta: snap?.cfg.theta ?? null,
      balanceUsd: snap?.results.balanceUsd ?? null, pnlUsd: snap?.results.pnlUsd ?? null, trades: snap?.results.trades ?? 0,
    };
  });
}

export function startWeb(port: number, sources: readonly WebSource[], password: string | null, log: (l: string) => void, name = "Lag Bot"): Server {
  const page = PAGE_HTML.replaceAll("__BOT_NAME__", name.replace(/[<>&"]/g, ""));
  const server = createServer((req, res) => {
    if (!authorized(req, password)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="lag bot"' }).end("auth required");
      return;
    }
    if (req.method !== "GET") { res.writeHead(405).end(); return; }
    // A malformed target such as "//" makes `new URL` throw, which would take the whole bot down.
    const target = req.url ?? "/";
    if (!URL.canParse(target, "http://x")) { res.writeHead(400).end("bad request"); return; }
    const url = new URL(target, "http://x");
    const path = url.pathname;
    if (path === "/api/envs") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(envList(sources)));
      return;
    }
    const key = url.searchParams.get("env");
    const src = key ? sources.find((s) => s.key === key) : sources[0];
    if (!src) { res.writeHead(404).end("no such strategy"); return; }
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
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }).end(page);
      return;
    }
    res.writeHead(404).end("not found");
  });
  const host = password ? "0.0.0.0" : "127.0.0.1";
  server.listen(port, host, () => log(`web view on ${host}:${port} (${password ? "password required" : "this machine only; set LAG_WEB_PASSWORD to open it to the network"})`));
  return server;
}
