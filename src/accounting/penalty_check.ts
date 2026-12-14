// src/accounting/penalty_check.ts
// The quarterly underpayment penalty check (web-jam-tools#1769). Reads the five fixed summary
// tables the penalty-check runbooks write under `books/tax/<year>/` (and the prior year's
// `return-figures.md`), works the federal and Virginia worksheets side by side, and writes one
// immutable worksheet per run. Every input problem refuses (exit 1) before anything is written.
//
// Design: ~/Dropbox/web-jam-llms/songwriting/web-jam-music-media-design.md, "The accounting
// skill". All money is handled in integer cents.

import * as path from "@std/path";
import { assertCalendarDate } from "./entry.ts";
import { bracketTax, scheduleFor, type TaxYearSchedule } from "./tax_schedules.ts";

export class PenaltyCheckError extends Error {}

// ---------- money ----------

const AMOUNT = /^(-)?\$(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?$/;

/** `$1,234.56` or `-$500.00` to cents; anything else refuses, naming the cell. */
export function parseAmount(raw: string, where: string, allowNegative = false): number {
  const match = AMOUNT.exec(raw.trim());
  if (!match || (match[1] && !allowNegative)) {
    throw new PenaltyCheckError(`${where}: malformed amount \`${raw}\``);
  }
  const cents = Number(match[2].replaceAll(",", "")) * 100 + Number(match[3] ?? "0");
  return match[1] ? -cents : cents;
}

export function formatMoney(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${whole}.${String(abs % 100).padStart(2, "0")}`;
}

/** `cents` times a rate in basis points, rounded to the cent. */
function pct(cents: number, bps: number): number {
  return Math.round((cents * bps) / 10_000);
}

// ---------- Markdown tables ----------

interface Table {
  header: string[];
  rows: string[][];
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function tablesIn(lines: string[]): Table[] {
  const tables: Table[] = [];
  for (let i = 0; i < lines.length; i++) {
    const isRow = (l: string | undefined) => l !== undefined && l.trim().startsWith("|");
    const isRule = (l: string | undefined) =>
      isRow(l) && cells(l!).every((c) => /^:?-{3,}:?$/.test(c));
    if (!isRow(lines[i]) || !isRule(lines[i + 1])) continue;
    const table: Table = { header: cells(lines[i]), rows: [] };
    i += 2;
    while (isRow(lines[i])) table.rows.push(cells(lines[i++]));
    tables.push(table);
  }
  return tables;
}

/** The lines under `heading` up to the next heading of the same or higher level. */
function section(text: string, heading: string, file: string): string[] {
  const lines = text.split(/\r?\n/);
  const starts = lines.flatMap((l, i) => (l.trim() === heading ? [i] : []));
  if (starts.length === 0) throw new PenaltyCheckError(`${file}: missing \`${heading}\` heading`);
  if (starts.length > 1) throw new PenaltyCheckError(`${file}: duplicate \`${heading}\` heading`);
  const level = heading.indexOf(" ");
  const body: string[] = [];
  for (const line of lines.slice(starts[0] + 1)) {
    const hashes = /^(#+)\s/.exec(line.trim());
    if (hashes && hashes[1].length <= level) break;
    body.push(line);
  }
  return body;
}

function oneTable(lines: string[], columns: string[], file: string): Table {
  const tables = tablesIn(lines);
  const matching = tables.filter((t) => t.header.join("|") === columns.join("|"));
  const want = `\`${columns.join(" | ")}\``;
  if (matching.length > 1) throw new PenaltyCheckError(`${file}: duplicate ${want} table`);
  if (matching.length === 0) {
    throw new PenaltyCheckError(
      tables.length === 0
        ? `${file}: missing ${want} table`
        : `${file}: table must have exactly the columns ${want}`,
    );
  }
  for (const row of matching[0].rows) {
    if (row.length !== columns.length) {
      throw new PenaltyCheckError(
        `${file}: row \`${row.join(" | ")}\` must have ${columns.length} cells`,
      );
    }
  }
  return matching[0];
}

/** Rows keyed by their first cell: each key exactly once, no others. Returns key -> value cell. */
function keyedRows(table: Table, keys: string[], file: string): Map<string, string> {
  const found = new Map<string, string>();
  const valueCol = table.header.length - 1;
  for (const row of table.rows) {
    const key = row[0];
    if (!keys.includes(key)) throw new PenaltyCheckError(`${file}: unexpected row \`${key}\``);
    if (found.has(key)) throw new PenaltyCheckError(`${file}: duplicate row \`${key}\``);
    found.set(key, row[valueCol]);
  }
  for (const key of keys) {
    if (!found.has(key)) throw new PenaltyCheckError(`${file}: missing row \`${key}\``);
  }
  return found;
}

// ---------- the five input files ----------

export interface PriorYear {
  agi: number;
  federalTotalTax: number;
  virginiaNetTax: number;
}

export interface PersonTotals {
  taxableIncome: number;
  socialSecurityWages: number;
  federalWithholding: number;
  virginiaWithholding: number;
}

export type Agency = "federal" | "Virginia";

export interface Payment {
  date: string;
  agency: Agency;
  amount: number;
  period: string;
}

export interface LlcIncome {
  grossIncome: number;
  businessExpenses: number;
  netProfit: number;
}

export interface Inputs {
  prior: PriorYear;
  josh: PersonTotals;
  maria: PersonTotals;
  payments: Payment[];
  llc: LlcIncome;
}

async function readInput(filePath: string): Promise<string> {
  try {
    return await Deno.readTextFile(filePath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new PenaltyCheckError(`missing input file ${filePath}; nothing was written`);
    }
    throw new PenaltyCheckError(
      `cannot read input file ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

const RETURN_KEYS = {
  agi: "Form 1040, line 11a",
  federalTotalTax: "Form 1040, line 24",
  virginiaNetTax: "Form 760 (Virginia), line 18",
};

export function parseReturnFigures(text: string, file = "return-figures.md"): PriorYear {
  const table = oneTable(
    text.split(/\r?\n/),
    ["Form and line", "Label on the form", "Amount"],
    file,
  );
  const rows = keyedRows(table, Object.values(RETURN_KEYS), file);
  const amount = (key: string, neg = false) =>
    parseAmount(rows.get(key)!, `${file} row \`${key}\``, neg);
  return {
    agi: amount(RETURN_KEYS.agi, true),
    federalTotalTax: amount(RETURN_KEYS.federalTotalTax),
    virginiaNetTax: amount(RETURN_KEYS.virginiaNetTax),
  };
}

const PERSON_KEYS = {
  taxableIncome: "Taxable income",
  socialSecurityWages: "Social Security wages",
  federalWithholding: "Federal withholding",
  virginiaWithholding: "Virginia withholding",
};

export function parseWithholding(text: string, file: string): PersonTotals {
  const table = oneTable(section(text, "## Totals", file), ["Figure", "Full year"], file);
  const rows = keyedRows(table, Object.values(PERSON_KEYS), file);
  const amount = (key: string) => parseAmount(rows.get(key)!, `${file} row \`${key}\``);
  return {
    taxableIncome: amount(PERSON_KEYS.taxableIncome),
    socialSecurityWages: amount(PERSON_KEYS.socialSecurityWages),
    federalWithholding: amount(PERSON_KEYS.federalWithholding),
    virginiaWithholding: amount(PERSON_KEYS.virginiaWithholding),
  };
}

export function parseEstimatedPayments(
  text: string,
  year: number,
  file = "estimated-payments.md",
): Payment[] {
  const table = oneTable(
    section(text, "## Payments", file),
    ["Date paid", "Agency", "Amount", "Period"],
    file,
  );
  return table.rows.map(([date, agency, amount, period]) => {
    try {
      assertCalendarDate(date);
    } catch {
      throw new PenaltyCheckError(`${file}: invalid ISO date \`${date}\` (use YYYY-MM-DD)`);
    }
    const y = Number(date.slice(0, 4));
    if (!(y === year || (y === year + 1 && date.slice(5, 7) === "01"))) {
      throw new PenaltyCheckError(
        `${file}: date \`${date}\` is outside tax year ${year} and its January ${
          year + 1
        } installment`,
      );
    }
    if (agency !== "federal" && agency !== "Virginia") {
      throw new PenaltyCheckError(
        `${file}: invalid agency \`${agency}\` (use \`federal\` or \`Virginia\`)`,
      );
    }
    if (period === "") throw new PenaltyCheckError(`${file}: payment on ${date} has no Period`);
    return { date, agency, amount: parseAmount(amount, `${file} payment on ${date}`), period };
  });
}

const LLC_KEYS = {
  grossIncome: "Gross income",
  businessExpenses: "Business expenses",
  netProfit: "Net profit",
};

export function parseLlcIncome(text: string, file = "llc-income.md"): LlcIncome {
  const table = oneTable(section(text, "## Summary", file), ["Figure", "Amount"], file);
  const rows = keyedRows(table, Object.values(LLC_KEYS), file);
  const amount = (key: string, neg = false) =>
    parseAmount(rows.get(key)!, `${file} row \`${key}\``, neg);
  const llc = {
    grossIncome: amount(LLC_KEYS.grossIncome),
    businessExpenses: amount(LLC_KEYS.businessExpenses),
    netProfit: amount(LLC_KEYS.netProfit, true),
  };
  if (llc.grossIncome - llc.businessExpenses !== llc.netProfit) {
    throw new PenaltyCheckError(
      `${file}: arithmetic mismatch: Gross income ${formatMoney(llc.grossIncome)} less ` +
        `Business expenses ${formatMoney(llc.businessExpenses)} is ` +
        `${formatMoney(llc.grossIncome - llc.businessExpenses)}, not Net profit ` +
        `${formatMoney(llc.netProfit)}`,
    );
  }
  return llc;
}

export function inputPaths(booksDir: string, year: number) {
  const dir = path.join(booksDir, "tax", String(year));
  return {
    dir,
    returnFigures: path.join(booksDir, "tax", String(year - 1), "return-figures.md"),
    josh: path.join(dir, "withholding-josh.md"),
    maria: path.join(dir, "withholding-maria.md"),
    payments: path.join(dir, "estimated-payments.md"),
    llc: path.join(dir, "llc-income.md"),
  };
}

export async function readInputs(booksDir: string, year: number): Promise<Inputs> {
  const p = inputPaths(booksDir, year);
  const texts = {
    prior: await readInput(p.returnFigures),
    josh: await readInput(p.josh),
    maria: await readInput(p.maria),
    payments: await readInput(p.payments),
    llc: await readInput(p.llc),
  };
  return {
    prior: parseReturnFigures(texts.prior, "return-figures.md"),
    josh: parseWithholding(texts.josh, "withholding-josh.md"),
    maria: parseWithholding(texts.maria, "withholding-maria.md"),
    payments: parseEstimatedPayments(texts.payments, year, "estimated-payments.md"),
    llc: parseLlcIncome(texts.llc, "llc-income.md"),
  };
}

// ---------- installments ----------

export interface LatePayment {
  date: string;
  amount: number;
  daysLate: number;
  /** Withholding counted on a later installment's due date, or an estimated payment. */
  source: "withholding" | "estimated payment";
}

export interface Installment {
  number: number;
  due: string;
  required: number;
  withholding: number;
  /** Estimated payments credited to this installment on or before its due date. */
  paymentsOnTime: number;
  /** What was still unpaid on the due date. */
  shortfall: number;
  late: LatePayment[];
  /** Still unpaid after every payment counted so far. */
  unpaid: number;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Splits `total` into four parts that add back to it exactly. */
function quarters(total: number): number[] {
  const cumulative = [1, 2, 3, 4].map((i) => Math.round((total * i) / 4));
  return cumulative.map((c, i) => c - (i === 0 ? 0 : cumulative[i - 1]));
}

/**
 * Works the four required installments: withholding counts as paid evenly on each due date,
 * estimated payments count from the day paid, and each credit goes to the earliest installment
 * still unpaid (Form 2210 regular method). A credit dated after an installment's due date never
 * clears that installment retroactively; it is reported as late with its days late.
 */
export function workInstallments(
  requiredAnnual: number,
  withholding: number,
  payments: { date: string; amount: number }[],
  dueDates: string[],
): Installment[] {
  const required = quarters(requiredAnnual);
  const withheld = quarters(withholding);
  const rows: Installment[] = dueDates.map((due, i) => ({
    number: i + 1,
    due,
    required: required[i],
    withholding: 0,
    paymentsOnTime: 0,
    shortfall: 0,
    late: [],
    unpaid: required[i],
  }));
  const credits = [
    ...dueDates.map((date, i) => ({ date, amount: withheld[i], withholding: true })),
    ...payments.map((p) => ({ date: p.date, amount: p.amount, withholding: false })),
  ].sort((a, b) => a.date.localeCompare(b.date) || Number(b.withholding) - Number(a.withholding));
  const onTimeCredit = rows.map(() => 0);
  for (const credit of credits) {
    let left = credit.amount;
    for (const row of rows) {
      if (left <= 0) break;
      if (row.unpaid <= 0) continue;
      const applied = Math.min(left, row.unpaid);
      row.unpaid -= applied;
      left -= applied;
      const days = daysBetween(row.due, credit.date);
      if (days > 0) {
        row.late.push({
          date: credit.date,
          amount: applied,
          daysLate: days,
          source: credit.withholding ? "withholding" : "estimated payment",
        });
      } else {
        onTimeCredit[row.number - 1] += applied;
        if (credit.withholding) row.withholding += applied;
        else row.paymentsOnTime += applied;
      }
    }
  }
  for (const row of rows) row.shortfall = row.required - onTimeCredit[row.number - 1];
  return rows;
}

// ---------- the two worksheets ----------

export interface FederalWorksheet {
  seEarnings: [number, number];
  seOasdi: [number, number];
  seMedicare: [number, number];
  seTax: number;
  seDeduction: number;
  agi: number;
  standardDeduction: number;
  qbiDeduction: number;
  taxableIncome: number;
  incomeTax: number;
  additionalMedicare: number;
  totalTax: number;
  priorYearPct: 100 | 110;
  testA: number;
  testB: number;
  requiredAnnual: number;
  withholding: number;
  estimatedPayments: number;
  gap: number;
  balanceDue: number;
  installments: Installment[];
}

export interface VirginiaWorksheet {
  vagi: number;
  standardDeduction: number;
  exemptions: number;
  taxableIncome: number;
  tax: number;
  spouseTaxAdjustment: number;
  netTax: number;
  testA: number;
  testB: number;
  requiredAnnual: number;
  withholding: number;
  estimatedPayments: number;
  gap: number;
  balanceDue: number;
  installments: Installment[];
}

function sum(payments: Payment[], agency: Agency): number {
  return payments.filter((p) => p.agency === agency).reduce((t, p) => t + p.amount, 0);
}

export function computeWorksheets(
  inputs: Inputs,
  schedule: TaxYearSchedule,
): { federal: FederalWorksheet; virginia: VirginiaWorksheet } {
  const f = schedule.federal;
  const { josh, maria, llc, prior, payments } = inputs;

  // Self-employment tax: LLC net profit split 50/50, each spouse's OASDI capped by the wage
  // base their own Social Security wages leave; none at all when net profit is not positive.
  const half = Math.round(llc.netProfit / 2);
  const shares: [number, number] = [half, llc.netProfit - half];
  const people = [josh, maria];
  const seEarnings = shares.map((s) => (llc.netProfit > 0 ? pct(s, f.seEarningsFactorBps) : 0)) as [
    number,
    number,
  ];
  const seOasdi = seEarnings.map((e, i) =>
    pct(
      Math.min(e, Math.max(0, f.socialSecurityWageBase - people[i].socialSecurityWages)),
      f.seOasdiRateBps,
    )
  ) as [number, number];
  const seMedicare = seEarnings.map((e) => pct(e, f.seMedicareRateBps)) as [number, number];
  const seTaxEach = [0, 1].map((i) => seOasdi[i] + seMedicare[i]);
  const seTax = seTaxEach[0] + seTaxEach[1];
  const seDeductionEach = seTaxEach.map((t) => Math.round(t / 2));
  const seDeduction = seDeductionEach[0] + seDeductionEach[1];

  const agi = josh.taxableIncome + maria.taxableIncome + llc.netProfit - seDeduction;
  const qbiDeduction = Math.min(
    pct(Math.max(0, llc.netProfit - seDeduction), f.qbiRateBps),
    pct(Math.max(0, agi - f.standardDeduction), f.qbiRateBps),
  );
  const taxableIncome = Math.max(0, agi - f.standardDeduction - qbiDeduction);
  const incomeTax = bracketTax(taxableIncome, f.brackets);
  const medicareEarnings = josh.socialSecurityWages + maria.socialSecurityWages + seEarnings[0] +
    seEarnings[1];
  const additionalMedicare = pct(
    Math.max(0, medicareEarnings - f.additionalMedicareThreshold),
    f.additionalMedicareRateBps,
  );
  const totalTax = incomeTax + seTax + additionalMedicare;
  const priorYearPct = prior.agi > f.highIncomePriorAgi ? 110 : 100;
  const testA = pct(prior.federalTotalTax, priorYearPct * 100);
  const testB = pct(totalTax, 9000);
  const fedRequired = Math.min(testA, testB);
  const fedWithholding = josh.federalWithholding + maria.federalWithholding;
  const fedPaid = sum(payments, "federal");

  const federal: FederalWorksheet = {
    seEarnings,
    seOasdi,
    seMedicare,
    seTax,
    seDeduction,
    agi,
    standardDeduction: f.standardDeduction,
    qbiDeduction,
    taxableIncome,
    incomeTax,
    additionalMedicare,
    totalTax,
    priorYearPct,
    testA,
    testB,
    requiredAnnual: fedRequired,
    withholding: fedWithholding,
    estimatedPayments: fedPaid,
    gap: Math.max(0, fedRequired - fedWithholding - fedPaid),
    balanceDue: totalTax - fedWithholding - fedPaid,
    installments: workInstallments(
      fedRequired,
      fedWithholding,
      payments.filter((p) => p.agency === "federal"),
      f.installmentDueDates,
    ),
  };

  // Virginia: federal AGI less the standard deduction and two personal exemptions.
  const v = schedule.virginia;
  const exemptions = 2 * v.personalExemption;
  const vaTaxable = Math.max(0, agi - v.standardDeduction - exemptions);
  const vaTax = bracketTax(vaTaxable, v.brackets);
  // Spouse Tax Adjustment: each spouse's own Virginia AGI (own income, own half of the LLC,
  // less own SE deduction) less one exemption.
  const spouseIncome = [0, 1].map((i) =>
    people[i].taxableIncome + shares[i] - seDeductionEach[i] - v.personalExemption
  );
  let sta = 0;
  if (spouseIncome.every((s) => s > v.spouseTaxAdjustmentThreshold)) {
    sta = v.spouseTaxAdjustmentMax;
  } else if (spouseIncome.every((s) => s > 0)) {
    // Form 760 Spouse Tax Adjustment Worksheet, lines 5 to 12: tax the joint taxable income as two
    // shares, the lower earner's amount capped at half of it and the rest.
    const lower = Math.min(...spouseIncome);
    const half = Math.round(vaTaxable / 2);
    const separate = bracketTax(Math.min(lower, half), v.brackets) +
      bracketTax(Math.max(vaTaxable - lower, half), v.brackets);
    sta = Math.max(0, Math.min(v.spouseTaxAdjustmentMax, vaTax - separate));
  }
  const vaNet = Math.max(0, vaTax - sta);
  const vaTestA = prior.virginiaNetTax;
  const vaTestB = pct(vaNet, 9000);
  const vaRequired = Math.min(vaTestA, vaTestB);
  const vaWithholding = josh.virginiaWithholding + maria.virginiaWithholding;
  const vaPaid = sum(payments, "Virginia");
  const virginia: VirginiaWorksheet = {
    vagi: agi,
    standardDeduction: v.standardDeduction,
    exemptions,
    taxableIncome: vaTaxable,
    tax: vaTax,
    spouseTaxAdjustment: sta,
    netTax: vaNet,
    testA: vaTestA,
    testB: vaTestB,
    requiredAnnual: vaRequired,
    withholding: vaWithholding,
    estimatedPayments: vaPaid,
    gap: Math.max(0, vaRequired - vaWithholding - vaPaid),
    balanceDue: vaNet - vaWithholding - vaPaid,
    installments: workInstallments(
      vaRequired,
      vaWithholding,
      payments.filter((p) => p.agency === "Virginia"),
      v.installmentDueDates,
    ),
  };
  return { federal, virginia };
}

// ---------- the worksheet ----------

const m = formatMoney;

function installmentTable(rows: Installment[], quarter: number): string[] {
  const out = [
    "| # | Due | Required | Withholding credited | Estimated payments on time | Short on due date | Late payments applied | Still unpaid |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const late = r.late.length === 0
      ? "none"
      : r.late.map((l) => `${m(l.amount)} ${l.source} ${l.date}, ${l.daysLate} days late`).join(
        "; ",
      );
    const mark = r.number <= quarter ? "" : " (ahead)";
    out.push(
      `| ${r.number}${mark} | ${r.due} | ${m(r.required)} | ${m(r.withholding)} | ` +
        `${m(r.paymentsOnTime)} | ${m(r.shortfall)} | ${late} | ${m(r.unpaid)} |`,
    );
  }
  return out;
}

export function renderWorksheet(
  year: number,
  quarter: number,
  asOf: string,
  inputs: Inputs,
  schedule: TaxYearSchedule,
): string {
  const { federal: f, virginia: v } = computeWorksheets(inputs, schedule);
  const fs = schedule.federal;
  const priorWhy = f.priorYearPct === 110
    ? `110% of ${year - 1} total tax ${m(inputs.prior.federalTotalTax)}, because ${year - 1} AGI ${
      m(inputs.prior.agi)
    } exceeded ${m(fs.highIncomePriorAgi)}`
    : `100% of ${year - 1} total tax ${m(inputs.prior.federalTotalTax)} (${year - 1} AGI ${
      m(inputs.prior.agi)
    } did not exceed ${m(fs.highIncomePriorAgi)})`;
  const lines = [
    `# Penalty check: Q${quarter} ${year}, as of ${asOf}`,
    "",
    "Written by `deno task accounting:penalty-check` from the five confirmed input files under " +
    `\`books/tax/${year}/\` and \`books/tax/${year - 1}/return-figures.md\`. The agent does the ` +
    "arithmetic of the IRS's and Virginia's worksheets; the accountant is the tax adviser.",
    "",
    "## Federal",
    "",
    "### (b) This year's tax, projected",
    "",
    "| Line | Amount |",
    "|---|---|",
    `| Josh: taxable income | ${m(inputs.josh.taxableIncome)} |`,
    `| Maria: taxable income | ${m(inputs.maria.taxableIncome)} |`,
    `| Web Jam LLC net profit | ${m(inputs.llc.netProfit)} |`,
    `| Self-employment tax, Josh (OASDI ${m(f.seOasdi[0])} + Medicare ${m(f.seMedicare[0])}) | ${
      m(f.seOasdi[0] + f.seMedicare[0])
    } |`,
    `| Self-employment tax, Maria (OASDI ${m(f.seOasdi[1])} + Medicare ${m(f.seMedicare[1])}) | ${
      m(f.seOasdi[1] + f.seMedicare[1])
    } |`,
    `| Deduction for half of self-employment tax | ${m(f.seDeduction)} |`,
    `| Adjusted gross income | ${m(f.agi)} |`,
    `| Standard deduction (married filing jointly) | ${m(f.standardDeduction)} |`,
    `| Qualified business income deduction | ${m(f.qbiDeduction)} |`,
    `| Taxable income | ${m(f.taxableIncome)} |`,
    `| Income tax (Schedule Y-1) | ${m(f.incomeTax)} |`,
    `| Self-employment tax | ${m(f.seTax)} |`,
    `| Additional Medicare Tax | ${m(f.additionalMedicare)} |`,
    `| Total tax | ${m(f.totalTax)} |`,
    "",
    "### Required annual payment",
    "",
    "| Test | Amount |",
    "|---|---|",
    `| (a) Prior-year safe harbor: ${priorWhy} | ${m(f.testA)} |`,
    `| (b) 90% of ${year} projected total tax | ${m(f.testB)} |`,
    `| Required annual payment (the smaller) | ${m(f.requiredAnnual)} |`,
    `| Withholding, full year projected (counted evenly across the four installments) | ${
      m(f.withholding)
    } |`,
    `| Estimated payments (counted from the day paid) | ${m(f.estimatedPayments)} |`,
    `| Gap to close | ${m(f.gap)} |`,
    `| Projected balance due with the ${year} return | ${m(f.balanceDue)} |`,
    "",
    "### Installments",
    "",
    ...installmentTable(f.installments, quarter),
    "",
    "## Virginia",
    "",
    "### (b) This year's tax, projected",
    "",
    "| Line | Amount |",
    "|---|---|",
    `| Virginia adjusted gross income | ${m(v.vagi)} |`,
    `| Standard deduction (married filing jointly) | ${m(v.standardDeduction)} |`,
    `| Personal exemptions (2) | ${m(v.exemptions)} |`,
    `| Virginia taxable income | ${m(v.taxableIncome)} |`,
    `| Tax | ${m(v.tax)} |`,
    `| Spouse Tax Adjustment | ${m(v.spouseTaxAdjustment)} |`,
    `| Net tax | ${m(v.netTax)} |`,
    "",
    "### Required annual payment",
    "",
    "| Test | Amount |",
    "|---|---|",
    `| (a) Prior-year safe harbor: 100% of ${year - 1} Virginia net tax | ${m(v.testA)} |`,
    `| (b) 90% of ${year} projected net tax | ${m(v.testB)} |`,
    `| Required annual payment (the smaller) | ${m(v.requiredAnnual)} |`,
    `| Withholding, full year projected (counted evenly across the four installments) | ${
      m(v.withholding)
    } |`,
    `| Estimated payments (counted from the day paid) | ${m(v.estimatedPayments)} |`,
    `| Gap to close | ${m(v.gap)} |`,
    `| Projected balance due with the ${year} return | ${m(v.balanceDue)} |`,
    "",
    "### Installments",
    "",
    ...installmentTable(v.installments, quarter),
    "",
    "## Notes",
    "",
    "- Business expenses paid from personal accounts and not yet swept into the books are not " +
    "deducted here, so the estimate leans conservative until the sweep is done.",
    "- Due dates are the statutory dates. When one falls on a weekend or legal holiday, a " +
    "payment made the next business day is on time.",
    "- A gap closes first by extra withholding on a new W-4 from an active employer, because " +
    "withholding counts as paid evenly across the year, and second by an estimated payment, " +
    "which counts only from the day it is paid: see " +
    "`~/Dropbox/web-jam-llms/financial/penalty-check-actions-runbook.md`.",
    `- Published figures for ${year}: ${[...fs.sources, ...schedule.virginia.sources].join("; ")}.`,
    "",
  ];
  return lines.join("\n");
}

// ---------- the run ----------

export interface PenaltyCheckOptions {
  year: number;
  quarter: number;
  asOf: string;
  revision?: number;
  booksDir: string;
  dryRun: boolean;
}

export function worksheetPath(opts: PenaltyCheckOptions): string {
  const suffix = opts.revision ? `-r${opts.revision}` : "";
  return path.join(
    inputPaths(opts.booksDir, opts.year).dir,
    `penalty-check-q${opts.quarter}-${opts.asOf}${suffix}.md`,
  );
}

/** Validates, reads, computes and (unless a dry run) writes a new worksheet file. */
export async function runPenaltyCheck(
  opts: PenaltyCheckOptions,
): Promise<{ markdown: string; written: string | null }> {
  if (!(opts.quarter >= 1 && opts.quarter <= 4 && Number.isInteger(opts.quarter))) {
    throw new PenaltyCheckError("--quarter must be 1, 2, 3 or 4");
  }
  if (opts.revision !== undefined && !(Number.isInteger(opts.revision) && opts.revision >= 2)) {
    throw new PenaltyCheckError("--revision must be a whole number of 2 or more");
  }
  try {
    assertCalendarDate(opts.asOf);
  } catch {
    throw new PenaltyCheckError(`--as-of '${opts.asOf}' is not a real YYYY-MM-DD date`);
  }
  const schedule = scheduleFor(opts.year);
  const inputs = await readInputs(opts.booksDir, opts.year);
  const markdown = renderWorksheet(opts.year, opts.quarter, opts.asOf, inputs, schedule);
  if (opts.dryRun) return { markdown, written: null };
  const target = worksheetPath(opts);
  try {
    await Deno.writeTextFile(target, markdown, { createNew: true });
  } catch (e) {
    if (e instanceof Deno.errors.AlreadyExists) {
      throw new PenaltyCheckError(
        `${target} already exists and is never overwritten; for a same-day correction rerun ` +
          `with --revision ${(opts.revision ?? 1) + 1}`,
      );
    }
    throw e;
  }
  return { markdown, written: target };
}
