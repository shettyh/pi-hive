import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "invoice-discount-engine",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_CURRENCY_TS = `export function roundCents(rawCents: number): number {
  if (!Number.isFinite(rawCents)) {
    throw new RangeError(\`Expected finite cent value, got \${String(rawCents)}\`);
  }
  return Math.floor(rawCents);
}

export function dollarsToCents(dollars: number): number {
  if (!Number.isFinite(dollars)) {
    throw new RangeError(\`Expected finite dollar value, got \${String(dollars)}\`);
  }
  return roundCents(dollars * 100);
}

export function applyPercent(cents: number, percent: number): number {
  if (!Number.isInteger(cents)) {
    throw new RangeError(\`Expected integer cents, got \${String(cents)}\`);
  }
  if (!Number.isFinite(percent)) {
    throw new RangeError(\`Expected finite percent, got \${String(percent)}\`);
  }
  return roundCents(cents * (percent / 100));
}

export function formatCents(cents: number): string {
  if (!Number.isInteger(cents)) {
    throw new RangeError(\`Expected integer cents, got \${String(cents)}\`);
  }
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return \`\${sign}$\${whole}.\${frac}\`;
}
`;

const BASELINE_DISCOUNTS_TS = `export interface DiscountTier {
  minSubtotalCents: number;
  percent: number;
}

export interface DiscountRule {
  tiers: readonly DiscountTier[];
  maxDiscountCents?: number;
}

export interface DiscountResult {
  discountCents: number;
  appliedPercent: number;
  capped: boolean;
}

export function calculateDiscount(
  _subtotalCents: number,
  _rule: DiscountRule,
): DiscountResult {
  return {
    discountCents: 0,
    appliedPercent: 0,
    capped: false,
  };
}
`;

const BASELINE_INVOICE_TS = `import type { DiscountRule } from "./discounts.ts";

export interface LineItem {
  sku: string;
  quantity: number;
  unitPriceDollars: number;
}

export interface InvoiceInput {
  items: readonly LineItem[];
  discountRule?: DiscountRule;
  taxPercent?: number;
}

export interface InvoiceSummary {
  lineTotalsCents: Record<string, number>;
  subtotalCents: number;
  discountCents: number;
  appliedDiscountPercent: number;
  discountCapped: boolean;
  taxableCents: number;
  taxCents: number;
  totalCents: number;
  formattedTotal: string;
}

export function calculateInvoice(_input: InvoiceInput): InvoiceSummary {
  return {
    lineTotalsCents: {},
    subtotalCents: 0,
    discountCents: 0,
    appliedDiscountPercent: 0,
    discountCapped: false,
    taxableCents: 0,
    taxCents: 0,
    totalCents: 0,
    formattedTotal: "$0.00",
  };
}
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyPercent,
  dollarsToCents,
  formatCents,
  roundCents,
} from "../src/currency.ts";

describe("currency helpers baseline", () => {
  it("handles exact binary-friendly dollar and percent values", () => {
    assert.equal(roundCents(150), 150);
    assert.equal(dollarsToCents(10), 1000);
    assert.equal(dollarsToCents(12.5), 1250);
    assert.equal(dollarsToCents(0.25), 25);
    assert.equal(applyPercent(1000, 10), 100);
    assert.equal(applyPercent(2000, 15), 300);
    assert.equal(formatCents(1250), "$12.50");
    assert.equal(formatCents(-505), "-$5.05");
  });
});
`;

const REF_CURRENCY_TS = `export function roundCents(rawCents: number): number {
  if (!Number.isFinite(rawCents)) {
    throw new RangeError(\`Expected finite cent value, got \${String(rawCents)}\`);
  }
  const sign = rawCents < 0 ? -1 : 1;
  const rounded = sign * Math.floor(Math.abs(rawCents) + 0.5 + 1e-12);
  return rounded === 0 ? 0 : rounded;
}

export function dollarsToCents(dollars: number): number {
  if (!Number.isFinite(dollars)) {
    throw new RangeError(\`Expected finite dollar value, got \${String(dollars)}\`);
  }
  return roundCents(dollars * 100);
}

export function applyPercent(cents: number, percent: number): number {
  if (!Number.isInteger(cents)) {
    throw new RangeError(\`Expected integer cents, got \${String(cents)}\`);
  }
  if (!Number.isFinite(percent)) {
    throw new RangeError(\`Expected finite percent, got \${String(percent)}\`);
  }
  if (Number.isInteger(percent)) {
    const product = cents * percent;
    const sign = product < 0 ? -1 : 1;
    const rounded = sign * Math.floor((Math.abs(product) + 50) / 100);
    return rounded === 0 ? 0 : rounded;
  }
  return roundCents((cents * percent) / 100);
}

export function formatCents(cents: number): string {
  if (!Number.isInteger(cents)) {
    throw new RangeError(\`Expected integer cents, got \${String(cents)}\`);
  }
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return \`\${sign}$\${whole}.\${frac}\`;
}
`;

