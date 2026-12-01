/** @type {import('next').NextConfig} */
const expressOrigin = process.env.API_PROXY_URL || 'http://localhost:3000';
const staticExport = process.env.STATIC_EXPORT === '1';

const nextConfig = staticExport
  ? {
      output: 'export',
      images: { unoptimized: true },
      trailingSlash: false,
      typescript: { ignoreBuildErrors: true },
      eslint: { ignoreDuringBuilds: true }
    }
  : {
      serverExternalPackages: ['@react-pdf/renderer'],
      async rewrites() {
    return {
      beforeFiles: [
        // Prefer mod_plaid for the /api/v1/plaid alias used by the web client
        {
          source: '/api/v1/plaid/:path*',
          destination: `${expressOrigin}/api/mod_plaid/:path*`
        },
        {
          source: '/api/v1/nda/accept',
          destination: `${expressOrigin}/api/nda/accept`
        },
        // All /api/* traffic → Express (PORT 3000)
        {
          source: '/api/:path*',
          destination: `${expressOrigin}/api/:path*`
        }
      ],
      afterFiles: [],
      // Anything Next does not own (phase-zero, /tfr/*, training HTML, static JS, etc.)
      // falls through to Express so Education Portal links work on :3001.
      fallback: [
        {
          source: '/:path*',
          destination: `${expressOrigin}/:path*`
        }
      ]
    };
  }
    };

module.exports = nextConfig;
