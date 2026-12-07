// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useLayers } from "@/components/remote/ui/use-layers";

function Harness({ dismissCardOnFeed }: { dismissCardOnFeed: boolean }) {
  const layers = useLayers(undefined, { dismissCardOnFeed });
  return (
    <div data-activity={dismissCardOnFeed ? "" : undefined} data-open-layer={layers.layer ?? undefined}>
      <div tabIndex={0} data-testid="feed-box-0">
        <div
          data-testid="feed-0"
          data-remote-seat="0"
          onClick={() => {
            if (!layers.layer) layers.open("card");
          }}
        >
          mat
        </div>
      </div>
      {layers.layer === "card" ? (
        <div data-layer="card" data-testid="card-popup">
          <button type="button">Close</button>
        </div>
      ) : null}
    </div>
  );
}

describe("useLayers Activity click-away dismiss", () => {
  it("dismisses an open card popup when clicking the same feed that focused and opened it", () => {
    render(<Harness dismissCardOnFeed />);
    const feedBox = screen.getByTestId("feed-box-0");
    const feed = screen.getByTestId("feed-0");
    feedBox.focus();
    fireEvent.click(feed);
    expect(screen.getByTestId("card-popup")).toBeTruthy();

    fireEvent.pointerDown(feed, { button: 0 });
    expect(screen.queryByTestId("card-popup")).toBeNull();
  });

  it("dismisses on right-click on the same feed too", () => {
    render(<Harness dismissCardOnFeed />);
    const feedBox = screen.getByTestId("feed-box-0");
    const feed = screen.getByTestId("feed-0");
    feedBox.focus();
    fireEvent.click(feed);
    expect(screen.getByTestId("card-popup")).toBeTruthy();

    fireEvent.pointerDown(feed, { button: 2 });
    expect(screen.queryByTestId("card-popup")).toBeNull();
  });

  it("keeps the card popup open on feed press when dismissCardOnFeed is false (website)", () => {
    render(<Harness dismissCardOnFeed={false} />);
    const feedBox = screen.getByTestId("feed-box-0");
    const feed = screen.getByTestId("feed-0");
    feedBox.focus();
    fireEvent.click(feed);
    expect(screen.getByTestId("card-popup")).toBeTruthy();

    fireEvent.pointerDown(feed, { button: 0 });
    expect(screen.getByTestId("card-popup")).toBeTruthy();
  });
});
