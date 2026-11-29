import { runFieldScan } from "@/lib/remote/zone-grid";
import { rescanTapField } from "./tap-preread";

/** The Rescan button, S and Shift+R. Auto-detect scans the field; Tap to identify only refreshes the local read cache. False when nothing ran. */
export const rescanField = (seat: number): boolean => runFieldScan() || rescanTapField(seat);
