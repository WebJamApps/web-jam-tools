// test/install_rustledger_script.test.ts — web-jam-tools#1991
//
// Offline unit tests for scripts/install-rustledger.sh covering every literal scenario in
// "The accounting skill" -> "Testing the accounting commands" (web-jam-music-media-design.md)
// without touching ~/.local/bin.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

const SCRIPT_PATH = new URL("../scripts/install-rustledger.sh", import.meta.url).pathname;
const TARGET = "x86_64-unknown-linux-gnu";

interface InstallerFixtureOptions {
  redirectLocation?: string | null;
  redirectFail?: boolean;
  tag?: string;
  existingVersion?: string;
  existingRawContent?: string;
  checksumOverride?: string;
  checksumFileContent?: string;
  archiveDownloadFail?: boolean;
  checksumDownloadFail?: boolean;
  symlinkEntry?: boolean;
  payloadRawContent?: string;
  extraArgs?: string[];
}

interface InstallerRunResult {
  code: number;
  stdout: string;
  stderr: string;
  installedText: string | null;
  installedMode: number;
  downloads: string[];
  stagingEntries: string[];
}

function makeFakeRledgerScript(version: string): string {
  return `#!/bin/sh\necho "rledger ${version}"\n`;
}

async function runInstallerFixture(
  opts: InstallerFixtureOptions = {},
): Promise<InstallerRunResult> {
  const root = await Deno.makeTempDir({ prefix: "install-rustledger-fixture-" });
  try {
    const bin = join(root, "bin");
    const dest = join(root, "dest");
    const payload = join(root, "payload");
    const repo = "https://github.com/rustledger/rustledger";
    const tag = opts.tag ?? "v0.25.0";
    const versionNum = tag.replace(/^v/, "");
    const archiveName = `rustledger-${tag}-${TARGET}.tar.gz`;
    const archiveUrl = `${repo}/releases/download/${tag}/${archiveName}`;
    const checksumUrl = `${archiveUrl}.sha256`;
    const redirectLocation = opts.redirectLocation === undefined
      ? `${repo}/releases/tag/${tag}`
      : opts.redirectLocation;

    await Deno.mkdir(bin, { recursive: true });
    await Deno.mkdir(dest, { recursive: true });
    await Deno.mkdir(payload, { recursive: true });

    const rledgerPath = join(dest, "rledger");
    if (opts.existingRawContent !== undefined) {
      await Deno.writeTextFile(rledgerPath, opts.existingRawContent);
      await Deno.chmod(rledgerPath, 0o755);
    } else if (opts.existingVersion !== undefined) {
      await Deno.writeTextFile(rledgerPath, makeFakeRledgerScript(opts.existingVersion));
      await Deno.chmod(rledgerPath, 0o755);
    }

    const payloadEntry = join(payload, "rledger");
    if (opts.symlinkEntry) {
      await Deno.symlink("/bin/echo", payloadEntry);
    } else if (opts.payloadRawContent !== undefined) {
      await Deno.writeTextFile(payloadEntry, opts.payloadRawContent);
      await Deno.chmod(payloadEntry, 0o755);
    } else {
      await Deno.writeTextFile(payloadEntry, makeFakeRledgerScript(versionNum));
      await Deno.chmod(payloadEntry, 0o755);
    }

    const archiveFile = join(root, archiveName);
    const tarRes = await new Deno.Command("tar", {
      args: ["-czf", archiveFile, "-C", payload, "rledger"],
      clearEnv: true,
      env: { PATH: "/usr/bin:/bin" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(tarRes.code, 0, new TextDecoder().decode(tarRes.stderr));

    const hash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", await Deno.readFile(archiveFile))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const checksumContent = opts.checksumFileContent ??
      `${opts.checksumOverride ?? hash}  ${archiveName}\n`;
    await Deno.writeTextFile(join(root, `${archiveName}.sha256`), checksumContent);

    await Deno.writeTextFile(
      join(bin, "uname"),
      '#!/bin/bash\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
    );
    await Deno.chmod(join(bin, "uname"), 0o755);

    await Deno.writeTextFile(
      join(bin, "curl"),
      `#!/bin/bash
head_only=0
destination=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) destination="$2"; shift 2 ;;
    --connect-timeout|--max-time|--retry|--retry-delay|--speed-limit|--speed-time) shift 2 ;;
    -*I*) head_only=1; shift ;;
    -*) shift ;;
    https://*|http://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [ "$head_only" -eq 1 ] && [ "$url" = "${repo}/releases/latest" ]; then
  echo "redirect" >> "$FIXTURE_ROOT/downloads"
  if [ "$FIXTURE_REDIRECT_FAIL" = "1" ]; then
    exit 22
  fi
  printf 'HTTP/2 302\\r\\n'
  if [ -n "$FIXTURE_REDIRECT_LOCATION" ]; then
    printf 'location: %s\\r\\n' "$FIXTURE_REDIRECT_LOCATION"
  fi
  printf '\\r\\n'
  exit 0
fi
if [ "$url" = "${archiveUrl}" ]; then
  echo "archive" >> "$FIXTURE_ROOT/downloads"
  if [ "$FIXTURE_ARCHIVE_FAIL" = "1" ]; then
    exit 22
  fi
  cp "$FIXTURE_ROOT/${archiveName}" "$destination"
  exit 0
fi
if [ "$url" = "${checksumUrl}" ]; then
  echo "checksum" >> "$FIXTURE_ROOT/downloads"
  if [ "$FIXTURE_CHECKSUM_FAIL" = "1" ]; then
    exit 22
  fi
  cp "$FIXTURE_ROOT/${archiveName}.sha256" "$destination"
  exit 0
fi
exit 99
`,
    );
    await Deno.chmod(join(bin, "curl"), 0o755);

    const out = await new Deno.Command("bash", {
      args: opts.extraArgs ?? [SCRIPT_PATH, dest],
      clearEnv: true,
      env: {
        HOME: root,
        PATH: `${bin}:/usr/bin:/bin`,
        FIXTURE_ROOT: root,
        FIXTURE_REDIRECT_FAIL: opts.redirectFail ? "1" : "0",
        FIXTURE_REDIRECT_LOCATION: redirectLocation ?? "",
        FIXTURE_ARCHIVE_FAIL: opts.archiveDownloadFail ? "1" : "0",
        FIXTURE_CHECKSUM_FAIL: opts.checksumDownloadFail ? "1" : "0",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();

    let installedText: string | null = null;
    let installedMode = 0;
    try {
      installedText = await Deno.readTextFile(rledgerPath);
      installedMode = (await Deno.stat(rledgerPath)).mode ?? 0;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }

    let downloads: string[] = [];
    try {
      downloads = (await Deno.readTextFile(join(root, "downloads"))).trim().split("\n").filter(
        Boolean,
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }

    const stagingEntries = [...Deno.readDirSync(dest)]
      .filter((entry) => entry.name.startsWith(".rustledger-install."))
      .map((entry) => entry.name);

    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
      installedText,
      installedMode,
      downloads,
      stagingEntries,
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("install-rustledger.sh installs verified release, sets 0755, prints version, leaves no staging dir", async () => {
  const result = await runInstallerFixture({ tag: "v0.25.0" });
  assertEquals(result.code, 0, result.stderr);
  assertStringIncludes(result.stdout, "rledger 0.25.0");
  assertEquals(result.installedText, makeFakeRledgerScript("0.25.0"));
  assertEquals(result.installedMode & 0o777, 0o755);
  assertEquals(result.downloads, ["redirect", "archive", "checksum"]);
  assertEquals(result.stagingEntries, []);
});

Deno.test("install-rustledger.sh skips download and exits 0 when existing rledger --version matches", async () => {
  const existing = makeFakeRledgerScript("0.24.0");
  const result = await runInstallerFixture({
    tag: "v0.24.0",
    existingVersion: "0.24.0",
  });
  assertEquals(result.code, 0, result.stderr);
  assertStringIncludes(result.stdout, "already up to date");
  assertEquals(result.installedText, existing);
  assertEquals(result.downloads, ["redirect"]);
  assertEquals(result.stagingEntries, []);
});

Deno.test("install-rustledger.sh refuses checksum mismatch, removes staging dir, leaves 0.24.0 untouched", async () => {
  const existing = makeFakeRledgerScript("0.24.0");
  const result = await runInstallerFixture({
    tag: "v0.25.0",
    existingVersion: "0.24.0",
    checksumOverride: "0".repeat(64),
  });
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "does not match its published checksum");
  assertEquals(result.installedText, existing);
  assertEquals(result.stagingEntries, []);
});

Deno.test("install-rustledger.sh refuses missing or malformed .sha256 and leaves existing binary untouched", async () => {
  const existing = makeFakeRledgerScript("0.24.0");

  const missing = await runInstallerFixture({
    tag: "v0.25.0",
    existingVersion: "0.24.0",
    checksumDownloadFail: true,
  });
  assertEquals(missing.code, 1);
  assertStringIncludes(missing.stderr, "failed to download");
  assertEquals(missing.installedText, existing);
  assertEquals(missing.stagingEntries, []);

  for (
    const badChecksum of [
      "",
      "not-a-hex-digest  rustledger.tar.gz\n",
      `${"a".repeat(63)}  rustledger-v0.25.0-${TARGET}.tar.gz\n`,
      `${"a".repeat(64)}  different-archive.tar.gz\n`,
    ]
  ) {
    const malformed = await runInstallerFixture({
      tag: "v0.25.0",
      existingVersion: "0.24.0",
      checksumFileContent: badChecksum,
    });
    assertEquals(malformed.code, 1, `expected failure for checksum ${JSON.stringify(badChecksum)}`);
    assertStringIncludes(malformed.stderr, "checksum");
    assertEquals(malformed.installedText, existing);
    assertEquals(malformed.stagingEntries, []);
  }
});

Deno.test("install-rustledger.sh refuses failed redirect or non-semver tag and leaves existing binary untouched", async () => {
  const existing = makeFakeRledgerScript("0.24.0");

  const failed = await runInstallerFixture({
    existingVersion: "0.24.0",
    redirectFail: true,
  });
  assertEquals(failed.code, 1);
  assertEquals(failed.installedText, existing);
  assertEquals(failed.downloads, ["redirect"]);

  for (
    const badLocation of [
      "",
      "https://github.com/rustledger/rustledger/releases/tag/latest",
      "https://github.com/rustledger/rustledger/releases/tag/v0.25.0-rc.1",
      "https://github.com/other/repo/releases/tag/v0.25.0",
    ]
  ) {
    const bad = await runInstallerFixture({
      existingVersion: "0.24.0",
      redirectLocation: badLocation,
    });
    assertEquals(bad.code, 1, `expected failure for location ${JSON.stringify(badLocation)}`);
    assertEquals(bad.installedText, existing);
    assertEquals(bad.downloads, ["redirect"]);
  }
});

Deno.test("install-rustledger.sh refuses archive whose rledger entry is a symlink and leaves existing binary untouched", async () => {
  const existing = makeFakeRledgerScript("0.24.0");
  const result = await runInstallerFixture({
    tag: "v0.25.0",
    existingVersion: "0.24.0",
    symlinkEntry: true,
  });
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "not a regular file");
  assertEquals(result.installedText, existing);
  assertEquals(result.stagingEntries, []);
});

Deno.test("install-rustledger.sh refuses extracted binary that fails --version and leaves existing binary untouched", async () => {
  const existing = makeFakeRledgerScript("0.24.0");
  const result = await runInstallerFixture({
    tag: "v0.25.0",
    existingVersion: "0.24.0",
    payloadRawContent: "#!/bin/sh\necho 'GLIBC_2.39 not found' >&2\nexit 127\n",
  });
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "failed --version");
  assertEquals(result.installedText, existing);
  assertEquals(result.stagingEntries, []);
  assertEquals(result.stdout, "");
});

Deno.test("install-rustledger.sh exits 2 with usage when <dest-dir> is missing", async () => {
  const result = await runInstallerFixture({ extraArgs: [SCRIPT_PATH] });
  assertEquals(result.code, 2);
  assertStringIncludes(result.stderr, "usage: install-rustledger.sh <dest-dir>");
  assert(result.downloads.length === 0);
});
