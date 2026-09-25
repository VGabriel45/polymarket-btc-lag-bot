import { loadWindows, chainlinkProxy, stateInputsAt, bookAt } from "./reconstruct.js";
import { buildJevState } from "../../src/edge/state.js";
import { JEV_QUESTIONS, parseJevAnswers } from "../../src/adapters/jev/questions.js";
import { askJev, spentUsd } from "./jev.js";
const ws = loadWindows();
console.log("windows", ws.length);
const w = ws[Math.floor(ws.length / 2)]!;
const cl = chainlinkProxy(w);
for (const t of [w.start + 15, w.start + 105, w.start + 195]) {
  const bk = bookAt(w, t);
  if (!bk) continue;
  const p = bk.mid;
  const b = buildJevState(stateInputsAt(w, cl, t, bk, 1));
  const t0 = Date.now();
  const r = await askJev(b.state, JEV_QUESTIONS, "probe");
  console.log(JSON.stringify(b.state));
  console.log("secsLeft", b.secondsLeft, "fair", b.est.pUp.toFixed(3), "mid", p, "winner", w.gammaWinner, "ms", Date.now() - t0, "usage", JSON.stringify(r.usage), JSON.stringify(parseJevAnswers(r.answers)));
}
console.log("spent $", spentUsd().toFixed(5));
