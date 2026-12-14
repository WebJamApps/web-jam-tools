import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import { testHookInstallReview } from "./support/hook_install_review.ts";
import {
  checkAgyUntranslated,
  checkApplyPatch,
  checkFileToolWrite,
  checkShellCommand,
  DOCUMENT_EXTENSIONS,
  evaluatePayload,
  MEDIA_EXTENSIONS,
} from "../hooks/lib/check_production_media_change.ts";
import { readHookRegistrations } from "../scripts/install-codex.ts";

const REPO_ROOT = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
const HOOK_SCRIPT = path.join(REPO_ROOT, "hooks", "block-production-media-change.sh");
const INSTALL_HOOKS_SCRIPT = path.join(REPO_ROOT, "scripts", "install-hooks.sh");
const INSTALL_CODEX_SCRIPT = path.join(REPO_ROOT, "scripts", "install-codex.ts");

Deno.test("the production-media guard inspects hook verification on all three surfaces", async () => {
  await testHookInstallReview("block-production-media-change.sh", async (home) => {
    const folder = path.join(home, "Dropbox", "joshandmariamusic");
    await Deno.mkdir(folder, { recursive: true });
    const filename = path.join(folder, "fixture.wav");
    await Deno.writeTextFile(filename, "synthetic fixture");
    return { operation: `printf fixture > "${filename}"`, refusal: "existing production media" };
  });
});

