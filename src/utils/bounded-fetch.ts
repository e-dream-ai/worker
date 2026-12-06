export interface FetchLimits {
  readonly maxBytes: number;
  readonly timeoutMs: number;
}

export async function fetchBounded(url: string, { maxBytes, timeoutMs }: FetchLimits): Promise<Buffer> {
  const { host } = new URL(url);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });

  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Request to ${host} failed with status ${response.status}`);
  }

  const chunks: Uint8Array[] = [];
  let received = 0;

  for await (const chunk of response.body) {
    received += chunk.byteLength;
    if (received > maxBytes) {
      throw new Error(`Response from ${host} is larger than ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}
