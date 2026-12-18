import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costForUsage, createUsageAccumulator } from '../src/usage.js';

test('costForUsage prices input/output/cache-read/cache-write against pricing.json', () => {
  const info = costForUsage('claude-sonnet-5', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  });
  // sonnet-5 rates (src/pricing.json): input 2, output 10, cache_read 0.2, write_5m 2.5, write_1h 4
  assert.equal(info.cost, 2 + 10 + 0.2 + 2.5 + 4);
  assert.equal(info.inputTokens, 1_000_000);
  assert.equal(info.outputTokens, 1_000_000);
  assert.equal(info.readTokens, 1_000_000);
  assert.equal(info.writeTokens, 2_000_000);
});

test('costForUsage supports the legacy cache_creation_input_tokens field (no nested cache_creation object)', () => {
  const info = costForUsage('claude-sonnet-5', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 });
  assert.equal(info.writeTokens, 1_000_000);
  assert.equal(info.cost, 2.5); // priced as a 5m write
});

test('costForUsage prices Claude Opus 5.5 and its Bedrock alias', () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  };
  // Opus 5.5 rates (USD/M): input 4, output 20, cache read 0.2,
  // 5m write 5, 1h write 8.
  const expected = 4 + 20 + 0.2 + 5 + 8;
  assert.equal(costForUsage('claude-opus-5-5', usage).cost, expected);
  assert.equal(costForUsage('anthropic.claude-opus-5-5', usage).cost, expected);
});

test('costForUsage prices Claude Fable 5.1 and its Bedrock alias', () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  };
  // Fable 5.1 rates (USD/M): input 10, output 50, cache read 0.25,
  // 5m write 12.5, 1h write 20.
  const expected = 10 + 50 + 0.25 + 12.5 + 20;
  assert.equal(costForUsage('claude-fable-5-1', usage).cost, expected);
  assert.equal(costForUsage('anthropic.claude-fable-5-1', usage).cost, expected);
});

test('costForUsage prefers a stamped Grok cost over the rate table', () => {
  const info = costForUsage('grok-4.6', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cost_usd_ticks: 53_465_000,
  });
  assert.equal(info.cost, 53_465_000 / 10_000_000_000);
  assert.equal(info.inputTokens, 1_000_000);
});

test('costForUsage prices grok models from pricing_grok.json, not pricing.json', () => {
  const info = costForUsage('grok-4.6', {
    input_tokens: 50_000,
    output_tokens: 50_000,
    cache_read_input_tokens: 50_000,
    cache_creation: { ephemeral_5m_input_tokens: 50_000 },
  });
  // grok-4.6 short-context (src/pricing_grok.json): input 2, output 6, cache_read 0.5, write = input; 150k prompt stays under the 200k long_context threshold
  assert.ok(Math.abs(info.cost - 0.05 * (2 + 6 + 0.5 + 2)) < 1e-9);
  assert.equal(info.inputTokens, 50_000);
  assert.equal(info.outputTokens, 50_000);
  assert.equal(info.readTokens, 50_000);
  assert.equal(info.writeTokens, 50_000);
  // grok-4.7 launched at the same short-context rates as grok-4.6.
  assert.equal(costForUsage('grok-4.7', { input_tokens: 190_000, output_tokens: 0 }).cost, 0.38);
});

test('costForUsage doubles grok rates once the prompt reaches the 200k long_context tier', () => {
  assert.equal(costForUsage('grok-4.7', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 4);
});

test('costForUsage prices codex models from pricing_codex.json', () => {
  const info = costForUsage('gpt-5.1-codex', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000 },
  });
  // gpt-5.1-codex (src/pricing_codex.json): input 1.25, output 10, cache_read 0.125, write = input
  assert.equal(info.cost, 1.25 + 10 + 0.125 + 1.25);
  assert.equal(info.inputTokens, 1_000_000);
  assert.equal(info.outputTokens, 1_000_000);
  assert.equal(info.readTokens, 1_000_000);
  assert.equal(info.writeTokens, 1_000_000);
});

