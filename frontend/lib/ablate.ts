import { Address, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import { DUSD, GUARD, ORACLE, POLICY, POOL, REQUEST, XLM } from "./config";
import {
  addr,
  i128,
  latestLedger,
  map,
  prepare,
  randomNonce,
  read,
  str,
  struct,
  submit,
  u32,
  variant,
  vec,
  none,
  type Sent,
} from "./soroban";

export interface Health {
  collateral_base: bigint;
  liability_base: bigint;
  hf: bigint;
}

export interface AblateConfig {
  rule_id: number;
  pool: string;
  trigger_hf: number;
  target_hf: number;
}

export interface BlendRequest {
  address: string;
  amount: bigint;
  request_type: number;
}

/** Health factor with no debt, as the guard reports it (i128::MAX). */
export const NO_DEBT = (1n << 127n) - 1n;

// ---------------------------------------------------------------------------
// ScVals
// ---------------------------------------------------------------------------

export function requestsScVal(requests: BlendRequest[]): xdr.ScVal {
  return vec(
    requests.map((r) =>
      struct({ address: addr(r.address), amount: i128(r.amount), request_type: u32(r.request_type) }),
    ),
  );
}

export function ablateParamsScVal(triggerHf: number, targetHf: number): xdr.ScVal {
  return struct({ pool: addr(POOL), trigger_hf: u32(triggerHf), target_hf: u32(targetHf) });
}

/**
 * Arguments of `add_context_rule` that install Ablate on a smart account: a
 * `CallContract(pool)` rule with no signers, carrying only the Ablate policy.
 */
export function installRuleArgs(triggerHf: number, targetHf: number): xdr.ScVal[] {
  return [
    variant("CallContract", addr(POOL)),
    str("Ablate"),
    none(),
    vec([]),
    map([[addr(POLICY), ablateParamsScVal(triggerHf, targetHf)]]),
  ];
}

/** The smart account's AuthPayload: rule ids plus signer signatures. */
export function authPayloadScVal(contextRuleIds: number[], signers: [xdr.ScVal, Uint8Array][] = []): xdr.ScVal {
  return struct({
    context_rule_ids: vec(contextRuleIds.map(u32)),
    signers: map(signers.map(([signer, sig]) => [signer, xdr.ScVal.scvBytes(sig)])),
  });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export function readHealth(account: string): Promise<Health> {
  return read<Health>(GUARD, "health", [addr(POOL), addr(account)]);
}

export async function readConfig(account: string): Promise<AblateConfig | null> {
  try {
    return await read<AblateConfig>(POLICY, "get_config", [addr(account), addr(POOL)]);
  } catch (e) {
    if (String(e).includes("#4103")) return null;
    throw e;
  }
}

export async function quoteRepay(account: string): Promise<bigint> {
  return BigInt(await read<bigint>(GUARD, "quote_repay", [addr(POLICY), addr(POOL), addr(account), addr(DUSD)]));
}

export async function quoteCollateral(account: string): Promise<bigint> {
  return BigInt(await read<bigint>(GUARD, "quote_collateral", [addr(POLICY), addr(POOL), addr(account), addr(XLM)]));
}

export async function readAllowance(account: string): Promise<bigint> {
  return BigInt(await read<bigint>(DUSD, "allowance", [addr(account), addr(POOL)]));
}

export async function readBalance(token: string, account: string): Promise<bigint> {
  return BigInt(await read<bigint>(token, "balance", [addr(account)]));
}

// ---------------------------------------------------------------------------
// Rescue
// ---------------------------------------------------------------------------

/**
 * The smart account's authorization for the pool call a rescue makes. It is
 * signed by nobody: the Ablate rule has no signers, and the Ablate policy
 * decides on its own whether the call is allowed.
 */
export function rescueAuthEntry(
  account: string,
  ruleId: number,
  requests: BlendRequest[],
  expirationLedger: number,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(account).toScAddress(),
        nonce: randomNonce(),
        signatureExpirationLedger: expirationLedger,
        signature: authPayloadScVal([ruleId]),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(POOL).toScAddress(),
          functionName: "submit_with_allowance",
          args: [addr(account), addr(account), addr(account), requestsScVal(requests)],
        }),
      ),
      subInvocations: [],
    }),
  });
}

export function repayRequest(amount: bigint): BlendRequest[] {
  return [{ address: DUSD, amount, request_type: REQUEST.repay }];
}

/**
 * Submits `guard.rescue` from any funded key. Nothing about the caller is
 * trusted: the guard checks health and the policy checks the call.
 */
export async function rescue(
  submitter: Keypair,
  account: string,
  ruleId: number,
  requests: BlendRequest[],
): Promise<Sent> {
  const expiration = (await latestLedger()) + 60;
  const entry = rescueAuthEntry(account, ruleId, requests, expiration);
  const op = Operation.invokeContractFunction({
    contract: GUARD,
    function: "rescue",
    args: [addr(POLICY), addr(POOL), addr(account), requestsScVal(requests)],
    auth: [entry],
  });
  const tx = await prepare(submitter, op);
  return submit(submitter, tx);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function formatHf(hf: bigint | number): string {
  const v = BigInt(hf);
  if (v >= NO_DEBT) return "no debt";
  return (Number(v) / 1e7).toFixed(3);
}

export function formatAmount(units: bigint, decimals = 2): string {
  const whole = Number(units) / 1e7;
  return whole.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

// ---------------------------------------------------------------------------
// Position in token units (for display; health comes from the guard)
// ---------------------------------------------------------------------------

export interface Position {
  /** XLM supplied as collateral, 7 decimals. */
  collateral: bigint;
  /** DUSD owed, 7 decimals. */
  debt: bigint;
}

interface ReserveData {
  data: { b_rate: bigint; d_rate: bigint };
}

const SCALAR_12 = 1_000_000_000_000n;

export async function readPosition(account: string): Promise<Position> {
  const [positions, xlm, dusd] = await Promise.all([
    read<{ collateral: Record<string, bigint>; liabilities: Record<string, bigint> }>(POOL, "get_positions", [addr(account)]),
    read<ReserveData>(POOL, "get_reserve", [addr(XLM)]),
    read<ReserveData>(POOL, "get_reserve", [addr(DUSD)]),
  ]);
  // Reserve indexes: XLM 0, DUSD 1 (set by the deploy script).
  const bTokens = BigInt(positions.collateral["0"] ?? 0n);
  const dTokens = BigInt(positions.liabilities["1"] ?? 0n);
  return {
    collateral: (bTokens * BigInt(xlm.data.b_rate)) / SCALAR_12,
    debt: (dTokens * BigInt(dusd.data.d_rate) + SCALAR_12 - 1n) / SCALAR_12,
  };
}

export async function readXlmPrice(): Promise<{ price: number; timestamp: number } | null> {
  const p = await read<{ price: bigint; timestamp: bigint } | undefined>(ORACLE, "lastprice", [variant("Stellar", addr(XLM))]);
  return p ? { price: Number(p.price) / 1e7, timestamp: Number(p.timestamp) } : null;
}
