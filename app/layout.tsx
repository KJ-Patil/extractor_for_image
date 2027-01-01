import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "Smart Contact Extractor", description: "Extract contacts from screenshots, bills, and PDFs to Excel, PDF, or CSV" };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}