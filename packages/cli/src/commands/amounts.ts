/** `pactwright amounts`: exact USDC decimal <-> stroops conversion (kit#264). Delegates to core/amounts.ts. */
import { fromStroops, toStroops } from "@pactwright-kit/core";

export interface AmountsCommandOptions {
  log?: (msg: string) => void;
}

const USAGE = "usage: pactwright amounts <to-stroops <decimal> | from-stroops <int>>";
const INTEGER = /^-?\d+$/;

export async function amounts(args: string[], options?: AmountsCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const [direction, value, ...rest] = args;

  if (direction === "--help" || direction === "-h") {
    log(`${USAGE}

Converts exactly, with the same rules as the contract (7 decimals, no floating point).

  to-stroops <decimal>  "1.25" -> 12500000
  from-stroops <int>    12500000 -> "1.25"`);
    return;
  }
  if (value === undefined || rest.length > 0) throw new Error(USAGE);

  if (direction === "to-stroops") {
    log(toStroops(value).toString());
    return;
  }
  if (direction === "from-stroops") {
    if (!INTEGER.test(value)) throw new Error(`invalid stroops ${JSON.stringify(value)}: expected an integer`);
    log(fromStroops(BigInt(value)));
    return;
  }
  throw new Error(USAGE);
}
