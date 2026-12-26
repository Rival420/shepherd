// CVSS v3 base score from its vector (FIRST CVSS v3.1 spec, section 7.1).
//
// v4-only CVEs are approximated: their vector is mapped onto the v3 metrics,
// because real v4 scoring needs a 270-entry lookup table. That is good enough
// for the one question asked here: critical (>= 9.0) or not?

const AV: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 };
const AC: Record<string, number> = { L: 0.77, H: 0.44 };
const PR: Record<string, number> = { N: 0.85, L: 0.62, H: 0.27 };
const PR_CHANGED: Record<string, number> = { N: 0.85, L: 0.68, H: 0.5 };
const UI: Record<string, number> = { N: 0.85, R: 0.62 };
const CIA: Record<string, number> = { H: 0.56, L: 0.22, N: 0 };

export function cvssScore(vector: string): number | null {
  const [version, ...parts] = vector.split("/");
  const m = Object.fromEntries(parts.map((p) => p.split(":"))) as Record<string, string>;
  if (version.startsWith("CVSS:4")) {
    m.UI = m.UI === "N" ? "N" : "R";
    m.S = [m.SC, m.SI, m.SA].includes("H") ? "C" : "U";
    [m.C, m.I, m.A] = [m.VC, m.VI, m.VA];
  } else if (!version.startsWith("CVSS:3")) {
    return null;
  }

  const changed = m.S === "C";
  const w = [AV[m.AV], AC[m.AC], (changed ? PR_CHANGED : PR)[m.PR], UI[m.UI], CIA[m.C], CIA[m.I], CIA[m.A]];
  if (w.some((x) => x === undefined)) return null;
  const [av, ac, pr, ui, c, i, a] = w;

  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + 8.22 * av * ac * pr * ui), 10));
}

/** Spec appendix A "Roundup": up to one decimal, without float artefacts. */
function roundUp(x: number): number {
  const n = Math.round(x * 100_000);
  return n % 10_000 === 0 ? n / 100_000 : (Math.floor(n / 10_000) + 1) / 10;
}
