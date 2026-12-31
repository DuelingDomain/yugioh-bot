import type { RemoteRoom } from "@yugidraft/shared/remote";
import { isFieldSpell } from "@/lib/remote/field-legality";
import type { RoomMutation, RoomTransaction } from "@/lib/remote/room-mutations";
import { isMonsterInfo, type CardInfo } from "./catalog";
import { cellsFor, hasExtraZones, type TwinCard, type ZoneKey } from "./model";

/** A practice table: one real seat, no opponent, no dice and no clock. The older solo tables with bots have two or more seats. */
export const isPracticeRoom = (room: Pick<RemoteRoom, "seatCount">) => room.seatCount === 1;

/** No seat has this number. The field watcher skips every card that names an owner, because its paper card is not on this mat. */
const NO_PAPER_SEAT = -1;
const isPracticeProxy = (card: TwinCard) => !!card.proxy && card.ownerSeat === undefined;

/**
 * The room as the field watcher must see it: a practice proxy has no paper card, so it is marked like a card of another player.
 * Without this the camera would look for the proxy on the mat and report it as gone. The same object comes back when there is no proxy.
 */
export function cameraRoom(room: RemoteRoom): RemoteRoom {
  if (!isPracticeRoom(room) || !room.state.seats[0]?.twin.some(isPracticeProxy)) return room;
  return { ...room, state: { ...room.state, seats: room.state.seats.map(seat => ({ ...seat,
    twin: seat.twin.map(card => isPracticeProxy(card) ? { ...card, ownerSeat: NO_PAPER_SEAT } : card) })) } };
}
const cameraAct = (act: RoomMutation): RoomMutation => {
  const seen = (room: RemoteRoom | null) => room && cameraRoom(room);
  const wrapped: RoomMutation = async (action, key) => seen(await act(action, key));
  if (act.whileValid) wrapped.whileValid = async (action, key, stillValid) => seen(await act.whileValid!(action, key, stillValid));
  return wrapped;
};
/** The same view for the queued camera writes, which read the newest room. */
export const cameraTransaction = (transaction: RoomTransaction): RoomTransaction =>
  (work, lanes) => transaction((room, act) => work(cameraRoom(room), cameraAct(act)), lanes);

type Row = { zone: "monster" | "spell-trap" | "field"; keys: readonly ZoneKey[]; label: string };
const ROWS = {
  monster: { zone: "monster", keys: ["m1", "m2", "m3", "m4", "m5"], label: "Main Monster Zone" },
  spell: { zone: "spell-trap", keys: ["s1", "s2", "s3", "s4", "s5"], label: "Spell & Trap Zone" },
  field: { zone: "field", keys: ["f"], label: "Field Zone" },
} satisfies Record<string, Row>;
/** The first free zone for a practice proxy, by card type. A card whose type is not known goes to a Monster Zone. */
export function practiceProxyZone(twin: readonly TwinCard[], info: CardInfo | undefined, formatId?: string): { zone: Row["zone"]; slot?: number } | { full: string } {
  const row: Row = isFieldSpell(info) ? ROWS.field : info && !isMonsterInfo(info) ? ROWS.spell : ROWS.monster;
  const cells = cellsFor(twin, hasExtraZones(formatId));
  const key = row.keys.find(item => !cells[item]?.card && !(row === ROWS.spell && twin.some(card => card.trapZone === Number(item[1]))));
  return key ? { zone: row.zone, ...(key === "f" ? {} : { slot: Number(key[1]) }) } : { full: row.label };
}
