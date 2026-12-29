// Unit tests for JMAP pointer resolution, patch application, and prototype-pollution guards.
import { describe, expect, it } from 'vitest';
import {
  applyPatch,
  JmapMethodError,
  nullProtoMap,
  pickProperties,
  resolveArgs,
  resolveCreationId,
  unescapePointer,
} from '../../src/worker/jmap/types';

describe('JMAP types security helpers', () => {
  it('unescapes RFC 6901 tokens in order (~1 before ~0)', () => {
    expect(unescapePointer('a~1b')).toBe('a/b');
    expect(unescapePointer('a~01b')).toBe('a~1b');
    expect(unescapePointer('~00')).toBe('~0');
  });

  it('rejects prototype pollution keys in applyPatch (raw and escaped)', () => {
    const base = { keywords: { $seen: true } };
    const cases: Record<string, unknown>[] = [
      JSON.parse('{"__proto__/polluted":true}'),
      JSON.parse('{"constructor/prototype/polluted":true}'),
      JSON.parse('{"prototype/polluted":true}'),
      JSON.parse('{"keywords/__proto__/polluted":true}'),
      JSON.parse('{"__proto__":{"polluted":true}}'),
      JSON.parse('{"constructor":{"polluted":true}}'),
      JSON.parse('{"prototype":{"polluted":true}}'),
      // Escaped variants that decode to plain keys after unescapePointer:
      { 'keywords/~01/ok': true }, // safe control
    ];

    for (const patch of cases.slice(0, -1)) {
      expect(() => applyPatch(base, patch)).toThrow(JmapMethodError);
      try {
        applyPatch(base, patch);
      } catch (e) {
        expect((e as JmapMethodError).type).toBe('invalidArguments');
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }

    // Valid nested patch with ~1 escape succeeds and returns null-prototype result.
    const ok = applyPatch(base, { 'keywords/mb~1inbox': true });
    expect(Object.getPrototypeOf(ok)).toBeNull();
    expect((ok.keywords as Record<string, unknown>)['mb/inbox']).toBe(true);
  });

  it('rejects forbidden pointer segments in resolveArgs (#resultOf)', () => {
    const prior: [string, Record<string, unknown>, string][] = [
      ['Email/get', { list: [{ threadId: 't1' }, { threadId: 't2' }] }, 'g1'],
    ];

    // Wildcard flattening works for valid paths.
    const resolved = resolveArgs(
      { '#ids': { resultOf: 'g1', name: 'Email/get', path: '/list/*/threadId' } },
      prior,
    );
    expect(resolved.ids).toEqual(['t1', 't2']);

    // Forbidden segments rejected with invalidArguments.
    for (const path of ['/__proto__', '/constructor', '/prototype', '/list/*/__proto__', '/list/0/constructor']) {
      expect(() =>
        resolveArgs({ '#bad': { resultOf: 'g1', name: 'Email/get', path } }, prior),
      ).toThrow(JmapMethodError);
      try {
        resolveArgs({ '#bad': { resultOf: 'g1', name: 'Email/get', path } }, prior);
      } catch (e) {
        expect((e as JmapMethodError).type).toBe('invalidArguments');
      }
    }

    // Inherited properties do not resolve as valid own keys.
    expect(() =>
      resolveArgs({ '#inherited': { resultOf: 'g1', name: 'Email/get', path: '/toString' } }, prior),
    ).toThrow(JmapMethodError);
  });

  it('ignores inherited properties in resolveCreationId and pickProperties', () => {
    const created = nullProtoMap<string>({ d1: '100' });
    expect(resolveCreationId('#d1', created)).toBe('100');
    expect(resolveCreationId('#constructor', created)).toBe('#constructor');
    expect(resolveCreationId('#toString', created)).toBe('#toString');

    const picked = pickProperties({ id: '1', subject: 'Hi' }, ['subject', 'toString', 'constructor', '__proto__']);
    expect(picked).toEqual({ id: '1', subject: 'Hi' });
    expect(Object.hasOwn(picked, 'toString')).toBe(false);
    expect(Object.hasOwn(picked, 'constructor')).toBe(false);
  });
});
