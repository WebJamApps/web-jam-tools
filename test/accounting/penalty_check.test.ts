// Tests for the quarterly penalty check (web-jam-tools#1769). Every figure here is made up; no
// household data. Expected amounts are worked by hand in the comments, independently of the code.
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import { runCli } from "../../src/accounting/cli.ts";
import {
  computeWorksheets,
  formatMoney,
  type Inputs,
  parseAmount,
  PenaltyCheckError,
  type PenaltyCheckOptions,
  readInputs,
  runPenaltyCheck,
} from "../../src/accounting/penalty_check.ts";
import {
  bracketTax,
  scheduleFor,
  UnsupportedTaxYearError,
} from "../../src/accounting/tax_schedules.ts";

const REPO_ROOT = path.fromFileUrl(new URL("../../", import.meta.url));
const S2027 = scheduleFor(2027);

// ---------- made-up input files ----------

interface Fixture {
  priorAgi: string;
  priorTax: string;
  priorVa: string;
  josh: [string, string, string, string]; // taxable, SS wages, federal wh, Virginia wh
  maria: [string, string, string, string];
  payments: [string, string, string, string][]; // date, agency, amount, period
  llc: [string, string, string]; // gross, expenses, net
}

function base(): Fixture {
  return {
    priorAgi: "$120,000.00",
    priorTax: "$8,000.00",
    priorVa: "$4,000.00",
    josh: ["$70,000.00", "$70,000.00", "$4,000.00", "$2,000.00"],
    maria: ["$30,000.00", "$30,000.00", "$1,000.00", "$800.00"],
    payments: [],
    llc: ["$10,000.00", "$2,000.00", "$8,000.00"],
  };
}

const returnFigures = (f: Fixture) =>
  `# 2026 return figures

| Form and line | Label on the form | Amount |
|---|---|---|
| Form 1040, line 11a | Adjusted gross income | ${f.priorAgi} |
| Form 1040, line 24 | Total tax | ${f.priorTax} |
| Form 760 (Virginia), line 18 | Net amount of tax | ${f.priorVa} |
`;

const withholding = (who: string, [t, ss, fw, vw]: string[]) =>
  `# ${who}: withholding and income sources

Per-source notes live above the totals.

## Totals

| Figure | Full year |
|---|---|
| Taxable income | ${t} |
| Social Security wages | ${ss} |
| Federal withholding | ${fw} |
| Virginia withholding | ${vw} |
`;

const estimatedPayments = (rows: string[][]) =>
  `# Estimated payments

## Payments

| Date paid | Agency | Amount | Period |
|---|---|---|---|
${rows.map((r) => `| ${r.join(" | ")} |`).join("\n")}
`;

const llcIncome = ([g, e, n]: string[]) =>
  `# Web Jam LLC income

## Summary

| Figure | Amount |
|---|---|
| Gross income | ${g} |
| Business expenses | ${e} |
| Net profit | ${n} |
`;

/** Books folders writeBooks made itself, removed once this file's tests finish. */
const tempBooks: string[] = [];
Deno.test.afterAll(async () => {
  for (const dir of tempBooks) await Deno.remove(dir, { recursive: true });
});

async function writeBooks(f: Fixture, dir?: string): Promise<string> {
  const books = dir ?? await Deno.makeTempDir({ prefix: "penalty-check-" });
  if (!dir) tempBooks.push(books);
  const y = path.join(books, "tax", "2027");
  await Deno.mkdir(y, { recursive: true });
  await Deno.mkdir(path.join(books, "tax", "2026"), { recursive: true });
  await Deno.writeTextFile(path.join(books, "tax", "2026", "return-figures.md"), returnFigures(f));
  await Deno.writeTextFile(path.join(y, "withholding-josh.md"), withholding("Josh", f.josh));
  await Deno.writeTextFile(path.join(y, "withholding-maria.md"), withholding("Maria", f.maria));
  await Deno.writeTextFile(path.join(y, "estimated-payments.md"), estimatedPayments(f.payments));
  await Deno.writeTextFile(path.join(y, "llc-income.md"), llcIncome(f.llc));
  return books;
}

