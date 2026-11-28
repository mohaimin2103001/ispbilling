/** Pure static export → Cloudflare Pages. No Next server features are used. */
const nextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ["@isp/domain"],
};
export default nextConfig;