test('costForUsage covers Codex aliases and treats cached input as a separate priced subset', () => {
  const info = costForUsage('gpt-5-codex', {
    // Codex's normalized input_tokens is uncached input; the app-server's
    // original inputTokens total is split before it reaches this function.
    input_tokens: 900_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 100_000,
  });
  assert.equal(info.cost, 0.9 * 1.25 + 1 * 10 + 0.1 * 0.125);
  assert.equal(costForUsage('gpt-5.2-codex', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 1.75);
  assert.equal(costForUsage('codex-mini-latest', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 1.5);
  assert.equal(costForUsage('gpt-5.4', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 2.5);
  assert.equal(costForUsage('gpt-5.4-mini', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 0.75);
});

test('costForUsage prices the current Codex model catalog', () => {
  const info = costForUsage('gpt-5.6-luna', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  });
  // OpenAI standard short-context rates (USD/M): input 0.20, output 1.20,
  // cache read 0.02, cache write 0.25.
  assert.equal(info.cost, 0.2 + 1.2 + 0.02 + 0.25);
  assert.equal(costForUsage('gpt-6-astra', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  }).cost, 10 + 50 + 1 + 12.5);
  assert.equal(costForUsage('gpt-5.6-sol', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 5);
  assert.equal(costForUsage('gpt-5.6-terra', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 2);
  assert.equal(costForUsage('gpt-5.5', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 5);
  assert.equal(costForUsage('gpt-6-sol', { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 }).cost, 2 + 10 + 0.2 + 2.5);
  assert.equal(costForUsage('gpt-6-luna', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 0.1);
  assert.equal(costForUsage('gpt-6.1-terra', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  }).cost, 1 + 5 + 0.05 + 1.25);
  // gpt-6.1-sol: same uncached in/out as gpt-6-sol; cached input is 0.10 (5% of input), not 0.20.
  assert.equal(costForUsage('gpt-6.1-sol', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  }).cost, 2 + 10 + 0.1 + 2.5);
  assert.equal(costForUsage('gpt-6.1', { input_tokens: 1_000_000, output_tokens: 0 }).cost, 2);
  // gpt-6.2: sol keeps the 6.1 rates; astra is 8/40 with a 0.40 cached rate.
  assert.equal(costForUsage('gpt-6.2-sol', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  }).cost, 2 + 10 + 0.1 + 2.5);
  assert.equal(costForUsage('gpt-6.2-astra', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  }).cost, 8 + 40 + 0.4 + 10);
});

test('internal Codex slugs with no published price stay unpriced instead of guessed', () => {
  for (const model of ['gpt-reserve', 'codex-auto-review']) {
    assert.equal(costForUsage(model, { input_tokens: 10, output_tokens: 5 }).cost, null);
  }
});

test('costForUsage returns real tokens with cost: null for an unpriced model, rather than guessing a price or dropping the tokens', () => {
  const info = costForUsage('some-future-model', { input_tokens: 100, output_tokens: 40 });
  assert.equal(info.cost, null);
  assert.equal(info.inputTokens, 100);
  assert.equal(info.outputTokens, 40);
});

test('costForUsage returns null when usage is missing', () => {
  assert.equal(costForUsage('claude-sonnet-5', null), null);
});

test('createUsageAccumulator applies cumulative Codex totals from transcript envelopes', () => {
  const acc = createUsageAccumulator();
  acc.addAssistantMessage({
    type: 'assistant',
    message: {
      model: 'gpt-5.3-codex',
      usage: { input_tokens: 600, output_tokens: 100, cache_read_input_tokens: 400 },
    },
    _cumulativeUsage: { input_tokens: 600, output_tokens: 100, cache_read_input_tokens: 400, total_tokens: 1100 },
  });
  acc.addAssistantMessage({
    type: 'assistant',
    message: {
      model: 'gpt-5.3-codex',
      usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 200 },
    },
    _cumulativeUsage: { input_tokens: 900, output_tokens: 180, cache_read_input_tokens: 600, total_tokens: 1680 },
  });

  const usage = acc.snapshot();
  assert.equal(usage.inputTokens, 900);
  assert.equal(usage.outputTokens, 180);
  assert.equal(usage.cacheReadTokens, 600);
  assert.equal(usage.costUsd, 0.001575 + 0.000105 + 0.00252);
});

test('createUsageAccumulator can establish a resumed cumulative baseline without charging it', () => {
  const acc = createUsageAccumulator();
  acc.primeCumulativeUsageBaseline();
  const baselineInfo = acc.addAssistantMessage({
    type: 'assistant',
    message: {
      model: 'gpt-5.3-codex',
      usage: { input_tokens: 600, output_tokens: 100 },
    },
    _cumulativeUsage: { input_tokens: 600, output_tokens: 100, total_tokens: 700 },
  });
  assert.equal(baselineInfo, null);
  assert.equal(acc.snapshot().inputTokens, 0);
  assert.equal(acc.snapshot().outputTokens, 0);

  acc.addAssistantMessage({
    type: 'assistant',
    message: {
      model: 'gpt-5.3-codex',
      usage: { input_tokens: 200, output_tokens: 40 },
    },
    _cumulativeUsage: { input_tokens: 800, output_tokens: 140, total_tokens: 940 },
  });
  const usage = acc.snapshot();
  assert.equal(usage.inputTokens, 200);
  assert.equal(usage.outputTokens, 40);
});

test('createUsageAccumulator sums across messages and tracks unpriced models separately', () => {
  const acc = createUsageAccumulator();
  acc.addAssistantMessage({ model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 500 } });
  acc.addAssistantMessage({ model: 'claude-haiku-4-5-20251001', usage: { input_tokens: 2000, output_tokens: 1000 } });
  acc.addAssistantMessage({ model: 'some-future-model', usage: { input_tokens: 999 } });
  acc.addAssistantMessage(null); // no-op, must not throw
  acc.addAssistantMessage({ model: 'claude-sonnet-5', usage: null }); // no-op

  const snap = acc.snapshot();
  // 1000 + 2000 + 999 (the unpriced model's tokens still count - B1) = 3999.
  assert.equal(snap.inputTokens, 3999);
  assert.equal(snap.outputTokens, 1500);
  assert.deepEqual(snap.unpriced, ['some-future-model']);
  assert.ok(snap.costUsd > 0);
});