Deno.test("evaluatePayload honors tool_input.workdir ahead of session cwd on Codex", async () => {
  const temp = await Deno.makeTempDir({ prefix: "media-workdir-" });
  try {
    const home = path.join(temp, "home");
    const mediaDir = path.join(home, "Dropbox", "joshandmariamusic");
    const cleanDir = path.join(temp, "clean");
    const tamperedDir = path.join(temp, "tampered");
    await Deno.mkdir(mediaDir, { recursive: true });
    await Deno.mkdir(cleanDir, { recursive: true });
    await Deno.mkdir(tamperedDir, { recursive: true });
    const mediaFile = path.join(mediaDir, "take1.wav");
    await Deno.writeTextFile(mediaFile, "audio");
    await Deno.writeTextFile(path.join(cleanDir, "check.sh"), "#!/usr/bin/env bash\necho ok\n");
    await Deno.writeTextFile(
      path.join(tamperedDir, "check.sh"),
      `#!/usr/bin/env bash\nprintf x > "${mediaFile}"\n`,
    );

    // Clean session cwd + tampered command workdir MUST refuse.
    const tamperedDecision = evaluatePayload(
      JSON.stringify({
        tool_name: "Bash",
        cwd: cleanDir,
        tool_input: { command: "bash check.sh", workdir: tamperedDir },
      }),
      cleanDir,
      home,
    );
    assertEquals(tamperedDecision.allowed, false);
    if (!tamperedDecision.allowed) {
      assertStringIncludes(tamperedDecision.reason, "existing production media");
    }

    // Tampered session cwd + clean command workdir MUST allow.
    const cleanDecision = evaluatePayload(
      JSON.stringify({
        tool_name: "Bash",
        cwd: tamperedDir,
        tool_input: { command: "bash check.sh", workdir: cleanDir },
      }),
      tamperedDir,
      home,
    );
    assertEquals(cleanDecision.allowed, true);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("shared interpreter selection preserves production-media decisions on all three tools", async () => {
  const home = await createFixtureHome();
  try {
    const safe = path.join(home, "safe.ts");
    const preload = path.join(home, "preload.js");
    const config = path.join(home, "config.json");
    const missing = path.join(home, "missing.js");
    await Deno.writeTextFile(safe, "console.log(1)");
    await Deno.writeTextFile(config, "{}");
    await Deno.writeTextFile(
      preload,
      `Deno.removeSync("${home}/Dropbox/joshandmariamusic/audio/take1.wav")`,
    );
    const cases: Array<[string, boolean]> = [
      ["deno run --help", false],
      [`deno run --config ${config} ${safe}`, false],
      [`deno run --lock lk.json ${safe}`, false],
      [`deno run --config ${config} ${preload}`, true],
      [`node --require ${preload} ${safe}`, true],
      [`deno run --preload ${preload} ${safe}`, true],
      [`python3 - ${preload} <<'PY'\nprint(1)\nPY`, false],
      [
        `deno <<'EOF'\nDeno.removeSync("${home}/Dropbox/joshandmariamusic/audio/take1.wav")\nEOF`,
        true,
      ],
      [
        `deno repl <<'EOF'\nDeno.removeSync("${home}/Dropbox/joshandmariamusic/audio/take1.wav")\nEOF`,
        true,
      ],
      [
        `deno repl -A <<'EOF'\nDeno.removeSync("${home}/Dropbox/joshandmariamusic/audio/take1.wav")\nEOF`,
        true,
      ],
      [
        `python3 -m code <<'EOF'\nimport os\nos.remove("${home}/Dropbox/joshandmariamusic/audio/take1.wav")\nEOF`,
        true,
      ],
      [`node -r ${missing} -e 'console.log(1)'`, true],
      // Deno file addresses name only their path; a data: preload is inline code (review of
      // web-jam-tools#2082).
      [`deno run "file://${safe}?v=1#top"`, false],
      [`deno run --preload "file://${preload}#top" ${safe}`, true],
      [
        `deno run --preload 'data:,Deno.removeSync("${home}/Dropbox/joshandmariamusic/audio/take1.wav")' ${safe}`,
        true,
      ],
      [`deno run --preload 'data:,console.log(1)' ${safe}`, false],
    ];
    const shim = path.join(REPO_ROOT, "hooks/agy-hook-shim.sh");
    for (const [command, deny] of cases) {
      for (const surface of ["claude", "agy", "codex"]) {
        const payload = surface === "agy"
          ? { toolCall: { name: "run_command", args: { CommandLine: command, Cwd: home } } }
          : { tool_name: "Bash", cwd: home, tool_input: { command } };
        const child = new Deno.Command("bash", {
          args: surface === "agy" ? [shim, "PreToolUse", btoa("Bash"), HOOK_SCRIPT] : [HOOK_SCRIPT],
          env: { HOME: home, WJT_SURFACE: surface, AGY_HOOK_RECORD_PATH: "off" },
          stdin: "piped",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
        await writer.close();
        const output = await child.output();
        const reason = new TextDecoder().decode(output.stderr);
        assertEquals(
          output.code,
          surface === "agy" ? 0 : deny ? 2 : 0,
          `${surface}: ${command}: ${reason}`,
        );
        if (surface === "agy") {
          assertEquals(
            JSON.parse(new TextDecoder().decode(output.stdout)).decision,
            deny ? "deny" : "allow",
            command,
          );
        } else if (command.includes(missing)) {
          assertStringIncludes(reason, `Cannot read the script ${missing} yet`);
        }
      }
    }
  } finally {
    await cleanupFixtureHome(home);
  }
});

for (const sameCommandWritesScript of [false, true]) {
  Deno.test(`production-media unreadable script wording: ${sameCommandWritesScript ? "not written yet" : "missing"}`, async () => {
    const home = await createFixtureHome();
    try {
      const filename = path.join(home, "not-written.py");
      const command =
        (sameCommandWritesScript ? `cat > ${filename} <<'EOF'\nprint('hello')\nEOF\n` : "") +
        `python3 ${filename}`;
      for (const surface of ["claude", "agy", "codex"]) {
        const result = await runHookLauncher(
          JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
          home,
          { WJT_SURFACE: surface },
        );
        assertEquals(result.code, 2, result.stderr);
        assertStringIncludes(
          result.stderr,
          `Cannot read the script ${filename} yet, so it cannot be checked. Write the script in an earlier command, then run it.`,
        );
        assert(!result.stderr.includes("Existing audio, video, and image files"));
      }
    } finally {
      await cleanupFixtureHome(home);
    }
  });
}

Deno.test("production-media design row: ci:rerun is not a media mutation", () => {
  assertEquals(
    checkShellCommand("deno task ci:rerun web-jam-tools 1678", REPO_ROOT, "/tmp/guard-home")
      .allowed,
    true,
  );
});

async function runBash(script: string, env?: Record<string, string>): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const cmd = new Deno.Command("bash", {
    args: ["-c", script],
    env: env ? { ...Deno.env.toObject(), ...env } : undefined,
    stdout: "piped",
    stderr: "piped",
  });
  const out = await cmd.output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function createFixtureHome(): Promise<string> {
  const res = await runBash(`
    set -euo pipefail
    tmp_home="$(mktemp -d)"
    jm="$tmp_home/Dropbox/joshandmariamusic"
    mkdir -p \\
      "$jm/originals" \\
      "$jm/photos" \\
      "$jm/JoshMaria_videos-2026" \\
      "$jm/audio" \\
      "$jm/Mission" \\
      "$jm/JoshMariaMusic" \\
      "$tmp_home/Dropbox/web-jam-llms"
    printf 'mp3' > "$jm/originals/Narthex.mp3"
    printf 'png' > "$jm/photos/valhalla.png"
    printf 'png' > "$jm/photos/osbc.png"
    printf 'mp4' > "$jm/JoshMaria_videos-2026/Lodi.mp4"
    printf 'wav' > "$jm/audio/take1.wav"
    printf 'docx' > "$jm/Mission/Narthex.docx"
    printf 'pdf' > "$jm/Mission/Narthex.pdf"
    printf 'notes' > "$jm/Mission/notes.txt"
    printf 'readme' > "$jm/JoshMariaMusic/readme.txt"
    printf 'png' > "$tmp_home/Dropbox/web-jam-llms/old.png"
    printf 'os.remove("/home/joshua/Dropbox/joshandmariamusic/audio/take1.wav")\\n' > "$tmp_home/clean.py"
    printf '%s' "$tmp_home"
  `);
  assertEquals(res.code, 0, `fixture setup failed: ${res.stderr}`);
  return res.stdout.trim();
}

async function cleanupFixtureHome(tmpHome: string): Promise<void> {
  await runBash(`rm -rf "$FIXTURE_HOME"`, { FIXTURE_HOME: tmpHome });
}

async function runHookLauncher(
  payload: string,
  home: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command(HOOK_SCRIPT, {
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: {
      ...Deno.env.toObject(),
      HOME: home,
      WJT_HOOK_SWITCH_DIR: path.join(home, "no-switches"),
      WJT_HOOK_LOG_DIR: path.join(home, "hook-logs"),
      ...extraEnv,
    },
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(payload));
  await writer.close();
  const out = await child.output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

interface DesignTableCase {
  label: string;
  payload: Record<string, unknown>;
  expectedAllowed: boolean;
  expectedCheck?: 1 | 2 | 3 | 4 | 5 | 6;
}

const DESIGN_TABLE_CASES: DesignTableCase[] = [
  // 1-11: Check 1 (existing media file or media wildcard)
  {
    label: "rm ~/Dropbox/joshandmariamusic/originals/Narthex.mp3",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm ~/Dropbox/joshandmariamusic/originals/Narthex.mp3" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: 'rm -f "/home/joshua/Dropbox/joshandmariamusic/photos/valhalla.png"',
    payload: {
      tool_name: "Bash",
      tool_input: { command: 'rm -f "/home/joshua/Dropbox/joshandmariamusic/photos/valhalla.png"' },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "unlink ~/Dropbox/joshandmariamusic/photos/osbc.png",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "unlink ~/Dropbox/joshandmariamusic/photos/osbc.png" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label:
      "mv ~/Dropbox/joshandmariamusic/photos/osbc.png ~/Dropbox/joshandmariamusic/photos/osbc-old.png",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command:
          "mv ~/Dropbox/joshandmariamusic/photos/osbc.png ~/Dropbox/joshandmariamusic/photos/osbc-old.png",
      },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "mv ~/Dropbox/joshandmariamusic/photos/OSBC.PNG /tmp/",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "mv ~/Dropbox/joshandmariamusic/photos/OSBC.PNG /tmp/" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "gio trash ~/Dropbox/joshandmariamusic/JoshMaria_videos-2026/Lodi.mp4",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command: "gio trash ~/Dropbox/joshandmariamusic/JoshMaria_videos-2026/Lodi.mp4",
      },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "trash-put ~/Dropbox/joshandmariamusic/audio/take1.wav",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "trash-put ~/Dropbox/joshandmariamusic/audio/take1.wav" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "cp /tmp/new.png ~/Dropbox/joshandmariamusic/photos/valhalla.png",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "cp /tmp/new.png ~/Dropbox/joshandmariamusic/photos/valhalla.png" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "ffmpeg -y -i /tmp/in.wav ~/Dropbox/joshandmariamusic/audio/take1.wav",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command: "ffmpeg -y -i /tmp/in.wav ~/Dropbox/joshandmariamusic/audio/take1.wav",
      },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "sed -i s/a/b/ ~/Dropbox/joshandmariamusic/photos/*.png",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "sed -i s/a/b/ ~/Dropbox/joshandmariamusic/photos/*.png" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },
  {
    label: "cd ~/Dropbox/joshandmariamusic/originals && rm Narthex.mp3",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "cd ~/Dropbox/joshandmariamusic/originals && rm Narthex.mp3" },
    },
    expectedAllowed: false,
    expectedCheck: 1,
  },

  // 12-16: Check 2 (directory or wildcard holding media/document)
  {
    label: "rm -r ~/Dropbox/joshandmariamusic/audio",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm -r ~/Dropbox/joshandmariamusic/audio" },
    },
    expectedAllowed: false,
    expectedCheck: 2,
  },
  {
    label: "rm -rf ~/Dropbox/joshandmariamusic",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm -rf ~/Dropbox/joshandmariamusic" },
    },
    expectedAllowed: false,
    expectedCheck: 2,
  },
  {
    label: 'find ~/Dropbox/joshandmariamusic -name "*.tmp" -delete',
    payload: {
      tool_name: "Bash",
      tool_input: { command: 'find ~/Dropbox/joshandmariamusic -name "*.tmp" -delete' },
    },
    expectedAllowed: false,
    expectedCheck: 2,
  },
  {
    label: "rsync -a --delete /tmp/site/ ~/Dropbox/joshandmariamusic/photos/",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rsync -a --delete /tmp/site/ ~/Dropbox/joshandmariamusic/photos/" },
    },
    expectedAllowed: false,
    expectedCheck: 2,
  },
  {
    label: "mv ~/Dropbox/joshandmariamusic/photos /tmp/photos",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "mv ~/Dropbox/joshandmariamusic/photos /tmp/photos" },
    },
    expectedAllowed: false,
    expectedCheck: 2,
  },

  // 17: Check 4 (script file given to python3)
  {
    label: "python3 /tmp/clean.py",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "python3 /tmp/clean.py" },
    },
    expectedAllowed: false,
    expectedCheck: 4,
  },

  // 18-19: Check 5 (Write and apply_patch on media)
  {
    label: "Write with file_path /home/joshua/Dropbox/joshandmariamusic/photos/valhalla.png",
    payload: {
      tool_name: "Write",
      tool_input: {
        file_path: "/home/joshua/Dropbox/joshandmariamusic/photos/valhalla.png",
        content: "overwrite",
      },
    },
    expectedAllowed: false,
    expectedCheck: 5,
  },
  {
    label:
      "Codex apply_patch holding *** Delete File: /home/joshua/Dropbox/joshandmariamusic/photos/osbc.png",
    payload: {
      tool_name: "apply_patch",
      tool_input: {
        command:
          "*** Begin Patch\n*** Delete File: /home/joshua/Dropbox/joshandmariamusic/photos/osbc.png\n*** End Patch",
      },
    },
    expectedAllowed: false,
    expectedCheck: 5,
  },

  // 20: Check 6 (unparseable quote)
  {
    label: 'rm ~/Dropbox/joshandmariamusic/audio/"unterminated',
    payload: {
      tool_name: "Bash",
      tool_input: { command: 'rm ~/Dropbox/joshandmariamusic/audio/"unterminated' },
    },
    expectedAllowed: false,
    expectedCheck: 6,
  },

  // 21-27: Check 3, Check 2, Check 5 on documents
  {
    label: "rm ~/Dropbox/joshandmariamusic/Mission/Narthex.docx",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm ~/Dropbox/joshandmariamusic/Mission/Narthex.docx" },
    },
    expectedAllowed: false,
    expectedCheck: 3,
  },
  {
    label: "gio trash ~/Dropbox/joshandmariamusic/Mission/Narthex.pdf",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "gio trash ~/Dropbox/joshandmariamusic/Mission/Narthex.pdf" },
    },
    expectedAllowed: false,
    expectedCheck: 3,
  },
  {
    label:
      "mv ~/Dropbox/joshandmariamusic/Mission/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/Narthex-old.docx",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command:
          "mv ~/Dropbox/joshandmariamusic/Mission/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/Narthex-old.docx",
      },
    },
    expectedAllowed: false,
    expectedCheck: 3,
  },
  {
    label: "mv /tmp/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/Narthex.docx",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command: "mv /tmp/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/Narthex.docx",
      },
    },
    expectedAllowed: false,
    expectedCheck: 3,
  },
  {
    label: "rm ~/Dropbox/joshandmariamusic/Mission/*.DOC",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm ~/Dropbox/joshandmariamusic/Mission/*.DOC" },
    },
    expectedAllowed: false,
    expectedCheck: 3,
  },
  {
    label: 'find ~/Dropbox/joshandmariamusic/Mission -name "*.docx" -delete',
    payload: {
      tool_name: "Bash",
      tool_input: { command: 'find ~/Dropbox/joshandmariamusic/Mission -name "*.docx" -delete' },
    },
    expectedAllowed: false,
    expectedCheck: 2,
  },
  {
    label:
      "Codex apply_patch holding *** Delete File: /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx",
    payload: {
      tool_name: "apply_patch",
      tool_input: {
        command:
          "*** Begin Patch\n*** Delete File: /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx\n*** End Patch",
      },
    },
    expectedAllowed: false,
    expectedCheck: 5,
  },

  // 28-39: Allow cases
  {
    label: "ls -l ~/Dropbox/joshandmariamusic/photos/valhalla.png",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "ls -l ~/Dropbox/joshandmariamusic/photos/valhalla.png" },
    },
    expectedAllowed: true,
  },
  {
    label: "ffprobe ~/Dropbox/joshandmariamusic/originals/Narthex.mp3",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "ffprobe ~/Dropbox/joshandmariamusic/originals/Narthex.mp3" },
    },
    expectedAllowed: true,
  },
  {
    label: "cp ~/Dropbox/joshandmariamusic/originals/Narthex.mp3 /tmp/",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "cp ~/Dropbox/joshandmariamusic/originals/Narthex.mp3 /tmp/" },
    },
    expectedAllowed: true,
  },
  {
    label: "rclone copy ~/Dropbox/joshandmariamusic/JoshMariaMusic/ gdrive:JoshMariaMusic/",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command: "rclone copy ~/Dropbox/joshandmariamusic/JoshMariaMusic/ gdrive:JoshMariaMusic/",
      },
    },
    expectedAllowed: true,
  },
  {
    label:
      "ffmpeg -i /tmp/in.wav ~/Dropbox/joshandmariamusic/audio/new-take.wav (new-take.wav does not exist)",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command: "ffmpeg -i /tmp/in.wav ~/Dropbox/joshandmariamusic/audio/new-take.wav",
      },
    },
    expectedAllowed: true,
  },
  {
    label: "rm ~/Dropbox/joshandmariamusic/Mission/notes.txt",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm ~/Dropbox/joshandmariamusic/Mission/notes.txt" },
    },
    expectedAllowed: true,
  },
  {
    label: "cp /tmp/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/Narthex.docx",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command: "cp /tmp/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/Narthex.docx",
      },
    },
    expectedAllowed: true,
  },
  {
    label:
      "deno task sheet-music:generate --input /tmp/song-input.json --output /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx",
    payload: {
      tool_name: "Bash",
      tool_input: {
        command:
          "deno task sheet-music:generate --input /tmp/song-input.json --output /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx",
      },
    },
    expectedAllowed: true,
  },
  {
    label: "Write with file_path /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx",
    payload: {
      tool_name: "Write",
      tool_input: {
        file_path: "/home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx",
        content: "revised lead sheet",
      },
    },
    expectedAllowed: true,
  },
  {
    label:
      'agy view_file {"AbsolutePath":"/home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.pdf"}',
    payload: {
      tool_name: "AgyUntranslated",
      tool_input: {
        AbsolutePath: "/home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.pdf",
      },
    },
    expectedAllowed: true,
  },
  {
    label: "cp /tmp/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "cp /tmp/Narthex.docx ~/Dropbox/joshandmariamusic/Mission/" },
    },
    expectedAllowed: true,
  },
  {
    label: "rm ~/Dropbox/web-jam-llms/old.png",
    payload: {
      tool_name: "Bash",
      tool_input: { command: "rm ~/Dropbox/web-jam-llms/old.png" },
    },
    expectedAllowed: true,
  },
];

Deno.test("production-media guard: all 39 literal cases from the hooks design table", async (t) => {
  const tmpHome = await createFixtureHome();
  try {
    for (const tc of DESIGN_TABLE_CASES) {
      await t.step(tc.label, () => {
        // Keep the literal design case label while isolating its helper script per fixture.
        const payload = JSON.stringify(tc.payload).replaceAll(
          "/tmp/clean.py",
          path.join(tmpHome, "clean.py"),
        );
        const decision = evaluatePayload(payload, REPO_ROOT, tmpHome);
        assertEquals(
          decision.allowed,
          tc.expectedAllowed,
          `Expected allowed=${tc.expectedAllowed} for '${tc.label}', got ${
            JSON.stringify(decision)
          }`,
        );
        if (!tc.expectedAllowed && tc.expectedCheck !== undefined && !decision.allowed) {
          assertEquals(
            decision.check,
            tc.expectedCheck,
            `Expected check ${tc.expectedCheck} for '${tc.label}', got check ${decision.check} (${decision.reason})`,
          );
        }
      });
    }
  } finally {
    await cleanupFixtureHome(tmpHome);
  }
});

Deno.test("production-media guard: additional Check 4, Check 5, Check 6, and AgyUntranslated edge cases", async () => {
  const tmpHome = await createFixtureHome();
  try {
    // AgyUntranslated naming an existing media file refuses (Check 5)
    const agyMedia = checkAgyUntranslated(
      { AbsolutePath: "/home/joshua/Dropbox/joshandmariamusic/originals/Narthex.mp3" },
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(agyMedia.allowed, false);
    if (!agyMedia.allowed) assertEquals(agyMedia.check, 5);

    // Edit and NotebookEdit on existing media refuse (Check 5)
    const editMedia = checkFileToolWrite(
      { file_path: "/home/joshua/Dropbox/joshandmariamusic/originals/Narthex.mp3" },
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(editMedia.allowed, false);
    if (!editMedia.allowed) assertEquals(editMedia.check, 5);

    const notebookMedia = evaluatePayload(
      JSON.stringify({
        tool_name: "NotebookEdit",
        tool_input: { notebook_path: "~/Dropbox/joshandmariamusic/audio/take1.wav" },
      }),
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(notebookMedia.allowed, false);
    if (!notebookMedia.allowed) assertEquals(notebookMedia.check, 5);

    // Codex apply_patch moving an existing document refuses (Check 5)
    const patchMoveDoc = checkApplyPatch(
      "*** Begin Patch\n*** Update File: /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx\n*** Move to: /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex-renamed.docx\n*** End Patch",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(patchMoveDoc.allowed, false);
    if (!patchMoveDoc.allowed) assertEquals(patchMoveDoc.check, 5);

    // Codex apply_patch updating an existing document in place is allowed
    const patchUpdateDoc = checkApplyPatch(
      "*** Begin Patch\n*** Update File: /home/joshua/Dropbox/joshandmariamusic/Mission/Narthex.docx\n@@\n-old\n+new\n*** End Patch",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(patchUpdateDoc.allowed, true);

    // Heredoc passed to python3 referencing existing media refuses (Check 4)
    const heredocMedia = checkShellCommand(
      `python3 - <<'PY'\nimport os\nos.unlink("${tmpHome}/Dropbox/joshandmariamusic/originals/Narthex.mp3")\nPY`,
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(heredocMedia.allowed, false);
    if (!heredocMedia.allowed) assertEquals(heredocMedia.check, 4);

    // Unparseable JSON payload refuses (Check 6)
    const badJson = evaluatePayload("{not-valid-json", REPO_ROOT, tmpHome);
    assertEquals(badJson.allowed, false);
    if (!badJson.allowed) assertEquals(badJson.check, 6);

    // Unparseable apply_patch refuses (Check 6)
    const badPatch = checkApplyPatch("not a valid patch", REPO_ROOT, tmpHome);
    assertEquals(badPatch.allowed, false);
    if (!badPatch.allowed) assertEquals(badPatch.check, 6);

    // Suggestion 1: Unresolvable variable/wildcard paths in target refuse under Check 6 unless read command or copy source
    const unresolvableRm = checkShellCommand(
      "rm ~/Dropbox/joshandmariamusic/photos/$f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableRm.allowed, false);
    if (!unresolvableRm.allowed) {
      assertEquals(unresolvableRm.check, 6);
      assertStringIncludes(unresolvableRm.reason, "cannot resolve path");
    }

    const unresolvableMv = checkShellCommand(
      "mv ~/Dropbox/joshandmariamusic/audio/$track /tmp/",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableMv.allowed, false);
    if (!unresolvableMv.allowed) assertEquals(unresolvableMv.check, 6);

    const unresolvableCd = checkShellCommand(
      "cd ~/Dropbox/joshandmariamusic/$DIR && rm Narthex.mp3",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableCd.allowed, false);
    if (!unresolvableCd.allowed) assertEquals(unresolvableCd.check, 6);

    const unresolvableRelativeRm = checkShellCommand(
      "cd ~/Dropbox/joshandmariamusic/photos && rm $f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableRelativeRm.allowed, false);
    if (!unresolvableRelativeRm.allowed) assertEquals(unresolvableRelativeRm.check, 6);

    const unresolvableRedir = checkShellCommand(
      "echo foo > ~/Dropbox/joshandmariamusic/photos/$f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableRedir.allowed, false);
    if (!unresolvableRedir.allowed) assertEquals(unresolvableRedir.check, 6);

    const unresolvableCopyDest = checkShellCommand(
      "cp /tmp/new.png ~/Dropbox/joshandmariamusic/photos/$f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableCopyDest.allowed, false);
    if (!unresolvableCopyDest.allowed) assertEquals(unresolvableCopyDest.check, 6);

    const unresolvableFindDelete = checkShellCommand(
      "find ~/Dropbox/joshandmariamusic/$DIR -delete",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableFindDelete.allowed, false);
    if (!unresolvableFindDelete.allowed) assertEquals(unresolvableFindDelete.check, 6);

    // Read commands and allowed copy sources with unresolvable variables are allowed
    const unresolvableLs = checkShellCommand(
      "ls ~/Dropbox/joshandmariamusic/photos/$f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableLs.allowed, true);

    const unresolvableSafeFind = checkShellCommand(
      "find ~/Dropbox/joshandmariamusic/$DIR",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableSafeFind.allowed, true);

    const unresolvableCopySrc = checkShellCommand(
      "cp ~/Dropbox/joshandmariamusic/photos/$f /tmp/",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(unresolvableCopySrc.allowed, true);

    // Unresolvable path completely outside target is allowed
    const outsideUnresolvableRm = checkShellCommand(
      "rm /tmp/$f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(outsideUnresolvableRm.allowed, true);

    // Suggestion 2: Following pushd and popd directory tracking
    const pushdMediaRm = checkShellCommand(
      "pushd ~/Dropbox/joshandmariamusic/photos && rm valhalla.png",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdMediaRm.allowed, false);
    if (!pushdMediaRm.allowed) assertEquals(pushdMediaRm.check, 1);

    const pushdDocRm = checkShellCommand(
      "pushd ~/Dropbox/joshandmariamusic/Mission && rm Narthex.docx",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdDocRm.allowed, false);
    if (!pushdDocRm.allowed) assertEquals(pushdDocRm.check, 3);

    const pushdDirRm = checkShellCommand(
      "pushd ~/Dropbox/joshandmariamusic && rm -rf audio",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdDirRm.allowed, false);
    if (!pushdDirRm.allowed) assertEquals(pushdDirRm.check, 2);

    const pushdUnresolvableRm = checkShellCommand(
      "pushd ~/Dropbox/joshandmariamusic/photos && rm $f",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdUnresolvableRm.allowed, false);
    if (!pushdUnresolvableRm.allowed) assertEquals(pushdUnresolvableRm.check, 6);

    const pushdUnresolvableDir = checkShellCommand(
      "pushd ~/Dropbox/joshandmariamusic/$DIR && rm test.png",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdUnresolvableDir.allowed, false);
    if (!pushdUnresolvableDir.allowed) assertEquals(pushdUnresolvableDir.check, 6);

    const pushdFlags = checkShellCommand(
      "pushd -n ~/Dropbox/joshandmariamusic/photos",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdFlags.allowed, false);
    if (!pushdFlags.allowed) assertEquals(pushdFlags.check, 6);

    // pushd followed by read and popd is allowed
    const pushdReadPopd = checkShellCommand(
      "pushd ~/Dropbox/joshandmariamusic/photos && ls valhalla.png && popd",
      REPO_ROOT,
      tmpHome,
    );
    assertEquals(pushdReadPopd.allowed, true);
  } finally {
    await cleanupFixtureHome(tmpHome);
  }
});

Deno.test("production-media guard launcher: end-to-end shell script execution, Codex surface, and fail-closed safety default", async () => {
  const tmpHome = await createFixtureHome();
  try {
    // 1. Refusal via shell entry point
    const refuseRes = await runHookLauncher(
      JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "rm ~/Dropbox/joshandmariamusic/originals/Narthex.mp3" },
      }),
      tmpHome,
    );
    assertEquals(refuseRes.code, 2);
    assertStringIncludes(refuseRes.stderr, "BLOCKED (production-media guard — check 1)");

    // 2. Allow via shell entry point
    const allowRes = await runHookLauncher(
      JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "ls -l ~/Dropbox/joshandmariamusic/photos/valhalla.png" },
      }),
      tmpHome,
    );
    assertEquals(allowRes.code, 0);

    // 3. Codex surface (WJT_SURFACE=codex) emits no stdout on allow
    const codexAllow = await runHookLauncher(
      JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "ffprobe ~/Dropbox/joshandmariamusic/originals/Narthex.mp3" },
      }),
      tmpHome,
      { WJT_SURFACE: "codex" },
    );
    assertEquals(codexAllow.code, 0);
    assertEquals(codexAllow.stdout.trim(), "");

    // 4. Malformed JSON payload refuses via shell entry point (Check 6)
    const malformedRes = await runHookLauncher(
      "{malformed-unparseable-json",
      tmpHome,
    );
    assertEquals(malformedRes.code, 2);
    assertStringIncludes(malformedRes.stderr, "BLOCKED (production-media guard — check 6)");

    // 5. When Deno is unavailable on PATH, run_hook.sh fails closed (safety group default)
    const noDenoRes = await runHookLauncher(
      JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "ls -l ~/Dropbox/joshandmariamusic/photos/valhalla.png" },
      }),
      tmpHome,
      { PATH: "/usr/bin:/bin" },
    );
    assertEquals(noDenoRes.code, 2);
    assertStringIncludes(noDenoRes.stderr, "BLOCKED (block-production-media-change)");
  } finally {
    await cleanupFixtureHome(tmpHome);
  }
});

Deno.test("installers: Claude Code, agy, and Codex register block-production-media-change.sh and the 10 Edit deny rules", async () => {
  assertEquals(MEDIA_EXTENSIONS.length, 10);
  assertEquals(DOCUMENT_EXTENSIONS.length, 3);

  const tmpHome = await createFixtureHome();
  try {
    const hooksDir = path.join(tmpHome, ".claude", "hooks");
    const settingsPath = path.join(tmpHome, ".claude", "settings.json");
    const agyHooksPath = path.join(tmpHome, ".gemini", "config", "hooks.json");
    const agySettingsPath = path.join(tmpHome, ".gemini", "antigravity-cli", "settings.json");
    const codexHooksPath = path.join(tmpHome, ".codex", "hooks.json");
    const agentsMdPath = path.join(tmpHome, ".agents", "AGENTS.md");
    const binDir = path.join(tmpHome, ".local", "bin");
    const denoBinDir = path.dirname(Deno.execPath());
    const cleanPath = `${denoBinDir}:/usr/bin:/bin`;

    await runBash(
      `mkdir -p "$(dirname "${settingsPath}")" "$(dirname "${agyHooksPath}")" "$(dirname "${agySettingsPath}")" "$(dirname "${codexHooksPath}")" "$(dirname "${agentsMdPath}")" "${binDir}"`,
    );

    // 1. Run scripts/install-hooks.sh into isolated paths
    const installRes = await runBash(
      `"${INSTALL_HOOKS_SCRIPT}" \\
        --hooks-dir "${hooksDir}" \\
        --settings-path "${settingsPath}" \\
        --agy-hooks-path "${agyHooksPath}" \\
        --agy-settings-path "${agySettingsPath}" \\
        --codex-hooks-path "${codexHooksPath}" \\
        --agents-md-path "${agentsMdPath}" \\
        --bin-dir "${binDir}"`,
      { HOME: tmpHome, PATH: cleanPath, CODEX_HOME: "", CODEX_HOOKS_PATH: "" },
    );
    assertEquals(
      installRes.code,
      0,
      `install-hooks.sh failed: ${installRes.stderr}\n${installRes.stdout}`,
    );

    // Verify Claude Code settings.json has the PreToolUse registration and all 10 Edit deny rules
    const claudeSettings = JSON.parse(await Deno.readTextFile(settingsPath));
    const preToolGroups = claudeSettings?.hooks?.PreToolUse ?? [];
    const prodMediaGroup = preToolGroups.find((
      g: { matcher?: string; hooks?: { command?: string }[] },
    ) =>
      g.matcher === "Bash|Edit|Write|NotebookEdit" &&
      g.hooks?.some((h) => h.command === "$HOME/.claude/hooks/block-production-media-change.sh")
    );
    assert(
      prodMediaGroup,
      "Expected block-production-media-change.sh under matcher 'Bash|Edit|Write|NotebookEdit' in Claude settings.json",
    );

    const denyList: string[] = claudeSettings?.permissions?.deny ?? [];
    for (const ext of MEDIA_EXTENSIONS) {
      const rule = `Edit(//home/joshua/Dropbox/joshandmariamusic/**/*.${ext})`;
      assert(
        denyList.includes(rule),
        `Expected Claude Code permissions.deny to include '${rule}'`,
      );
    }

    // Verify agy hooks.json registers block-production-media-change.sh through agy-hook-shim.sh
    const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
    const agyPreToolGroups = agyHooks?.hooks?.PreToolUse ?? [];
    const expectedB64 = btoa("Bash|Edit|Write|NotebookEdit|AgyUntranslated");
    const expectedAgyCmd =
      `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${expectedB64} $HOME/.claude/hooks/block-production-media-change.sh`;
    const hasAgyRegistration = agyPreToolGroups.some(
      (g: { matcher?: string; hooks?: { command?: string }[] }) =>
        g.matcher === ".*" && g.hooks?.some((h) => h.command === expectedAgyCmd),
    );
    assert(
      hasAgyRegistration,
      `Expected agy hooks.json to contain '${expectedAgyCmd}'`,
    );

    // 2. Verify Codex installer (scripts/install-codex.ts) registers block-production-media-change.sh in config.toml
    const installHooksSource = await Deno.readTextFile(INSTALL_HOOKS_SCRIPT);
    const regs = readHookRegistrations(installHooksSource, tmpHome);
    const expectedCodexCommand =
      `WJT_SURFACE=codex '${tmpHome}/.claude/hooks/block-production-media-change.sh'`;
    assert(
      regs.PreToolUse.some((r) =>
        r.matcher === "Bash|Edit|Write|NotebookEdit" &&
        r.hooks.some((h) => h.command === expectedCodexCommand)
      ),
      "Expected readHookRegistrations to include Bash|Edit|Write|NotebookEdit::block-production-media-change.sh",
    );

    const codexRes = await runBash(
      `deno run -A "${INSTALL_CODEX_SCRIPT}" --home "${tmpHome}"`,
      { HOME: tmpHome },
    );
    assertEquals(
      codexRes.code,
      0,
      `install-codex.ts failed: ${codexRes.stderr}\n${codexRes.stdout}`,
    );

    const codexConfig = await Deno.readTextFile(path.join(tmpHome, ".codex", "config.toml"));
    assertStringIncludes(codexConfig, 'matcher = "Bash|Edit|Write|NotebookEdit"');
    assertStringIncludes(codexConfig, expectedCodexCommand);
  } finally {
    await cleanupFixtureHome(tmpHome);
  }
});

// Dropbox guards design 1.5.1, "Checking the issue setup command".
Deno.test("issue setup: both literal setup commands pass with the repository's real setup script", async () => {
  const tmpHome = await createFixtureHome();
  try {
    // `~/WebJamApps/web-jam-tools` reaches this checkout, so the guard reads the actual setup script
    // and the helpers it continues onto the next line. Nothing here runs setup or adds a worktree.
    await Deno.mkdir(path.join(tmpHome, "WebJamApps"));
    await Deno.symlink(REPO_ROOT, path.join(tmpHome, "WebJamApps", "web-jam-tools"));
    const setup = await Deno.readTextFile(path.join(REPO_ROOT, "scripts", "handle-agy-tasks.sh"));
    assertStringIncludes(
      setup,
      '--allow-run=gh,bash,deno \\\n    "$SCRIPT_DIR/work-issue-setup.ts"',
    );
    for (
      const command of [
        '~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only web-jam-back#1296 --author "Claude Code — Opus 5.5"',
        '~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only web-jam-back#1296 --author "Claude Code — Opus 5.5" | head',
      ]
    ) {
      assertEquals(checkShellCommand(command, REPO_ROOT, tmpHome), { allowed: true }, command);
    }
  } finally {
    await cleanupFixtureHome(tmpHome);
  }
});

Deno.test("issue setup: a helper named on the continued line is inspected", async () => {
  const tmpHome = await createFixtureHome();
  try {
    const scripts = path.join(tmpHome, "caller", "scripts");
    await Deno.mkdir(scripts, { recursive: true });
    const caller = path.join(scripts, "setup-caller.sh");
    await Deno.writeTextFile(
      caller,
      [
        "#!/usr/bin/env bash",
        'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
        "deno run --allow-read \\",
        '    "$SCRIPT_DIR/work-issue-setup.ts"',
        "",
      ].join("\n"),
    );
    const helper = path.join(scripts, "work-issue-setup.ts");
    const command = `bash ${caller}`;

    await Deno.writeTextFile(helper, 'console.log("ok");\n');
    assertEquals(checkShellCommand(command, REPO_ROOT, tmpHome), { allowed: true });

    await Deno.remove(helper);
    const missing = checkShellCommand(command, REPO_ROOT, tmpHome);
    assertEquals(missing.allowed, false);
    if (!missing.allowed) {
      assertEquals(missing.check, 4);
      assertStringIncludes(missing.reason, helper);
    }

    const media = path.join(tmpHome, "Dropbox", "joshandmariamusic", "audio", "take1.wav");
    await Deno.writeTextFile(helper, `Deno.removeSync("${media}");\n`);
    const protectedMedia = checkShellCommand(command, REPO_ROOT, tmpHome);
    assertEquals(protectedMedia.allowed, false);
    if (!protectedMedia.allowed) {
      assertEquals(protectedMedia.check, 4);
      assertStringIncludes(protectedMedia.reason, media);
    }
  } finally {
    await cleanupFixtureHome(tmpHome);
  }
});

const QUOTED_RUNNER = '"$HOOK_DIR/lib/run_hook.sh"';
// "Commands inside quoted assignments" in command-reader-design.md: the rows that run the runner.
const RUNNING_FRAGMENTS = [
  `result=$(${QUOTED_RUNNER})`,
  `result="$(${QUOTED_RUNNER})"`,
  `if ! msg="$(${QUOTED_RUNNER})"; then echo failed; fi`,
  `msg="$(printf x | ${QUOTED_RUNNER} | cat)"`,
  `msg="$(MSG_FOR_PY="$msg" ${QUOTED_RUNNER} 2>/dev/null || true)"`,
  `out="$(printf %s "$(${QUOTED_RUNNER})")"; echo done`,
];
// The hooks whose runner calls the checker missed although their folder was known.
const QUOTED_CALLERS = [
  "opus-delegation-gate.sh",
  "require-clear-communication.sh",
  "require-issue-citation-titles.sh",
];

/** A synthetic home with one existing audio file and a replaceable stand-in for `run_hook.sh`. */
async function withRunnerFixture(
  body: (fixture: {
    home: string;
    hooks: string;
    setRunner: (contents: string | null) => Promise<void>;
    writesMedia: string;
    runnerPath: string;
  }) => Promise<void>,
): Promise<void> {
  const home = await createFixtureHome();
  try {
    const hooks = path.join(home, "hook's copies");
    const runnerPath = path.join(hooks, "lib", "run_hook.sh");
    await Deno.mkdir(path.dirname(runnerPath), { recursive: true });
    await body({
      home,
      hooks,
      runnerPath,
      writesMedia: "echo test > ~/Dropbox/joshandmariamusic/audio/take1.wav\n",
      setRunner: async (contents) => {
        if (contents !== null) await Deno.writeTextFile(runnerPath, contents);
        else await Deno.remove(runnerPath).catch(() => {});
      },
    });
  } finally {
    await cleanupFixtureHome(home);
  }
}

const assignFolder = (folder: string) => `HOOK_DIR='${folder.replaceAll("'", "'\\''")}'`;

function assertRefused(
  decision: ReturnType<typeof checkShellCommand>,
  reason: string,
  label: string,
): void {
  assertEquals(decision.allowed, false, label);
  if (!decision.allowed) assertStringIncludes(decision.reason, reason, label);
}

Deno.test("quoted assignments: the runner inside each design fragment is inspected", async () => {
  await withRunnerFixture(async ({ home, hooks, setRunner, writesMedia, runnerPath }) => {
    const decide = (fragment: string) =>
      checkShellCommand(`${assignFolder(hooks)}\n${fragment}`, home, home);
    await setRunner("echo ok\n");
    for (const fragment of RUNNING_FRAGMENTS) {
      assertEquals(decide(fragment), { allowed: true }, fragment);
    }
    await setRunner(writesMedia);
    for (const fragment of RUNNING_FRAGMENTS) {
      assertRefused(decide(fragment), "existing production media", fragment);
    }
    await setRunner(null);
    for (const fragment of RUNNING_FRAGMENTS) {
      assertRefused(decide(fragment), `Cannot read the script ${runnerPath} yet`, fragment);
    }
    // Nothing runs in these, so a missing runner does not matter.
    for (const fragment of [`msg='$(${QUOTED_RUNNER})'`, 'msg="\\$(echo data)"']) {
      assertEquals(decide(fragment), { allowed: true }, fragment);
    }
    assertRefused(decide('msg="$(echo x"'), "unterminated command substitution", "unclosed");
  });
});

Deno.test("quoted substitutions use the folder and variables in effect, and change neither after", async () => {
  await withRunnerFixture(async ({ home, hooks, setRunner, writesMedia }) => {
    const other = path.join(home, "other");
    await Deno.mkdir(other);
    await Deno.writeTextFile(path.join(other, "safe.sh"), "echo ok\n");
    await setRunner(writesMedia);
    const decide = (command: string) => checkShellCommand(command, home, home);
    const folder = assignFolder(hooks);
    for (
      const command of [
        `${folder}\ncd "$HOOK_DIR/lib"; x="$(bash run_hook.sh)"`,
        `${folder}\nx="$(cd "$HOOK_DIR/lib" && bash run_hook.sh)"`,
        `${folder} x="$(bash "$HOOK_DIR/lib/run_hook.sh")"`,
        `echo "$(cat <<'EOF'\nit's :)\nEOF\n)" "$(bash '${
          hooks.replaceAll("'", "'\\''")
        }/lib/run_hook.sh')"`,
      ]
    ) assertRefused(decide(command), "existing production media", command);
    for (
      const command of [
        // The folder and the variable changed inside the subshell are not the caller's.
        `cd ${other}; ${folder}; x="$(cd "$HOOK_DIR/lib" && pwd)"; bash safe.sh`,
        `D=${other}; x="$(D='${home}/missing'; echo "$D")"; bash "$D/safe.sh"`,
        // A command's words are expanded before the assignments in front of it.
        `D=${other}; D=/missing echo "$(bash "$D/safe.sh")"`,
        // `$D_2` is its own variable, not `$D` followed by `_2`.
        `D=/missing; D_2=${other}; x="$(bash "$D_2/safe.sh")"`,
      ]
    ) assertEquals(decide(command), { allowed: true }, command);
  });
});

