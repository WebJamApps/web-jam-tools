import { assertEquals, assertThrows } from "@std/assert";
import { urgentEpicLimit } from "../src/shared/priority_settings.ts";

const home = (key: string) => key === "HOME" ? "/test-home" : undefined;

Deno.test("Urgent Epic limit: process overrides the local file, absent settings preserve one", () => {
  assertEquals(urgentEpicLimit(() => undefined), 1);
  assertEquals(
    urgentEpicLimit(home, () => {
      throw new Deno.errors.NotFound();
    }),
    1,
  );
  assertEquals(
    urgentEpicLimit(home, (path) => {
      assertEquals(path, "/test-home/.config/web-jam-tools/priority.env");
      return "# Local priority settings\r\nWJT_MAX_URGENT_EPICS=3\r\n";
    }),
    3,
  );
  assertEquals(
    urgentEpicLimit((key) => key === "WJT_MAX_URGENT_EPICS" ? "5" : home(key), () => {
      throw new Error("unexpected read");
    }),
    5,
  );
});

Deno.test("Urgent Epic limit: unreadable or invalid settings refuse before a write", () => {
  assertThrows(() =>
    urgentEpicLimit(home, () => {
      throw new Deno.errors.PermissionDenied();
    }), Deno.errors.PermissionDenied);
  for (const value of ["", "0", "-1", "1.5", "2e3", "3x", "9007199254740992"]) {
    assertThrows(() => urgentEpicLimit(() => value), Error, "WJT_MAX_URGENT_EPICS");
    assertThrows(() => urgentEpicLimit(home, () => "WJT_MAX_URGENT_EPICS=" + value));
  }
  for (const content of ["", "OTHER=3", "WJT_MAX_URGENT_EPICS=3\nWJT_MAX_URGENT_EPICS=2"]) {
    assertThrows(() => urgentEpicLimit(home, () => content), Error, "WJT_MAX_URGENT_EPICS");
  }
});
