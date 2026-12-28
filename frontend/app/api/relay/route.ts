import { Address, Operation, xdr } from "@stellar/stellar-sdk";
import { NextResponse } from "next/server";
import { DUSD, POOL, SMART_ACCOUNT, explainError } from "@/lib/config";
import { prepare, submit } from "@/lib/soroban";
import { feePayer } from "@/lib/server-keys";

/**
 * Fee sponsor for the app, speaking the Smart Account Kit relayer protocol:
 * POST { func, auth } with base64 XDR, answered with { success, data: { hash } }.
 *
 * Calls the demo needs (the Blend pool, the DUSD token, and the account's own
 * rule changes) are paid by this server's fee key. Everything else, such as
 * wallet deployment, is forwarded to the public Smart Account Kit relayer.
 * Sponsoring adds no authority: the auth entries are already signed by the
 * user's passkey, and the network checks them.
 */
const UPSTREAM = process.env.RELAYER_UPSTREAM ?? SMART_ACCOUNT.relayerUrl;
const MAX_BODY = 256 * 1024;
const SPONSORED_CONTRACTS = new Set([POOL, DUSD]);
const SPONSORED_ACCOUNT_FNS = new Set(["add_context_rule", "remove_context_rule"]);

function sponsored(fn: xdr.HostFunction): boolean {
  if (fn.type !== "hostFunctionTypeInvokeContract") return false;
  const target = Address.fromScAddress(fn.invokeContract.contractAddress).toString();
  const name = fn.invokeContract.functionName.toString();
  return SPONSORED_CONTRACTS.has(target) || SPONSORED_ACCOUNT_FNS.has(name);
}

async function forward(req: Request, body: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  for (const h of ["x-client-name", "x-client-version"]) {
    const v = req.headers.get(h);
    if (v) headers[h] = v;
  }
  const upstream = await fetch(UPSTREAM, { method: "POST", headers, body });
  return new NextResponse(await upstream.text(), {
    status: upstream.status,
    headers: { "Content-Type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

export async function POST(req: Request) {
  const body = await req.text();
  if (body.length > MAX_BODY) {
    return NextResponse.json({ success: false, error: "request too large" }, { status: 413 });
  }
  let parsed: { func?: string; auth?: string[] };
  try {
    parsed = JSON.parse(body);
  } catch {
    return NextResponse.json({ success: false, error: "invalid JSON" }, { status: 400 });
  }
  if (!parsed.func || !Array.isArray(parsed.auth)) {
    return forward(req, body);
  }
  let fn: xdr.HostFunction;
  let auth: xdr.SorobanAuthorizationEntry[];
  try {
    fn = xdr.HostFunction.fromXdr(parsed.func, "base64");
    auth = parsed.auth.map((a) => xdr.SorobanAuthorizationEntry.fromXdr(a, "base64"));
  } catch {
    return NextResponse.json({ success: false, error: "invalid XDR" }, { status: 400 });
  }
  if (!sponsored(fn)) {
    return forward(req, body);
  }
  try {
    const payer = await feePayer();
    const tx = await prepare(payer, Operation.invokeHostFunction({ func: fn, auth }));
    const sent = await submit(payer, tx);
    return NextResponse.json({ success: true, data: { hash: sent.hash, status: "SUCCESS" } });
  } catch (e) {
    return NextResponse.json(
      { success: false, error: explainError(String(e)).split("\n")[0] },
      { status: 502 },
    );
  }
}
