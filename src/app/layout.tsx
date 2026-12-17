import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "1win Casino & Sport Betting: Play & Bet Online",
  description:
    "1win – Best Online Casino and Betting! Join and get 500% bonus 1win. 11.000+ games, Free money, Fast withdrawal, All Payment Methods, 24/7 Support",
  openGraph: {
    title: "1win Casino & Sport Betting: Play & Bet Online",
    description:
      "1win – Best Online Casino and Betting! Join and get 500% bonus 1win. 11.000+ games, Free money, Fast withdrawal, All Payment Methods, 24/7 Support",
    siteName: "1win",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        {children}
      </body>
    </html>
  );
}
