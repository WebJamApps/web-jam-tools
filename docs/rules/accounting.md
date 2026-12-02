# Accounting & rustledger Rules

- **Keep `$HOME` Literal in `update-all.sh --dry-run` Under `set -u`:** Because `scripts/update-all.sh` runs with `set -u` and `test/update_all_script.test.ts` runs `--dry-run` under `clearEnv: true` with `HOME` unset, dry-run log lines that display `$HOME` must escape it (`\$HOME`), and new `update-all.sh` steps must be mocked in `runUpdateAll()` so existing `update-all` tests stay isolated.
- **Reuse `rledger` on `PATH` in Accounting Tests:** `test/accounting/accounting.test.ts` must reuse an already-installed executable `rledger` on `PATH` (as on the laptop and in CircleCI) before falling back to `scripts/install-rustledger.sh` into a temporary directory, keeping accounting tests fast and avoiding redundant GitHub downloads.
