---
name: accounting
description: Keep Web Jam LLC's books in rustledger under ~/Dropbox/web-jam-llms/financial/books/. Record plain-text entries, file receipt scans, check the books with rledger, import the clean statement CSVs with rledger extract, and run the month-end close. No personal lines or amounts go to GitHub.
---

# /accounting — Web Jam LLC Double-Entry Bookkeeping in rustledger

This skill manages Web Jam LLC's books in rustledger, which reads Beancount's plain-text format
through its `rledger` command. It runs across Claude Code, Antigravity (agy), and Codex. Josh or
Maria communicates transactions in plain language at the laptop (e.g. "penn station, 22.86"), and
the agent writes the corresponding entries, files receipts, checks the books, imports the month's
clean statement files, or runs the month-end close.

Every command works on the year's Beancount books (`<year>.beancount`) and refuses any other file.

No bookkeeping is performed on a phone.

## Code and Data Separation

The skill text, its commands, and automated test suite live in this public repository
(`web-jam-tools`). All actual financial data, journals, statements, receipts, and reports
live exclusively in the private Dropbox folder:

```
~/Dropbox/web-jam-llms/financial/books/
```

**Hard Rule:** Never commit real books, balances, account numbers, or financial statements
to GitHub or include them in issue descriptions, commit messages, or PR bodies.

## Folder Layout

All accounting files reside in `~/Dropbox/web-jam-llms/financial/books/`:

- `<year>.beancount` — the year's books (e.g. `2026.beancount`)
- `importers.toml` — the import profile for each account, read by `rledger extract`
- `inbox/` — scanned receipts waiting to be filed
- `receipts/<year>/` — filed receipt PDFs organized by year (e.g. `receipts/2026/2026-11-10-penn-station.pdf`)
- `statements/<year>/` — the download cleaner's clean bank and card CSVs, mirroring each
  download's subfolder (e.g. `statements/2026/checking/Download.csv`), and Wave's one-time 2026
  export
- `sweep/` — personal account statements placed temporarily during quarterly sweeps, mirrored the
  same way
- `closed/<year>-<month>/` — the dated copy of the books and the month's reports, saved by the close
- `reports/<year>/` — year-to-date and annual balance sheets and profit & loss reports
- `tax/<year>/` — penalty-check inputs (`return-figures.md`, `withholding-josh.md`,
  `withholding-maria.md`, `estimated-payments.md`, `llc-income.md`),
  `penalty-check-worksheet.md`, and the annual tax package
- `mileage-<year>.csv` — gig and business travel mileage log
- `repeating-charges.md` — inventory of known recurring business subscriptions

The skill never deletes an accounting record.

## Accounts Brought In

Only two business accounts are imported:
1. Truist business checking (`Assets:Checking:Truist`)
2. Business credit card (`Liabilities:CreditCard`)

Personal bank or credit card accounts are **never** imported into the books.

## Entry Conventions

Record an entry with `deno task accounting:entry`, which appends it to `<year>.beancount` (or the
file named with `--books`, which must end in `.beancount`):

```sh
deno task accounting:entry --date 2026-11-10 --desc "Penn Station" --amount 22.86 \
  --category Expenses:Meals --from Liabilities:CreditCard --purpose "Lunch meeting" \
  --attendees "Josh, Maria" --receipt receipts/2026/2026-11-10-penn-station.pdf
```

Every entry records:
- Date (`YYYY-MM-DD`)
- Payee / Place / Payer
- Amount, in `USD`
- Category account (e.g. `Expenses:Meals`, `Expenses:Software`, `Income:Performance`)
- Payment source account (e.g. `Liabilities:CreditCard`, `Assets:Checking:Truist`)
- Business purpose metadata (`purpose: "..."`)
- Receipt metadata when a receipt exists (`receipt: "receipts/<year>/..."`)
- Meal attendees metadata when recording dining expenses (`attendees: "..."`)
- Owner metadata when paid or received personally (`owner: "Josh"` or `owner: "Maria"`)

In the books an entry reads:

```
2026-11-10 * "Penn Station"
  purpose: "Lunch meeting"
  attendees: "Josh, Maria"
  receipt: "receipts/2026/2026-11-10-penn-station.pdf"
  Expenses:Meals                           22.86 USD
  Liabilities:CreditCard                  -22.86 USD
```