test('createUsageAccumulator cacheHitRate is null with no cache activity, else read/(read+write)', () => {
  const acc = createUsageAccumulator();
  assert.equal(acc.snapshot().cacheHitRate, null);
  acc.addAssistantMessage({
    model: 'claude-sonnet-5',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 1 } },
  });
  assert.equal(acc.snapshot().cacheHitRate, 0.75);
});

test('createUsageAccumulator buckets cost per tool, split evenly across a turn\'s tool_use blocks, summing back to the total', () => {
  const acc = createUsageAccumulator();
  // Turn 1: no tool_use blocks -> lands in the "(no tool call)" bucket.
  acc.addAssistantMessage({ model: 'claude-sonnet-5', usage: { input_tokens: 1000, output_tokens: 500 } });
  // Turn 2: two tool_use blocks (Read, Bash) -> that turn's cost split 50/50.
  acc.addAssistantMessage(
    { model: 'claude-sonnet-5', usage: { input_tokens: 2000, output_tokens: 1000 } },
    ['Read', 'Bash'],
  );
  // Turn 3: Read again -> Read's bucket accumulates across turns.
  acc.addAssistantMessage(
    { model: 'claude-sonnet-5', usage: { input_tokens: 500, output_tokens: 250 } },
    ['Read'],
  );

  const snap = acc.snapshot();
  const byName = Object.fromEntries(snap.perTool.map((t) => [t.name, t]));

  assert.equal(byName['(no tool call)'].calls, 1);
  assert.equal(byName.Read.calls, 2);
  assert.equal(byName.Bash.calls, 1);

  const sumCost = snap.perTool.reduce((s, t) => s + t.costUsd, 0);
  assert.ok(Math.abs(sumCost - snap.costUsd) < 1e-9, 'per-tool costs must sum back to the session total');

  // perTool is sorted by cost descending.
  for (let i = 1; i < snap.perTool.length; i++) {
    assert.ok(snap.perTool[i - 1].costUsd >= snap.perTool[i].costUsd);
  }
});

