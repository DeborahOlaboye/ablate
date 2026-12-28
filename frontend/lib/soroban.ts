import {
  Account,
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { DEPLOYMENT, NETWORK } from "./config";

export const server = new rpc.Server(NETWORK.rpcUrl);

// ---------------------------------------------------------------------------
// ScVal builders. Soroban structs are maps with keys in byte order; enums are
// vectors led by the variant symbol.
// ---------------------------------------------------------------------------

export const addr = (a: string) => new Address(a).toScVal();
export const u32 = (n: number) => xdr.ScVal.scvU32(n);
export const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const str = (s: string) => xdr.ScVal.scvString(s);
export const none = () => xdr.ScVal.scvVoid();
export const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);

export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const keys = Object.keys(fields).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return xdr.ScVal.scvMap(
    keys.map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })),
  );
}

export function variant(name: string, ...values: xdr.ScVal[]): xdr.ScVal {
  return vec([sym(name), ...values]);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export function map(entries: [xdr.ScVal, xdr.ScVal][]): xdr.ScVal {
  const sorted = [...entries].sort((a, b) => compareBytes(a[0].toXdr(), b[0].toXdr()));
  return xdr.ScVal.scvMap(sorted.map(([key, val]) => new xdr.ScMapEntry({ key, val })));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Any existing account works as the source of a read-only simulation. */
const READ_SOURCE = DEPLOYMENT.accounts.treasury;

export class ContractCallError extends Error {}

/** The simulation error plus contract error codes found in its diagnostic events. */
function withDiagnostics(sim: rpc.Api.SimulateTransactionErrorResponse): string {
  const codes = new Set<string>();
  const lines: string[] = [];
  for (const ev of sim.events ?? []) {
    try {
      const text = JSON.stringify(ev.toJson());
      for (const m of text.matchAll(/"contract":\s*(\d+)/g)) codes.add(m[1]);
      if (process.env.DEBUG) lines.push(text.slice(0, 600));
    } catch {
      // ignore undecodable events
    }
  }
  const suffix = codes.size ? ` [contract errors: ${[...codes].map((c) => `Error(Contract, #${c})`).join(", ")}]` : "";
  return sim.error + suffix + (lines.length ? `\n${lines.join("\n")}` : "");
}

/** Simulates a contract call and returns its result as a native JS value. */
export async function read<T = unknown>(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<T> {
  const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), {
    fee: "100",
    networkPassphrase: NETWORK.passphrase,
  })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: method, args }))
    .setTimeout(30)
    .build();
  const sim = await withRetry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) {
    throw new ContractCallError(sim.error);
  }
  const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  return (retval ? scValToNative(retval) : undefined) as T;
}

// ---------------------------------------------------------------------------
// Writes from a G-address key (keeper, scripts)
// ---------------------------------------------------------------------------

export interface Sent {
  hash: string;
  returnValue?: unknown;
}

/**
 * Builds, simulates, assembles, signs and submits one contract call from a
 * classic keypair. Auth entries passed in `auth` are kept as they are; when
 * omitted, the entries recorded by simulation are used (source-account auth).
 */
export async function invoke(
  source: Keypair,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  auth?: xdr.SorobanAuthorizationEntry[],
): Promise<Sent> {
  const tx = await prepare(source, Operation.invokeContractFunction({ contract: contractId, function: method, args, auth }));
  return submit(source, tx);
}

/** Retries transient RPC failures (timeouts, a lagging node). */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ContractCallError || i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

export async function prepare(source: Keypair, op: xdr.Operation): Promise<Transaction> {
  const account = await withRetry(() => server.getAccount(source.publicKey()));
  const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: NETWORK.passphrase })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const sim = await withRetry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) {
    throw new ContractCallError(withDiagnostics(sim));
  }
  return rpc.assembleTransaction(tx, sim).build();
}

export async function submit(source: Keypair, tx: Transaction): Promise<Sent> {
  tx.sign(source);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new ContractCallError(`submission failed: ${sent.errorResult ? sent.errorResult.toXdr("base64") : "unknown"}`);
  }
  const final = await server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1000 });
  if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new ContractCallError(`transaction ${sent.hash} ended with status ${final.status}`);
  }
  const returnValue = final.returnValue ? scValToNative(final.returnValue) : undefined;
  return { hash: sent.hash, returnValue };
}

export async function fundWithFriendbot(address: string, attempts = 4): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(`${NETWORK.friendbot}/?addr=${encodeURIComponent(address)}`);
      // 400 means the account already exists.
      if (res.ok || res.status === 400) return;
      throw new Error(`friendbot returned ${res.status}`);
    } catch (e) {
      if (i >= attempts) throw new Error(`friendbot failed for ${address}: ${e}`);
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

export async function latestLedger(): Promise<number> {
  return (await server.getLatestLedger()).sequence;
}

/**
 * The address credentials of an auth entry, whichever variant simulation
 * recorded (v1, or CAP-71 v2, which SDK 17 records by default).
 */
export function addressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsAddress":
      return c.address;
    case "sorobanCredentialsAddressV2":
      return c.addressV2;
    default:
      return null;
  }
}

/** Returns `entry` with its address credentials replaced, keeping the variant. */
export function withAddressCredentials(
  entry: xdr.SorobanAuthorizationEntry,
  creds: xdr.SorobanAddressCredentials,
): xdr.SorobanAuthorizationEntry {
  const credentials =
    entry.credentials.type === "sorobanCredentialsAddressV2"
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(creds);
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: entry.rootInvocation });
}

/** A random non-negative int64 for an auth entry nonce. */
export function randomNonce(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  bytes[0] &= 0x7f;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return BigInt(`0x${hex}`);
}
