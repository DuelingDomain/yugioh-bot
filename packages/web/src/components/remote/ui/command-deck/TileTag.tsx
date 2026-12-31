import type { CSSProperties } from "react";
import { Icon } from "../icons";
import cd from "./command-deck.module.css";

/** Name, LP and turn mark on one camera tile of a 3 or 4 player table, where the top bar alone does not say whose camera is whose. */
export function TileTag({ seat, name, color, lp, turn, out, next = false, speaking = false }: { seat: number; name: string; color: string; lp: number; turn: boolean; out: boolean; /** Plays after the turn player. */ next?: boolean; speaking?: boolean }) {
  return <p className={`${cd.nameTag} ${cd.tileTag}`} data-testid={`cd-tile-tag-${seat}`} data-turn={turn ? "true" : undefined} style={{ "--c": color } as CSSProperties}>
    <span className={cd.tileDot} aria-hidden="true" />
    <span className={cd.tileName}>{name}</span>
    <b className={cd.tileLp} aria-label={`${name}: ${lp} life points`} data-low={lp < 2500 ? "true" : undefined}>{out ? "Out" : lp.toLocaleString()}</b>
    {turn ? <span className={cd.lpTurn}>Turn</span> : null}
    {next && !turn ? <span className={cd.tileNext}>Next</span> : null}
    {speaking ? <span className={cd.tileMic} aria-label={`${name} is speaking`}><Icon name="mic" /></span> : null}
  </p>;
}
