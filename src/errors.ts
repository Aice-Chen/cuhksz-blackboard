// Strip Playwright request call logs and redact credentials without blindly discarding
// meaningful multi-line diagnostics from non-Playwright errors.

export function redactSensitiveText(text: string): string {
  return text
    .replace(/\b(cookie|authorization|set-cookie|proxy-authorization)\s*[:=].*$/gim, '$1: [redacted]')
    .replace(/([?&](?:code|access_token|refresh_token|id_token|client_secret)=)[^&\s#]+/gi, '$1[redacted]')
    .replace(/\b(JSESSIONID|s_session_id|MSISAuth1?)\s*=\s*[^;\s]+/gi, '$1=[redacted]');
}

export function errorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : '操作失败。';

  // Playwright appends a multi-line "Call log:" section containing request headers/cookies.
  const withoutCallLog = raw
    .replace(/\r?\nCall log:[\s\S]*$/i, '')
    .replace(/\r?\n\s+at\s+[\s\S]*$/, '');

  const lines = withoutCallLog
    .split(/\r?\n/)
    .map(line => redactSensitiveText(line).trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return '操作失败。';
  }
  if (lines.length === 1) {
    return lines[0];
  }
  return lines.slice(0, 3).join('；');
}
