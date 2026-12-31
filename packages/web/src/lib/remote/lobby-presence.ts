import type { createRemoteDuelService } from "@yugidraft/shared/services";
import { log } from "@yugidraft/shared/observability";
import { forgetCamera } from "./camera-gate";

/**
 * A lobby poll of this person (docs/remote-duels/contract.md, Spectators). The service notes that they are here and frees
 * voice-channel seats that were silent for too long; this does what a freed seat needs on the web side.
 */
export async function lobbyPolled(remote: ReturnType<typeof createRemoteDuelService>, slug: string, guildId: string, userId: number, now = Date.now()): Promise<void> {
  const freed = remote.lobbyPolled(slug, guildId, userId, now);
  if (!freed.length) return;
  for (const id of freed) forgetCamera(slug, id);
  const { cleanupPhones } = await import("./phone-server");
  await cleanupPhones(slug).catch(() => log("warn", "Phone participant cleanup pending", { slug }));
  // Loaded here: remote-duels imports modules that import this one.
  const { notifyRemoteChange } = await import("@/lib/remote-duels");
  await notifyRemoteChange(slug, guildId);
}
