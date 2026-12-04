import type { NextConfig } from 'next';

const config: NextConfig = {
  // workspace packages ship TypeScript source
  transpilePackages: ['@volexplorer/quant', '@volexplorer/engine', '@volexplorer/market', '@volexplorer/sdr'],
  serverExternalPackages: ['postgres', 'lzma'],
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      },
    ];
  },
};

export default config;
