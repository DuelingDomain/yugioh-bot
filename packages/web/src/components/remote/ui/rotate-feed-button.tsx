"use client";

import { RotateCw } from "lucide-react";
import { cx } from "@/components/duel/sheet-ui";
import type { FeedRotation } from "@/lib/remote/feed-rotation";
import s from "./rotate-feed-button.module.css";

/** Turns my view of my own camera by 180 degrees, for a camera that is mounted upside down. The other players' view does not change. */
export function RotateFeedButton({ rotation, className }: { rotation: FeedRotation; className?: string }) {
  return <button type="button" className={cx(s.rotate, className)} aria-pressed={rotation.rotated} title="Turn my camera picture 180°. Only you see the change." data-testid="rotate-feed"
    onClick={event => { event.stopPropagation(); rotation.toggle(); }}><RotateCw size={14} strokeWidth={1.8} aria-hidden /> Rotate 180°</button>;
}
