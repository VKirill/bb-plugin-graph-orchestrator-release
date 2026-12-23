/** Joins groups until no two of them are related, also by way of a third. Every group keeps the place of its first member. */
export function joinRelated<T>(
  items: readonly T[],
  related: (left: T, right: T) => boolean,
  join: (group: readonly T[]) => T,
): T[] {
  let joined: T[] = [];
  for (const item of items) {
    const same = joined.filter(other => related(other, item));
    if (same.length === 0) {
      joined.push(item);
      continue;
    }
    const whole = join([...same, item]);
    joined = joined.flatMap(other => other === same[0] ? [whole] : same.includes(other) ? [] : [other]);
  }
  return joined;
}
