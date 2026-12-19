#!/usr/bin/env node
/** `pactwright <command>` (ROADMAP K-12). */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verify } from "./commands/verify.ts";
import { pact } from "./commands/pact.ts";
import { envelope } from "./commands/envelope.ts";
import { deliveryVerify } from "./commands/delivery-verify.ts";
import { sellers } from "./commands/sellers.ts";
import { meterInspect } from "./commands/meter-inspect.ts";
import { agentCreate } from "./commands/agent-create.ts";
import { agentTopup } from "./commands/agent-topup.ts";
import { budgetCheck } from "./commands/budget-check.ts";
import { demo } from "./commands/demo.ts";
import { keygen } from "./commands/keygen.ts";
import { conditionValidate } from "./commands/condition-validate.ts";
import { verifierHealth } from "./commands/verifier-health.ts";
import { doctor } from "./commands/doctor.ts";
import { receiptVerify } from "./commands/receipt-verify.ts";
import { simulate402 } from "./commands/simulate-402.ts";
import { hash } from "./commands/hash.ts";
import { completions } from "./commands/completions.ts";
import { canary } from "./commands/canary.ts";
import { deadlines } from "./commands/deadlines.ts";
import { amounts } from "./commands/amounts.ts";
import { dispute } from "./commands/dispute.ts";
import { pactWatch } from "./commands/pact-watch.ts";
import { configCheck } from "./commands/config-check.ts";
import {
  CliRuntimeError,
  EXIT_CODES,
  formatOutput,
  parseGlobalFlags,
} from "./runtime.ts";

export {
  CliRuntimeError,
  DEFAULT_TIMEOUT_MS,
  EXIT_CODES,
  MAX_TIMEOUT_MS,
  createFetchWithTimeout,
  createLogger,
  createTimeoutSignal,
  formatOutput,
  isColorDisabled,
  isNoColorEnv,
  parseGlobalFlags,
  parseTimeoutMs,
  stripAnsi,
  withTimeout,
  type CliLogger,
  type ColorDetectionOptions,
  type CreateLoggerOptions,
  type ExitCode,
  type GlobalFlags,
  type ParsedGlobalFlags,
  type TimeoutHandle,
} from "./runtime.ts";

export { verify, type VerifyCommandOptions } from "./commands/verify.ts";
export { pact, type PactCommandOptions } from "./commands/pact.ts";
export {
  envelope,
  checkEnvelope,
  verifierAddress,
  type EnvelopeCommandOptions,
  type EnvelopeCheckLine,
} from "./commands/envelope.ts";
export {
  deliveryVerify,
  verifyDeliveryBytes,
  type DeliveryVerifyCommandOptions,
  type DeliveryVerifyResult,
} from "./commands/delivery-verify.ts";
export {
  sellers,
  type SellersCommandOptions,
  type SellerModeFilter,
} from "./commands/sellers.ts";
export {
  meterInspect,
  inspectVouchers,
  parseVoucherStream,
  type MeterInspectCommandOptions,
  type MeterInspectReport,
  type VoucherIssue,
  type VoucherIssueCode,
  type HighestValidVoucher,
} from "./commands/meter-inspect.ts";
export { agentCreate, type AgentCreateCommandOptions } from "./commands/agent-create.ts";
export { agentTopup, type AgentTopupCommandOptions } from "./commands/agent-topup.ts";
export {
  budgetCheck,
  summarizeBalances,
  type BudgetCheckOptions,
  type BudgetCheckResult,
  type BudgetCheckHorizonClient,
  type HorizonAccount,
  type HorizonBalance,
  type BudgetNetwork,
} from "./commands/budget-check.ts";
export {
  canary,
  runCanary,
  canaryEnv,
  reportToStudio,
  CANARY_STAGES,
  type CanaryResult,
  type CanaryDeps,
  type CanaryStage,
} from "./commands/canary.ts";
export {
  doctor,
  runDoctor,
  type DoctorCheckName,
  type DoctorCheckStatus,
  type DoctorFailureKind,
  type DoctorCheckResult,
  type DoctorReport,
  type DoctorCommandOptions,
} from "./commands/doctor.ts";
export {
  demo,
  readOffer,
  checkReceipt,
  DEFAULT_DEMO_SELLER,
  type DemoCommandOptions,
  type DemoOffer,
} from "./commands/demo.ts";
export {
  keygen,
  MAX_KEYGEN_COUNT,
  type KeygenFormat,
  type GeneratedKeypair,
  type KeygenCommandOptions,
} from "./commands/keygen.ts";
export {
  conditionValidate,
  type ConditionValidateCommandOptions,
  type FormattedValidationIssue,
} from "./commands/condition-validate.ts";
export {
  verifierHealth,
  DEFAULT_MAX_ERROR_RATE,
  type VerifierHealthCommandOptions,
  type VerifierHealthReport,
} from "./commands/verifier-health.ts";

export {
  deadlines,
  computeDeadlines,
  parseWindow,
  secondsToLedgers,
  SECONDS_PER_LEDGER,
  type DeadlinesCommandOptions,
  type DeadlinesInput,
  type DeadlinesResult,
} from "./commands/deadlines.ts";
export {
  receiptVerify,
  MAX_CERTIFICATE_BYTES,
  type ReceiptVerifyCommandOptions,
} from "./commands/receipt-verify.ts";
export {
  simulate402,
  type Simulate402CommandOptions,
  type Simulate402OfferReport,
} from "./commands/simulate-402.ts";
export { hash, type HashCommandOptions } from "./commands/hash.ts";
export {
  completions,
  generateCompletions,
  SUPPORTED_SHELLS,
  type CompletionsCommandOptions,
  type SupportedShell,
} from "./commands/completions.ts";

