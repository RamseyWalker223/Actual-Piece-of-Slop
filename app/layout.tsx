import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Endless Grasslands",
  description: "A tiny first-person WebGL world in the browser.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
