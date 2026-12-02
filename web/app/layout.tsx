import type { Metadata } from 'next';
import { QueryProvider } from '@/providers/QueryProvider';
import { NdaGate } from '@/components/NdaGate';
import { AppChrome } from '@/components/AppChrome';
import { InactivityGuard } from '@/components/InactivityGuard';
import Script from 'next/script';
import './globals.css';

export const metadata: Metadata = {
  title: 'FACTS Web Beta',
  description: 'Financial Allocation Control & Tracking System'
};

export const viewport = {
  width: 'device-width',
  initialScale: 1
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="flex min-h-screen flex-col">
        <QueryProvider>
          <NdaGate>
            <AppChrome>{children}</AppChrome>
          </NdaGate>
          <InactivityGuard />
          <Script src="/js/live-error-log.js" strategy="afterInteractive" />
          <Script src="/report-issue.js" strategy="afterInteractive" />
        </QueryProvider>
      </body>
    </html>
  );
}
