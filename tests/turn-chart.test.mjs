import { test } from 'node:test';
import assert from 'node:assert/strict';
import { niceScaleMax, formatAxisTick, initTurnChart } from '../public/turn-chart.js';

test('niceScaleMax: zero / negative / NaN fall back to 1 so the axis is never empty', () => {
  assert.equal(niceScaleMax(0), 1);
  assert.equal(niceScaleMax(-3), 1);
  assert.equal(niceScaleMax(Number.NaN), 1);
});

test('niceScaleMax: rounds up onto 1 / 2 / 2.5 / 5 / 10', () => {
  assert.equal(niceScaleMax(1), 1);
  assert.equal(niceScaleMax(1.1), 2);
  assert.equal(niceScaleMax(2.5), 2.5);
  assert.equal(niceScaleMax(2.6), 5);
  assert.equal(niceScaleMax(5), 5);
  assert.equal(niceScaleMax(6), 10);
  assert.equal(niceScaleMax(10), 10);
  assert.equal(niceScaleMax(12), 20);
});

test('niceScaleMax: fractional dollar amounts stay on round cents', () => {
  assert.equal(niceScaleMax(0.013), 0.02);
  assert.equal(niceScaleMax(0.02), 0.02);
  assert.equal(niceScaleMax(0.021), 0.025);
});

test('niceScaleMax: token-scale thousands', () => {
  assert.equal(niceScaleMax(2500), 2500);
  assert.equal(niceScaleMax(2501), 5000);
  assert.equal(niceScaleMax(12000), 20000);
});

test('formatAxisTick: usd compact labels', () => {
  assert.equal(formatAxisTick('usd', 0), '$0');
  assert.equal(formatAxisTick('usd', 0.005), '$0.005');
  assert.equal(formatAxisTick('usd', 0.02), '$0.02');
  assert.equal(formatAxisTick('usd', 0.025), '$0.025');
  assert.equal(formatAxisTick('usd', 0.1948), '$0.1948');
  assert.equal(formatAxisTick('usd', 1), '$1.00');
  assert.equal(formatAxisTick('usd', 1.5), '$1.50');
  assert.equal(formatAxisTick('usd', 12.5), '$12.50');
});

test('formatAxisTick: token K/M abbreviations', () => {
  assert.equal(formatAxisTick('tokens', 0), '0');
  assert.equal(formatAxisTick('tokens', 500), '500');
  assert.equal(formatAxisTick('tokens', 2500), '2.5K');
  assert.equal(formatAxisTick('tokens', 12000), '12K');
  assert.equal(formatAxisTick('tokens', 1.5e6), '1.5M');
});

function createTurnChartDomHarness() {
  const createEl = (tag) => {
    const listeners = new Map();
    const el = {
      tag,
      children: [],
      parentNode: null,
      attrs: {},
      dataset: {},
      style: {},
      hidden: false,
      value: '',
      selected: false,
      textContent: '',
      innerHTML: '',
      clientWidth: 200,
      clientHeight: 200,
      scrollHeight: 500,
      scrollTop: 0,
      height: { baseVal: { value: 60 } },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      append(...nodes) {
        for (const n of nodes) {
          if (n && typeof n === 'object') {
            n.parentNode = this;
            this.children.push(n);
          }
        }
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(event) {
        for (const fn of listeners.get(event.type) || []) fn(event);
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 200, bottom: 60, width: 200, height: 60 };
      },
    };
    return el;
  };

  const body = createEl('body');
  const windowListeners = new Map();
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;

  globalThis.document = {
    body,
    createElement: (tag) => createEl(tag),
    createElementNS: (_ns, tag) => createEl(tag),
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of windowListeners.get(event.type) || []) fn(event);
    },
  };

  const group = {
    dataset: {},
    expanded: false,
    classList: {
      contains: (cls) => cls === 'expanded' && group.expanded,
    },
    click() {
      group.expanded = !group.expanded;
    },
  };
  const wrap = {
    dataset: { toolCallId: 'tc-1' },
    closest: (sel) => (sel === '.msg.group.collapsible' ? group : null),
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 80, width: 100, height: 60 }),
  };

  const panel = createEl('div');
  const svg = createEl('svg');
  const metricSelect = createEl('select');
  metricSelect.value = 'cost';
  const scrollContainer = createEl('div');
  scrollContainer.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 });
  scrollContainer.querySelectorAll = (sel) => (sel === '[data-turn-point="0"]' ? [wrap] : []);
  const sliderTrack = createEl('div');
  const sliderThumb = createEl('div');

  const restore = () => {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  };

  return { body, panel, svg, metricSelect, scrollContainer, sliderTrack, sliderThumb, group, restore };
}

test('initTurnChart: setEnabled(false) clears highlight overlays and group selection state', () => {
  const h = createTurnChartDomHarness();
  try {
    const chart = initTurnChart({
      panel: h.panel,
      svg: h.svg,
      axisEl: null,
      axisRightEl: null,
      metricSelect: h.metricSelect,
      scrollContainer: h.scrollContainer,
      excludeCacheMissCheckbox: null,
      sliderTrack: h.sliderTrack,
      sliderThumb: h.sliderThumb,
    });

    chart.setEnabled(true);
    chart.addPoint({ costUsd: 0.05, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, cacheMiss: false });

    // Click on the bar to create a floating highlight overlay on document.body.
    h.svg.dispatchEvent({ type: 'mousedown', clientX: 50, clientY: 10 });
    globalThis.window.dispatchEvent({ type: 'mouseup', clientX: 50, clientY: 10 });

    const overlaysBefore = h.body.children.filter((el) => el.className === 'turn-chart-select-highlight');
    assert.equal(overlaysBefore.length, 1);
    assert.equal(h.group.dataset.keepOpen, 'true');
    assert.equal(h.group.expanded, true);

    chart.setEnabled(false);

    assert.equal(h.panel.hidden, true);
    const overlaysAfter = h.body.children.filter((el) => el.className === 'turn-chart-select-highlight');
    assert.equal(overlaysAfter.length, 0);
    assert.equal(h.group.dataset.keepOpen, undefined);
    assert.equal(h.group.expanded, false);
  } finally {
    h.restore();
  }
});
