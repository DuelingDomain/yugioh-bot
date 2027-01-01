// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteRoom } from '@yugidraft/shared/remote';
import { createFieldCalibration } from '@yugidraft/vision';
import { defaultGridCalibration } from '../src/lib/remote/zone-grid';
import { loadFieldCalibrationRecord, PHONE_CAMERA_KEY, saveFieldCalibration } from '../src/lib/remote/use-field-watcher';

const state = vi.hoisted(() => ({ hub: {} as any }));
vi.mock('../src/components/remote/ui/video-hub', () => ({ useVideoHub: () => state.hub }));
vi.mock('../src/components/remote/ui/recognizer', () => ({ cardReaderInstalled: async () => false, detectCards: vi.fn(), prewarmRecognizer: vi.fn() }));
vi.mock('../src/components/remote/ui/recognition-setting', () => ({ RecognitionSetting: () => null }));
import LobbyCameraPreview, { type CameraMode } from '../src/components/remote/ui/lobby-camera-preview';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

const roomOf = (extra: object) => ({ slug: 'phone-table', guildId: 'g', mySeat: 0, createdBy: 16, solo: true, seatCount: 2, status: 'lobby',
  state: { match: { bestOf: 1 }, deckChecks: { format: { id: 'advanced' } } }, seats: [{ seat: 0, userId: 16, displayName: 'Owner', ready: false }], ...extra }) as unknown as RemoteRoom;
function Lobby({ room }: { room: RemoteRoom }) {
  const [mode, setMode] = useState<CameraMode>('webcam');
  return <LobbyCameraPreview room={room} mode={mode} onModeChange={setMode} />;
}
const mode = () => screen.getByTestId('lobby-camera-preview').getAttribute('data-mode');
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('offers the phone only to a named account, keeps its QR fresh and stays on the phone while it is replaced', async () => {
  vi.useFakeTimers();
  let codes = 0;
  const post = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ ok: true });
    codes++;
    state.hub.phones = [{ id: `p${codes}`, seat: 0, userId: 16, kind: 'phone', paired: false, mode: 'video' }];
    return Response.json({ code: `CODE000${codes}`, token: `token-${codes}`, expiresAt: 0 });
  });
  vi.stubGlobal('fetch', post);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => { throw new DOMException('none', 'NotFoundError'); }, enumerateDevices: async () => [] } });
  state.hub = { phones: [], manual: () => false, sourceFor: () => null, health: () => ({ label: 'Off' }), shareLobbyCamera: vi.fn(),
    refreshPhones: async () => ({ phones: state.hub.phones }), clearPhoneScan: vi.fn() };
  const noCamera = async () => { fireEvent.click(screen.getByTestId('lobby-cam-start')); await wait(); };

  const other = render(<Lobby room={roomOf({ solo: false })} />);
  await noCamera();
  expect(screen.getByTestId('lobby-cam-problem').textContent).toContain('Plug in a webcam');
  expect(screen.queryByTestId('lobby-cam-use-phone')).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Phone' })).toBeNull();
  other.unmount();

  const room = roomOf({ solo: false, phoneCameraAllowed: true });
  const view = render(<Lobby room={room} />);
  await noCamera();
  fireEvent.click(screen.getByTestId('lobby-cam-use-phone'));
  await wait(100);
  expect(mode()).toBe('phone');
  expect(screen.getByTestId('phone-pair-url').getAttribute('href')).toMatch(/\/duels\/remote\/phone-table\/cam#pair=token-1$/);

  await wait(5 * 60_000 + 2000);
  expect(screen.getByTestId('phone-pair-code').textContent).toBe('CODE0002');
  expect(codes).toBe(2);

  // A reload with the paired phone opens on the phone; replacing it makes one code and stays there.
  view.unmount();
  state.hub.phones = [{ id: 'p2', seat: 0, userId: 16, kind: 'phone', paired: true, mode: 'video' }];
  render(<Lobby room={room} />);
  await wait(100);
  expect(mode()).toBe('phone');
  fireEvent.click(screen.getByTestId('pair-phone'));
  await wait(5000);
  expect(codes).toBe(3);
  expect(mode()).toBe('phone');
  expect(screen.getByTestId('phone-pair-code').textContent).toBe('CODE0003');
});

it('keeps one zone record for every phone of a player, apart from the webcam', () => {
  const grid = createFieldCalibration(defaultGridCalibration().corners, { playerSide: 'bottom', mirrored: false });
  saveFieldCalibration('g:16:0', grid, PHONE_CAMERA_KEY, { placed: true, captureSize: { width: 1920, height: 1080 } });
  // Another table and seat, after a new scan.
  expect(loadFieldCalibrationRecord('other:16:1', PHONE_CAMERA_KEY).placed).toBe(true);
  expect(loadFieldCalibrationRecord('g:16:0', 'webcam-id', 'USB camera').calibration).toBeUndefined();
});
