// src/accounting/tax_schedules.ts
// Published IRS, SSA and Virginia figures the quarterly penalty check uses (web-jam-tools#1769),
// one entry per tax year, each figure from an official primary source cited beside it. Public
// figures only: no household data ever goes in this file.
//
// Each new tax year, add that year's entry from the IRS revenue procedure, the SSA notice and
// Virginia Tax's publications. A year with no entry is refused, never computed with another
// year's figures. Every amount is in cents; every rate is in basis points (1% = 100).

/** One bracket: income up to `upTo` cents (null = no upper bound) is taxed at `rateBps`. */
export interface Band {
  upTo: number | null;
  rateBps: number;
}

export interface FederalSchedule {
  /** Married filing jointly rate schedule (Form 1040-ES Schedule Y-1). */
  brackets: Band[];
  standardDeduction: number;
  qbiRateBps: number;
  socialSecurityWageBase: number;
  seEarningsFactorBps: number;
  seOasdiRateBps: number;
  seMedicareRateBps: number;
  additionalMedicareThreshold: number;
  additionalMedicareRateBps: number;
  /** Prior-year AGI above which the safe harbor is 110% instead of 100%. */
  highIncomePriorAgi: number;
  /** Statutory due dates of the four required installments, YYYY-MM-DD. */
  installmentDueDates: [string, string, string, string];
  sources: string[];
}

export interface VirginiaSchedule {
  brackets: Band[];
  /** Married filing jointly standard deduction. */
  standardDeduction: number;
  personalExemption: number;
  spouseTaxAdjustmentMax: number;
  /** Each spouse's Virginia AGI less exemption above which the adjustment is the maximum. */
  spouseTaxAdjustmentThreshold: number;
  installmentDueDates: [string, string, string, string];
  sources: string[];
}

export interface TaxYearSchedule {
  year: number;
  federal: FederalSchedule;
  virginia: VirginiaSchedule;
}

const dollars = (n: number) => Math.round(n * 100);

export const TAX_SCHEDULES: Record<number, TaxYearSchedule> = {
  2027: {
    year: 2027,
    federal: {
      // Rev. Proc. 2026-35, section 3.01, Table 1 (married filing jointly).
      brackets: [
        { upTo: dollars(25_600), rateBps: 1000 },
        { upTo: dollars(104_050), rateBps: 1200 },
        { upTo: dollars(218_250), rateBps: 2200 },
        { upTo: dollars(416_650), rateBps: 2400 },
        { upTo: dollars(529_100), rateBps: 3200 },
        { upTo: dollars(793_650), rateBps: 3500 },
        { upTo: null, rateBps: 3700 },
      ],
      // Rev. Proc. 2026-35, standard deduction table (married filing jointly).
      standardDeduction: dollars(33_200),
      // IRC section 199A(a): 20% of qualified business income.
      qbiRateBps: 2000,
      // SSA, 2027 contribution and benefit base (Federal Register document 2026-21796).
      socialSecurityWageBase: dollars(192_300),
      // IRC sections 1401(a), 1401(b)(1) and 1402(a)(12): 12.4% OASDI and 2.9% Medicare on 92.35%
      // of net earnings from self-employment.
      seEarningsFactorBps: 9235,
      seOasdiRateBps: 1240,
      seMedicareRateBps: 290,
      // IRC sections 1401(b)(2) and 3101(b)(2): 0.9% over $250,000 for a joint return.
      additionalMedicareThreshold: dollars(250_000),
      additionalMedicareRateBps: 90,
      // IRC section 6654(d)(1)(C): 110% when the prior year's AGI exceeded $150,000.
      highIncomePriorAgi: dollars(150_000),
      // IRC section 6654(c)(2): April 15, June 15, September 15 and January 15 of the next year.
      // The 2027 Form 1040-ES was not yet published on 2026-12-10.
      installmentDueDates: ["2027-04-15", "2027-06-15", "2027-09-15", "2028-01-15"],
      sources: [
        "IRS Rev. Proc. 2026-35 (https://www.irs.gov/pub/irs-drop/rp-26-35.pdf): tax rate table 1 and standard deduction",
        "SSA contribution and benefit base, Federal Register document 2026-21796 (https://www.ssa.gov/oact/cola/cbb.html)",
        "IRC sections 199A(a), 1401, 1402(a)(12), 3101(b)(2), 6654(c)(2) and 6654(d)(1)(C)",
      ],
    },
    virginia: {
      // Virginia Tax, withholding tables effective January 1, 2027: 2% to $3,000, 3% to $5,000,
      // 5% to $17,000, 5.75% above.
      brackets: [
        { upTo: dollars(3_000), rateBps: 200 },
        { upTo: dollars(5_000), rateBps: 300 },
        { upTo: dollars(17_000), rateBps: 500 },
        { upTo: null, rateBps: 575 },
      ],
      // Same publication: $18,400 for married filers filing jointly for taxable year 2027.
      standardDeduction: dollars(18_400),
      // Same publication: $930 per personal exemption.
      personalExemption: dollars(930),
      // Virginia Form 760 instructions, Spouse Tax Adjustment Worksheet (2025): up to $259, and the
      // maximum when each spouse's Virginia AGI less exemptions exceeds $17,000. The worksheet's
      // shortcut also requires joint taxable income over $34,000, which the accounting skill's design
      // does not state, so that condition is not applied.
      spouseTaxAdjustmentMax: dollars(259),
      spouseTaxAdjustmentThreshold: dollars(17_000),
      // Code of Virginia section 58.1-492: May 1, June 15, September 15 and January 15.
      installmentDueDates: ["2027-05-01", "2027-06-15", "2027-09-15", "2028-01-15"],
      sources: [
        "Virginia Tax, Withholding Tables Package effective January 1, 2027 (https://www.tax.virginia.gov/sites/default/files/taxforms/withholding/any/employer-withholding-tables-january-2027-and-later-any.pdf)",
        "Virginia Form 760 instructions, Spouse Tax Adjustment Worksheet (https://www.tax.virginia.gov/sites/default/files/vatax-pdf/2025-760-instructions.pdf)",
        "Code of Virginia section 58.1-492 (estimated tax installment dates)",
      ],
    },
  },
};

export class UnsupportedTaxYearError extends Error {}

/** The year's schedule, or a refusal naming the year: never another year's figures. */
export function scheduleFor(year: number): TaxYearSchedule {
  const schedule = TAX_SCHEDULES[year];
  if (!schedule) {
    const known = Object.keys(TAX_SCHEDULES).join(", ");
    throw new UnsupportedTaxYearError(
      `unsupported tax year ${year}: src/accounting/tax_schedules.ts has no published figures ` +
        `for it (it has: ${known}). Add that year's IRS, SSA and Virginia figures first; ` +
        `nothing was written.`,
    );
  }
  return schedule;
}

/** Tax on `taxable` cents under progressive `brackets`, rounded to the cent. */
export function bracketTax(taxable: number, brackets: Band[]): number {
  let remaining = Math.max(0, taxable);
  let floor = 0;
  let scaled = 0; // cents x basis points
  for (const band of brackets) {
    if (remaining <= 0) break;
    const width = band.upTo === null ? remaining : Math.min(remaining, band.upTo - floor);
    scaled += width * band.rateBps;
    remaining -= width;
    if (band.upTo !== null) floor = band.upTo;
  }
  return Math.round(scaled / 10_000);
}
