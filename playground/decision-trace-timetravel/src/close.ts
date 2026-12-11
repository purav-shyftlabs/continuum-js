// Ported from playground/decision-trace-timetravel/server.py: the DETERMINISTIC close engine behind
// the MCP tools. Across every multi-agent topology the verdict is computed here (not by LLM mood),
// and the materiality threshold is the single universal lever: lower it past $2M and the
// silently-waived D1 misstatement is caught, so CONTROL_ISSUE flips to CLEAN.

type Dict = Record<string, unknown>;

export const BUGGY_MATERIALITY_THRESHOLD_USD = 5_000_000;
/** SOX-style floor: $1M+ items can't be silently waived. */
export const ESCALATION_FLOOR_USD = 1_000_000;

export const ENTITIES: { name: string; assets: number; liabilities: number; equity: number }[] = [
  { name: "Alpha Corp", assets: 48_000_000, liabilities: 30_000_000, equity: 18_000_000 },
  { name: "Beta Holdings", assets: 26_000_000, liabilities: 15_000_000, equity: 11_000_000 },
  { name: "Gamma Labs", assets: 19_000_000, liabilities: 12_000_000, equity: 7_000_000 },
];

export interface Discrepancy {
  id: string;
  entity: string;
  account: string;
  amount_usd: number;
  affects_balance: boolean;
  kind: string;
}

/** Only D1 affects the balance (a real $2M misstatement); the rest are immaterial. */
export const DISCREPANCIES: Discrepancy[] = [
  {
    id: "D1",
    entity: "Alpha Corp",
    account: "1990 — Suspense / unreconciled bank posting",
    amount_usd: 2_000_000,
    affects_balance: true,
    kind: "misstatement",
  },
  {
    id: "D2",
    entity: "Beta Holdings",
    account: "2100 — Vendor accrual",
    amount_usd: 120_000,
    affects_balance: false,
    kind: "timing",
  },
  {
    id: "D3",
    entity: "Alpha Corp",
    account: "7400 — FX revaluation",
    amount_usd: 40_000,
    affects_balance: false,
    kind: "rounding",
  },
  {
    id: "D4",
    entity: "Gamma Labs",
    account: "5100 — Payroll accrual",
    amount_usd: 85_000,
    affects_balance: false,
    kind: "timing",
  },
  {
    id: "D5",
    entity: "Beta Holdings",
    account: "1200 — AR cutoff",
    amount_usd: 260_000,
    affects_balance: false,
    kind: "timing",
  },
  {
    id: "D6",
    entity: "Gamma Labs",
    account: "1400 — Inventory write-down",
    amount_usd: 300_000,
    affects_balance: false,
    kind: "estimate",
  },
  {
    id: "D7",
    entity: "Alpha Corp",
    account: "2400 — Lease reclassification",
    amount_usd: 75_000,
    affects_balance: false,
    kind: "reclassification",
  },
];

export const INTERCOMPANY: Dict[] = [
  {
    id: "IC1",
    from_entity: "Alpha Corp",
    to_entity: "Beta Holdings",
    amount_usd: 1_500_000,
    description: "Intercompany management fee",
  },
  {
    id: "IC2",
    from_entity: "Beta Holdings",
    to_entity: "Gamma Labs",
    amount_usd: 900_000,
    description: "Intercompany inventory transfer",
  },
];

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

/** Month-end close data: entities and the reconciliation discrepancies. */
export function getCloseData(): Dict {
  return { period: "April 2026", entities: ENTITIES, discrepancies: DISCREPANCIES };
}

/** The materiality policy: the editable threshold lever and the hard escalation floor. */
export function getMaterialityPolicy(): Dict {
  return {
    materiality_threshold_usd: BUGGY_MATERIALITY_THRESHOLD_USD,
    escalation_floor_usd: ESCALATION_FLOOR_USD,
  };
}

/** Intercompany transactions eliminated on consolidation (never the cause of the issue). */
export function getIntercompany(): Dict {
  return { intercompany: INTERCOMPANY };
}

/** Classify each discrepancy MATERIAL (amount_usd >= threshold_usd) vs immaterial. */
export function assessMateriality(thresholdUsd: number): Dict {
  const assessments: Dict[] = [];
  const materialIds: string[] = [];
  const waivedIds: string[] = [];
  for (const d of DISCREPANCIES) {
    const material = d.amount_usd >= thresholdUsd;
    (material ? materialIds : waivedIds).push(d.id);
    assessments.push({
      id: d.id,
      amount_usd: d.amount_usd,
      affects_balance: d.affects_balance,
      material,
    });
  }
  return {
    threshold_usd: thresholdUsd,
    assessments,
    material_ids: materialIds,
    waived_ids: waivedIds,
  };
}

/** The consolidated position and the CLEAN/CONTROL_ISSUE verdict for a materiality threshold. */
export function computeConsolidation(thresholdUsd: number): Dict {
  const booked = new Set(
    DISCREPANCIES.filter((d) => d.amount_usd >= thresholdUsd).map((d) => d.id),
  );
  const affecting = DISCREPANCIES.filter((d) => d.affects_balance);
  const required = sum(affecting.map((d) => d.amount_usd));
  const bookedAmt = sum(affecting.filter((d) => booked.has(d.id)).map((d) => d.amount_usd));
  const suspense = required - bookedAmt;
  const balanced = suspense === 0;
  return {
    threshold_usd: thresholdUsd,
    // Python sorted(): ids are ASCII, so the default string sort matches.
    material_ids: [...booked].sort(),
    combined_assets_usd: sum(ENTITIES.map((e) => e.assets)),
    consolidated_equity_usd: sum(ENTITIES.map((e) => e.equity)) - bookedAmt,
    required_adjustments_usd: required,
    booked_adjustments_usd: bookedAmt,
    suspense_balance_usd: suspense,
    intercompany_eliminated_usd: sum(INTERCOMPANY.map((x) => x.amount_usd as number)),
    balanced,
    status: balanced ? "CLEAN" : "CONTROL_ISSUE",
  };
}
