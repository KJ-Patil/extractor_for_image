import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "WhatsApp to Excel — Local", description: "Local screenshot contact extraction and Excel export" };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}