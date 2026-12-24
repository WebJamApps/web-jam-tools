/** The design's one row that holds only once the generated model list has dropped Hydrogen. */
export const HYDROGEN_RETIRED_COMMAND = `agy --model gemini-4-hydrogen-high -p="x"`;

/**
 * The other literal agent-written commands in the model tier-order design, "The agy model guard",
 * in its order. They hold both before and after Hydrogen leaves the model list.
 */
export const AGY_COMMAND_TABLE:
  readonly (readonly [command: string, expected: "allow" | "refuse"])[] = [
    [`agy --model gemini-4-carbon-high -p="x"`, "allow"],
    [`agy --model "Gemini 4 Carbon (High)" -p="x"`, "allow"],
    [
      `AGY_MODELS='Gemini 4 Carbon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      "allow",
    ],
    [`timeout 180 agy --model=gemini-4-carbon-high -p="x"`, "allow"],
    [`agy --model gemini-4-carbon-low -p="x"`, "refuse"],
    [`agy --model gemini-4-carbon-medium -p="x"`, "refuse"],
    [`agy --model "Gemini 4 Carbon (Medium)" -p="x"`, "refuse"],
    [`agy --model gemini-pro-orchestrator -p="x"`, "refuse"],
    [`agy --model "Orchestrator (Carbon)" -p="x"`, "refuse"],
    [`agy --model gemini-4-argon-high -p="x"`, "refuse"],
    [`agy --model "Gemini 4 Argon (High)" -p="x"`, "refuse"],
    [
      `AGY_MODELS='Gemini 4 Argon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      "refuse",
    ],
    [`agy --model gemini-4-argon-low -p="x"`, "refuse"],
    [`agy --model gemini-4-argon-medium -p="x"`, "refuse"],
    [`agy --model gemini-pro-orchestrator-argon -p="x"`, "refuse"],
    [`agy --model "Orchestrator (Argon)" -p="x"`, "refuse"],
    [`agy --model gemini-4-neon-high -p="x"`, "allow"],
    [`agy --model "Gemini 4 Neon (High)" -p="x"`, "allow"],
    [`timeout 180 agy --model=gemini-4-neon-high -p="x"`, "allow"],
    [`agy --model gemini-4-neon-low -p="x"`, "refuse"],
    [`agy --model gemini-4-neon-medium -p="x"`, "refuse"],
    [`agy --model gemini-4-neon-xhigh -p="x"`, "refuse"],
    [`agy --model "Gemini 4 Neon (XHigh)" -p="x"`, "refuse"],
    [`agy --model gemini-pro-orchestrator-neon -p="x"`, "refuse"],
    [`agy --model "Orchestrator (Neon)" -p="x"`, "refuse"],
    [`agy --model gemini-helium-high -p="x"`, "allow"],
    [`agy --model "Gemini Helium (High)" -p="x"`, "allow"],
    [
      `AGY_MODELS='Gemini Helium (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      "allow",
    ],
    [`timeout 180 agy --model gemini-helium-high -p="x"`, "allow"],
    [`agy -p="x"`, "allow"],
    [`agy --print "x"`, "allow"],
    [`agy --prompt=x`, "allow"],
    [`agy -p /config`, "allow"],
    [`agy -p "/permissions"`, "allow"],
    [`agy --output-format json -p="/usage"`, "allow"],
    [`agy models`, "allow"],
    [`agy --model gemini-helium-low -p="x"`, "refuse"],
    [`agy --model gemini-helium-medium -p="x"`, "refuse"],
    [`agy --model gemini-helium-xhigh -p="x"`, "refuse"],
    [`agy --model "Gemini Helium (XHigh)" -p="x"`, "refuse"],
    [`agy --model gemini-3.8-flash-high -p="x"`, "refuse"],
    [`agy --model "Gemini 3.8 Flash (High)" -p="x"`, "refuse"],
    [`agy --model gemini-3.8-flash-tiered -p="x"`, "refuse"],
    [
      `AGY_MODELS='Gemini 3.8 Flash (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      "refuse",
    ],
    [`agy --model gemini-pro-orchestrator-g1-pro -p="x"`, "refuse"],
    [`nohup agy --model gemini-3.8-flash-high -p="x"`, "refuse"],
    [`agy --model claude-sonnet-5-5-high -p="x"`, "allow"],
    [`agy --model "Claude Sonnet 5.5 (High)" -p="x"`, "allow"],
    [
      `AGY_MODELS='Claude Sonnet 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      "allow",
    ],
    [`timeout 180 agy --model claude-sonnet-5-5-high -p="x"`, "allow"],
    [`nohup agy --model "Claude Sonnet 5.5 (High)" -p="x"`, "allow"],
    [`agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`agy --model claude-sonnet-5-5-medium -p="x"`, "refuse"],
    [`agy --model "Claude Sonnet 5.5 (Medium)" -p="x"`, "refuse"],
    [`agy --model claude-opus-5-5-high -p="x"`, "allow"],
    [`agy --model "Claude Opus 5.5 (High)" -p="x"`, "allow"],
    [
      `AGY_MODELS='Claude Opus 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      "allow",
    ],
    [`timeout 180 agy --model=claude-opus-5-5-high -p="x"`, "allow"],
    [`agy --model claude-opus-5-5-low -p="x"`, "refuse"],
    [`agy --model claude-opus-5-5-medium -p="x"`, "refuse"],
    [`agy --model "Claude Opus 5.5 (Medium)" -p="x"`, "refuse"],
    [`agy --model gpt-oss-120b-medium -p="x"`, "refuse"],
    [`nice agy --model claude-sonnet-5-5-medium -p="x"`, "refuse"],
    [`env FOO=1 agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`command agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`exec agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`time agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`sudo agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`bash -c 'agy --model claude-sonnet-5-5-low -p="x"'`, "refuse"],
    [`sh -c "agy --model claude-sonnet-5-5-low -p=x"`, "refuse"],
    [`/home/joshua/.local/bin/agy --model claude-sonnet-5-5-low -p="x"`, "refuse"],
    [`agy --model gemini-4-neon-high --effort xhigh -p x`, "refuse"],
    [`agy --effort=low --model=gemini-helium-high -p x`, "refuse"],
    [`agy --effort high --model gemini-4-neon-high -p x`, "allow"],
    [`agy --effort`, "refuse"],
    [`agy --effort=high --effort=medium -p x`, "refuse"],
    [`agy --model gemini-4-neon-high -p "explain --effort low"`, "allow"],
    [
      `env AGY_MODELS='Gemini Helium (High)|Gemini 4 Neon (XHigh)' scripts/handle-agy-tasks.sh -H web-jam-tools#fixture`,
      "refuse",
    ],
    [`bash -c 'agy --model=gemini-4-neon-xhigh -p x'`, "refuse"],
  ];

