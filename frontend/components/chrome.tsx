import Link from "next/link";
import { DEPLOYMENT, NETWORK } from "@/lib/config";

export function Mark({ className = "h-6 w-6" }: { className?: string }) {
  // A shield whose lower edge has burned away in layers.
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <path d="M16 2 4 6.5v8.2c0 6.9 4.9 12.6 12 15.3 7.1-2.7 12-8.4 12-15.3V6.5L16 2Z" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M8 17.5h16" stroke="var(--color-flare)" strokeWidth="2" />
      <path d="M9.5 21.5h13" stroke="var(--color-glow)" strokeWidth="2" />
      <path d="M12 25.5h8" stroke="var(--color-ember)" strokeWidth="2" />
    </svg>
  );
}

export function SiteHeader() {
  return (
    <header className="border-b border-seam/80">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5">
        <Link href="/" className="flex items-center gap-2.5 text-bone">
          <Mark />
          <span className="text-lg font-bold tracking-[0.18em] [font-stretch:115%]">ABLATE</span>
        </Link>
        <nav className="flex items-center gap-1 text-sm">
          <Link href="/#how" className="hidden rounded px-3 py-2 text-dust hover:text-bone sm:block">
            How it works
          </Link>
          <Link href="/#guarantees" className="hidden rounded px-3 py-2 text-dust hover:text-bone sm:block">
            Guarantees
          </Link>
          <a
            href="https://github.com/sanmipaul/ablate"
            className="hidden rounded px-3 py-2 text-dust hover:text-bone sm:block"
          >
            Source
          </a>
          <Link
            href="/app"
            className="ml-2 rounded-md bg-ember px-4 py-2 font-semibold text-char transition hover:bg-glow"
          >
            Open app
          </Link>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="border-t border-seam/80">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-5 py-8 text-sm text-smoke sm:flex-row sm:items-center sm:justify-between">
        <p>
          Ablate runs on Stellar {NETWORK.name}. Demo pool, demo dollar (DUSD) and a demo price oracle.
        </p>
        <p className="num text-xs">
          guard{" "}
          <a className="text-dust hover:text-bone" href={`${NETWORK.explorer}/contract/${DEPLOYMENT.ablate.guard}`}>
            {DEPLOYMENT.ablate.guard.slice(0, 6)}…{DEPLOYMENT.ablate.guard.slice(-4)}
          </a>{" "}
          · policy{" "}
          <a className="text-dust hover:text-bone" href={`${NETWORK.explorer}/contract/${DEPLOYMENT.ablate.policy}`}>
            {DEPLOYMENT.ablate.policy.slice(0, 6)}…{DEPLOYMENT.ablate.policy.slice(-4)}
          </a>
        </p>
      </div>
    </footer>
  );
}
