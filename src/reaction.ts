import type { ReactionKind, Snapshot } from "./status.ts";

type Presentation = { label: string; color: string; detail: string };

const green = "#62d6ac", amber = "#f5c56b", gray = "#a0a0a0", red = "#f07178";

/** Original line drawings; they take their color from the group around them. */
export const reactions: Record<ReactionKind, { label: string; color: string; shape: string }> = {
  like: {
    label: "LIKE", color: amber,
    shape: '<rect x="30" y="56" width="18" height="46" rx="5"/><path d="M48 60l16-31q3-6 9-6a9 9 0 0 1 9 9v20h22a10 10 0 0 1 10 12l-7 30a10 10 0 0 1-10 8H48"/>'
  },
  love: {
    label: "LOVE", color: red,
    shape: '<path d="M72 103L35 66a22 22 0 0 1 31-31l6 6 6-6a22 22 0 0 1 31 31z"/>'
  },
  applause: {
    label: "APPLAUSE", color: amber,
    shape: '<path d="M60 105C48 101 42 93 36 83L26 66a6 6 0 0 1 10-6l10 15-17-28a6 6 0 0 1 10-6l17 28-13-24a6 6 0 0 1 10-6l19 31-1-13a6 6 0 0 1 12-1l3 27c1 14-10 26-26 22z"/><path d="M73 42L67 32a6 6 0 0 1 10-6l19 31-1-12a6 6 0 0 1 12-1l3 26c1 13-4 22-13 28"/><path d="M90 20l1 7M108 24l-4 6"/>'
  },
  laugh: {
    label: "LAUGH", color: amber,
    shape: '<circle cx="72" cy="63" r="40"/><path d="M49 47l11 7-11 7M95 47l-11 7 11 7M50 73h44a22 19 0 0 1-44 0z"/>'
  },
  surprised: {
    label: "SURPRISED", color: amber,
    shape: '<circle cx="72" cy="63" r="40"/><circle cx="57" cy="53" r="3"/><circle cx="87" cy="53" r="3"/><ellipse cx="72" cy="80" rx="8" ry="10"/>'
  }
};

const reasonTexts: Record<string, string> = {
  typing_in_teams: "You were typing in Teams, so the reaction was not sent.",
  another_teams_window_active: "Another Teams window was in front, so the reaction was not sent.",
  command_in_progress: "Another Teams key was still working. Press again.",
  no_call_controls: "No call controls found. Join a call, or close an open React menu in Teams.",
  reaction_menu_unavailable: "The React menu did not open.",
  reaction_unavailable: "Teams does not offer this reaction in this meeting."
};

/** Returns undefined where reactions share the text of the other controls. */
export function reactionPresentation(snapshot: Snapshot, kind: ReactionKind): Presentation | undefined {
  const { reason } = snapshot;
  switch (snapshot.status) {
    case "ready": return { label: reactions[kind].label, color: reactions[kind].color, detail: "Press to send this reaction to your active Teams call." };
    case "sending": return { label: "SENDING", color: gray, detail: "Sending the reaction… Additional presses are ignored until this finishes." };
    case "pressed": return { label: "PRESSED", color: green, detail: "The reaction button was pressed. Teams does not show whether the reaction was sent." };
    case "not_sent": return { label: "NOT SENT", color: amber, detail: reason && Object.hasOwn(reasonTexts, reason) ? reasonTexts[reason] : "The reaction was not sent." };
    case "unknown": return { label: "UNKNOWN", color: gray, detail: "The reaction may have been sent. Check Teams before pressing again." };
    case "menu_open": return { label: "MENU OPEN", color: amber, detail: "The React menu may still be open. Close it in Teams, because it blocks the other keys." };
    case "setup": return reason === "cli_update_required" ? { label: "UPDATE CLI", color: amber, detail: "This teams-cli version has no reactions. Update it." } : undefined;
    default: return undefined;
  }
}