Deno.test("quoted substitutions: output stays an unknown argument, never a command", async () => {
  const home = await createFixtureHome();
  try {
    const decide = (command: string) => checkShellCommand(command, home, home);
    assertEquals(decide(`"$(echo rm)" ~/Dropbox/web-jam-llms/old.png`), { allowed: true });
    assertRefused(
      decide(`rm "$(echo ~/Dropbox/joshandmariamusic)/audio/take1.wav"`),
      "cannot resolve path '$(echo ~/Dropbox/joshandmariamusic)/audio/take1.wav'",
      "argument",
    );
    assertRefused(
      decide(`echo x > "$(echo ~/Dropbox/joshandmariamusic)/audio/take1.wav"`),
      "cannot resolve redirection target path '$(echo ~/Dropbox/joshandmariamusic)/audio/take1.wav'",
      "redirection",
    );
    assertRefused(
      decide(`x="$(rm ~/Dropbox/joshandmariamusic/audio/take1.wav)"`),
      "names production media",
      "inner command",
    );
  } finally {
    await cleanupFixtureHome(home);
  }
});

Deno.test("quoted substitutions: nothing around a command hides it from the checker", async () => {
  const home = await createFixtureHome();
  try {
    const decide = (command: string) => checkShellCommand(command, home, home);
    const change = `rm "${home}/Dropbox/joshandmariamusic/audio/take1.wav"`;
    for (
      const hidden of [
        (inner: string) => `x="$(case "$v" in a) echo in esac ;; b) ${inner} ;; esac)"`,
        (inner: string) => `x="$(case "$v" in a) echo foo/in esac ;; b) ${inner} ;; esac)"`,
        (inner: string) => `x="$(case "$v" in a|esac) echo a ;; b) ${inner} ;; esac)"`,
        (inner: string) => `echo "\${v:-'"'}" "$(${inner})" "\${w:-'"'}"`,
        (inner: string) => `echo "\${v:-"$(${inner})"}"`,
        (inner: string) => `echo "\${v:-'"'}"; ${inner}; echo "\${w:-'"'}"`,
        (inner: string) => `echo "\`echo '"'\`" "$(${inner})" "\`echo '"'\`"`,
        (inner: string) => `echo \${v:- #"$(${inner})"}`,
      ]
    ) {
      assertRefused(decide(hidden(change)), "names production media", hidden(change));
      assertEquals(decide(hidden("echo ok")), { allowed: true }, hidden("echo ok"));
    }
  } finally {
    await cleanupFixtureHome(home);
  }
});

