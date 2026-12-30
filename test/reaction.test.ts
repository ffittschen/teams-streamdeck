import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReaction, parseToggle, presentation, reactionKind, reactionKinds, renderSvg, type ActionResult, type Snapshot } from "../src/status.ts";
import { sendReaction } from "../src/cli.ts";
import { ReactionController } from "../src/call.ts";
import { reactions } from "../src/reaction.ts";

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

const succeeded: ActionResult = { success: true, snapshot: { status: "pressed" } };
const failed: ActionResult = { success: false, snapshot: { status: "not_sent", reason: "typing_in_teams" } };

function deferred() {
  let resolve!: (result: ActionResult) => void;
  const promise = new Promise<ActionResult>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a pressed reaction returns to idle after two seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new ReactionController(), seen: Snapshot[] = [];
  t.after(controller.subscribe((snapshot) => seen.push(snapshot)));
  await controller.execute(async () => succeeded);
  assert.deepEqual(seen.map((snapshot) => snapshot.status), ["ready", "sending", "pressed"]);
  t.mock.timers.tick(1999);
  assert.equal(seen.at(-1)?.status, "pressed");
  t.mock.timers.tick(1);
  assert.deepEqual(seen.at(-1), { status: "ready" });
});

test("a failed reaction returns to idle after four seconds and keeps its reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new ReactionController(), seen: Snapshot[] = [];
  t.after(controller.subscribe((snapshot) => seen.push(snapshot)));
  let calls = 0;
  await controller.execute(async () => { calls++; return failed; });
  t.mock.timers.tick(3999);
  assert.deepEqual(seen.at(-1), failed.snapshot);
  t.mock.timers.tick(1);
  assert.deepEqual(seen.at(-1), { status: "ready", last: failed.snapshot });
  t.mock.timers.tick(60000);
  assert.equal(calls, 1);
});

test("a new press during feedback is sent at once and outlives the old timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new ReactionController(), action = deferred(), seen: Snapshot[] = [];
  t.after(controller.subscribe((snapshot) => seen.push(snapshot)));
  await controller.execute(async () => failed);
  t.mock.timers.tick(3000);
  let calls = 0;
  const pending = controller.execute(() => { calls++; return action.promise; });
  assert.equal(calls, 1);
  assert.equal(seen.at(-1)?.status, "sending");
  t.mock.timers.tick(5000);
  assert.equal(seen.at(-1)?.status, "sending");
  action.resolve(succeeded);
  await pending;
  assert.equal(seen.at(-1)?.status, "pressed");
  t.mock.timers.tick(2000);
  assert.deepEqual(seen.at(-1), { status: "ready" });
});

test("presses while sending are ignored for all keys of that reaction", async (t) => {
  const controller = new ReactionController(), action = deferred(), a: Snapshot[] = [], b: Snapshot[] = [];
  const stopA = controller.subscribe((snapshot) => a.push(snapshot));
  const stopB = controller.subscribe((snapshot) => b.push(snapshot));
  t.after(() => { stopA(); stopB(); });
  let calls = 0;
  const command = () => { calls++; return action.promise; };
  const pending = controller.execute(command);
  assert.equal(await controller.execute(command), undefined);
  assert.equal(a.at(-1)?.status, "sending");
  assert.equal(b.at(-1)?.status, "sending");
  action.resolve(succeeded);
  await pending;
  assert.equal(calls, 1);
});

test("a profile change forgets the last failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new ReactionController(), before: Snapshot[] = [], after: Snapshot[] = [];
  const stop = controller.subscribe((snapshot) => before.push(snapshot));
  await controller.execute(async () => failed);
  t.mock.timers.tick(4000);
  assert.deepEqual(before.at(-1)?.last, failed.snapshot);
  stop();
  t.after(controller.subscribe((snapshot) => after.push(snapshot)));
  assert.deepEqual(after, [{ status: "ready" }]);
});

test("a command that throws is reported as unknown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new ReactionController();
  t.after(controller.subscribe(() => {}));
  assert.deepEqual(await controller.execute(async () => { throw new Error("failed"); }),
    { success: false, snapshot: { status: "unknown", reason: "reaction_failed" } });
});

const amber = "#f5c56b", gray = "#a0a0a0", green = "#62d6ac", red = "#f07178";

