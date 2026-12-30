import streamDeck, { action, SingletonAction, type WillAppearEvent, type WillDisappearEvent,
  type DidReceiveSettingsEvent, type PropertyInspectorDidAppearEvent, type KeyAction,
  type SendToPluginEvent, type KeyDownEvent } from "@elgato/streamdeck";
import { readMedia, toggleMedia, endCall, sendReaction } from "./cli.ts";
import { resolveCliPath, type CliSettings as Settings } from "./cli-path.ts";
import { StatusMonitor } from "./monitor.ts";
import { CallEndController, ReactionController, type PressController } from "./call.ts";
import { PressTiming } from "./timing.ts";
import { isMedia, presentation, reactionKind, renderSvg, type ActionResult, type Control, type Snapshot } from "./status.ts";

type Binding = { unsubscribe: () => void; key: KeyAction<Settings>; path: string; last?: Snapshot; image?: string };

function createController(control: Control, path: string): StatusMonitor | PressController {
  if (isMedia(control)) return new StatusMonitor((signal) => readMedia(path, control, undefined, signal));
  return control === "call" ? new CallEndController() : new ReactionController();
}

function runAction(control: Control, path: string, timing: PressTiming): Promise<ActionResult> {
  const reaction = reactionKind(control);
  if (reaction) return sendReaction(path, reaction, undefined, timing);
  return isMedia(control) ? toggleMedia(path, control, undefined, timing) : endCall(path, undefined, timing);
}

class ControlAction extends SingletonAction<Settings> {
  private monitors = new Map<string, StatusMonitor | PressController>();
  private bindings = new Map<string, Binding>();
  private inspector?: string;
  private readonly media: Control;

  constructor(media: Control) { super(); this.media = media; }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (!ev.action.isKey()) return;
    await this.configure(ev.action, ev.payload.settings);
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.bindings.get(ev.action.id)?.unsubscribe();
    this.bindings.delete(ev.action.id);
    if (this.inspector === ev.action.id) this.inspector = undefined;
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    if (ev.action.isKey() && this.bindings.has(ev.action.id)) await this.configure(ev.action, ev.payload.settings);
  }

  override onPropertyInspectorDidAppear(ev: PropertyInspectorDidAppearEvent<Settings>): void {
    this.inspector = ev.action.id;
    const binding = this.bindings.get(ev.action.id);
    if (binding?.last) this.sendDetail(binding.last);
  }

  override onPropertyInspectorDidDisappear(): void { this.inspector = undefined; }

  override onSendToPlugin(ev: SendToPluginEvent<{ request?: string }, Settings>): void {
    if (ev.payload && typeof ev.payload === "object" && "request" in ev.payload && ev.payload.request === "status") {
      this.inspector = ev.action.id;
      const last = this.bindings.get(ev.action.id)?.last;
      if (last) this.sendDetail(last);
    }
  }

  override async onKeyDown(ev: KeyDownEvent<Settings>): Promise<void> {
    const timing = new PressTiming();
    const binding = this.bindings.get(ev.action.id);
    if (!binding) return;
    const isCurrent = () => this.bindings.get(ev.action.id) === binding;
    const controller = this.monitors.get(binding.path);
    const control = this.media;
    const result = await controller?.execute(() => runAction(control, binding.path, timing), isCurrent, timing);
    streamDeck.logger.info("button_timing", JSON.stringify(timing.report(control)));
    if (!result) return;
    const verb = control === "call" ? "end" : isMedia(control) ? "toggle" : "send";
    streamDeck.logger.info(control, verb, result.success ? "confirmed" : "failed", result.snapshot.reason ?? "");
    if (!result.success && this.bindings.get(ev.action.id) === binding) {
      await binding.key.showAlert().catch((error) => streamDeck.logger.debug("Could not show command failure", error));
    }
  }

  private async configure(key: KeyAction<Settings>, settings: Settings): Promise<void> {
    const path = resolveCliPath(settings);
    this.bind(key, path);
    if (settings.cliPath !== path) await key.setSettings({ ...settings, cliPath: path });
  }

  private bind(key: KeyAction<Settings>, path: string): void {
    const previous = this.bindings.get(key.id);
    if (previous?.path === path) return;
    previous?.unsubscribe();
    let monitor = this.monitors.get(path);
    if (!monitor) {
      monitor = createController(this.media, path);
      this.monitors.set(path, monitor);
    }
    const binding: Binding = { key, path, unsubscribe: () => {} };
    this.bindings.set(key.id, binding);
    binding.unsubscribe = monitor.subscribe((snapshot) => {
      if (this.bindings.get(key.id) !== binding) return;
      const previous = binding.last;
      binding.last = snapshot;
      const svg = renderSvg(snapshot, this.media);
      if (svg !== binding.image) {
        binding.image = svg;
        void key.setImage(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`).catch((error) => streamDeck.logger.error("Could not render", this.media, "status", error));
      }
      if (previous?.status !== snapshot.status || previous?.reason !== snapshot.reason) {
        streamDeck.logger.info(this.media, "status", snapshot.status, snapshot.reason ?? "");
        if (this.inspector === key.id) this.sendDetail(snapshot);
      }
    });
  }

  private sendDetail(snapshot: Snapshot): void {
    if (streamDeck.ui.action?.id !== this.inspector) return;
    void streamDeck.ui.sendToPropertyInspector({ ...presentation(snapshot, this.media), reason: snapshot.reason ?? snapshot.last?.reason ?? "" })
      .catch((error) => streamDeck.logger.debug("Property inspector unavailable", error));
  }
}

@action({ UUID: "com.dario.teams-cli.mic-status" })
class MicrophoneStatus extends ControlAction {
  constructor() { super("mic"); }
}

@action({ UUID: "com.dario.teams-cli.camera-status" })
class CameraStatus extends ControlAction {
  constructor() { super("camera"); }
}

@action({ UUID: "com.dario.teams-cli.call-end" })
class EndCall extends ControlAction {
  constructor() { super("call"); }
}

@action({ UUID: "com.dario.teams-cli.hand-status" })
class HandStatus extends ControlAction {
  constructor() { super("hand"); }
}

@action({ UUID: "com.dario.teams-cli.reaction-like" })
class ReactLike extends ControlAction {
  constructor() { super("reaction-like"); }
}

@action({ UUID: "com.dario.teams-cli.reaction-love" })
class ReactLove extends ControlAction {
  constructor() { super("reaction-love"); }
}

@action({ UUID: "com.dario.teams-cli.reaction-applause" })
class ReactApplause extends ControlAction {
  constructor() { super("reaction-applause"); }
}

@action({ UUID: "com.dario.teams-cli.reaction-laugh" })
class ReactLaugh extends ControlAction {
  constructor() { super("reaction-laugh"); }
}

@action({ UUID: "com.dario.teams-cli.reaction-surprised" })
class ReactSurprised extends ControlAction {
  constructor() { super("reaction-surprised"); }
}

streamDeck.actions.registerAction(new MicrophoneStatus());
streamDeck.actions.registerAction(new CameraStatus());
streamDeck.actions.registerAction(new HandStatus());
streamDeck.actions.registerAction(new EndCall());
streamDeck.actions.registerAction(new ReactLike());
streamDeck.actions.registerAction(new ReactLove());
streamDeck.actions.registerAction(new ReactApplause());
streamDeck.actions.registerAction(new ReactLaugh());
streamDeck.actions.registerAction(new ReactSurprised());
streamDeck.connect().then(() => streamDeck.logger.info("Teams CLI microphone, camera, hand, end-call, and reaction plug-in connected"));