Account names follow Beancount's rule: they start with `Assets`, `Liabilities`, `Equity`, `Income`
or `Expenses`, and each part after a `:` starts with a capital letter or digit, with no spaces.
The entry command opens, on January 1 of the entry's year, any account the books do not open yet.

## Checking the Books

Check the year's books with `deno task accounting:verify`, which runs `rledger check` on
`<year>.beancount` (or the file named with `--books`). `rledger` must be on PATH.

- The books are valid: it prints PASS and exits 0.
- `rledger check` reports an error: it prints FAILED with rustledger's diagnostic and exits 1.
- It cannot tell — `rledger` is not installed or cannot be run, or the books cannot be read: it
  prints REFUSED with the reason and exits 2. It never reports the books valid.

### Money Crossing Between Personal and Business

- **Business expense paid personally**: Recorded as a business expense offset by owner contribution:
  `Equity:OwnerContributions:Josh` or `Equity:OwnerContributions:Maria`.
- **Personal purchase on business account**: Recorded as money an owner withdrew:
  `Equity:OwnerDraws:Josh` or `Equity:OwnerDraws:Maria`. Never recorded as a business expense.

### Special Categories

- **AI Spending**: Every AI subscription and API charge is a business expense of Web Jam LLC
  (`Expenses:Software` or `Expenses:Subscriptions`), regardless of which account pays it.
- **Gear & Instruments**: Recorded as business equipment (`Assets:Equipment`) and added to the
  gear list. Tax depreciation is determined at year-end with the accountant.
- **Gig Income**: Income is recognized on the date of the performance (`Income:Performance`).
  Cash held personally is tracked under `Assets:CashOnHand:<Owner>`. When deposited into the
  business account, a transfer moves funds from `Assets:CashOnHand:<Owner>` to `Assets:Checking:Truist`.

## Receipt Filing

1. Scanned receipts land in `inbox/` as PDFs from the Dropbox mobile scanner or printer.
2. The agent moves the receipt from `inbox/` to `receipts/<year>/<date>-<place-slug>.pdf`
   using `deno task accounting:receipt`.
3. The relative receipt path is tied to the entry by passing it to `accounting:entry` as
   `--receipt receipts/<year>/<filename>`, which writes the metadata line
   `receipt: "receipts/<year>/<filename>"`.
4. Where no receipt exists, the entry itself (with date, place, amount, and purpose) serves as the record.

## Monthly Routine: Bank Import & Close

1. **Clean downloads (Josh, in his own terminal)**: Josh gets each business account's statement
   file and runs `deno task accounting:clean-download <file-or-folder>` on it himself, as "Each
   month" and "What never reaches an agent" in the design set out. The clean CSV
   (`date,description,amount,id`) lands in `statements/<year>/`; an agent never opens a download as
   it was produced. An account with no downloadable file is typed in by Josh.
   - Given a folder anywhere under `~/Dropbox/financial-private/` (for example `checking/` or
     `credit-card/`), the cleaner cleans every `.csv`, `.ofx`, `.qfx` and `.qbo` file in it, each on
     its own, and ends with `Summary: cleaned <N>, refused <M>`. It exits 0 only when none was
     refused.
   - Each clean file mirrors its download's subfolder: `checking/Download.csv` becomes
     `statements/<year>/checking/Download.csv`, so same-named downloads never collide. Import it
     by the path printed by the cleaner. When files with the same clean filename share a relative
     subfolder inside and beside `downloads/`, the first clean CSV keeps its path. The other
     goes under `_sources/` within that year's folder or `sweep/`, using its path from the
     private folder. A new flat file beside `downloads/` uses `_sources/` so flat files inside
     `downloads/` keep their usual paths. When a prior run produced a conflicting CSV, the
     cleaner may request access to read that file. If the source remains unclear, the cleaner
     leaves the existing CSV intact and refuses the new write.
   - The design's "The download cleaner" bullet holds the literal cases, including what a folder
     run skips and refuses.