export { amounts, type AmountsCommandOptions } from "./commands/amounts.ts";
export { dispute, isDisputeMilestone, type DisputeCommandOptions } from "./commands/dispute.ts";
export { pactWatch, type PactWatchCommandOptions } from "./commands/pact-watch.ts";
export {
  configCheck,
  checkConfig,
  parseEnv,
  type ConfigCheckCommandOptions,
  type ConfigProfile,
} from "./commands/config-check.ts";

export const VERSION = "0.2.0";

export interface CliIo {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  warn?: (msg: string) => void;
}

const commands: Record<string, (args: string[], options?: CliIo) => Promise<void>> = {
  verify,
  envelope,
  "delivery-verify": deliveryVerify,
  sellers,
  "meter-inspect": meterInspect,
  pact,
  "agent-create": agentCreate,
  "agent-topup": agentTopup,
  "budget-check": budgetCheck,
  demo,
  amounts,
  dispute,
  "pact-watch": pactWatch,
  "config-check": configCheck,
  keygen,
  "condition-validate": conditionValidate,
  "verifier-health": verifierHealth,
  doctor,
  "receipt-verify": receiptVerify,
  "simulate-402": simulate402,
  hash,
  completions,
  canary,
  deadlines,
};

export function registeredCommands(): string[] {
  return Object.keys(commands);
}

export function showHelp(log: (msg: string) => void = console.log): void {
  log(`Usage: pactwright <command> [options]

Commands:
  verify              Verify a signed verdict offline
  envelope            Load a verdict envelope by sha256, reference, URL, or file and check it
  delivery-verify     Verify an X-Pactwright-Delivery signature against raw response body bytes
  sellers             Query Bazaar discovery and filter sellers by mode, max amount, or verifier
  meter-inspect       Verify and summarize a JSON/NDJSON UsageVoucher chain
  pact                Display terms, receipt, or certificate for a pact
  agent-create        Create and fund an agent keypair with testnet USDC
  agent-topup         Top up an existing agent keypair from a sponsor account
  budget-check        Show an agent account's XLM fee reserve and USDC balance
  demo                Buy once from a pact-protected seller on testnet and check the receipt
  amounts             Convert USDC decimals to stroops and back, exactly
  dispute             Submit a dispute-<n> milestone to the verifier
  pact-watch          Poll a pact and log state changes until Settled or Released
  config-check        Validate a seller, verifier or agent .env file offline
  keygen              Generate Stellar Ed25519 keypairs in StrKey and hex formats
  condition-validate  Validate a condition JSON file and print its canonical condition_hash
  verifier-health     Probe a verifier /health endpoint and check its verdict error rate
  doctor              Check env config, Soroban RPC, verifier health, and USDC trustline
  receipt-verify      Verify a certificate JSON and Merkle proof offline
  simulate-402        Inspect and validate a seller HTTP 402 offer (read-only)
  hash                Compute canonical hashes (nonce, pact-id, condition, delivery)
  completions         Generate shell tab-completion scripts (bash, zsh, fish)
  canary              Buy, publish evidence, get a verdict and report it to Studio (scheduled)
  deadlines           Convert durations to Stellar ledger deadlines

Options:
  --json             Print a single JSON object to stdout (pact, verify, deadlines, doctor, receipt-verify, simulate-402, hash, envelope, delivery-verify, sellers, meter-inspect)
  --no-color         Disable ANSI color output (also respects NO_COLOR)
  --quiet, -q        Suppress non-error informational output
  --timeout-ms <ms>  Bound HTTP requests to a positive timeout in milliseconds
  --help, -h         Show help
  --version, -v      Show version number`);
}

export function showVersion(log: (msg: string) => void = console.log): void {
  log(VERSION);
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const realEntry = realpathSync(process.argv[1]);
    const realUrl = pathToFileURL(realEntry).href;
    const currentUrl = import.meta.url;
    return (
      currentUrl === realUrl ||
      currentUrl.replace(/\.ts$/, ".js") === realUrl ||
      realUrl.replace(/\.ts$/, ".js") === currentUrl
    );
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
}

/** Runs one CLI invocation and returns its exit code. Direct execution exits with this code. */
export async function runCli(args: string[], io: CliIo = {}): Promise<number> {
  const log = io.log ?? console.log;
  const errorLog = io.error ?? console.error;
  let parsed;
  try {
    parsed = parseGlobalFlags(args);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errorLog(formatOutput(msg, { noColor: true }));
    return err instanceof CliRuntimeError ? err.exitCode : EXIT_CODES.ERROR;
  }
  const { flags, rest } = parsed;
  const [name, ...cmdArgs] = rest;
  // pact-watch has its own --timeout-ms (total watch time); hand it back the value the global parser took.
  if (name === "pact-watch" && args.some((a) => a === "--timeout-ms" || a.startsWith("--timeout-ms="))) {
    cmdArgs.push("--timeout-ms", String(flags.timeoutMs));
  }

  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    showHelp(log);
    return EXIT_CODES.OK;
  }

  if (name === "--version" || name === "-v" || name === "version") {
    showVersion(log);
    return EXIT_CODES.OK;
  }

  const command = commands[name];
  if (!command) {
    errorLog(
      formatOutput(`usage: pactwright <${Object.keys(commands).join("|")}> [...args]`, {
        noColor: flags.noColor,
      }),
    );
    return EXIT_CODES.USAGE;
  }

  try {
    await command(cmdArgs, io);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = err instanceof CliRuntimeError ? err.exitCode : EXIT_CODES.ERROR;
    if (cmdArgs.includes("--json")) {
      log(JSON.stringify({ error: formatOutput(msg, { noColor: true }) }));
    } else {
      errorLog(formatOutput(msg, { noColor: flags.noColor }));
    }
    return code;
  }
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

if (isDirectExecution()) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
