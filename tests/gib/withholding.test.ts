import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { checkWithholdingFraction, withholdingPercent } from '../../src/gib/withholding';

test('kodun oranı: kısmi 6xx, tam 8xx', () => {
  assert.equal(withholdingPercent('601'), 40);
  assert.equal(withholdingPercent('624'), 20);
  assert.equal(withholdingPercent('825'), 100);
  assert.throws(() => withholdingPercent('826'), /geçerli/);
});

test("kod Odoo'daki kesirle uyuşmalı", () => {
  checkWithholdingFraction('613', 9);
  checkWithholdingFraction('624', 2);
  checkWithholdingFraction('801', 10);
  assert.throws(() => checkWithholdingFraction('613', 7), /%90.*7\/10/);
});