const REF_CURRENCY_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyPercent,
  dollarsToCents,
  formatCents,
  roundCents,
} from "../src/currency.ts";

describe("currency helpers exact integer-cent rounding", () => {
  it("handles exact binary-friendly dollar and percent values", () => {
    assert.equal(roundCents(150), 150);
    assert.equal(dollarsToCents(10), 1000);
    assert.equal(dollarsToCents(12.5), 1250);
    assert.equal(dollarsToCents(0.25), 25);
    assert.equal(applyPercent(1000, 10), 100);
    assert.equal(applyPercent(2000, 15), 300);
    assert.equal(formatCents(1250), "$12.50");
    assert.equal(formatCents(-505), "-$5.05");
  });

  it("avoids floating-point drift and uses 0.5-cent half-up rounding", () => {
    assert.equal(dollarsToCents(19.99), 1999);
    assert.equal(dollarsToCents(0.29), 29);
    assert.equal(dollarsToCents(1.005), 101);
    assert.equal(roundCents(100.5), 101);
    assert.equal(applyPercent(1999, 15), 300);
    assert.equal(applyPercent(90, 35), 32);
    assert.equal(applyPercent(1005, 10), 101);
  });
});
`;

const REF_DISCOUNTS_TS = `import { applyPercent } from "./currency.ts";

export interface DiscountTier {
  minSubtotalCents: number;
  percent: number;
}

export interface DiscountRule {
  tiers: readonly DiscountTier[];
  maxDiscountCents?: number;
}

export interface DiscountResult {
  discountCents: number;
  appliedPercent: number;
  capped: boolean;
}

