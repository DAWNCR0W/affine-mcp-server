const MULTIPART_MANAGED_HEADERS = new Set([
  "content-length",
  "content-type",
  "transfer-encoding",
]);

/** Keep auth and caller headers while letting form-data own its request framing. */
export function buildMultipartHeaders(
  headers: Record<string, string>,
  formHeaders: Record<string, string>,
): Record<string, string> {
  const preserved = Object.fromEntries(
    Object.entries(headers).filter(([name]) => !MULTIPART_MANAGED_HEADERS.has(name.toLowerCase())),
  );
  return { ...preserved, ...formHeaders };
}
