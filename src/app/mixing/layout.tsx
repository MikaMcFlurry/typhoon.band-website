import type { Metadata, Viewport } from "next";
import { Big_Shoulders, Martian_Mono, Schibsted_Grotesk } from "next/font/google";
import "../globals.css";
import "./mixing.css";

// Own root layout for the private mix review area: German only, outside the
// public locale routing, never indexed, cached or listed in the sitemap.

const stage = Big_Shoulders({ subsets: ["latin", "latin-ext"], axes: ["opsz"], variable: "--font-stage", display: "swap" });
const body = Schibsted_Grotesk({ subsets: ["latin", "latin-ext"], variable: "--font-body", display: "swap" });
const mono = Martian_Mono({ subsets: ["latin", "latin-ext"], axes: ["wdth"], variable: "--font-mono", display: "swap" });

export const metadata: Metadata = {
  title: "Mix-Review · Typhoon",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false, noimageindex: true } },
  referrer: "same-origin",
  icons: { icon: [{ url: "/icon.svg", type: "image/svg+xml" }], apple: [{ url: "/apple-icon.png", sizes: "180x180" }] },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  themeColor: "#121110",
  colorScheme: "dark",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function MixingRootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html className={`mx-root ${stage.variable} ${body.variable} ${mono.variable}`} lang="de">
      <body className="font-sans">{children}</body>
    </html>
  );
}
