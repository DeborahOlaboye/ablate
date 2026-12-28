import { StrKey } from "@stellar/stellar-sdk";
import { NextResponse } from "next/server";
import { explainError } from "@/lib/config";
import {
  formatAmount,
  formatHf,
  quoteRepay,
  readAllowance,
  readBalance,
  readConfig,
  readHealth,
  repayRequest,
  rescue,
} from "@/lib/ablate";
import { DUSD } from "@/lib/config";
import { feePayer } from "@/lib/server-keys";

/**
 * One keeper pass for one account. The server's key has no rights over the
 * account: the guard and policy decide whether the rescue goes through.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { account?: unknown };
  const account = String(body.account ?? "");
  if (!StrKey.isValidContract(account)) {
    return NextResponse.json({ error: "account must be a smart account (C...) address" }, { status: 400 });
  }
  try {
    const config = await readConfig(account);
    if (!config) return NextResponse.json({ status: "not_installed" });
    const health = await readHealth(account);
    if (health.hf >= BigInt(config.trigger_hf)) {
      return NextResponse.json({ status: "healthy", hf: formatHf(health.hf), trigger: formatHf(config.trigger_hf) });
    }
    const quote = await quoteRepay(account);
    const [allowance, balance] = await Promise.all([readAllowance(account), readBalance(DUSD, account)]);
    const amount = [quote, allowance, balance].reduce((a, b) => (b < a ? b : a));
    if (amount <= 0n) {
      return NextResponse.json({ status: "budget_exhausted", hf: formatHf(health.hf) });
    }
    const keeper = await feePayer();
    const sent = await rescue(keeper, account, config.rule_id, repayRequest(amount));
    const report = sent.returnValue as { pre_hf: bigint; post_hf: bigint };
    return NextResponse.json({
      status: "rescued",
      hash: sent.hash,
      from: formatHf(report.pre_hf),
      to: formatHf(report.post_hf),
      repaid: formatAmount(amount),
      keeper: keeper.publicKey(),
    });
  } catch (e) {
    return NextResponse.json({ status: "failed", error: explainError(String(e)).split("\n")[0] }, { status: 502 });
  }
}
