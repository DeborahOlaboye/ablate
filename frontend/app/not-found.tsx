import Link from "next/link";
import { Mark } from "@/components/chrome";

export default function NotFound() {
  return (
    <main className="mx-auto flex max-w-6xl flex-col items-start px-5 py-28">
      <Mark className="h-12 w-12 text-dust" />
      <p className="num mt-8 text-sm text-glow">404</p>
      <h1 className="mt-2 text-5xl font-extrabold tracking-tight [font-stretch:112%]">Burned off on the way down.</h1>
      <p className="mt-5 max-w-lg text-lg text-dust">
        This page does not exist. Your position, if you have one, is exactly where you left it.
      </p>
      <div className="mt-8 flex gap-3">
        <Link href="/" className="rounded-md border border-seam px-5 py-3 font-semibold text-bone transition hover:border-dust">
          Home
        </Link>
        <Link href="/app" className="rounded-md bg-ember px-5 py-3 font-semibold text-char transition hover:bg-glow">
          Open app
        </Link>
      </div>
    </main>
  );
}
