/**
 * Calls `returned` each time the phone gets a network back, so what failed can be read at once instead of at its next
 * retry. A server that stopped answering, or a network that was there all along, says nothing here.
 */
export function onNetworkReturn(
  network: {
    getNetworkStateAsync(): Promise<{ readonly isConnected?: boolean }>;
    addNetworkStateListener(listener: (state: { readonly isConnected?: boolean }) => void): {
      remove(): void;
    };
  },
  returned: () => void,
): () => void {
  let connected: boolean | undefined;
  const listening = network.addNetworkStateListener(({ isConnected }) => {
    // A report that doesn't say leaves what is known.
    if (isConnected === undefined) return;
    const back = connected === false && isConnected;
    connected = isConnected;
    if (back) returned();
  });
  // Some phones report only changes, so one that starts without a network is asked.
  network.getNetworkStateAsync().then(
    ({ isConnected }) => (connected ??= isConnected),
    () => undefined,
  );
  return () => listening.remove();
}
