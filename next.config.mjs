/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  // OAuth discovery for the MCP server (api/mcp), clients look these up when the server is added
  async rewrites() {
    return [
      { source: '/.well-known/oauth-protected-resource/:path*', destination: '/api/oauth/protected-resource' },
      { source: '/.well-known/oauth-authorization-server/:path*', destination: '/api/oauth/metadata' },
      { source: '/.well-known/openid-configuration/:path*', destination: '/api/oauth/metadata' },
      // path-suffixed variants, e.g. /api/mcp/.well-known/openid-configuration
      { source: '/:prefix*/.well-known/openid-configuration', destination: '/api/oauth/metadata' },
    ];
  },
};

export default nextConfig;