2. **Import**: Import each clean file into the year's books with its account's profile from
   `importers.toml`:
   ```sh
   deno task accounting:import --statement statements/<year>/<file>.csv --importer <profile>
   ```
   It runs `rledger extract` with `--config` pointing at the books' own `importers.toml` (or the
   file named with `--config`), `--importer` naming the profile, and `--ledger` naming the year's
   books. Why `--config` is always passed is explained under "Each month" in the design, which
   also holds the literal cases.
   - `--ledger` lets rustledger 0.25+ read the account's currency from its `open` directive in
     the books. It never skips a line; only `--existing` does that.
   - Each profile in `importers.toml` still sets `currency = "USD"`, so an import works even
     before the account's `open` directive is in the books.
   - A line with a bank line id is matched by its id: it is left out when the books already hold
     that id as `bank_id` metadata or the file carries it earlier, and a `0.00` line is left out.
     The rest are sorted by date, keeping the file's order within a date, and go through
     `rledger extract` without `--existing`, so two identical same-day purchases with their own
     ids are both kept.
   - rustledger prints the transactions in date order and may reorder lines that share a date,
     so each extracted transaction is paired with its line by date and amount. The description
     breaks a tie between lines with the same date and amount; the file's order decides only
     between lines whose date, amount and description are all the same. Each imported
     transaction gets its line's `bank_id: "<id>"`. If the count, a date or an amount does not
     match the lines, or a transaction's description matches none of the differing lines it could
     belong to, it refuses.
   - A line with no id goes through `rledger extract --existing` naming the year's books.
   - Either way, running a file twice adds nothing.
   - The profile's `mappings` give each line its category, matched on the description; a line no
     mapping places lands in its `default_expense` or `default_income` account. Ask Josh about
     any line the profile cannot place.
   - The extracted lines are staged with the books, and any account they use that the books do
     not open yet is opened on January 1 of the earliest imported line's year. The staged books
     must pass `rledger check` before they replace the books.
   - It refuses, and leaves the books exactly as they were, when the file is not a clean CSV or
     cannot be read, `rledger` cannot run, `importers.toml` cannot be read, the profile is not
     found, the books cannot be read, the extracted lines do not match the file's lines in count,
     date or amount, or the staged books fail `rledger check`. `--dry-run` shows what it would
     import.
3. **Month-End Close**: Once the month's lines are in and match the statement:
   ```sh
   deno task accounting:close-month --year <year> --month <month> --balance <account>=<amount>
   ```
   Give one `--balance` for each account, with the statement's ending balance. The close:
   - Writes each balance as a `balance` line dated the first day of the following month (e.g.
     `2026-04-01 balance Assets:Checking:Truist 5420.50 USD` for March), so a purchase on the
     statement's last day is counted.
   - Checks the books with those lines with `rledger check` first. A balance that does not match
     the books is refused with rustledger's diagnostic, and nothing is written.
   - Saves a dated copy of the books, a balance sheet and the month's income statement under
     `closed/<year>-<month>/`, then writes the books. A month already closed is refused.
   - From then on, any edit that changes that month's totals fails `rledger check`.

## The Move from Wave

The 2026 books are rebuilt once, as "The move from Wave" in the design sets out:

1. The checking and credit card downloads for 2026 sit in their own folders under
   `~/Dropbox/financial-private/`, such as `checking/` and `credit-card/`. Josh cleans each folder
   with the download cleaner in his own terminal.
2. Wave's 2026 export holds no Social Security, bank account or card numbers, so it does not go
   through the cleaner. Josh saves it directly into `statements/2026/`, where its categories stay
   intact for comparison.
3. The agent builds the year from the clean bank and card files and compares the result with
   Wave's export, categories included. Each mismatch, and each line it cannot place in a category,
   goes to Josh for a ruling. Wave itself is left untouched as the old record.

## Tasks Reference

All accounting operations run via registered `deno task` commands in `deno.json`:

- `deno task accounting:entry` — Record a new entry in the year's Beancount books.
- `deno task accounting:receipt` — File a receipt PDF from `inbox/` to `receipts/<year>/`.
- `deno task accounting:import` — Import a clean statement CSV through `rledger extract`.
- `deno task accounting:close-month` — Write the statement balances, check the books, and save the dated copy and reports.
- `deno task accounting:verify` — Check the year's Beancount books with `rledger check`.
- `deno task accounting:cli init-books` — Create the books directory structure.

The tasks can read and write within the repository and the default books folder. Place statements
and receipts in the books folder before using them; custom paths outside these locations require an
explicit `deno run` invocation with permissions for those paths.
