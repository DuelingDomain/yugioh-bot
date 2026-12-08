"use client";

import { useEffect, useRef, useState } from "react";
import { inActivity } from "@/lib/activity/runtime";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { uploadFieldClip, useFieldClipRoom } from "@/lib/remote/clip-capture";
import { useFieldClipOwner } from "@/lib/remote/zone-grid";
import s from "./remote-ui.module.css";

/** Owner only, own camera, DuelCam Activity: one press sends the last 30 s clip at the moment a detection goes wrong. */
export function DevClipQuick() {
  const activity = !!useActivityTableSlot() || inActivity();
  const owner = useFieldClipOwner();
  const slug = useFieldClipRoom();
  const [state, setState] = useState<{ label: string; detail: string; busy?: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  if (!activity || !owner || !slug) return null;
  const send = async () => {
    if (timer.current) clearTimeout(timer.current);
    setState({ label: "Sending…", detail: "", busy: true });
    const result = await uploadFieldClip(slug);
    setState(result?.saved ? { label: "Sent", detail: result.id ?? "" } : { label: "Not sent", detail: result?.error ?? "Nothing recorded yet." });
    timer.current = setTimeout(() => setState(null), 4000);
  };
  return <button type="button" className={s.devClip} data-testid="dev-clip-quick" data-layer-opener="" disabled={state?.busy}
    title={state?.detail || "Send the last 30 s of your mat camera for diagnosis"} aria-live="polite"
    onKeyDown={event => event.stopPropagation()} onClick={() => void send()}>{state?.label ?? "Clip"}</button>;
}
