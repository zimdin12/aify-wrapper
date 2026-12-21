// A generated Claude hooks map as comparable labels: per event, each group's matcher then its hooks as
// `script args|timeout|sync-or-async`. A lost, reordered or retimed hook changes the layout.
export function hookLayout(hooks) {
  const label = ({ command, timeout, async }) => `${/[\\/]([^\\/"]+)"(.*)$/.exec(command).slice(1).join("")}|${timeout ?? "-"}|${async ? "async" : "sync"}`;
  return Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups.map((g) => [g.matcher ?? "", ...g.hooks.map(label)])]));
}

export const HOOK = {
  model: "aify-model-selection.mjs hook|5|sync",
  capture: "claude-session-hook.js|-|sync",
  resident: "agent-state-event.mjs resident-started claude|-|sync",
  turn: "aify-turn-start.mjs|15|sync",
  herdr: (word) => `aify-herdr-state.sh ${word}|5|async`,
  tool: (outcome) => `aify-tool-event.mjs ${outcome}|5|async`,
};
