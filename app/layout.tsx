import type { Metadata } from "next";
import { Toaster } from 'sonner';
import "./globals.css";

export const metadata: Metadata = {
  title: "MemeVelocity | Institutional Grade Pump.fun Bot",
  description: "Advanced velocity-based trading for Pump.fun with multi-layer rug protection and real-time analytics.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">
        {children}
        <Toaster position="top-right" theme="dark" />
      </body>
    </html>
  );
}