function opts(booksDir: string, extra: Partial<PenaltyCheckOptions> = {}): PenaltyCheckOptions {
  return { year: 2027, quarter: 1, asOf: "2027-04-05", booksDir, dryRun: false, ...extra };
}

async function worksheets(booksDir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const e of Deno.readDir(path.join(booksDir, "tax", "2027"))) {
    if (e.name.startsWith("penalty-check")) names.push(e.name);
  }
  return names.sort();
}

async function computed(f: Fixture) {
  const inputs: Inputs = await readInputs(await writeBooks(f), 2027);
  return computeWorksheets(inputs, S2027);
}

// ---------- published schedule ----------

Deno.test("2027 federal rate schedule reproduces Rev. Proc. 2026-35's printed base amounts", () => {
  const b = S2027.federal.brackets;
  // Table 1 (married filing jointly): tax at each bracket's top.
  const printed: [number, number][] = [
    [25_600, 2_560.0],
    [104_050, 11_974.0],
    [218_250, 37_098.0],
    [416_650, 84_714.0],
    [529_100, 120_698.0],
    [793_650, 213_290.5],
  ];
  for (const [income, tax] of printed) {
    assertEquals(bracketTax(income * 100, b), Math.round(tax * 100), `at $${income}`);
  }
  // Virginia: $720 at $17,000 (the withholding tables' example), then 5.75%.
  assertEquals(bracketTax(1_700_000, S2027.virginia.brackets), 72_000);
  assertEquals(bracketTax(4_972_600, S2027.virginia.brackets), 72_000 + 188_175); // $49,726
});

Deno.test("literal: --year 2030 refuses as an unsupported tax year and writes nothing", async () => {
  const books = await writeBooks(base());
  const err = await assertRejects(() => runPenaltyCheck(opts(books, { year: 2030 })));
  assert(err instanceof UnsupportedTaxYearError);
  assertStringIncludes((err as Error).message, "unsupported tax year 2030");
  assertEquals(
    await runCli(["penalty-check", "--year", "2030", "--quarter", "1", "--books-dir", books]),
    1,
  );
  assertEquals(await worksheets(books), []);
});

// ---------- the calculation ----------

