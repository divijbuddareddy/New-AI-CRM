import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = { title: 'AI Automation Labs CRM', description: 'Sales CRM' };
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen text-sm">{children}</body>
    </html>
  );
}
