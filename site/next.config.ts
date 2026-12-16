import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // The site is its own Bun project inside the heijunka repo: pin the root to this folder.
  turbopack: { root: import.meta.dirname },
};

export default nextConfig;