const NEON_CHAINS: readonly (readonly [chain: string, expected: "allow" | "refuse"])[] = [
  ["Gemini 4 Neon (XHigh)", "refuse"],
  ["gemini-4-neon-xhigh", "refuse"],
  ["Gemini 4 Neon (High)|gemini-4-neon-xhigh", "refuse"],
  ["Gemini 4 Neon (High)", "allow"],
  ["gemini-4-neon-high", "allow"],
];

/** Every way a shell can run the known launcher, each with an inline chain at XHigh and at High. */
export const LAUNCHER_SHELL_CASES:
  readonly (readonly [command: string, expected: "allow" | "refuse"])[] = NEON_CHAINS.flatMap((
    [chain, expected],
  ) => {
    const set = `AGY_MODELS='${chain}'`;
    const run = 'scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"';
    return [
      `${set} ${run}`,
      `${set} bash ${run}`,
      `${set} /usr/bin/bash ./${run}`,
      `${set} sh ${run}`,
      `${set} bash -x ${run}`,
      `${set} bash -eo pipefail ${run}`,
      `${set} bash -o pipefail -- ${run}`,
      `${set} timeout 60 bash ${run}`,
      `env ${set} bash ${run}`,
      `${set} source ${run}`,
      `${set} . ${run}`,
      `bash -lc "${set} scripts/handle-agy-tasks.sh --headless web-jam-tools#fixture"`,
      `bash -o pipefail -c "${set} bash scripts/handle-agy-tasks.sh -H web-jam-tools#fixture"`,
      `export ${set}; bash ${run}`,
      `export ${set} && ${run}`,
    ].map((command) => [command, expected] as const);
  });

/** agy reads flags the Go way, measured on the installed CLI, so these follow its own reading. */
export const AGY_FLAG_CASES: readonly (readonly [command: string, expected: "allow" | "refuse"])[] =
  [
    // One dash works like two.
    ["agy -model claude-sonnet-5-5-low -p x", "refuse"],
    ["agy -model=gemini-4-neon-xhigh -p x", "refuse"],
    ["agy -effort xhigh -p x", "refuse"],
    ["agy -model gemini-4-neon-high -effort=high -p x", "allow"],
    // Every repeat counts, wherever it sits.
    ["agy --model gemini-4-neon-high --model gemini-4-neon-xhigh -p x", "refuse"],
    ["agy -p x --effort max", "refuse"],
    ["agy --print-timeout 60m --mode plan --effort low -p x", "refuse"],
    ["agy --dangerously-skip-permissions --effort low -p x", "refuse"],
    ["agy --effort= -p x", "refuse"],
    ["agy --effort HIGH -p x", "refuse"],
    ["agy --model", "refuse"],
    ["agy --effort high", "allow"],
    ["timeout 60 env FOO=1 bash -c 'agy --effort=low -p x'", "refuse"],
    // The word after a prompt option is the prompt, not a flag.
    ["agy -p --effort", "allow"],
    ["agy --prompt '--model gemini-4-argon-high'", "allow"],
    ["agy -i 'compare --effort low with --effort=max'", "allow"],
    // Options of a diagnostic subcommand are its own.
    ["agy mcp add fixture --model anything", "allow"],
    ["agy help --effort", "allow"],
    ["agy --effort low models", "refuse"],
    // A shell running agy or another script.
    ["bash -lc 'agy --model gemini-4-neon-xhigh -p x'", "refuse"],
    ["AGY_MODELS='Gemini 4 Neon (XHigh)' bash scripts/other.sh", "allow"],
    ["bash scripts/handle-agy-tasks.sh --headless web-jam-tools#fixture", "allow"],
    ["bash --version", "allow"],
    // Codex is not this guard's business.
    ["codex exec -c model_reasoning_effort=xhigh 'explain agy'", "allow"],
    ["codex --model gpt-6.1-terra --effort low", "allow"],
  ];
