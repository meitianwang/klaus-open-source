import type { WebContents } from 'electron';

export function attachRemoteNativeLifecycle(
  contents: Pick<WebContents, 'on' | 'off'>,
  release: () => unknown,
  onError: (error: Error) => void,
): () => void {
  const run = (): void => {
    void Promise.resolve(release()).catch(error => {
      onError(error instanceof Error ? error : new Error(String(error)));
    });
  };
  const onNavigate = (_event: unknown, _url: string, isInPlace?: boolean, isMainFrame?: boolean): void => {
    if (isMainFrame !== false && !isInPlace) run();
  };
  const onGone = (): void => run();
  contents.on('did-start-navigation' as any, onNavigate as any);
  contents.on('render-process-gone' as any, onGone as any);
  return () => {
    contents.off('did-start-navigation' as any, onNavigate as any);
    contents.off('render-process-gone' as any, onGone as any);
  };
}
