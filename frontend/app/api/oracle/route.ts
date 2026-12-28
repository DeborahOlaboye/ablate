import { Operation } from "@stellar/stellar-sdk";
import { NextResponse } from "next/server";
import { DUSD, ORACLE, XLM, explainError } from "@/lib/config";
import { addr, i128, prepare, read, submit, variant, vec } from "@/lib/soroban";
import { oracleAdmin } from "@/lib/server-keys";

interface PriceData {
  price: bigint;
  timestamp: bigint;
}

export async function GET() {
  const p = await read<PriceData | undefined>(ORACLE, "lastprice", [variant("Stellar", addr(XLM))]);
  return NextResponse.json({
    price: p ? Number(p.price) / 1e7 : null,
    timestamp: p ? Number(p.timestamp) : null,
  });
}

/**
 * Demo control: sets the XLM price on the demo oracle (and refreshes DUSD at
 * $1). Bounded so the demo pool stays usable.
 */
export async function POST(req: Request) {
  const admin = oracleAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Price controls are disabled: ORACLE_ADMIN_SECRET is not set." }, { status: 503 });
  }
  const body = (await req.json().catch(() => ({}))) as { price?: unknown };
  const price = Number(body.price);
  if (!Number.isFinite(price) || price < 0.1 || price > 0.5) {
    return NextResponse.json({ error: "price must be between 0.10 and 0.50" }, { status: 400 });
  }
  try {
    const units = BigInt(Math.round(price * 1e7));
    const tx = await prepare(
      admin,
      Operation.invokeContractFunction({
        contract: ORACLE,
        function: "set_prices",
        args: [
          vec([
            vec([variant("Stellar", addr(XLM)), i128(units)]),
            vec([variant("Stellar", addr(DUSD)), i128(10_000_000n)]),
          ]),
        ],
      }),
    );
    const sent = await submit(admin, tx);
    return NextResponse.json({ price, hash: sent.hash });
  } catch (e) {
    return NextResponse.json({ error: explainError(String(e)).split("\n")[0] }, { status: 502 });
  }
}