Deno.test("literal: prior AGI $120,000 and short withholding use both 100% safe harbors and report each installment's shortfall", async () => {
  const books = await writeBooks(base());
  const { federal: f, virginia: v } = computeWorksheets(await readInputs(books, 2027), S2027);
  // LLC $8,000 split $4,000 each; SE earnings 92.35% = $3,694.00 each.
  // OASDI 12.4% = $458.06 each, Medicare 2.9% = $107.13 each -> SE tax $1,130.38.
  assertEquals(f.seTax, 113_038);
  // Half of SE tax per spouse rounds to $282.60 each -> $565.20.
  assertEquals(f.seDeduction, 56_520);
  assertEquals(f.agi, 10_743_480); // 70,000 + 30,000 + 8,000 - 565.20
  assertEquals(f.qbiDeduction, 148_696); // 20% of (8,000 - 565.20)
  assertEquals(f.taxableIncome, 7_274_784); // 107,434.80 - 33,200 - 1,486.96
  assertEquals(f.incomeTax, 821_774); // 2,560 + 12% of 47,147.84
  assertEquals(f.totalTax, 934_812);
  assertEquals(f.priorYearPct, 100);
  assertEquals(f.testA, 800_000); // 100% of $8,000
  assertEquals(f.testB, 841_331); // 90% of $9,348.12
  assertEquals(f.requiredAnnual, 800_000);
  assertEquals(f.gap, 300_000); // 8,000 - 5,000 withholding
  // Form 2210 regular method: $2,000 due each quarter, $1,250 withholding counted on each due
  // date and applied to the earliest unpaid installment.
  assertEquals(f.installments.map((i) => i.shortfall), [75_000, 150_000, 200_000, 200_000]);
  assertEquals(f.installments[0].late[0], {
    date: "2027-06-15",
    amount: 75_000,
    daysLate: 61,
    source: "withholding",
  });

  // Virginia: 107,434.80 - 18,400 - 2 x 930 = 87,174.80 taxable; $720 + 5.75% over $17,000.
  assertEquals(v.taxableIncome, 8_717_480);
  assertEquals(v.tax, 475_505);
  assertEquals(v.testA, 400_000); // 100% of $4,000: no 110% rule
  assertEquals(v.requiredAnnual, 400_000);
  assertEquals(v.gap, 120_000);
  assertEquals(v.installments.map((i) => i.shortfall), [30_000, 60_000, 90_000, 100_000]);
  // $1,000 due and $700 withheld each quarter: Q3 = 1,000 - (700 - 600 carried) = $900; Q4 = $1,000.

  const { written, markdown } = await runPenaltyCheck(opts(books));
  assertEquals(written, path.join(books, "tax", "2027", "penalty-check-q1-2027-04-05.md"));
  assertEquals(await Deno.readTextFile(written!), markdown);
  assertStringIncludes(markdown, "| (a) Prior-year safe harbor: 100% of 2026 total tax $8,000.00");
  assertStringIncludes(
    markdown,
    "| (a) Prior-year safe harbor: 100% of 2026 Virginia net tax | $4,000.00 |",
  );
  assertStringIncludes(markdown, "| 1 | 2027-04-15 | $2,000.00 | $1,250.00 | $0.00 | $750.00 |");
});

Deno.test("literal: withholding exactly equal to the required annual payment leaves no gap and no short installment", async () => {
  const f = base();
  f.josh = ["$70,000.00", "$70,000.00", "$6,000.00", "$3,000.00"];
  f.maria = ["$30,000.00", "$30,000.00", "$2,000.00", "$1,000.00"];
  const books = await writeBooks(f);
  const { federal, virginia } = computeWorksheets(await readInputs(books, 2027), S2027);
  for (const w of [federal, virginia]) {
    assertEquals(w.withholding, w.requiredAnnual);
    assertEquals(w.gap, 0);
    assertEquals(w.installments.map((i) => i.shortfall), [0, 0, 0, 0]);
    assert(w.installments.every((i) => i.late.length === 0 && i.unpaid === 0));
  }
  const { markdown } = await runPenaltyCheck(opts(books, { dryRun: true }));
  assertEquals(markdown.match(/\| Gap to close \| \$0\.00 \|/g)?.length, 2);
});

Deno.test("literal: prior AGI $180,000 uses 110% federal and 100% Virginia for Test (a)", async () => {
  const f = base();
  f.priorAgi = "$180,000.00";
  const { federal, virginia } = await computed(f);
  assertEquals(federal.priorYearPct, 110);
  assertEquals(federal.testA, 880_000); // 110% of $8,000
  assertEquals(virginia.testA, 400_000); // 100% of $4,000
});

Deno.test("literal: a federal payment 11 days after the June 15 due date is late, clears Q2 first and carries the rest forward", async () => {
  const f = base();
  f.payments = [
    ["2027-04-10", "federal", "$750.00", "Q1"], // covers Q1's $750 shortfall on time
    ["2027-06-26", "federal", "$2,000.00", "Q2"],
  ];
  const { federal } = await computed(f);
  const [q1, q2, q3] = federal.installments;
  assertEquals(q1.shortfall, 0);
  assertEquals(q2.shortfall, 75_000); // not cleared retroactively on 2027-06-15
  assertEquals(q2.late, [{
    date: "2027-06-26",
    amount: 75_000,
    daysLate: 11,
    source: "estimated payment",
  }]);
  assertEquals(q2.unpaid, 0);
  assertEquals(q3.paymentsOnTime, 125_000); // the $1,250 remainder carried forward
  const books = await writeBooks(f);
  const { markdown } = await runPenaltyCheck(opts(books, { dryRun: true, quarter: 2 }));
  assertStringIncludes(markdown, "$750.00 estimated payment 2027-06-26, 11 days late");
});

