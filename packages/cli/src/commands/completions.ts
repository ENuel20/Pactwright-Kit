/** Shell completion generator for bash, zsh, and fish. */
import { registeredCommands } from "../index.ts";

export const SUPPORTED_SHELLS = ["bash", "zsh", "fish"] as const;
export type SupportedShell = (typeof SUPPORTED_SHELLS)[number];

export interface CompletionsCommandOptions {
  /** Override the command list (defaults to the commands registered in src/index.ts). */
  commands?: readonly string[];
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

const USAGE = `usage: pactwright completions <bash|zsh|fish>

Prints a shell tab-completion script for the pactwright CLI.

Supported shells:
  bash  source <(pactwright completions bash)
  zsh   source <(pactwright completions zsh)
  fish  pactwright completions fish | source

Options:
  --help, -h  Show this help message`;

const COMMAND_DESCRIPTIONS: Record<string, string> = {
  verify: "Verify a signed verdict offline",
  envelope: "Load a verdict envelope and show the result of every check",
  pact: "Display terms, receipt, or certificate for a pact",
  "agent-create": "Create and fund an agent keypair with testnet USDC",
  "agent-topup": "Top up an existing agent keypair from a sponsor account",
  demo: "Buy once from a pact-protected seller on testnet and check the receipt",
  "receipt-verify": "Verify a certificate JSON and Merkle proof offline",
  "simulate-402": "Inspect and validate a seller HTTP 402 offer (read-only)",
  hash: "Compute canonical Pactwright hashes (nonce, pact-id, condition, delivery)",
  completions: "Generate shell completion scripts (bash, zsh, fish)",
  canary: "Buy, publish evidence, get a verdict and report it to Studio",
};

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  verify: ["--json", "--help", "-h"],
  envelope: ["--expect-verifier", "--expect-pact", "--help", "-h"],
  pact: ["--json", "--help", "-h"],
  "agent-create": ["--sponsor-secret", "--help", "-h"],
  "agent-topup": ["--funder-secret", "--help", "-h"],
  demo: ["--seller", "--secret", "--max", "--rpc", "--dry-run", "--help", "-h"],
  "receipt-verify": ["--json", "--help", "-h"],
  "simulate-402": ["--method", "-X", "--header", "-H", "--json", "--help", "-h"],
  hash: [
    "nonce",
    "pact-id",
    "condition",
    "delivery",
    "--key",
    "--contract",
    "--buyer",
    "--seller",
    "--nonce",
    "--condition-hash",
    "--file",
    "--pact-id",
    "--body-sha256",
    "--json",
    "--help",
    "-h",
  ],
  completions: ["bash", "zsh", "fish", "--help", "-h"],
  canary: ["--help", "-h"],
};

const GLOBAL_FLAGS = ["--help", "-h", "--version", "-v"] as const;

function generateBash(commandNames: readonly string[]): string {
  const cmds = commandNames.join(" ");
  const globals = GLOBAL_FLAGS.join(" ");
  const cases = commandNames
    .map((cmd) => {
      const opts = (COMMAND_FLAGS[cmd] ?? ["--help", "-h"]).join(" ");
      return `    ${cmd})\n      COMPREPLY=( $(compgen -W "${opts}" -- "$cur") )\n      return 0\n      ;;`;
    })
    .join("\n");

  return `# bash completion for pactwright
_pactwright_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${cmds} ${globals}" -- "$cur") )
    return 0
  fi

  cmd="\${COMP_WORDS[1]}"
  case "$cmd" in
${cases}
  esac
}

complete -F _pactwright_completions pactwright`;
}

function generateZsh(commandNames: readonly string[]): string {
  const describeEntries = commandNames
    .map((cmd) => {
      const desc = (COMMAND_DESCRIPTIONS[cmd] ?? `Run pactwright ${cmd}`).replace(/'/g, "'\\''");
      return `    '${cmd}:${desc}'`;
    })
    .join("\n");

  const cases = commandNames
    .map((cmd) => {
      const opts = (COMMAND_FLAGS[cmd] ?? ["--help", "-h"])
        .map((f) => `'${f}'`)
        .join(" ");
      return `    ${cmd})\n      _values 'options' ${opts}\n      ;;`;
    })
    .join("\n");

  return `#compdef pactwright

_pactwright() {
  local -a commands
  commands=(
${describeEntries}
  )

  _arguments -C \\
    '(-h --help)'{-h,--help}'[Show help]' \\
    '(-v --version)'{-v,--version}'[Show version number]' \\
    '1:command:->cmds' \\
    '*::arg:->args'

  case "$state" in
    cmds)
      _describe -t commands 'pactwright commands' commands
      ;;
    args)
      case "$line[1]" in
${cases}
      esac
      ;;
  esac
}

compdef _pactwright pactwright`;
}

function generateFish(commandNames: readonly string[]): string {
  const lines: string[] = [
    "# fish completion for pactwright",
    "complete -c pactwright -f",
    "complete -c pactwright -n '__fish_use_subcommand' -s h -l help -d 'Show help'",
    "complete -c pactwright -n '__fish_use_subcommand' -s v -l version -d 'Show version number'",
  ];

  for (const cmd of commandNames) {
    const desc = (COMMAND_DESCRIPTIONS[cmd] ?? `Run pactwright ${cmd}`).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    lines.push(`complete -c pactwright -n '__fish_use_subcommand' -a '${cmd}' -d '${desc}'`);
  }

  for (const cmd of commandNames) {
    const opts = COMMAND_FLAGS[cmd] ?? ["--help", "-h"];
    for (const opt of opts) {
      if (opt.startsWith("--")) {
        lines.push(
          `complete -c pactwright -n '__fish_seen_subcommand_from ${cmd}' -l '${opt.slice(2)}'`,
        );
      } else if (opt.startsWith("-")) {
        lines.push(
          `complete -c pactwright -n '__fish_seen_subcommand_from ${cmd}' -s '${opt.slice(1)}'`,
        );
      } else {
        lines.push(
          `complete -c pactwright -n '__fish_seen_subcommand_from ${cmd}' -a '${opt}'`,
        );
      }
    }
  }

  return lines.join("\n");
}

export function generateCompletions(
  shell: SupportedShell,
  commandNames: readonly string[],
): string {
  switch (shell) {
    case "bash":
      return generateBash(commandNames);
    case "zsh":
      return generateZsh(commandNames);
    case "fish":
      return generateFish(commandNames);
  }
}

export async function completions(
  args: string[],
  options?: CompletionsCommandOptions,
): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  if (args.includes("--help") || args.includes("-h")) {
    log(USAGE);
    return;
  }

  const shell = args[0];
  if (!shell || args.length > 1) {
    errorLog(
      `Unsupported or missing shell. Supported shells: ${SUPPORTED_SHELLS.join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }

  if (!SUPPORTED_SHELLS.includes(shell as SupportedShell)) {
    errorLog(
      `Unsupported shell "${shell}". Supported shells: ${SUPPORTED_SHELLS.join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }

  const commandNames = options?.commands ?? registeredCommands();
  log(generateCompletions(shell as SupportedShell, commandNames));
}
