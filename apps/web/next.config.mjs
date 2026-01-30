import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["@drive-sort-agent/shared"],
  experimental: {
    serverComponentsExternalPackages: ["googleapis", "pdfkit"],
  },
};

export default nextConfig;