Deno.test("literal: Virginia's May 1 schedule counts a 2027-03-27 payment and applies the $259 Spouse Tax Adjustment", async () => {
  const f = base();
  f.payments = [["2027-03-27", "Virginia", "$500.00", "Q1"]];
  const { virginia } = await computed(f);
  // Josh: 70,000 + 4,000 - 282.60 - 930; Maria: 30,000 + 4,000 - 282.60 - 930: both > $17,000.
  assertEquals(virginia.spouseTaxAdjustment, 25_900);
  assertEquals(virginia.netTax, 475_505 - 25_900);
  assertEquals(virginia.installments.map((i) => i.due), [
    "2027-05-01",
    "2027-06-15",
    "2027-09-15",
    "2028-01-15",
  ]);
  assertEquals(virginia.installments[0].paymentsOnTime, 50_000);
  assertEquals(virginia.installments[0].late, []);
});

Deno.test("Spouse Tax Adjustment is worked out, not assumed, when one spouse is under $17,000", async () => {
  const f = base();
  f.maria = ["$10,000.00", "$10,000.00", "$0.00", "$0.00"];
  f.llc = ["$0.00", "$0.00", "$0.00"];
  const { virginia } = await computed(f);
  // Joint taxable 80,000 - 20,260 = 59,740; the lower earner has 10,000 - 930 = 9,070.
  // Shares: tax(9,070) = 323.50 and tax(59,740 - 9,070 = 50,670) = 2,656.03.
  // Joint tax(59,740) = 3,177.55, so the adjustment is 3,177.55 - 2,979.53 = 198.02.
  assertEquals(virginia.spouseTaxAdjustment, 19_802);
});

Deno.test("Spouse Tax Adjustment meets the $259 maximum at the $17,000 line", async () => {
  const f = base();
  f.maria = ["$17,930.00", "$17,930.00", "$0.00", "$0.00"];
  f.llc = ["$0.00", "$0.00", "$0.00"];
  const { virginia } = await computed(f);
  // Maria's amount is exactly 17,000, so it is worked out: joint tax(67,670) = 3,633.53 less
  // tax(17,000) = 720.00 and tax(50,670) = 2,656.03 is 257.50, within $1.50 of the shortcut.
  assertEquals(virginia.spouseTaxAdjustment, 25_750);
});

Deno.test("Spouse Tax Adjustment caps the lower earner's share at half the joint taxable income", async () => {
  const f = base();
  f.josh = ["$15,000.00", "$15,000.00", "$0.00", "$0.00"];
  f.maria = ["$14,000.00", "$14,000.00", "$0.00", "$0.00"];
  f.llc = ["$0.00", "$0.00", "$0.00"];
  const { virginia } = await computed(f);
  // Joint taxable 29,000 - 20,260 = 8,740; both shares are its half, 4,370, taxed 101.10 each.
  // Joint tax(8,740) = 307.00, so the adjustment is 307.00 - 202.20 = 104.80.
  assertEquals(virginia.spouseTaxAdjustment, 10_480);
});

Deno.test("literal: an LLC loss means no SE tax, no SE or QBI deduction, and the loss reduces AGI", async () => {
  const f = base();
  f.llc = ["$1,000.00", "$1,500.00", "-$500.00"];
  const { federal } = await computed(f);
  assertEquals(federal.seTax, 0);
  assertEquals(federal.seDeduction, 0);
  assertEquals(federal.qbiDeduction, 0);
  assertEquals(federal.agi, 9_950_000); // 70,000 + 30,000 - 500
});

