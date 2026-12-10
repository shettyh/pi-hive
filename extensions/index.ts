import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function piHive(pi: ExtensionAPI) {
  pi.registerCommand("hive", {
    description: "Inspect or control pi-hive swarm runs",
    handler: async (_args, ctx) => {
      ctx.ui.notify("pi-hive loaded (v0.0.1 — scaffold ready)", "info");
    },
  });
}
