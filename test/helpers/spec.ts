// Adapter for the historical src/**/*.spec.ts files on the project's test runner (node:test, ts-node transpile-only).
// The Jest RUNNER is not used: only its standalone assertion and mock libraries, already present in node_modules.
// Run: npm run test:specs
import { after, afterEach, before, beforeEach, describe, it as nodeIt, mock as nodeMock } from 'node:test';
import { format } from 'node:util';

/* eslint-disable @typescript-eslint/no-require-imports */
const { expect } = require('expect') as { expect: any };
const { ModuleMocker } = require('jest-mock') as { ModuleMocker: new (global: object) => any };
const mocker = new ModuleMocker(globalThis);

type Body = (...args: any[]) => unknown;

/** `it` plus `it.each(table)(title, body)` — one test per row; array rows are spread, as in Jest. */
const it = Object.assign((title: string, body: Body) => nodeIt(title, () => body() as void), {
  each: (table: readonly unknown[]) => (title: string, body: Body) => {
    table.forEach((row, index) => {
      const args = Array.isArray(row) ? row : [row];
      const placeholders = (title.match(/%[sdipjo]/g) ?? []).length;
      const label = format(title.replace(/%p/g, '%o'), ...args.slice(0, placeholders));
      nodeIt(`${label} [${index + 1}]`, () => body(...args) as void);
    });
  },
});

const jest = {
  fn: (implementation?: Body): any => mocker.fn(implementation),
  spyOn: (object: object, method: string): any => mocker.spyOn(object, method),
  clearAllMocks: () => mocker.clearAllMocks(),
  /** Only the clock is faked (the specs that need it pin the current date). */
  useFakeTimers: (_options?: unknown) => nodeMock.timers.enable({ apis: ['Date'] }),
  setSystemTime: (date: Date) => nodeMock.timers.setTime(date.getTime()),
  useRealTimers: () => nodeMock.timers.reset(),
};
// eslint-disable-next-line @typescript-eslint/no-namespace
declare namespace jest { type Mock = any }

const test = it;
export { after as afterAll, afterEach, before as beforeAll, beforeEach, describe, expect, it, jest, test };
