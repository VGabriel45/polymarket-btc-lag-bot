/**
 * Small logistic calibrator: p_final = sigmoid(w · features).
 * Fitted offline on resolved windows (scripts/research/backtest.ts) and
 * shipped as constants in src/edge/calibration.json.
 */
export function logit(p: number): number {
  const q = Math.min(0.999, Math.max(0.001, p));
  return Math.log(q / (1 - q));
}

export function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

export function predictLogistic(w: readonly number[], x: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < w.length; i++) s += w[i]! * x[i]!;
  return sigmoid(s);
}

/** Newton-Raphson logistic regression with a small L2 penalty (not on the bias). */
export function fitLogistic(X: number[][], y: number[], l2 = 1e-2, iters = 50): number[] {
  const d = X[0]!.length;
  let w = new Array(d).fill(0);
  for (let it = 0; it < iters; it++) {
    const g = new Array(d).fill(0);
    const H = Array.from({ length: d }, () => new Array(d).fill(0));
    for (let n = 0; n < X.length; n++) {
      const x = X[n]!;
      const p = predictLogistic(w, x);
      const r = p * (1 - p);
      for (let i = 0; i < d; i++) {
        g[i] += (p - y[n]!) * x[i]!;
        for (let j = 0; j < d; j++) H[i]![j] += r * x[i]! * x[j]!;
      }
    }
    for (let i = 1; i < d; i++) {
      g[i] += l2 * w[i];
      H[i]![i] += l2;
    }
    const step = solve(H, g);
    w = w.map((v, i) => v - step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-8) break;
  }
  return w;
}

function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    [M[c], M[p]] = [M[p]!, M[c]!];
    const piv = M[c]![c]! || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / piv;
      for (let k = c; k <= n; k++) M[r]![k] -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / (row[i]! || 1e-12));
}
