import { afterEach, expect, it, vi } from 'vitest';
import { RemoteDuelError, type RemoteActionProposal } from '@yugidraft/shared/remote';
import { classifyFieldWriteFailure, FieldSaveError, retryFieldMutation } from '../src/lib/remote/field-proposals';
import { OutageGaveUpError } from '../src/lib/remote/outage';
import { noteRemoteActionError } from '../src/lib/remote/room-mutations';

const move = (by: 'camera' | 'player'): RemoteActionProposal =>
  ({ type: 'twin.move', source: 'auto', actorSeat: 0, seat: 0, cardRef: 'c1', zone: 'monster', slot: 1, cam: { by } }) as never;
const refusal = (message: string, status: number, code?: string) => Object.assign(new Error(message), { status, code });
/** Like the room: the refusal goes to the shared note and the write resolves to null. */
const refuse = (error: Error) => async () => { noteRemoteActionError(error); return null; };

afterEach(() => { vi.useRealTimers(); });

it('sorts failures into short ones, a changed board, real refusals and the activation limit', () => {
  const kinds = (errors: unknown[]) => errors.map(classifyFieldWriteFailure);
  expect(new Set(kinds([undefined, new TypeError('Failed to fetch'), new OutageGaveUpError(), refusal('Server error', 500),
    refusal('Stale sequence; fetch state and retry', 409, 'STALE_SEQUENCE')]))).toEqual(new Set(['transient']));
  expect(new Set(kinds([refusal('Slot taken', 409, 'TWIN_SLOT_OCCUPIED'), refusal('Table is not active', 409, 'TABLE_ENDED'),
    refusal('Unknown twin card', 409, 'REMOTE_INVALID'), refusal('The card has already left the field', 409, 'REMOTE_INVALID')]))).toEqual(new Set(['board-changed']));
  expect(kinds([refusal('Invalid seat', 400, 'REMOTE_INVALID'), new RemoteDuelError('Once per turn', 409, 'ACTIVATION_LIMIT')])).toEqual(['refused', 'limit']);
});

it('retries a short failure three times with one key, then reports it', async () => {
  vi.useFakeTimers();
  const act = vi.fn(refuse(refusal('Server error', 500))), failed = vi.fn();
  const run = retryFieldMutation(act as never, move('camera'), 'key-1', () => true, failed).catch(error => error);
  await vi.advanceTimersByTimeAsync(2300);
  const error = await run;
  expect(error).toBeInstanceOf(FieldSaveError);
  expect(error.kind).toBe('transient');
  expect((act.mock.calls as unknown[][]).map(call => call[1])).toEqual(['key-1', 'key-1', 'key-1', 'key-1']);
  expect(failed).toHaveBeenCalledTimes(4);
});

it('drops a camera write when the board changed under it, and tells the player about their own', async () => {
  vi.useFakeTimers();
  const gone = refusal('Unknown twin card', 409, 'REMOTE_INVALID');
  const camera = vi.fn(refuse(gone)), player = vi.fn(refuse(gone));
  const dropped = retryFieldMutation(camera as never, move('camera'), 'a', () => true, () => undefined);
  const told = retryFieldMutation(player as never, move('player'), 'b', () => true, () => undefined).catch(error => error);
  await vi.advanceTimersByTimeAsync(300);
  expect(await dropped).toBeNull();
  expect((await told).kind).toBe('board-changed');
  expect(camera).toHaveBeenCalledTimes(2);
});

it('stops without a message when the card changed between two tries', async () => {
  vi.useFakeTimers();
  let valid = true;
  const act = vi.fn(async () => { setTimeout(() => { valid = false; }, 50); return null; });
  const run = retryFieldMutation(act as never, move('camera'), 'key', () => valid, () => undefined);
  await vi.advanceTimersByTimeAsync(300);
  expect(await run).toBeNull();
  expect(act).toHaveBeenCalledOnce();
});
