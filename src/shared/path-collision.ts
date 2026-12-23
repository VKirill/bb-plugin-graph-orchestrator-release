function normalizeCollisionKey(key: string): string {
  let out = key;
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  if (out.startsWith("/")) {
    out = out.slice(1);
  }
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out.toLowerCase();
}

/** Whether two places of a project are the same or one lies in the other. */
export function pathsCollideOnSegments(keyA: string, keyB: string): boolean {
  const a = normalizeCollisionKey(keyA);
  const b = normalizeCollisionKey(keyB);
  if (a === b) {
    return true;
  }
  if (a === "" || b === "") {
    return false;
  }
  return a.startsWith(b + "/") || b.startsWith(a + "/");
}