Deno.test("literal: wages over the $192,300 wage base leave no OASDI room, while Medicare SE tax applies", async () => {
  const f = base();
  f.josh = ["$200,000.00", "$200,000.00", "$30,000.00", "$9,000.00"];
  f.llc = ["$4,000.00", "$0.00", "$4,000.00"];
  const { federal } = await computed(f);
  // $2,000 each; 92.35% = $1,847.00 of SE earnings each.
  assertEquals(federal.seEarnings, [184_700, 184_700]);
  assertEquals(federal.seOasdi, [0, 22_903]); // Maria: 12.4% of 1,847.00 = 229.028
  assertEquals(federal.seMedicare, [5_356, 5_356]); // 2.9% of 1,847.00 = 53.563
  // 200,000 + 30,000 + 3,694 is under $250,000: no Additional Medicare Tax.
  assertEquals(federal.additionalMedicare, 0);
});

Deno.test("Additional Medicare Tax is 0.9% of combined wages and SE earnings over $250,000", async () => {
  const f = base();
  f.josh = ["$200,000.00", "$200,000.00", "$30,000.00", "$9,000.00"];
  f.maria = ["$60,000.00", "$60,000.00", "$5,000.00", "$2,000.00"];
  const { federal } = await computed(f);
  // 200,000 + 60,000 + 3,694 + 3,694 = 267,388; 0.9% of 17,388 = 156.492.
  assertEquals(federal.additionalMedicare, 15_649);
});

// ---------- refusals: nothing written ----------

async function refuses(
  change: (f: Fixture) => void,
  books: (dir: string) => Promise<void>,
  expected: string,
): Promise<void> {
  const f = base();
  change(f);
  const dir = await writeBooks(f);
  await books(dir);
  const err = await assertRejects(() => runPenaltyCheck(opts(dir)), PenaltyCheckError);
  assertStringIncludes(err.message, expected);
  assertEquals(
    await runCli([
      "penalty-check",
      "--year",
      "2027",
      "--quarter",
      "1",
      "--as-of",
      "2027-04-05",
      "--books-dir",
      dir,
    ]),
    1,
  );
  assertEquals(await worksheets(dir), []);
}

const none = () => {};
const y2027 = (dir: string, file: string) => path.join(dir, "tax", "2027", file);

Deno.test("literal: a missing withholding-maria.md refuses and names it", async () => {
  await refuses(none, (d) => Deno.remove(y2027(d, "withholding-maria.md")), "withholding-maria.md");
});

Deno.test("literal: withholding-josh.md without `## Totals` refuses and names both", async () => {
  await refuses(none, async (d) => {
    const p = y2027(d, "withholding-josh.md");
    await Deno.writeTextFile(p, (await Deno.readTextFile(p)).replace("## Totals", "## Sums"));
  }, "withholding-josh.md: missing `## Totals`");
});

Deno.test("literal: withholding-maria.md missing its Social Security wages row refuses and names the row", async () => {
  await refuses(none, async (d) => {
    const p = y2027(d, "withholding-maria.md");
    const text = await Deno.readTextFile(p);
    await Deno.writeTextFile(p, text.replace(/\| Social Security wages \|.*\n/, ""));
  }, "missing row `Social Security wages`");
});

Deno.test("literal: a duplicate Taxable income row in withholding-josh.md refuses and names the row", async () => {
  await refuses(none, async (d) => {
    const p = y2027(d, "withholding-josh.md");
    const text = await Deno.readTextFile(p);
    await Deno.writeTextFile(p, text.replace(/(\| Taxable income \|.*\n)/, "$1$1"));
  }, "duplicate row `Taxable income`");
});

Deno.test("literal: a TBD cell in return-figures.md refuses as a malformed amount", async () => {
  await refuses((f) => f.priorTax = "TBD", none as () => Promise<void>, "malformed amount `TBD`");
});

for (const bad of ["03/27/2027", "2027-02-30"]) {
  Deno.test(`literal: estimated-payments.md date ${bad} refuses as an invalid ISO date`, async () => {
    await refuses(
      (f) => f.payments = [[bad, "federal", "$100.00", "Q1"]],
      none as () => Promise<void>,
      `invalid ISO date \`${bad}\``,
    );
  });
}

