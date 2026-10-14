import { RtdsFeed, type Print } from "../adapters/polymarket/rtds.js";

/** The existing RTDS feed (watchdog, reconnect, clear-on-disconnect) with a callback on every accepted print. */
export class TappedRtds extends RtdsFeed {
  constructor(private readonly onPrint: (kind: "twap" | "spot", p: Print) => void) {
    super();
  }

  override ingest(m: { kind: "twap" | "spot"; print: Print }): void {
    super.ingest(m);
    this.onPrint(m.kind, m.print);
  }
}