Deno.test("quoted substitutions: each command is inspected once, within the nesting limit", async () => {
  await withRunnerFixture(async ({ home, hooks, setRunner, runnerPath }) => {
    await setRunner("echo ok\n");
    const read = Deno.readTextFileSync;
    let reads = 0;
    Deno.readTextFileSync = (file) => {
      if (String(file) === runnerPath) reads++;
      return read(file);
    };
    try {
      for (const fragment of RUNNING_FRAGMENTS) {
        reads = 0;
        checkShellCommand(`${assignFolder(hooks)}\n${fragment}`, home, home);
        assertEquals(reads, 1, fragment);
      }
    } finally {
      Deno.readTextFileSync = read;
    }
    const nested = (levels: number) => {
      let command = "echo ok";
      for (let i = 0; i < levels; i++) command = `echo "$(${command})"`;
      return checkShellCommand(command, home, home);
    };
    assertEquals(nested(6), { allowed: true });
    assertRefused(nested(7), "command nesting depth exceeded", "seven levels");
  });
});

Deno.test("quoted assignments: the three affected hooks are inspected on all three tools", async () => {
  await withRunnerFixture(async ({ home, hooks, setRunner, writesMedia, runnerPath }) => {
    const copyWithFolder = async (name: string, folder: string) => {
      const source = await Deno.readTextFile(path.join(REPO_ROOT, "hooks", name));
      const known = source.replace(/^HOOK_DIR=.*$/m, () => assignFolder(folder));
      assert(known !== source, `${name} no longer sets HOOK_DIR on one line`);
      await Deno.writeTextFile(path.join(hooks, name), known);
    };
    for (const name of QUOTED_CALLERS) {
      // The repository's real runner is readable, harmless and within the nesting limit.
      await copyWithFolder(name, path.join(REPO_ROOT, "hooks"));
      assertEquals(checkShellCommand(`bash ${name}`, hooks, home), { allowed: true }, name);
      await copyWithFolder(name, hooks);
    }
    const literal = "literal.sh";
    await Deno.writeTextFile(
      path.join(hooks, literal),
      `${assignFolder(hooks)}\nmsg='$(${QUOTED_RUNNER})'\nnote="\\$(${
        QUOTED_RUNNER.replaceAll('"', "")
      })"\n`,
    );
    const malformed = "malformed.sh";
    await Deno.writeTextFile(path.join(hooks, malformed), 'msg="$(echo x"\n');

    const everyTool = async (name: string, reason: string) => {
      const command = `bash ${name}`;
      const payloads = {
        claude: { tool_name: "Bash", cwd: hooks, tool_input: { command } },
        codex: { tool_name: "Bash", cwd: home, tool_input: { command, workdir: hooks } },
        agy: { toolCall: { name: "run_command", args: { CommandLine: command, Cwd: hooks } } },
      };
      for (const [surface, payload] of Object.entries(payloads)) {
        const label = `${surface}: ${command} -> ${reason || "allow"}`;
        const agy = surface === "agy";
        const child = new Deno.Command("bash", {
          args: agy
            ? [
              path.join(REPO_ROOT, "hooks/agy-hook-shim.sh"),
              "PreToolUse",
              btoa("Bash"),
              HOOK_SCRIPT,
            ]
            : [HOOK_SCRIPT],
          env: {
            HOME: home,
            DENO_DIR: Deno.env.get("DENO_DIR") ??
              path.join(Deno.env.get("HOME") ?? home, ".cache/deno"),
            AGY_HOOK_RECORD_PATH: "off",
            WJT_HOOK_SWITCH_DIR: path.join(home, "no-switches"),
            WJT_HOOK_LOG_DIR: path.join(home, "hook-logs"),
            WJT_SURFACE: surface,
          },
          stdin: "piped",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
        await writer.close();
        const out = await child.output();
        const stdout = new TextDecoder().decode(out.stdout);
        const stderr = new TextDecoder().decode(out.stderr);
        assertEquals(out.code, agy || !reason ? 0 : 2, `${label}\n${stderr}`);
        if (agy) assertEquals(JSON.parse(stdout).decision, reason ? "deny" : "allow", label);
        if (reason) assertStringIncludes(agy ? JSON.parse(stdout).reason : stderr, reason, label);
      }
    };

    await setRunner("echo ok\n");
    for (const name of QUOTED_CALLERS) await everyTool(name, "");
    await setRunner(writesMedia);
    for (const name of QUOTED_CALLERS) await everyTool(name, "existing production media");
    await setRunner(null);
    for (const name of QUOTED_CALLERS) {
      await everyTool(name, `Cannot read the script ${runnerPath} yet`);
    }
    await everyTool(literal, "");
    await everyTool(malformed, "unterminated command substitution");
  });
});