Deno.test("literal: agency IRS refuses; only federal or Virginia", async () => {
  await refuses(
    (f) => f.payments = [["2027-04-10", "IRS", "$100.00", "Q1"]],
    none as () => Promise<void>,
    "invalid agency `IRS`",
  );
});

Deno.test("literal: LLC figures that do not add up refuse as an arithmetic mismatch", async () => {
  await refuses(
    (f) => f.llc = ["$5,000.00", "$1,000.00", "$3,500.00"],
    none as () => Promise<void>,
    "arithmetic mismatch",
  );
});

Deno.test("other malformed inputs refuse: missing section, wrong columns, stray rows, bad dates", async () => {
  const cases: [(f: Fixture) => void, (d: string) => Promise<void>, string][] = [
    [
      none,
      (d) => Deno.writeTextFile(y2027(d, "estimated-payments.md"), "# none\n"),
      "missing `## Payments`",
    ],
    [none, async (d) => {
      const p = y2027(d, "llc-income.md");
      await Deno.writeTextFile(
        p,
        (await Deno.readTextFile(p)).replace("| Figure | Amount |", "| Figure | Total |"),
      );
    }, "must have exactly the columns `Figure | Amount`"],
    [none, async (d) => {
      const p = y2027(d, "llc-income.md");
      await Deno.writeTextFile(p, (await Deno.readTextFile(p)) + "\n## Summary\n");
    }, "duplicate `## Summary`"],
    [none, async (d) => {
      const p = y2027(d, "withholding-josh.md");
      await Deno.writeTextFile(
        p,
        (await Deno.readTextFile(p)).replace("| Virginia withholding", "| Federal Withholding"),
      );
    }, "unexpected row `Federal Withholding`"],
    [(f) => f.josh[2] = "-$5.00", none as () => Promise<void>, "malformed amount `-$5.00`"],
    [
      (f) => f.payments = [["2026-12-31", "federal", "$1.00", "Q4"]],
      none as () => Promise<void>,
      "outside tax year 2027",
    ],
    [
      (f) => f.payments = [["2027-04-10", "federal", "$1.00", ""]],
      none as () => Promise<void>,
      "has no Period",
    ],
  ];
  for (const [change, mutate, expected] of cases) await refuses(change, mutate, expected);
});

Deno.test("amounts parse strictly", () => {
  assertEquals(parseAmount("$1,234.56", "x"), 123_456);
  assertEquals(parseAmount("$0", "x"), 0);
  assertEquals(parseAmount("-$500.00", "x", true), -50_000);
  for (const bad of ["TBD", "1,234.56", "$1,23.00", "$12.3", "$ 5", "$1,234.567"]) {
    let threw = false;
    try {
      parseAmount(bad, "x", true);
    } catch (e) {
      threw = e instanceof PenaltyCheckError;
    }
    assert(threw, bad);
  }
  assertEquals(formatMoney(-50_000), "-$500.00");
  assertEquals(formatMoney(123_456_789), "$1,234,567.89");
});

// ---------- immutable worksheets ----------

Deno.test("literal: an existing worksheet without --revision refuses and is left untouched", async () => {
  const books = await writeBooks(base());
  const first = await runPenaltyCheck(opts(books));
  await Deno.writeTextFile(first.written!, "Josh's annotated copy\n");
  const err = await assertRejects(() => runPenaltyCheck(opts(books)), PenaltyCheckError);
  assertStringIncludes(err.message, "--revision 2");
  assertEquals(await Deno.readTextFile(first.written!), "Josh's annotated copy\n");
  assertEquals(await worksheets(books), ["penalty-check-q1-2027-04-05.md"]);
});

