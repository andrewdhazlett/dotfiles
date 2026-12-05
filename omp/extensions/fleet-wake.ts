/**
 * Delivers agent-workers wake files to the session that asked for them.
 *
 * The agent-workers watcher (`workers.py watch --wake-dir DIR`) writes one
 * Markdown file per wake. A session opts in with `/fleet-wake DIR` (`$VARS` in
 * DIR are expanded); from then on each file is injected as a message and moved
 * to `DIR/delivered/`. An idle session starts a turn on it; a busy one receives
 * it at its next step, without interrupting the tools in flight. Nothing is
 * typed into the editor.
 *
 * The choice is stored in the session, so resuming it resumes listening.
 * Sessions that never ran the command, and every subagent, are untouched.
 */
import {mkdirSync, readdirSync, readFileSync, renameSync} from 'node:fs';
import {join, resolve} from 'node:path';
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@oh-my-pi/pi-coding-agent';

const STATE = 'com.andrewdhazlett.fleet-wake';
const POLL_MS = 2000;

type Listening = {directory: string | null};

const isListening = (data: unknown): data is Listening =>
  typeof data === 'object' &&
  data !== null &&
  'directory' in data &&
  (data.directory === null || typeof data.directory === 'string');

const savedDirectory = (ctx: ExtensionContext): string | null =>
  ctx.sessionManager
    .getBranch()
    .reduce<string | null>(
      (latest, entry) =>
        entry.type === 'custom' &&
        entry.customType === STATE &&
        isListening(entry.data)
          ? entry.data.directory
          : latest,
      null,
    );

// Wake files are `<nanoseconds>.md`, complete once visible, oldest first by name.
const pendingWakes = (directory: string): string[] => {
  try {
    return readdirSync(directory)
      .filter(name => /^\d+\.md$/.test(name))
      .sort();
  } catch {
    return [];
  }
};

export default function fleetWake(pi: ExtensionAPI): void {
  let stop: (() => void) | undefined;
  let listeningTo: string | null = null;

  const deliver = (directory: string): void => {
    const names = pendingWakes(directory);
    if (names.length === 0) return;
    const content = names
      .map(name => readFileSync(join(directory, name), 'utf8').trimEnd())
      .join('\n\n');
    pi.sendMessage(
      {customType: 'fleet-wake', content, display: true},
      {deliverAs: 'aside', triggerTurn: true},
    );
    // Moved only after the send: a failure in between repeats a wake rather than losing it.
    const delivered = join(directory, 'delivered');
    mkdirSync(delivered, {recursive: true});
    names.forEach(name =>
      renameSync(join(directory, name), join(delivered, name)),
    );
  };

  const listen = (ctx: ExtensionContext, directory: string | null): void => {
    stop?.();
    stop = undefined;
    listeningTo = directory;
    if (directory === null) return;
    const timer = ctx.setInterval(() => deliver(directory), POLL_MS);
    stop = () => ctx.clearTimer(timer);
  };

  const restore = (_event: unknown, ctx: ExtensionContext): void => {
    if (ctx.agent?.kind === 'sub') return;
    listen(ctx, savedDirectory(ctx));
  };

  pi.on('session_start', restore);
  pi.on('session_switch', restore);
  pi.on('session_branch', restore);

  pi.registerCommand('fleet-wake', {
    description:
      'Deliver agent-workers wake files to this session: /fleet-wake DIR, /fleet-wake off, or no argument for status',
    handler: async (args, ctx) => {
      const argument = args.trim();
      if (argument === '') {
        ctx.ui.notify(
          listeningTo === null
            ? 'fleet-wake: off'
            : `fleet-wake: listening to ${listeningTo}`,
          'info',
        );
        return;
      }
      // A slash command gets no shell expansion, and the fleet's state directory is usually under $TMPDIR.
      const directory =
        argument === 'off'
          ? null
          : resolve(
              ctx.cwd,
              argument.replace(/\$(\w+)/g, (_, name) => process.env[name] ?? ''),
            );
      pi.appendEntry(STATE, {directory} satisfies Listening);
      listen(ctx, directory);
      ctx.ui.notify(
        directory === null
          ? 'fleet-wake: off'
          : `fleet-wake: listening to ${directory}`,
        'info',
      );
    },
  });
}
