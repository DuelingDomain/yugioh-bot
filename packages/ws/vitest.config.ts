import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@yugidraft/shared/ws/remote-video-protocol": resolve(root, "../shared/src/ws/remote-video-protocol.ts"),
      "@yugidraft/shared/ws": resolve(root, "../shared/src/ws/index.ts"),
    },
  },
});