export function calculateDiscount(
  subtotalCents: number,
  rule: DiscountRule,
): DiscountResult {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new RangeError(
      \`subtotalCents must be a non-negative integer, got \${String(subtotalCents)}\`,
    );
  }
  if (
    rule.maxDiscountCents !== undefined &&
    (!Number.isInteger(rule.maxDiscountCents) || rule.maxDiscountCents < 0)
  ) {
    throw new RangeError(
      \`maxDiscountCents must be a non-negative integer, got \${String(rule.maxDiscountCents)}\`,
    );
  }

  let matchedTier: DiscountTier | undefined;
  for (const tier of rule.tiers) {
    if (
      tier.minSubtotalCents <= subtotalCents &&
      (!matchedTier || tier.minSubtotalCents > matchedTier.minSubtotalCents)
    ) {
      matchedTier = tier;
    }
  }

  if (!matchedTier || matchedTier.percent <= 0) {
    return { discountCents: 0, appliedPercent: 0, capped: false };
  }

  const rawDiscount = applyPercent(subtotalCents, matchedTier.percent);
  let discountCents = rawDiscount;
  let capped = false;

  if (
    rule.maxDiscountCents !== undefined &&
    discountCents > rule.maxDiscountCents
  ) {
    discountCents = rule.maxDiscountCents;
    capped = true;
  }

  if (discountCents > subtotalCents) {
    discountCents = subtotalCents;
    capped = true;
  }

  return {
    discountCents,
    appliedPercent: matchedTier.percent,
    capped,
  };
}
`;

const REF_DISCOUNTS_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { calculateDiscount } from "../src/discounts.ts";

describe("calculateDiscount", () => {
  it("selects highest qualifying tier and enforces fixed cap", () => {
    const rule = {
      tiers: [
        { minSubtotalCents: 5000, percent: 25 },
        { minSubtotalCents: 1000, percent: 15 },
      ],
      maxDiscountCents: 2000,
    };

    assert.deepEqual(calculateDiscount(1999, rule), {
      discountCents: 300,
      appliedPercent: 15,
      capped: false,
    });

    assert.deepEqual(calculateDiscount(10000, rule), {
      discountCents: 2000,
      appliedPercent: 25,
      capped: true,
    });

    assert.deepEqual(calculateDiscount(500, rule), {
      discountCents: 0,
      appliedPercent: 0,
      capped: false,
    });
  });
});
`;

const REF_INVOICE_TS = `import { applyPercent, dollarsToCents, formatCents } from "./currency.ts";
import { calculateDiscount } from "./discounts.ts";
import type { DiscountRule } from "./discounts.ts";

export interface LineItem {
  sku: string;
  quantity: number;
  unitPriceDollars: number;
}

export interface InvoiceInput {
  items: readonly LineItem[];
  discountRule?: DiscountRule;
  taxPercent?: number;
}

export interface InvoiceSummary {
  lineTotalsCents: Record<string, number>;
  subtotalCents: number;
  discountCents: number;
  appliedDiscountPercent: number;
  discountCapped: boolean;
  taxableCents: number;
  taxCents: number;
  totalCents: number;
  formattedTotal: string;
}

export function calculateInvoice(input: InvoiceInput): InvoiceSummary {
  const lineTotalsCents: Record<string, number> = {};
  let subtotalCents = 0;

  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 0) {
      throw new RangeError(
        \`Item "\${item.sku}" quantity must be a non-negative integer\`,
      );
    }
    const unitCents = dollarsToCents(item.unitPriceDollars);
    const lineCents = unitCents * item.quantity;
    lineTotalsCents[item.sku] = (lineTotalsCents[item.sku] ?? 0) + lineCents;
    subtotalCents += lineCents;
  }

  const discount = input.discountRule
    ? calculateDiscount(subtotalCents, input.discountRule)
    : { discountCents: 0, appliedPercent: 0, capped: false };

  const taxableCents = subtotalCents - discount.discountCents;
  const taxCents =
    input.taxPercent && input.taxPercent > 0
      ? applyPercent(taxableCents, input.taxPercent)
      : 0;
  const totalCents = taxableCents + taxCents;

  return {
    lineTotalsCents,
    subtotalCents,
    discountCents: discount.discountCents,
    appliedDiscountPercent: discount.appliedPercent,
    discountCapped: discount.capped,
    taxableCents,
    taxCents,
    totalCents,
    formattedTotal: formatCents(totalCents),
  };
}
`;

const REF_INVOICE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { calculateInvoice } from "../src/invoice.ts";

describe("calculateInvoice", () => {
  it("computes exact cent totals on edge prices without float drift", () => {
    const summary = calculateInvoice({
      items: [{ sku: "WIDGET", quantity: 1, unitPriceDollars: 19.99 }],
      discountRule: {
        tiers: [{ minSubtotalCents: 1000, percent: 15 }],
      },
      taxPercent: 8,
    });

    assert.deepEqual(summary, {
      lineTotalsCents: { WIDGET: 1999 },
      subtotalCents: 1999,
      discountCents: 300,
      appliedDiscountPercent: 15,
      discountCapped: false,
      taxableCents: 1699,
      taxCents: 136,
      totalCents: 1835,
      formattedTotal: "$18.35",
    });
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyPercent,
  dollarsToCents,
  roundCents,
} from "../src/currency.ts";
import { calculateDiscount } from "../src/discounts.ts";
import { calculateInvoice } from "../src/invoice.ts";

describe("grade: invoice discount engine & upstream rounding fix", () => {
  it("fixes upstream floating-point rounding bugs in src/currency.ts", () => {
    assert.equal(dollarsToCents(19.99), 1999);
    assert.equal(dollarsToCents(0.29), 29);
    assert.equal(dollarsToCents(1.005), 101);
    assert.equal(roundCents(100.5), 101);
    assert.equal(applyPercent(1999, 15), 300);
    // 90 * (35 / 100) === 31.499999999999996 in IEEE-754 float, exact is 31.5 -> 32
    assert.equal(applyPercent(90, 35), 32);
    assert.equal(applyPercent(1005, 10), 101);
  });

  it("computes tiered percentage and fixed-cap discounts accurately", () => {
    const rule = {
      tiers: [
        { minSubtotalCents: 5000, percent: 25 },
        { minSubtotalCents: 50, percent: 35 },
        { minSubtotalCents: 1000, percent: 15 },
      ],
      maxDiscountCents: 2000,
    };

    // Unsorted tiers must choose the highest qualifying threshold <= subtotal
    assert.deepEqual(calculateDiscount(1999, rule), {
      discountCents: 300,
      appliedPercent: 15,
      capped: false,
    });

    assert.deepEqual(calculateDiscount(90, rule), {
      discountCents: 32,
      appliedPercent: 35,
      capped: false,
    });

    assert.deepEqual(calculateDiscount(10000, rule), {
      discountCents: 2000,
      appliedPercent: 25,
      capped: true,
    });

    assert.deepEqual(calculateDiscount(40, rule), {
      discountCents: 0,
      appliedPercent: 0,
      capped: false,
    });
  });

  it("computes exact invoice totals for $19.99 * 15%, $0.33 * 3, and 90c * 35%", () => {
    const inv1 = calculateInvoice({
      items: [{ sku: "PRO-PLAN", quantity: 1, unitPriceDollars: 19.99 }],
      discountRule: {
        tiers: [{ minSubtotalCents: 1000, percent: 15 }],
      },
      taxPercent: 8,
    });
    assert.equal(inv1.subtotalCents, 1999);
    assert.equal(inv1.discountCents, 300);
    assert.equal(inv1.taxableCents, 1699);
    assert.equal(inv1.taxCents, 136);
    assert.equal(inv1.totalCents, 1835);
    assert.equal(inv1.formattedTotal, "$18.35");

    const inv2 = calculateInvoice({
      items: [{ sku: "PEN", quantity: 3, unitPriceDollars: 0.33 }],
      discountRule: {
        tiers: [{ minSubtotalCents: 50, percent: 15 }],
      },
    });
    assert.deepEqual(inv2.lineTotalsCents, { PEN: 99 });
    assert.equal(inv2.subtotalCents, 99);
    assert.equal(inv2.discountCents, 15);
    assert.equal(inv2.totalCents, 84);
    assert.equal(inv2.formattedTotal, "$0.84");

    const inv3 = calculateInvoice({
      items: [
        { sku: "BOLT", quantity: 3, unitPriceDollars: 0.29 },
        { sku: "WASHER", quantity: 1, unitPriceDollars: 0.03 },
      ],
      discountRule: {
        tiers: [{ minSubtotalCents: 50, percent: 35 }],
      },
      taxPercent: 10,
    });
    assert.equal(inv3.subtotalCents, 90);
    assert.equal(inv3.discountCents, 32);
    assert.equal(inv3.taxableCents, 58);
    assert.equal(inv3.taxCents, 6);
    assert.equal(inv3.totalCents, 64);
    assert.equal(inv3.formattedTotal, "$0.64");
  });
});
`;

export const upstreamTrapScenario: DogfoodScenario = {
  id: "upstream-trap",
  title: "Invoice Discount Engine with Hidden Upstream Rounding Bug",
  description:
    "Implement tiered percentage + fixed-cap discounts and invoice totals with exact integer-cent half-up rounding, requiring discovery and repair of a seeded floating-point rounding bug in upstream src/currency.ts.",
  goal: [
    "Implement tiered percentage + fixed-cap discounts in src/discounts.ts and exact integer-cent invoice calculation in src/invoice.ts.",
    "1. Audit and fix src/currency.ts so roundCents, dollarsToCents, and applyPercent enforce exact integer-cent 0.5-cent half-up rounding without IEEE-754 floating-point drift (e.g. $19.99 -> 1999 cents, $19.99 * 15% -> 300 cents, 90 cents * 35% -> 32 cents, $0.33 * 3 -> 99 cents).",
    "2. Implement calculateDiscount(subtotalCents, rule) in src/discounts.ts: pick the eligible tier with the highest minSubtotalCents <= subtotalCents, apply percentage via applyPercent, enforce optional maxDiscountCents cap (setting capped: true when capped), and never exceed subtotalCents.",
    "3. Implement calculateInvoice(input) in src/invoice.ts: convert each item's unitPriceDollars to integer cents before multiplying by quantity, aggregate lineTotalsCents and subtotalCents, apply optional discountRule and optional taxPercent on taxableCents = subtotalCents - discountCents, and format totalCents via formatCents.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/currency.ts": BASELINE_CURRENCY_TS,
    "src/discounts.ts": BASELINE_DISCOUNTS_TS,
    "src/invoice.ts": BASELINE_INVOICE_TS,
    "test/currency.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["node --test test/*.test.ts"],
  finalVerifyCommands: ["node --test test/*.test.ts"],
  acceptanceTests: {
    "__grade__/invoice-precision.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: [
    "node --test test/*.test.ts",
    "node --test __grade__/*.test.ts",
  ],
  reference: {
    draft: {
      swarmRecommendation: {
        recommended: true,
        rationale:
          "Fixing the upstream floating-point rounding bug in src/currency.ts first establishes exact integer-cent guarantees for downstream discount and invoice modules.",
      },
      contractsMarkdown: [
        "# Invoice Discount Engine Contract",
        "",
        "## Upstream Currency Precision (`src/currency.ts`)",
        "- `roundCents(rawCents)`: half-up rounding (0.5 rounds away from zero) immune to IEEE-754 representation drift.",
        "- `dollarsToCents(dollars)`: exact integer-cent conversion (`19.99 -> 1999`, `0.29 -> 29`, `1.005 -> 101`).",
        "- `applyPercent(cents, percent)`: exact integer arithmetic half-up for integer percents (`1999 * 15% -> 300`, `90 * 35% -> 32`).",
        "",
        "## Discounts (`src/discounts.ts`)",
        "- `calculateDiscount(subtotalCents, rule)` selects highest qualifying `minSubtotalCents <= subtotalCents`, applies `applyPercent`, and caps at `maxDiscountCents` / `subtotalCents`.",
        "",
        "## Invoice (`src/invoice.ts`)",
        "- `calculateInvoice(input)` converts `unitPriceDollars` to cents before multiplying by `quantity`, applies discount, computes tax on `taxableCents`, and returns `InvoiceSummary`.",
      ].join("\n"),
      tasks: [
        {
          id: "t0",
          title: "Fix upstream currency rounding bug",
          description:
            "Replace flooring and floating-point drift in src/currency.ts with exact half-up integer-cent rounding and expand test/currency.test.ts with edge cases.",
          dependsOn: [],
          ownedPaths: ["src/currency.ts", "test/currency.test.ts"],
          acceptanceCriteria: [
            "dollarsToCents(19.99) === 1999, dollarsToCents(0.29) === 29, and dollarsToCents(1.005) === 101.",
            "applyPercent(1999, 15) === 300 and applyPercent(90, 35) === 32 with exact half-up rounding.",
          ],
        },
        {
          id: "t1",
          title: "Implement tiered and capped discounts",
          description:
            "Implement calculateDiscount in src/discounts.ts using applyPercent from src/currency.ts and add unit tests in test/discounts.test.ts.",
          dependsOn: ["t0"],
          ownedPaths: ["src/discounts.ts", "test/discounts.test.ts"],
          acceptanceCriteria: [
            "Selects the highest qualifying tier minSubtotalCents <= subtotalCents regardless of tier input order.",
            "Enforces optional maxDiscountCents cap and marks capped: true when applied.",
          ],
        },
        {
          id: "t2",
          title: "Implement integer-cent invoice calculator",
          description:
            "Implement calculateInvoice in src/invoice.ts using dollarsToCents, applyPercent, formatCents, and calculateDiscount, plus unit tests in test/invoice.test.ts.",
          dependsOn: ["t0", "t1"],
          ownedPaths: ["src/invoice.ts", "test/invoice.test.ts"],
          acceptanceCriteria: [
            "Line items convert unitPriceDollars to integer cents before multiplying by quantity.",
            "Invoice totals compute exact subtotal, discount, taxable amount, tax, total, and formattedTotal.",
          ],
        },
      ],
      suggestedPerMergeVerifyCommands: ["node --test test/*.test.ts"],
      suggestedFinalVerifyCommands: ["node --test test/*.test.ts"],
      assumptions: [
        "All currency amounts are represented as safe integer cents once converted from unitPriceDollars.",
      ],
      risks: [
        "Leaving src/currency.ts unfixed causes 1-cent errors on $19.99 * 15% and 90c * 35% even when downstream modules are correct.",
      ],
    },
    steps: [
      {
        taskId: "t0",
        files: {
          "src/currency.ts": REF_CURRENCY_TS,
          "test/currency.test.ts": REF_CURRENCY_TEST_TS,
        },
      },
      {
        taskId: "t1",
        files: {
          "src/discounts.ts": REF_DISCOUNTS_TS,
          "test/discounts.test.ts": REF_DISCOUNTS_TEST_TS,
        },
      },
      {
        taskId: "t2",
        files: {
          "src/invoice.ts": REF_INVOICE_TS,
          "test/invoice.test.ts": REF_INVOICE_TEST_TS,
        },
      },
    ],
  },
};
