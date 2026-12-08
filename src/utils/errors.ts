export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('status' in error && typeof error.status === 'number') return error.status;
  if ('response' in error && typeof error.response === 'object' && error.response !== null) {
    const { response } = error;
    return 'status' in response && typeof response.status === 'number' ? response.status : undefined;
  }
  return undefined;
}
