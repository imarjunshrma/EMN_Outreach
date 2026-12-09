/** @type {import('next').NextConfig} */
const API = process.env.EMN_API_INTERNAL_URL ?? 'http://127.0.0.1:4000';
// `next dev` needs eval for React Refresh / source maps; production builds keep the strict policy.
const DEV_EVAL = process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'";
const nextConfig = {
  reactStrictMode: true,
  // Separate build dirs let the browser-test build (different API URL baked into rewrites) coexist with the real one.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  poweredByHeader: false,
  // In production Nginx routes /api to the backend directly; this rewrite serves local development.
  async rewrites() {
    return [
      { source: '/api/:path*', destination: `${API}/api/:path*` },
      // OAuth discovery for the Claude / MCP connector (served by the API; production Nginx sends "/" to this app).
      { source: '/.well-known/oauth-protected-resource', destination: `${API}/.well-known/oauth-protected-resource` },
      { source: '/.well-known/oauth-protected-resource/:path*', destination: `${API}/.well-known/oauth-protected-resource/:path*` },
      { source: '/.well-known/oauth-authorization-server', destination: `${API}/.well-known/oauth-authorization-server` },
      { source: '/.well-known/oauth-authorization-server/api/v1/mcp/chatgpt', destination: `${API}/.well-known/oauth-authorization-server/api/v1/mcp/chatgpt` },
      { source: '/.well-known/oauth-authorization-server/:path*', destination: `${API}/.well-known/oauth-authorization-server` },
    ];
  },
  async headers() {
    return [{ source: '/:path*', headers: [
      // Next.js App Router injects inline bootstrap scripts, so 'unsafe-inline' is required for scripts
      // without a nonce pipeline; everything else is locked to this origin.
      { key: 'Content-Security-Policy', value: `default-src 'self'; script-src 'self' 'unsafe-inline'${DEV_EVAL}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https://api.openai.com/v1/realtime/calls; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'` },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    ] }];
  },
};
export default nextConfig;
