import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReaction, parseToggle, reactionKind, reactionKinds, type ActionResult } from "../src/status.ts";
import { sendReaction } from "../src/cli.ts";

const pressed = { reaction: "pressed", action: "send", success: true, action_attempted: true, changed: null, focus_unchanged: true, windows: [], excluded_windows: [] };
const invalid: ActionResult = { success: false, snapshot: { status: "unknown", reason: "invalid_cli_response" } };

function failure(reaction: string, attempted: boolean, reason: string) {
  return { reaction, action: "send", success: false, action_attempted: attempted, changed: attempted ? null : false, reason };
}

async function fakeCli(t: { after(fn: () => Promise<void>): void }, name: string, source: string) {
  const dir = await mkdtemp(join(tmpdir(), "teams-reaction-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, name), calls = join(dir, "calls");
  await writeFile(file, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n${source}\n`);
  await chmod(file, 0o755);
  return { file, calls: async () => (await readFile(calls, "utf8")).trim().split("\n") };
}

test("reaction controls are told apart from media and call controls", () => {
  assert.deepEqual(reactionKinds, ["like", "love", "applause", "laugh", "surprised"]);
  for (const kind of reactionKinds) assert.equal(reactionKind(`reaction-${kind}`), kind);
  for (const control of ["mic", "camera", "hand", "call"] as const) assert.equal(reactionKind(control), undefined);
});

test("reaction results map to what the key may claim", () => {
  assert.deepEqual(parseReaction(JSON.stringify(pressed), 0), { success: true, snapshot: { status: "pressed", reason: undefined } });
  for (const [reaction, exitCode, attempted, reason, status] of [
    ["unknown", 6, false, "no_call_controls", "not_sent"],
    ["unknown", 6, false, "command_in_progress", "not_sent"],
    ["unknown", 5, false, "accessibility_error_-25204", "not_sent"],
    ["unknown", 6, true, "action_outcome_unknown", "unknown"],
    ["unknown", 6, false, "menu_cleanup_failed", "menu_open"],
    ["unknown", 6, true, "menu_cleanup_failed", "menu_open"],
    ["ambiguous", 6, false, "multiple_call_windows", "ambiguous"],
    ["permission_denied", 3, false, "accessibility_permission_required", "permission_denied"],
    ["not_running", 4, false, "teams_not_running", "not_running"]
  ] as const) {
    assert.deepEqual(parseReaction(JSON.stringify(failure(reaction, attempted, reason)), exitCode),
      { success: false, snapshot: { status, reason } }, `${reaction} ${exitCode} ${attempted} ${reason}`);
  }
});

test("an outdated CLI asks for an update", () => {
  assert.deepEqual(parseReaction("", 64), { success: false, snapshot: { status: "setup", reason: "cli_update_required" } });
  assert.deepEqual(parseToggle("", 64, "mic"), invalid);
});

test("contradicting reaction results are never trusted", () => {
  const { focus_unchanged: _focus, ...withoutFocus } = pressed;
  const refused = failure("unknown", false, "typing_in_teams");
  const { action_attempted: _attempted, ...withoutAttempted } = refused;
  const cases: [unknown, number][] = [
    [pressed, 6],
    [{ ...pressed, success: false }, 0],
    [{ ...pressed, action: "toggle" }, 0],
    [{ ...pressed, action_attempted: false }, 0],
    [{ ...pressed, changed: true }, 0],
    [{ ...pressed, focus_unchanged: false }, 0],
    [withoutFocus, 0],
    [refused, 0],
    [{ ...refused, success: true }, 6],
    [withoutAttempted, 6],
    [{ ...refused, reason: 7 }, 6]
  ];
  for (const [data, exitCode] of cases) {
    assert.deepEqual(parseReaction(JSON.stringify(data), exitCode), invalid, `${exitCode} ${JSON.stringify(data)}`);
  }
  for (const stdout of ["not JSON", "[]", ""]) assert.deepEqual(parseReaction(stdout, 0), invalid, stdout);
});

test("reaction send passes exact arguments for every kind without a shell", async (t) => {
  for (const kind of reactionKinds) {
    const cli = await fakeCli(t, "fake teams;$(nothing)",
      `if (JSON.stringify(process.argv.slice(2)) !== '["reaction","send","${kind}","--json"]') process.exit(64);\nconsole.log(${JSON.stringify(JSON.stringify(pressed))});`);
    assert.deepEqual(await sendReaction(cli.file, kind), { success: true, snapshot: { status: "pressed", reason: undefined } }, kind);
  }
});

test("a missing or relative CLI is a setup problem", async () => {
  assert.deepEqual(await sendReaction("/does-not-exist/teams", "like"), { success: false, snapshot: { status: "setup", reason: "executable_missing" } });
  assert.deepEqual(await sendReaction("teams", "like"), { success: false, snapshot: { status: "setup", reason: "absolute_path_required" } });
});

test("a timed-out reaction is neither trusted nor repeated", async (t) => {
  const cli = await fakeCli(t, "teams", `console.log(${JSON.stringify(JSON.stringify(pressed))});setInterval(()=>{},1000);`);
  assert.deepEqual(await sendReaction(cli.file, "like", 300), { success: false, snapshot: { status: "unknown", reason: "command_terminated" } });
  assert.deepEqual(await cli.calls(), ['["reaction","send","like","--json"]']);
});
