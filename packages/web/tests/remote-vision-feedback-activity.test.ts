import { expect, it, vi } from "vitest";

const preference = vi.hoisted(() => vi.fn(() => ({ enabled: true, askedAt: 1, collectionEnabled: true })));
vi.mock("@/lib/remote-duels", () => ({ requireRemoteActor: async () => ({ ok: true, userId: 5, source: "discord_activity" }) }));
vi.mock("@/lib/vision-feedback", () => ({
  feedbackJson: (value: unknown, status = 200) => Response.json(value, { status }), feedbackOrigin: () => true,
  feedbackService: () => ({ preference }), validFeedbackIndex: async () => true,
}));

it("answers GET with collection off for a DuelCam session, without reading the stored choice", async () => {
  const { GET } = await import("../app/api/remote-vision/feedback/route");
  const response = await GET();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ enabled: false, askedAt: null, collectionEnabled: false });
  expect(preference).not.toHaveBeenCalled();
});
