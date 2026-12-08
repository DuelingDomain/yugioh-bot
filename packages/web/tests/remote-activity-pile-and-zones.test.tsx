// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { TwinCard } from "@yugidraft/shared/remote";
import { FieldCalibrationControl } from "@/components/remote/field-calibration";
import { PileViewer } from "@/components/remote/ui/pile-viewer";
import { OkBanner } from "@/components/remote/ui/think";

const card = (ref: string, cardId: number, name: string): TwinCard => ({
  ref,
  cardId,
  name,
  zone: "graveyard",
  faceUp: true,
  position: "attack",
});

describe("Activity PileViewer, FieldCalibrationControl, and OkBanner", () => {
  it("closes PileViewer on backdrop press, selects into right preview without calling onOpenCard, and tracks arrow keys", () => {
    const onClose = vi.fn();
    const onOpenCard = vi.fn();
    const twin = [card("r1", 1001, "Alpha Card"), card("r2", 1002, "Beta Card")];
    render(
      <PileViewer
        activity
        seat={0}
        name="Incursion"
        mine
        twin={twin}
        zone="graveyard"
        onZone={() => undefined}
        info={() => undefined}
        onOpenCard={onOpenCard}
        onClose={onClose}
        renderCardActions={(picked) => <div data-testid={`actions-${picked.ref}`}>{picked.name}</div>}
      />,
    );

    const tiles = screen.getAllByTestId("pile-card");
    // Newest first: r2 is index 0, r1 is index 1
    fireEvent.click(tiles[1]);
    expect(onOpenCard).not.toHaveBeenCalled();
    expect(screen.getByTestId("actions-r1")).toBeTruthy();

    // Arrow key moves selection to r2
    tiles[1].focus();
    fireEvent.keyDown(tiles[1].closest("ul")!, { key: "ArrowLeft" });
    expect(screen.getByTestId("actions-r2")).toBeTruthy();

    // Backdrop click closes PileViewer cleanly
    fireEvent.pointerDown(screen.getByTestId("pile-root"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders Green Room Activity calibration studio with Save zones enabled immediately and plain-English direction", () => {
    const onSave = vi.fn();
    const fakeVideo = {
      videoWidth: 1280,
      videoHeight: 720,
      readyState: 0,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLVideoElement;
    // Stub canvas drawImage/toDataURL for jsdom
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,abc");

    try {
      render(
        <FieldCalibrationControl
          activity
          defaultSide="top"
          video={fakeVideo}
          onSave={onSave}
          onCancel={() => undefined}
        />,
      );

      expect(screen.getByText("Set up playmat zones")).toBeTruthy();
      expect(screen.getByTestId("settings-faces-me")).toHaveTextContent("Monsters at bottom");
      expect(screen.getByTestId("settings-my-view")).toHaveTextContent("Monsters at top");
      expect(screen.getByTestId("settings-mirror")).toHaveTextContent("Flip left / right");
      const save = screen.getByRole("button", { name: "Save zones" });
      expect(save).not.toBeDisabled();
      fireEvent.click(save);
      expect(onSave).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("draws the skinned playmat overlay in the DuelCam calibration preview, and the plain grid on the website", () => {
    const fakeVideo = { videoWidth: 1280, videoHeight: 720, readyState: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as HTMLVideoElement;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,abc");
    try {
      const { unmount } = render(<FieldCalibrationControl activity video={fakeVideo} onSave={() => undefined} onCancel={() => undefined} />);
      const grid = screen.getByRole("img", { name: "Field grid viewed from your seat" });
      expect(grid).toHaveAttribute("data-pharaoh");
      expect(grid).toHaveAttribute("data-skin", "solid-vision");
      expect(grid).not.toHaveAttribute("aria-hidden");
      expect(grid.querySelector('polygon[data-zone="M1"]')).not.toBeNull();
      expect(screen.getByTestId("banished-handle")).toBeInTheDocument();
      expect(screen.getByTestId("field-move")).toBeInTheDocument();
      const dialog = screen.getByRole("dialog", { name: "Set up playmat zones" });
      expect(dialog.textContent).not.toMatch(/workaround|bypass|unlock/i);
      unmount();

      render(<FieldCalibrationControl video={fakeVideo} onSave={() => undefined} onCancel={() => undefined} />);
      const plain = screen.getByRole("img", { name: "Field grid viewed from your seat" });
      expect(plain).not.toHaveAttribute("data-pharaoh");
      expect(plain.querySelector('polygon[data-zone="M1"]')).not.toBeNull();
      expect(screen.getByTestId("banished-handle")).toBeInTheDocument();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("renders centered OkBanner with checkmark badge in Activity mode", () => {
    render(<OkBanner activity hold={{ eventId: "e1", seat: 0, until: 1500 }} name={() => "Incursion"} />);
    const banner = screen.getByTestId("ok-banner");
    expect(banner).toHaveTextContent("Incursion");
    expect(banner).toHaveTextContent("OK");
    expect(banner.querySelector("svg")).not.toBeNull();
  });
});
