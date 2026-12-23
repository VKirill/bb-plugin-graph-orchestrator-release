// Loads the TypeScript of this folder with Vite, which comes with Vitest: Node alone does not know the `@/` paths.
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const vite = await createServer({
  root,
  configFile: false,
  cacheDir: path.join(tmpdir(), "past-defects-vite"),
  logLevel: "error",
  appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: { alias: { "@": root } },
});
try {
  const { main } = await vite.ssrLoadModule("/tools/past-defects/cli.ts");
  process.exitCode = await main(root, process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await vite.close();
}
