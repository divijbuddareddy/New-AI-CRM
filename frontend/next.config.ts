import path from 'node:path';
import type { NextConfig } from 'next';

// The browser talks only to this origin; /api/v1 is proxied to the NestJS backend so the
// httpOnly refresh cookie stays first-party.
const API = process.env.API_ORIGIN || 'http://localhost:4000';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: path.join(__dirname),
  poweredByHeader: false,
  // Uploads pass through the proxy, which otherwise cuts them off at 10 MB (the API allows 20 MB).
  experimental: { middlewareClientMaxBodySize: '25mb' },
  async rewrites() {
    return [{ source: '/api/v1/:path*', destination: `${API}/api/v1/:path*` }];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};
export default nextConfig;
