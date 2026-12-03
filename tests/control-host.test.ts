import { listen } from '@tauri-apps/api/event';
import { expect, it, vi } from 'vitest';
import { installControl } from '../src/lib/control-host';
import { CONTROL_REQUEST_EXPIRED } from '../src/lib/control-queue';
import { invokeHost } from '../src/lib/native';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../src/lib/native', () => ({ invokeHost: vi.fn() }));

it('cancels an in-progress open while rejecting expired cancellation requests', async () => {
  vi.mocked(listen).mockResolvedValue(() => {});
  vi.mocked(invokeHost).mockResolvedValue(undefined);

  let finishOpen = () => {};
  const opening = new Promise<void>((resolve) => {
    finishOpen = resolve;
  });
  const execute = vi.fn(async (method: string) => {
    if (method === 'open') await opening;
    return true;
  });
  const unlisten = await installControl(execute);
  const [event, dispatch] = vi.mocked(listen).mock.calls[0];
  const respond = vi.mocked(invokeHost);

  try {
    dispatch({ event, id: 0, payload: { id: 1, method: 'open' } });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith('open', {}));

    dispatch({ event, id: 0, payload: { id: 2, method: 'latex.cancel' } });
    await vi.waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith('control_respond', {
        id: 2,
        ok: true,
        result: true,
      }),
    );

    dispatch({ event, id: 0, payload: { id: 3, method: 'latex.cancel', deadline: 1 } });
    expect(respond).toHaveBeenCalledWith(
      'control_respond',
      expect.objectContaining({ id: 3, ok: false, error: CONTROL_REQUEST_EXPIRED }),
    );
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    finishOpen();
    unlisten();
  }
});