Deno.test("literal: --revision 2 writes a -r2 file and leaves the original untouched", async () => {
  const books = await writeBooks(base());
  const first = await runPenaltyCheck(opts(books));
  const original = await Deno.readTextFile(first.written!);
  const second = await runPenaltyCheck(opts(books, { revision: 2 }));
  assertEquals(path.basename(second.written!), "penalty-check-q1-2027-04-05-r2.md");
  assertEquals(await Deno.readTextFile(first.written!), original);
  for (const bad of [1, 0, 2.5, NaN]) {
    await assertRejects(() => runPenaltyCheck(opts(books, { revision: bad })), PenaltyCheckError);
  }
});

Deno.test("literal: --dry-run prints the worksheet and writes no file (through the CLI)", async () => {
  const books = await writeBooks(base());
  const printed: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => printed.push(args.join(" "));
  try {
    const code = await runCli([
      "penalty-check",
      "--year",
      "2027",
      "--quarter",
      "1",
      "--as-of",
      "2027-04-05",
      "--books-dir",
      books,
      "--dry-run",
    ]);
    assertEquals(code, 0);
  } finally {
    console.log = original;
  }
  const out = printed.join("\n");
  assertStringIncludes(out, "# Penalty check: Q1 2027, as of 2027-04-05");
  assertStringIncludes(out, "## Federal");
  assertStringIncludes(out, "## Virginia");
  assertEquals(await worksheets(books), []);
});

Deno.test("CLI flags: --year and --quarter are required; bad quarter, as-of and revision refuse", async () => {
  const books = await writeBooks(base());
  const run = (...a: string[]) => runCli(["penalty-check", "--books-dir", books, ...a]);
  assertEquals(await run("--quarter", "1"), 1);
  assertEquals(await run("--year", "2027"), 1);
  assertEquals(await run("--year", "2027", "--quarter", "5"), 1);
  assertEquals(await run("--year", "2027", "--quarter", "1", "--as-of", "2027-02-30"), 1);
  assertEquals(
    await run("--year", "2027", "--quarter", "1", "--as-of", "2027-04-05", "--revision", "x"),
    1,
  );
  assertEquals(await worksheets(books), []);
  assertEquals(await run("--year", "2027", "--quarter", "1", "--as-of", "2027-04-05"), 0);
  assertEquals(await worksheets(books), ["penalty-check-q1-2027-04-05.md"]);
});

// ---------- task registration ----------

Deno.test("deno.json registers accounting:penalty-check with exactly the design's permissions", async () => {
  const config = JSON.parse(await Deno.readTextFile(path.join(REPO_ROOT, "deno.json")));
  const books = "$HOME/Dropbox/web-jam-llms/financial/books";
  const task: string = config.tasks["accounting:penalty-check"];
  assertEquals(
    task,
    `deno run --allow-env=HOME --allow-read=.,${books} --allow-write=.,${books} ` +
      "src/accounting/cli.ts penalty-check",
  );
  for (const forbidden of ["--allow-run", "--allow-net", "financial-private", "-A "]) {
    assert(!task.includes(forbidden), forbidden);
  }
});

Deno.test("deno task accounting:penalty-check --dry-run runs under its scoped permissions", async () => {
  // A made-up books folder inside the repository: the task may read `.` and the real books only.
  const books = await Deno.makeTempDir({ dir: REPO_ROOT, prefix: ".penalty-check-fixture-" });
  try {
    await writeBooks(base(), books);
    const out = await new Deno.Command("deno", {
      args: [
        "task",
        "-q",
        "accounting:penalty-check",
        "--year",
        "2027",
        "--quarter",
        "1",
        "--as-of",
        "2027-04-05",
        "--books-dir",
        books,
        "--dry-run",
      ],
      cwd: REPO_ROOT,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    assertEquals(out.code, 0, stderr);
    assertStringIncludes(new TextDecoder().decode(out.stdout), "## Virginia");
    assertEquals(await worksheets(books), []);
  } finally {
    await Deno.remove(books, { recursive: true });
  }
});
