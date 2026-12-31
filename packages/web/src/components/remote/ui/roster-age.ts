/**
 * When this browser last read a table's camera roster. The poll can pause (a hidden page) or fail, and then what it said
 * about a webcam page is old: a reader must not keep acting on an old fault. Kept outside React, so a poll renders nothing.
 */
const read = new Map<string, number>();
export const noteRosterRead = (slug: string, at = Date.now()) => { read.set(slug, at); };
/** 0 before the first read: there is nothing old yet. */
export const rosterAge = (slug: string, now = Date.now()) => { const at = read.get(slug); return at === undefined ? 0 : now - at; };
