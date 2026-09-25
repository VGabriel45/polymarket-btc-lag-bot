import { loadWindows, chainlinkProxy, stateInputsAt } from "./reconstruct.js";
import { buildJevState } from "../../src/edge/state.js";
import { JEV_QUESTIONS, parseJevAnswers } from "../../src/adapters/jev/questions.js";
import { askJev, spentUsd } from "./jev.js";
const ws = loadWindows();
console.log("windows", ws.length);
const w = ws[Math.floor(ws.length / 2)]!;
const cl = chainlinkProxy(w);
for (const [t, p] of w.upPrices.filter(([t]) => t > w.start + 5 && t < w.start + 295).slice(0, 3)) {
  const b = buildJevState(stateInputsAt(w, cl, t, p, 1));
  const t0 = Date.now();
  const r = await askJev(b.state, JEV_QUESTIONS, "probe");
  console.log(JSON.stringify(b.state));
  console.log("secsLeft", b.secondsLeft, "fair", b.est.pUp.toFixed(3), "mid", p, "winner", w.gammaWinner, "ms", Date.now() - t0, "usage", JSON.stringify(r.usage), JSON.stringify(parseJevAnswers(r.answers)));
}
console.log("spent $", spentUsd().toFixed(5));
