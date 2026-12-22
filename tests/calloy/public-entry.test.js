import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import defaultExport, {
  createCalendar,
  CalendarError,
  SUPPORTED_VERSIONS,
  PALETTE,
  LIMITS,
  serialize,
  normalize,
  parseDocument,
  FORMAT,
  FORMAT_VERSION,
} from '../../src/calloy.js';

describe('calloy public entry', () => {
  it('exposes expected exports and CALloy format metadata', () => {
    assert.equal(typeof createCalendar, 'function');
    assert.equal(defaultExport, createCalendar);
    assert.equal(typeof CalendarError, 'function');
    assert.equal(typeof serialize, 'function');
    assert.equal(typeof normalize, 'function');
    assert.equal(typeof parseDocument, 'function');
    assert.equal(FORMAT, 'CALloy');
    assert.equal(FORMAT_VERSION, 3);
    assert.deepEqual(SUPPORTED_VERSIONS, { min: 3, max: 3 });
    assert.ok(Array.isArray(PALETTE) && PALETTE.length > 0);
    assert.equal(LIMITS.maxSerializedBytes, 50 * 1024 * 1024);
    assert.equal(LIMITS.maxItems, 25_000);
  });

  it('rejects a missing host element with CalendarError', () => {
    assert.throws(
      () => createCalendar(null),
      (err) => err instanceof CalendarError && err.code === 'HOST_REQUIRED'
    );
  });
});
