// The service writes its messages in English, so they pass through unchanged. Kept as the single
// place every message from the service goes through before it reaches the interface or a report.
export function en(msg: string): string {
  return msg
}
