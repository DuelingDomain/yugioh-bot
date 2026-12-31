/** The line that names whose camera a lobby waits for. The server refusal and the Start button use the same words. */
export function waitingForCameras(names: readonly string[]): string {
  return names.length === 1 ? `Waiting for ${names[0]}'s camera.` : `Waiting for the cameras of ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.`;
}
