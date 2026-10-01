// Text terms must combine with filter expressions.
//
// The parser splits a query into two channels — free text (`query`) and a
// filter expression (`filterExpression`) — ANDed together at the wire. But any
// `&` touching a text term was refused ("X is not a filter term, so & has
// nothing to join"), while the same terms juxtaposed were refused for
// juxtaposition — a catch-22 with no writable form:
//
//   involving:skip & "voice box" & since:2d   -> refused (& beside text)
//   involving:skip "voice box" since:2d       -> refused (juxtaposition)
//
// The only form that parsed was the asymmetric `filter text & filter`,
// undiscoverable and accidental. Meanwhile the juxtaposition suggestion was
// built from de-quoted tokens, and the "&" refusal told already-quoted input
// to "quote the term".
//
// The grammar's own design resolves it: text is matched alongside the filters
// (like `role:`, which is ANDed at the wire and has its redundant `&`
// dropped), so an `&` beside text is redundant — dropped, with one `&` kept
// for each gap the caller actually joined. Two filter terms with no `&`
// anywhere in the gap stay a juxtaposition rejection (the strict grammar is
// load-bearing: thread cards re-run stored filters, and making juxtaposition
// legal would turn a corrupt query into confident wrong results) — but the
// suggestion must always be a query the grammar accepts.
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseSearchQuery } from '../shared/fleet-search-query.mjs';

// The suggestion on a rejection must parse if pasted back, and mean the same
// thing: same text query, same filter shape (time values resolve against the
// clock, so compare with them normalized out).
function assertSuggestionRoundTrips(raw) {
  let suggestion;
  try {
    parseSearchQuery(raw, {});
  } catch (e) {
    suggestion = e.suggestion;
  }
  assert.ok(suggestion, `"${raw}" must be rejected with a suggestion`);
  const pasted = parseSearchQuery(suggestion, {});
  const normalize = (expr) => String(expr || '').replace(/since:\S+|before:\S+/g, (m) => m.split(':')[0]);
  const reparsed = parseSearchQuery(raw, { autoConjoin: true });
  assert.equal(pasted.query, reparsed.query, `suggestion "${suggestion}" must carry the same text`);
  assert.equal(
    normalize(pasted.filters.filterExpression),
    normalize(reparsed.filters.filterExpression),
    `suggestion "${suggestion}" must carry the same filters`,
  );
  return suggestion;
}

test('quoted text joins filters with & on both sides', () => {
  const parsed = parseSearchQuery('involving:skip & "voice box" & since:2d', {});
  assert.equal(parsed.query, 'voice box');
  assert.match(parsed.filters.filterExpression, /^involving: skip & since:/);
});

test('literal text joins filters with & in every position', () => {
  for (const raw of [
    'from:skip & build & type:chat',
    'from:skip & build since:2d',
    'from:skip build & since:2d',
    'from:skip & build',
    'build & from:skip',
    'build from:skip & since:2d',
    'from:skip & since:2d build',
  ]) {
    const parsed = parseSearchQuery(raw, {});
    assert.ok(parsed.query.length > 0, `"${raw}" must keep its text`);
    assert.ok(parsed.filters.filterExpression, `"${raw}" must keep its filters`);
  }
  const full = parseSearchQuery('from:skip & build & type:chat', {});
  assert.equal(full.query, 'build');
  assert.match(full.filters.filterExpression, /from: skip & type:chat/);
});

test('a text gap with no & stays a juxtaposition rejection, with a valid suggestion', () => {
  const suggestion = assertSuggestionRoundTrips('involving:skip "voice box" since:2d');
  // The suggestion must keep the quoting: de-quoted it would still parse
  // here, but a quoted near-miss ("sinse:2h") would come back refused.
  assert.match(suggestion, /"voice box"/);
  assertSuggestionRoundTrips('from:skip build since:2d');
});

test('CONTROL: bare filter juxtaposition still rejects with a valid suggestion', () => {
  assertSuggestionRoundTrips('involving:skip since:2d');
});

test('a group or negation after a filter term rejects in the caller words, with a valid suggestion', () => {
  const group = assertSuggestionRoundTrips('from:skip (from:chief)');
  assert.match(group, /from:skip & \( from:chief \)/);
  assertSuggestionRoundTrips('from:skip ! from:chief');
});

test('a text-only group beside filters is text, not a broken filter group', () => {
  const parsed = parseSearchQuery('from:skip (alpha | beta)', {});
  assert.equal(parsed.query, '( alpha | beta )');
  assert.match(parsed.filters.filterExpression, /from: skip/);
  const single = parseSearchQuery('from:skip (VIP)', {});
  assert.equal(single.query, '( VIP )');
});

