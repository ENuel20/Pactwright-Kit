#!/usr/bin/env node
/** `pactwright <command>` (ROADMAP K-12). */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verify } from "./commands/verify.ts";
import { pact } from "./commands/pact.ts";
import { envelope } from "./commands/envelope.ts";
import { agentCreate } from "./commands/agent-create.ts";
import { agentTopup } from "./commands/agent-topup.ts";
import { demo } from "./commands/demo.ts";
import { doctor } from "./commands/doctor.ts";
import { canary } from "./commands/canary.ts";

export { verify, type VerifyCommandOptions } from "./commands/verify.ts";
export { pact, type PactCommandOptions } from "./commands/pact.ts";
export {
  envelope,
  checkEnvelope,
  verifierAddress,
  type EnvelopeCommandOptions,
  type EnvelopeCheckLine,
} from "./commands/envelope.ts";
export { agentCreate, type AgentCreateCommandOptions } from "./commands/agent-create.ts";
export { agentTopup, type AgentTopupCommandOptions } from "./commands/agent-topup.ts";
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

export const VERSION = "0.2.0";

const commands: Record<string, (args: string[]) => Promise<void>> = {
  verify,
  envelope,
  pact,
  "agent-create": agentCreate,
  "agent-topup": agentTopup,
  demo,
  doctor,
  canary,
};

export function showHelp(): void {
  console.log(`Usage: pactwright <command> [options]

Commands:
  verify        Verify a signed verdict offline
  envelope      Load a verdict envelope and show the result of every check
  pact          Display terms, receipt, or certificate for a pact
  agent-create  Create and fund an agent keypair with testnet USDC
  agent-topup   Top up an existing agent keypair from a sponsor account
  demo          Buy once from a pact-protected seller on testnet and check the receipt
  doctor        Check env config, Soroban RPC, verifier health, and USDC trustline
  canary        Buy, publish evidence, get a verdict and report it to Studio (scheduled)

Options:
  --json         Print a single JSON object to stdout (pact, verify, doctor)
  --help, -h     Show help
  --version, -v  Show version number`);
}

export function showVersion(): void {
  console.log(VERSION);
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

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  const [name, ...cmdArgs] = args;

  if (!name || name === "--help" || name === "-h" || name === "help") {
    showHelp();
    process.exit(0);
  }

  if (name === "--version" || name === "-v" || name === "version") {
    showVersion();
    process.exit(0);
  }

  const command = commands[name];
  if (!command) {
    console.error(`usage: pactwright <${Object.keys(commands).join("|")}> [...args]`);
    process.exit(2);
  }

  try {
    await command(cmdArgs);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cmdArgs.includes("--json")) {
      console.log(JSON.stringify({ error: msg }));
    } else {
      console.error(msg);
    }
    process.exit(1);
  }
}