test('5.5 models are priced, including cache tokens', () => {
  const M = 1_000_000;
  const usage = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M,
    cache_creation: { ephemeral_5m_input_tokens: M, ephemeral_1h_input_tokens: M } };
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  close(costForUsage('claude-opus-5-5', usage).cost, 4 + 20 + 0.20 + 5 + 8);
  close(costForUsage('claude-sonnet-5-5', usage).cost, 2 + 10 + 0.10 + 2.5 + 4);
});

test('costForUsage prices an anthropic.-prefixed id as the bare id', () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 0 };
  assert.equal(costForUsage('anthropic.claude-opus-5-5', usage).cost, costForUsage('claude-opus-5-5', usage).cost);
});

test('costForUsage keeps an exact prefixed entry ahead of the fallback', () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 0 };
  assert.equal(costForUsage('anthropic.claude-opus-5', usage).cost, 5); // pricing.json:12
});

test('costForUsage still returns null for an unknown prefixed id', () => {
  assert.equal(costForUsage('anthropic.nope', { input_tokens: 1 }).cost, null);
});

test('costForUsage bills a whole call at long_context rates once the prompt exceeds the threshold', () => {
  // haiku-5-5: base in 0.1 / out 0.5 / read 0.01; over 100k prompt tokens: in 0.5 / out 2.5 / read 0.05
  const short = costForUsage('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1_000_000, cache_read_input_tokens: 50_000 });
  assert.ok(Math.abs(short.cost - (0.005 + 0.5 + 0.0005)) < 1e-9); // exactly 100k: still base tier
  const long = costForUsage('claude-haiku-5-5', { input_tokens: 50_001, output_tokens: 1_000_000, cache_read_input_tokens: 50_000 });
  assert.ok(Math.abs(long.cost - (50_001 * 0.5 / 1e6 + 2.5 + 50_000 * 0.05 / 1e6)) < 1e-9);
});

test('costForUsage prices claude-sonnet-5-5 cache reads at 0.05x input', () => {
  assert.equal(costForUsage('claude-sonnet-5-5', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 }).cost, 0.1);
});

test('costForUsage and createUsageAccumulator coerce string tokens and ignore NaN/Infinity', () => {
  const numericStrings = costForUsage('claude-sonnet-5', {
    input_tokens: '1000',
    output_tokens: '500',
    cache_read_input_tokens: '250',
    cache_creation: { ephemeral_5m_input_tokens: '100', ephemeral_1h_input_tokens: '50' },
  });
  assert.equal(numericStrings.inputTokens, 1000);
  assert.equal(numericStrings.outputTokens, 500);
  assert.equal(numericStrings.readTokens, 250);
  assert.equal(numericStrings.writeTokens, 150);
  assert.ok(Number.isFinite(numericStrings.cost) && numericStrings.cost > 0);

  const poisoned = costForUsage('claude-sonnet-5', {
    input_tokens: 'not-a-number',
    output_tokens: Number.NaN,
    cache_read_input_tokens: Infinity,
    cache_creation_input_tokens: 'abc',
  });
  assert.deepEqual(poisoned, { cost: 0, inputTokens: 0, outputTokens: 0, writeTokens: 0, readTokens: 0 });

  const acc = createUsageAccumulator();
  acc.addAssistantMessage({ model: 'claude-sonnet-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } });
  acc.addAssistantMessage({ model: 'claude-sonnet-5', usage: { input_tokens: 'bad', output_tokens: Number.NaN } });
  const snap = acc.snapshot();
  assert.equal(snap.inputTokens, 1_000_000);
  assert.equal(snap.outputTokens, 0);
  assert.equal(snap.costUsd, 2);
});