test('! before text negates the text; ! before a filter negates the filter', () => {
  const textNot = parseSearchQuery('from:skip ! beta', {});
  assert.equal(textNot.query, '! beta');
  assert.match(textNot.filters.filterExpression, /from: skip/);
  const filterNot = parseSearchQuery('! from:skip', {});
  assert.equal(filterNot.query, '');
  assert.match(filterNot.filters.filterExpression, /! \( from: skip \)|! from: skip/);
});

test('| between two texts still ORs the texts when a filter is present', () => {
  const parsed = parseSearchQuery('from:skip alpha | beta', {});
  assert.equal(parsed.query, 'alpha | beta');
  assert.match(parsed.filters.filterExpression, /from: skip/);
});

test('CONTROL: | between filters still ORs the filters', () => {
  const parsed = parseSearchQuery('from:a | from:b', {});
  assert.equal(parsed.query, '');
  assert.match(parsed.filters.filterExpression, /from: a \| from: b/);
});

test('| touching a filter on one side and text on the other is refused honestly', () => {
  for (const raw of ['from:skip | build', 'build | from:skip', 'from:skip | "voice box"', 'from:skip build | since:2d']) {
    assert.throws(() => parseSearchQuery(raw, {}), (error) => {
      // The refusal must quote what the caller typed, explain that text is
      // matched alongside the filters, and never suggest quoting: quoting
      // cannot make text OR-able with a filter.
      assert.match(error.message, /"\|"/);
      assert.doesNotMatch(error.message, /quote/);
      assert.equal(error.suggestion, undefined);
      return true;
    }, `"${raw}" must be refused`);
  }
});

test('dangling & is dropped: it can only ever have meant conjunction', () => {
  assert.match(parseSearchQuery('from:skip &', {}).filters.filterExpression, /from: skip/);
  assert.match(parseSearchQuery('& from:skip', {}).filters.filterExpression, /from: skip/);
  assert.match(
    parseSearchQuery('from:skip && type:chat', {}).filters.filterExpression,
    /from: skip & type:chat/,
  );
});

test('a broken filter expression is refused in the caller words, never the internal string', () => {
  assert.throws(() => parseSearchQuery('from:skip )', {}), (error) => {
    // The old message quoted the half-built internal expression
    // ("from: skip )"); the caller can only act on what they typed.
    assert.match(error.message, /from:skip \)/);
    assert.doesNotMatch(error.message, /from: skip/);
    assert.equal(error.suggestion, undefined);
    return true;
  });
  // A juxtaposition the splitter cannot see (inside a consumed value group)
  // keeps its telemetry reason but carries no suggestion it cannot honour.
  assert.throws(() => parseSearchQuery('from:(a b)', {}), (error) => {
    assert.match(error.message, /from:\(a b\)/);
    assert.equal(error.reason, 'juxtaposition');
    assert.equal(error.suggestion, undefined);
    return true;
  });
});

test('role: in the middle honours the & beside it', () => {
  // `A role:user & B`: the `&` the caller wrote is the conjunction for the
  // gap, the way a dropped `&` beside text is. The edges were already covered;
  // the middle used to die on juxtaposition.
  const parsed = parseSearchQuery('from:skip role:user & type:chat', {});
  assert.equal(parsed.filters.role, 'user');
  assert.match(parsed.filters.filterExpression, /from: skip & type:chat/);
});

test('CONTROL: between accepts the same operands it already did', () => {
  // `alpha <> from:y` already parses (between a name and a filter term), so
  // `from:x <> from:y` parses too rather than dying on a junction the `<>`
  // itself creates. Both compile down the same path.
  const parsed = parseSearchQuery('from:x <> from:y', {});
  assert.equal(parsed.query, '');
  assert.match(parsed.filters.filterExpression, /from: x <> from: y/);
  const group = parseSearchQuery('alpha <> (from:x)', {});
  assert.equal(group.filters.filterExpression, 'alpha <> ( from: x )');
});

test('CONTROL: text-only and single-filter queries are untouched', () => {
  assert.equal(parseSearchQuery('"voice box"', {}).query, 'voice box');
  assert.equal(parseSearchQuery('alpha & beta', {}).query, 'alpha beta');
  assert.equal(parseSearchQuery('alpha | beta', {}).query, 'alpha | beta');
  const single = parseSearchQuery('from:skip build', {});
  assert.equal(single.query, 'build');
  assert.match(single.filters.filterExpression, /from: skip/);
  const between = parseSearchQuery('me <> skip', {});
  assert.equal(between.query, '');
  assert.equal(between.filters.filterExpression, 'me <> skip');
});
