// Simulated native bridge for the real mobile UI in a desktop browser. It plays the part of the
// Android host (window.ProjXNative, string messages, replies on onmessage) and forwards each request
// to the simulator, which answers for the device named in ?device=… (docs/BRIDGE.md).
(() => {
  const device = new URLSearchParams(location.search).get('device') || 'p1';
  const port = {
    onmessage: null,
    postMessage(json) {
      fetch(`/api/bridge?device=${encodeURIComponent(device)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: json,
      })
        .then((response) => response.json())
        .then((reply) => {
          // The audition button needs a native audio output.
          const details = reply.result?.joined?.details;
          if (details) delete details.simulatorAudio;
          port.onmessage?.({ data: JSON.stringify(reply) });
        })
        .catch(() => {
          // No reply: bridge.js times out the call after 10 s, as it would on a device.
        });
    },
  };
  window.ProjXNative = port;
})();
