import fs from "fs";
import path from "path";

export function findRepoRoot(startDir: string = process.cwd()): string {
  let current = startDir;
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(current, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg?.name === "drive-sort-agent") {
          return current;
        }
      } catch {
        // ignore parse errors
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir, "..", "..");
}

export const repoRoot = process.env.REPO_ROOT || findRepoRoot();
export const uploadsDir = path.join(repoRoot, "uploads");
export const previewsDir = path.join(uploadsDir, "previews");

export function ensureLocalDirs() {
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(previewsDir, { recursive: true });
}
