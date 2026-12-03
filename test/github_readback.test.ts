import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  DEFAULT_READBACK_DELAY_MS,
  DEFAULT_READBACK_MAX_ATTEMPTS,
  ReadBackError,
  verifyReadBack,
} from "../src/shared/github_readback.ts";

Deno.test("verifyReadBack: immediate match on attempt 1 performs zero sleeps", async () => {
  const sleeps: number[] = [];
  let reads = 0;

  const result = await verifyReadBack({
    read: () => {
      reads++;
      return Promise.resolve("Feature");
    },
    matches: (value) => value === "Feature",
    unreadableMessage: "unverified: could not read back",
    mismatchMessage: (observed, attempts) =>
      `expected Feature, got ${observed} after ${attempts} read-back attempts`,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  assertEquals(result, { value: "Feature", attempts: 1 });
  assertEquals(reads, 1);
  assertEquals(sleeps, []);
});

Deno.test("verifyReadBack: stale on read 1, matches on read 2 sleeps once (2000ms)", async () => {
  const sleeps: number[] = [];
  const sequence = ["Epic", "Feature"];
  let reads = 0;

  const result = await verifyReadBack({
    read: () => Promise.resolve(sequence[reads++]),
    matches: (value) => value === "Feature",
    unreadableMessage: "unverified: could not read back",
    mismatchMessage: (observed, attempts) =>
      `expected Feature, got ${observed} after ${attempts} read-back attempts`,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  assertEquals(result, { value: "Feature", attempts: 2 });
  assertEquals(reads, 2);
  assertEquals(sleeps, [DEFAULT_READBACK_DELAY_MS]);
});

Deno.test("verifyReadBack: stale on reads 1 and 2, matches on read 3 sleeps twice (2000ms, 2000ms)", async () => {
  const sleeps: number[] = [];
  const sequence = ["Medium", "Medium", "Urgent"];
  let reads = 0;

  const result = await verifyReadBack({
    read: () => Promise.resolve(sequence[reads++]),
    matches: (value) => value === "Urgent",
    unreadableMessage: "unverified: could not read back",
    mismatchMessage: (observed, attempts) =>
      `expected Urgent, got ${observed} after ${attempts} read-back attempts`,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  assertEquals(result, { value: "Urgent", attempts: 3 });
  assertEquals(reads, 3);
  assertEquals(sleeps, [2000, 2000]);
});

Deno.test("verifyReadBack: persistent 3-attempt mismatch sleeps twice and names final observed value", async () => {
  const sleeps: number[] = [];
  const sequence = ["Epic", "Task", "Bug"];
  let reads = 0;

  const error = await assertRejects(
    () =>
      verifyReadBack({
        read: () => Promise.resolve(sequence[reads++]),
        matches: (value) => value === "Feature",
        unreadableMessage: "unverified: could not read back",
        mismatchMessage: (observed, attempts) =>
          `expected "Feature", got "${observed}" after ${attempts} read-back attempts`,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }),
    ReadBackError,
  );

  assertEquals(error.kind, "mismatch");
  assertEquals(error.attempts, DEFAULT_READBACK_MAX_ATTEMPTS);
  assertEquals(reads, 3);
  assertEquals(sleeps, [2000, 2000]);
  assertStringIncludes(error.message, 'expected "Feature", got "Bug"');
  assertStringIncludes(error.message, "after 3 read-back attempts");
});

Deno.test("verifyReadBack: fails closed immediately on attempt 1 unreadable/malformed read with zero sleeps", async () => {
  const sleeps: number[] = [];
  let reads = 0;

  const error = await assertRejects(
    () =>
      verifyReadBack({
        read: () => {
          reads++;
          return Promise.reject(new SyntaxError("Unexpected token in JSON"));
        },
        matches: () => true,
        unreadableMessage: "Type Feature is unverified: could not read back the native Type.",
        mismatchMessage: (observed, attempts) =>
          `expected Feature, got ${observed} after ${attempts} read-back attempts`,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }),
    ReadBackError,
  );

  assertEquals(error.kind, "unreadable");
  assertEquals(error.attempts, 1);
  assertEquals(reads, 1);
  assertEquals(sleeps, []);
  assertStringIncludes(error.message, "unverified: could not read back");
});

Deno.test("verifyReadBack: stale read 1 then unreadable read 2 fails closed immediately with no third attempt", async () => {
  const sleeps: number[] = [];
  let reads = 0;

  const error = await assertRejects(
    () =>
      verifyReadBack({
        read: () => {
          reads++;
          if (reads === 1) return Promise.resolve("Epic");
          return Promise.reject(new Error("malformed JSON"));
        },
        matches: (value) => value === "Feature",
        unreadableMessage: "Type Feature is unverified: could not read back the native Type.",
        mismatchMessage: (observed, attempts) =>
          `expected Feature, got ${observed} after ${attempts} read-back attempts`,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }),
    ReadBackError,
  );

  assertEquals(error.kind, "unreadable");
  assertEquals(error.attempts, 2);
  assertEquals(reads, 2);
  assertEquals(sleeps, [2000]);
  assertStringIncludes(error.message, "unverified: could not read back");
});

Deno.test("verifyReadBack: rejects invalid maxAttempts or delayMs before any read", async () => {
  let reads = 0;
  for (const bad of [{ maxAttempts: 0 }, { maxAttempts: 1.5 }, { delayMs: -1 }]) {
    await assertRejects(
      () =>
        verifyReadBack({
          read: () => {
            reads++;
            return Promise.resolve("ok");
          },
          matches: () => true,
          unreadableMessage: "unverified: could not read back",
          mismatchMessage: () => "mismatch",
          ...bad,
        }),
      Error,
    );
  }
  assertEquals(reads, 0);
});
