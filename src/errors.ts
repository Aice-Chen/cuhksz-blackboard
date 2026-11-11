// Playwright network errors append request headers (including cookies) to their call log.
// Public results and persisted warnings must never include that diagnostic log.
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : '操作失败。';
  return message.split(/\r?\n/)[0].replace(/\b(cookie|authorization|set-cookie)\s*[:=].*$/i, '$1: [redacted]');
}
