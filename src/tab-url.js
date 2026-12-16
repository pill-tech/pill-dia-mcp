export function normalizeTabUrl(value) {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    parsed.hash = "";
    return parsed.href.replace(/\/$/, "");
  } catch (_) {
    return value;
  }
}
