// Evaluates the condition shapes store.ts emits: attribute_exists, not-flag, and `#a = :v` equality.
export function conditionHolds(cur: Record<string, unknown>, input: Record<string, any>): boolean {
  const cond = String(input.ConditionExpression ?? '');
  const names: Record<string, string> = input.ExpressionAttributeNames ?? {};
  const values: Record<string, unknown> = input.ExpressionAttributeValues ?? {};
  for (const [, n] of cond.matchAll(/attribute_not_exists\((#priorFolder|#customer)\)/g)) {
    if (cur[names[n]] !== undefined) return false;
  }
  for (const [, n] of cond.matchAll(/attribute_not_exists\((#\w+)\) OR \1 <> :\w+/g)) {
    if (cur[names[n]] === true) return false;
  }
  for (const [, n, v] of cond.matchAll(/(?<!\S)(#\w+) = (:\w+)/g)) {
    if (JSON.stringify(cur[names[n]]) !== JSON.stringify(values[v])) return false;
  }
  return true;
}
