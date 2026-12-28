// How each agent is invoked. Every command is an argument vector: no shell is ever involved, and the task text goes
// in over stdin or after "--", so it cannot be read as a flag.
const json = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};
const events = (stdout) => stdout.split('\n').map(json).filter(Boolean);

export const ADAPTERS = {
  claude: {
    modes: ['headless', 'remote'],
    turn({ config, model, name, nativeId, resume, prompt, extraDirs }) {
      const args = ['-p', '--output-format', 'json', '--permission-mode', config.permissionMode ?? 'acceptEdits'];
      if (model) args.push('--model', model);
      for (const dir of extraDirs) args.push('--add-dir', dir);
      args.push(...(resume ? ['--resume', nativeId] : ['--session-id', nativeId, '--name', name]));
      return { args, stdin: prompt };
    },
    parse(stdout) {
      const out = json(stdout.trim());
      if (!out) return { error: 'claude returned no JSON' };
      return out.is_error ? { error: String(out.result ?? out.subtype) } : { result: out.result, nativeId: out.session_id };
    },
    remote({ config, model, name, nativeId, prompt, extraDirs }) {
      const args = ['--remote-control', name, '--session-id', nativeId, '--permission-mode', config.permissionMode ?? 'acceptEdits'];
      if (model) args.push('--model', model);
      for (const dir of extraDirs) args.push('--add-dir', dir);
      return [...args, '--', prompt];
    },
  },
  codex: {
    modes: ['headless'],
    turn({ config, model, nativeId, resume, prompt }) {
      const sandbox = config.sandbox ?? 'workspace-write';
      const args = ['exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`];
      if (model) args.push('-m', model);
      args.push(...(resume ? [nativeId, '-'] : ['-']));
      return { args, stdin: prompt };
    },
    parse(stdout) {
      const all = events(stdout);
      const failed = all.find((e) => e.type === 'turn.failed' || e.type === 'error');
      const result = all.filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message').at(-1)?.item.text;
      const nativeId = all.find((e) => e.type === 'thread.started')?.thread_id;
      if (result === undefined) return { error: failed?.error?.message ?? failed?.message ?? 'codex returned no message', nativeId };
      return { result, nativeId };
    },
  },
  opencode: {
    modes: ['headless'],
    turn({ model, name, nativeId, resume, prompt }) {
      const args = ['run', '--format', 'json'];
      if (model) args.push('--model', model);
      args.push(...(resume ? ['--session', nativeId] : ['--title', name]), '--', prompt);
      return { args, stdin: '' };
    },
    parse(stdout) {
      const all = events(stdout);
      const result = all.filter((e) => e.type === 'text').map((e) => e.part?.text).join('\n').trim();
      const nativeId = all.find((e) => e.sessionID)?.sessionID;
      const failed = all.find((e) => e.type === 'error');
      if (!result) return { error: failed?.error?.data?.message ?? 'opencode returned no message', nativeId };
      return { result, nativeId };
    },
  },
};
