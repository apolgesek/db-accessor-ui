import { ActiveRulesetScope, isWholeTableScope, RulesetOperator } from '../../core/models';

export type ScopeKeys = Pick<ActiveRulesetScope, 'targetPk' | 'pkOperator' | 'targetSk' | 'skOperator'>;

// Reads as the subject of a sentence.
export function describeScope(scope: ScopeKeys): string {
  if (isWholeTableScope(scope)) return 'all records';

  const { targetPk, pkOperator, targetSk, skOperator } = scope;
  const describe = (key: string, operator?: RulesetOperator) =>
    operator === 'BEGINS_WITH' ? `beginning with "${key}"` : `"${key}"`;
  const pk = `records with PK ${describe(targetPk, pkOperator)}`;
  return targetSk ? `${pk} and SK ${describe(targetSk, skOperator)}` : pk;
}

type RedactedScope = ScopeKeys & { paths: string[] };

export type RemovalImpact = {
  // How many of the scope's records another scope still covers. The others get blocked.
  staysAccessible: 'all' | 'some' | 'none';
  // Paths that can become visible in records that stay accessible.
  visiblePaths: string[];
};

// What removing an active scope changes, given the other active scopes of its table. When in doubt it reports a path as
// visible: only a scope with the very same path counts as redacting it, not one with a wildcard that includes it.
export function removalImpact(removed: RedactedScope, others: RedactedScope[]): RemovalImpact {
  const removedKeys = toKeyRanges(removed);
  const remaining = others.map(({ paths, ...scope }) => ({ paths, keys: toKeyRanges(scope) }));
  // The records that each other scope shares with the removed one.
  const shared = remaining
    .map(({ keys }) => intersect(removedKeys, keys))
    .filter((keys) => keys !== null);

  if (!shared.length) return { staysAccessible: 'none', visiblePaths: [] };

  return {
    staysAccessible: remaining.some(({ keys }) => includes(keys, removedKeys)) ? 'all' : 'some',
    visiblePaths: removed.paths.filter((path) =>
      shared.some(
        (records) => !remaining.some(({ paths, keys }) => paths.includes(path) && includes(keys, records)),
      ),
    ),
  };
}

// The keys that a scope matches: all keys beginning with `key`, or only `key` itself.
type KeyRange = { key: string; isPrefix: boolean };
type KeyRanges = { pk: KeyRange; sk: KeyRange };

function toKeyRanges({ targetPk, pkOperator, targetSk, skOperator }: ScopeKeys): KeyRanges {
  return {
    pk: { key: targetPk, isPrefix: pkOperator === 'BEGINS_WITH' },
    sk: { key: targetSk ?? '', isPrefix: !targetSk || skOperator === 'BEGINS_WITH' },
  };
}

function intersect(a: KeyRanges, b: KeyRanges): KeyRanges | null {
  const pk = intersectRange(a.pk, b.pk);
  const sk = intersectRange(a.sk, b.sk);
  return pk && sk && { pk, sk };
}

// Two ranges either exclude each other or one includes the other, which is then what they share.
function intersectRange(a: KeyRange, b: KeyRange): KeyRange | null {
  if (includesRange(a, b)) return b;
  return includesRange(b, a) ? a : null;
}

function includes(outer: KeyRanges, inner: KeyRanges): boolean {
  return includesRange(outer.pk, inner.pk) && includesRange(outer.sk, inner.sk);
}

function includesRange(outer: KeyRange, inner: KeyRange): boolean {
  return outer.isPrefix
    ? inner.key.startsWith(outer.key)
    : !inner.isPrefix && inner.key === outer.key;
}
