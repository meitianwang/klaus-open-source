// Isolated preload for the novel-studio WebContentsView; never exposes the main desktop shim.
import { contextBridge, ipcRenderer } from 'electron';
import { HOST_CHANNELS } from '../main/ipc/host-channels';
import { createNovelStudioHostSurface } from '../frontend/bridge/novel-studio-api';

const surface = createNovelStudioHostSurface(async (channel, args) => {
  const reply = await ipcRenderer.invoke(HOST_CHANNELS.coreInvoke, {
    command: 'ipc_invoke',
    args: { channel, args: [args] },
    role: 'novel-studio',
  });
  if (reply?.ok) return reply.value;
  throw new Error(reply?.error?.message || 'The novel-studio host did not answer.');
});

contextBridge.exposeInMainWorld('klausNovelStudioHost', surface);
