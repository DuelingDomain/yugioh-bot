"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ConnectionState } from "livekit-client";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { PhoneMember } from "@/lib/remote/phone-protocol";
import { Icon } from "../ui/icons";
import { useVideoHub } from "../ui/video-hub";
import { companionCameraMode, useCompanionCamera } from "../ui/companion-camera";
import { phoneCameraAllowed, usePhonePair } from "./pairing";
import s from "./phone-lost.module.css";

/** No picture for this long and the phone counts as stopped. A frozen picture has already stood still that long. */
const STOPPED_MS = 3_000;
/** A phone paired while the table is open gets longer for its first picture: it asks for the camera permission first. */
const FIRST_PICTURE_MS = 15_000;

/**
 * The camera of this seat is a phone that sends no picture. Once true it stays true until a picture comes back or the
 * seat takes another camera, so a new QR code (which replaces the pair) does not take the card away. A new QR that
 * nobody scans raises it too, if it replaced a connected phone: the server drops that phone as soon as the code is made.
 * A first code that nobody has scanned is not a stopped camera.
 */
function useStoppedPhone(seat: number, active: boolean): { stopped: boolean; pair?: PhoneMember } {
  const hub = useVideoHub();
  const pair = hub.phones.find(item => item.seat === seat && item.kind !== "desktop");
  // Scan mode sends no live picture on purpose. With no pair left, the saved choice says whether it is still a phone.
  const phone = pair ? pair.mode !== "scan" : !!hub.phoneMode?.(seat);
  // My own connection says nothing about a phone while it is down.
  const connected = hub.connection === ConnectionState.Connected;
  const missing = !phone ? null : !hub.sourceFor(seat) ? "none" : hub.health(seat).label === "Frozen" ? "frozen" : null;
  const waiting = useRef(new Set<string>());
  const worked = useRef(false);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (pair?.paired) worked.current = true;
    else if (!phone) worked.current = false;
    if (!pair) return;
    if (!pair.paired) waiting.current.add(pair.id);
    else if (!missing && connected) waiting.current.delete(pair.id);
  }, [phone, pair?.id, pair?.paired, missing, connected]); // eslint-disable-line react-hooks/exhaustive-deps
  const due = active && connected && !!pair && (pair.paired || worked.current) && missing !== null;
  useEffect(() => {
    if (!due) return;
    // A code that replaced a working phone has already stopped its picture: no extra time for it.
    const first = pair!.paired && waiting.current.has(pair!.id);
    const delay = first ? FIRST_PICTURE_MS : missing === "frozen" ? 0 : STOPPED_MS;
    const timer = setTimeout(() => setLost(true), delay);
    return () => clearTimeout(timer);
  }, [due, missing, pair?.id, pair?.paired]); // eslint-disable-line react-hooks/exhaustive-deps
  const over = !active || !phone || (connected && missing === null);
  useEffect(() => { if (over) setLost(false); }, [over]);
  return { stopped: lost && !over && connected, pair };
}

/** Puts the card over the camera picture of a seat. The card never joins the layout of the table. */
function InCamera({ seat, children }: { seat: number; children: ReactNode }) {
  const [frame, setFrame] = useState<Element | null>(null);
  useLayoutEffect(() => {
    const found = document.querySelector(`[data-testid="feed-box-${seat}"]`);
    if (found !== frame) setFrame(found);
  });
  return frame ? createPortal(children, frame) : null;
}

function MyPhoneStopped({ room, active }: { room: RemoteRoom; active: boolean }) {
  const hub = useVideoHub();
  const { stopped, pair } = useStoppedPhone(room.mySeat, active);
  const pairing = usePhonePair(room, { portal: true });
  const browser = useCompanionCamera(room);
  const busy = pairing.busy || browser.busy || hub.starting;
  // In Discord the webcam is the browser companion: the Activity frame has no camera.
  const useWebcam = () => { if (companionCameraMode()) void browser.open(); else void hub.useWebcam(); };
  const line = pair?.paired ? "Unlock your phone." : pair ? "Scan the new QR with your phone." : "Pair your phone again.";
  const error = pairing.error || browser.error;
  return <>
    {stopped ? <InCamera seat={room.mySeat}>
      <div className={`${s.layer} ${s.mine}`} data-testid="phone-lost">
        <div className={s.card} role="alert" onClick={event => event.stopPropagation()}>
          <span className={s.icon} aria-hidden="true"><Icon name="phone" /></span>
          <b className={s.title}>Phone camera stopped.</b>
          <span className={s.line}>{line}</span>
          <div className={s.actions}>
            {phoneCameraAllowed(room) ? <button type="button" className={s.primary} disabled={busy} onClick={() => void pairing.issue()} data-testid="phone-lost-qr">New QR</button> : null}
            <button type="button" className={s.secondary} disabled={busy} onClick={useWebcam} data-testid="phone-lost-webcam">Use webcam</button>
          </div>
          {error ? <span className={s.error}>{error}</span> : null}
        </div>
      </div>
    </InCamera> : null}
    {active ? pairing.dialog : null}
  </>;
}

function OtherPhoneStopped({ seat, name, active }: { seat: number; name: string; active: boolean }) {
  const { stopped } = useStoppedPhone(seat, active);
  return stopped ? <InCamera seat={seat}>
    <div className={s.layer} data-testid={`phone-lost-${seat}`}>
      <div className={s.notice} role="status">
        <span className={s.icon} aria-hidden="true"><Icon name="phone" /></span>
        <b className={s.title}>{name}&apos;s camera stopped</b>
      </div>
    </div>
  </InCamera> : null;
}

/** "Phone camera stopped" on the camera of a seat. My seat gets the ways back; the others only see who it is. No pause. */
export function PhoneLost({ room, seat, name, active }: { room: RemoteRoom; seat: number; name: string; active: boolean }) {
  return seat === room.mySeat ? <MyPhoneStopped room={room} active={active} /> : <OtherPhoneStopped seat={seat} name={name} active={active} />;
}
