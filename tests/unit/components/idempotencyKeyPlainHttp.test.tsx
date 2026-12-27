// crypto.randomUUID exists on secure origins only: a form opened over plain http must still get a key, or nothing can be saved from it.
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const real = globalThis.crypto;
  vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real), subtle: real.subtle }); // before any import reads it
});

import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

it('makes a UUID key without crypto.randomUUID', () => {
  expect(crypto.randomUUID).toBeUndefined();
  const { result } = renderHook(() => useIdempotencyKey());
  const key = result.current.keyFor('a form');
  expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(result.current.keyFor('a form')).toBe(key);
});
