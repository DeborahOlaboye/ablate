import type { Metadata } from "next";
import AppLoader from "@/components/app/AppLoader";

export const metadata: Metadata = {
  title: "Ablate app · testnet",
};

export default function AppPage() {
  return <AppLoader />;
}