test("each reaction state has its own label, color, and explanation", () => {
  for (const [snapshot, label, color, detail] of [
    [{ status: "ready" }, "LIKE", amber, "Press to send this reaction to your active Teams call."],
    [{ status: "sending" }, "SENDING", gray, "Sending the reaction… Additional presses are ignored until this finishes."],
    [{ status: "pressed" }, "PRESSED", green, "The reaction button was pressed. Teams does not show whether the reaction was sent."],
    [{ status: "not_sent", reason: "focus_changed" }, "NOT SENT", amber, "The reaction was not sent."],
    [{ status: "not_sent" }, "NOT SENT", amber, "The reaction was not sent."],
    [{ status: "not_sent", reason: "constructor" }, "NOT SENT", amber, "The reaction was not sent."],
    [{ status: "unknown", reason: "command_terminated" }, "UNKNOWN", gray, "The reaction may have been sent. Check Teams before pressing again."],
    [{ status: "menu_open", reason: "menu_cleanup_failed" }, "MENU OPEN", amber, "The React menu may still be open. Close it in Teams, because it blocks the other keys."],
    [{ status: "setup", reason: "cli_update_required" }, "UPDATE CLI", amber, "This teams-cli version has no reactions. Update it."],
    [{ status: "ambiguous" }, "MULTIPLE", amber, "Teams exposes multiple possible calls or conflicting reaction controls."]
  ] as const) {
    assert.deepEqual(presentation(snapshot, "reaction-like"), { label, color, detail }, JSON.stringify(snapshot));
  }
  for (const snapshot of [
    { status: "setup", reason: "executable_missing" }, { status: "not_running" }, { status: "permission_denied" }
  ] as const) {
    assert.deepEqual(presentation(snapshot, "reaction-like"), presentation(snapshot, "mic"));
  }
});

test("idle reaction keys carry the reaction's name and color", () => {
  for (const [kind, label, color] of [
    ["like", "LIKE", amber], ["love", "LOVE", red], ["applause", "APPLAUSE", amber], ["laugh", "LAUGH", amber], ["surprised", "SURPRISED", amber]
  ] as const) {
    const idle = presentation({ status: "ready" }, `reaction-${kind}`);
    assert.deepEqual([idle.label, idle.color], [label, color]);
  }
});

test("refused reactions explain the reason", () => {
  for (const [reason, detail] of Object.entries({
    typing_in_teams: "You were typing in Teams, so the reaction was not sent.",
    another_teams_window_active: "Another Teams window was in front, so the reaction was not sent.",
    command_in_progress: "Another Teams key was still working. Press again.",
    no_call_controls: "No call controls found. Join a call, or close an open React menu in Teams.",
    reaction_menu_unavailable: "The React menu did not open.",
    reaction_unavailable: "Teams does not offer this reaction in this meeting."
  })) assert.equal(presentation({ status: "not_sent", reason }, "reaction-love").detail, detail);
});

test("an idle key keeps explaining its last failure", () => {
  for (const last of [
    { status: "not_sent", reason: "typing_in_teams" },
    { status: "setup", reason: "executable_missing" },
    { status: "unknown", reason: "command_terminated" }
  ] as const) {
    assert.deepEqual(presentation({ status: "ready", last }, "reaction-love"),
      { label: "LOVE", color: red, detail: presentation(last, "reaction-love").detail });
  }
});

test("each reaction has its own drawing in every state", () => {
  for (const status of ["ready", "sending", "pressed", "not_sent", "unknown"] as const) {
    const images = reactionKinds.map((kind) => renderSvg({ status }, `reaction-${kind}`));
    assert.equal(new Set([...images, renderSvg({ status }, "mic")]).size, 6, status);
    reactionKinds.forEach((kind, index) => assert.ok(images[index].includes(reactions[kind].shape), `${kind} ${status}`));
  }
});

test("the last failure does not change the idle key", () => {
  assert.equal(renderSvg({ status: "ready", last: failed.snapshot }, "reaction-like"), renderSvg({ status: "ready" }, "reaction-like"));
});

test("reason text never reaches the image", () => {
  assert.ok(!renderSvg({ status: "not_sent", reason: "<script>" }, "reaction-like").includes("<script>"));
});

test("static key images match the drawn idle key", async () => {
  for (const kind of reactionKinds) {
    const image = await readFile(`com.dario.teams-cli.sdPlugin/imgs/reaction-${kind}.svg`, "utf8");
    assert.equal(image.trim(), renderSvg({ status: "ready" }, `reaction-${kind}`), kind);
  }
});

test("the manifest offers one action per reaction", async () => {
  const plugin = "com.dario.teams-cli.sdPlugin";
  const { Actions } = JSON.parse(await readFile(`${plugin}/manifest.json`, "utf8")) as { Actions: Record<string, unknown>[] };
  const callEnd = Actions.find((action) => action.UUID === "com.dario.teams-cli.call-end");
  for (const [kind, name] of [["like", "Like"], ["love", "Love"], ["applause", "Applause"], ["laugh", "Laugh"], ["surprised", "Surprised"]]) {
    assert.deepEqual(Actions.find((action) => action.UUID === `com.dario.teams-cli.reaction-${kind}`), {
      ...callEnd,
      UUID: `com.dario.teams-cli.reaction-${kind}`,
      Name: `React: ${name}`,
      Tooltip: `Send ${/^[AEIOU]/.test(name) ? "an" : "a"} ${name} reaction to your active Teams call using Teams CLI.`,
      Icon: `imgs/reaction-${kind}-icon`,
      States: [{ Image: `imgs/reaction-${kind}`, ShowTitle: false }]
    });
    for (const image of [`reaction-${kind}-icon`, `reaction-${kind}`]) {
      assert.match(await readFile(`${plugin}/imgs/${image}.svg`, "utf8"), /^<svg /);
    }
  }
});
