import type { Route } from './token';

export interface HelpTopic {
  title: string;
  lines: string[];
}

/** One short help text per screen. It says what the screen is for and what to do first. */
export const HELP: Record<Route, HelpTopic> = {
  setup: {
    title: 'Setup',
    lines: [
      'Answer one question per step. Every answer is saved at once and checked with the same rules as the command line.',
      'Required steps are marked. Optional steps can be skipped.',
      'Secrets are never typed here. The step shows the line to add to your env file.',
      'Use "All settings" to see and search every setting.',
    ],
  },
  dashboard: {
    title: 'Dashboard',
    lines: ['The Services box at the top starts, stops and restarts the gateway. Show log prints its last lines.', 'A secret is never typed here. If Start says WEBHOOK_SECRET is missing, set it in the shell that runs factory ui and start that again.', 'Shows every ticket the gateway accepted, newest first, with its state: waiting, running, done, failed or needs a person.', 'Click a count to show only that state. Click it again to show all.', 'A failed job shows its error and what to do next.', 'It needs the job ledger on (JOB_LEDGER_ENABLED=true) and the same EVENTS_READ_TOKEN as the gateway.'],
  },
  doctor: {
    title: 'Doctor',
    lines: ['Runs every start-up check and shows a fix for each problem.', 'Follow a fix, then press Run again to see it pass.'],
  },
  pipeline: {
    title: 'Pipeline',
    lines: ['Shows the steps every ticket goes through, in order, as boxes joined by arrows.', 'Steps that keep work safe (triage, implement, verify and review, dispatch) are locked on and have no switch.', 'Use the switch on Baseline check, or the choice on Change risk. The change is saved to your settings file and applies after the gateway restarts.', 'Prepare and Delivery check hold commands, so they are edited in Setup. This page only shows whether they are on.'],
  },
  docs: {
    title: 'Docs',
    lines: ['Reads the project documentation that ships with the factory, with no internet needed.', 'Pick a page on the left, or type in the search box to find a word in every page.', 'Links between pages open here. Links to other websites open in a new tab.'],
  },
  monitor: {
    title: 'Monitor',
    lines: ['Lists the runs the gateway has seen, newest first.', 'Pick a run to see its steps and events. Updates arrive live.', 'The gateway must be running and share the same events read token.'],
  },
  cost: {
    title: 'Cost',
    lines: ['Shows what each ticket cost, grouped by day, week or month.', 'Needs COST_PRICING_PATH set; otherwise there is nothing to show yet.', 'Switch the grouping with the buttons above the chart.'],
  },
};

export interface Shortcut {
  keys: string;
  action: string;
}

export const SHORTCUTS: Shortcut[] = [
  { keys: 'Ctrl K', action: 'Open the command palette (Cmd K on a Mac)' },
  { keys: '?', action: 'Show help for this screen' },
  { keys: 'Esc', action: 'Close help or the palette' },
  { keys: '↑ ↓', action: 'Move through palette results' },
  { keys: 'Enter', action: 'Run the highlighted command' },
];

export interface Command {
  id: string;
  label: string;
  hint: string;
}

export const COMMANDS: Command[] = [
  { id: 'go-setup', label: 'Go to Setup', hint: 'navigate' },
  { id: 'go-dashboard', label: 'Go to Dashboard', hint: 'navigate' },
  { id: 'go-doctor', label: 'Go to Doctor', hint: 'navigate' },
  { id: 'go-monitor', label: 'Go to Monitor', hint: 'navigate' },
  { id: 'go-pipeline', label: 'Go to Pipeline', hint: 'navigate steps' },
  { id: 'go-cost', label: 'Go to Cost', hint: 'navigate spend' },
  { id: 'go-docs', label: 'Go to Docs', hint: 'navigate help' },
  { id: 'toggle-theme', label: 'Switch light or dark theme', hint: 'appearance' },
  { id: 'show-help', label: 'Help for this screen', hint: 'help' },
  { id: 'show-shortcuts', label: 'Keyboard shortcuts', hint: 'help' },
];

/** Every typed word must appear in the label or hint, ignoring case. An empty query lists everything. */
export function filterCommands(commands: Command[], query: string): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  return commands.filter((command) => words.every((word) => `${command.label} ${command.hint}`.toLowerCase().includes(word)));
}

export type KeyAction = 'open-palette' | 'open-help' | 'none';

export interface KeyInfo {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** True when the key press happened in a box where the person is typing. */
  typing: boolean;
}

/** `?` is ignored while typing so it can still be entered in a search box. Ctrl K works everywhere. */
export function keyAction(event: KeyInfo): KeyAction {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') return 'open-palette';
  if (event.key === '?' && !event.typing && !event.ctrlKey && !event.metaKey) return 'open-help';
  return 'none';
}

/** Move the highlighted row, wrapping at both ends. With no rows the position stays 0. */
export function moveHighlight(current: number, delta: number, count: number): number {
  if (count === 0) return 0;
  return (current + delta + count) % count;
}
