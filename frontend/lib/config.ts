import deployment from "./deployment.testnet.json";

/** Stellar testnet endpoints. */
export const NETWORK = {
  name: "testnet",
  rpcUrl: process.env.NEXT_PUBLIC_RPC_URL ?? "https://soroban-testnet.stellar.org",
  passphrase: "Test SDF Network ; September 2015",
  explorer: "https://stellar.expert/explorer/testnet",
  friendbot: "https://friendbot.stellar.org",
} as const;

/**
 * OpenZeppelin smart-account deployment used by the Smart Account Kit on
 * testnet and mainnet (stellar-accounts v0.8.0). Ablate's policy implements
 * this account's `Policy` interface.
 */
export const SMART_ACCOUNT = {
  wasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
  /** Fee-sponsoring relayer; the browser reaches it through /api/relay. */
  relayerUrl: "https://smart-account-relayer-proxy.sdf-ecosystem.workers.dev",
} as const;

/** Addresses written by contracts/scripts/deploy-testnet.sh. */
export const DEPLOYMENT = deployment;

export const POOL = deployment.blend.pool;
export const GUARD = deployment.ablate.guard;
export const POLICY = deployment.ablate.policy;
export const ORACLE = deployment.oracle;
export const XLM = deployment.tokens.xlm;
export const DUSD = deployment.tokens.dusd;

/** Blend request types. */
export const REQUEST = {
  supply: 0,
  withdraw: 1,
  supplyCollateral: 2,
  withdrawCollateral: 3,
  borrow: 4,
  repay: 5,
} as const;

/** 7-decimal fixed point used by Blend factors, health factors and these tokens. */
export const SCALAR_7 = 10_000_000n;

/** Contract error codes, for readable failures in the UI and keeper. */
export const ABLATE_ERRORS: Record<number, string> = {
  4100: "Rule is not a CallContract rule for this pool",
  4101: "Trigger or target health factor out of range",
  4102: "Ablate is already installed for this pool",
  4103: "Ablate is not installed for this account and pool",
  4104: "Only submit_with_allowance on the pool can be authorized",
  4105: "Funds may only move between the account and its own position",
  4106: "Only Repay and SupplyCollateral requests are allowed",
  4107: "No guard approval for this exact rescue in this ledger",
  4108: "Malformed pool call arguments",
  4109: "Wrong context rule",
  4200: "Position is above its trigger health factor",
  4201: "Rescue would overshoot the target health factor",
  4202: "Position has no debt",
  4203: "Oracle price is stale",
  4204: "Oracle has no price for a reserve",
  4205: "Asset is not a reserve of the pool",
  4206: "Only Repay and SupplyCollateral requests are allowed",
  4207: "Rescue would not improve health",
};

export function explainError(message: string): string {
  const match = message.match(/Error\(Contract, #(\d+)\)/);
  if (match) {
    const code = Number(match[1]);
    return ABLATE_ERRORS[code] ? `${ABLATE_ERRORS[code]} (#${code})` : `Contract error #${code}`;
  }
  return message;
}
