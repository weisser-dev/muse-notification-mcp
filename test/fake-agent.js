#!/usr/bin/env node
// Stands in for `claude -p`: answers in its JSON format and echoes what it was given.
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const resume = args.indexOf('--resume');
  const id = args[(resume >= 0 ? resume : args.indexOf('--session-id')) + 1];
  console.log(JSON.stringify({ session_id: id, is_error: false, result: `${resume >= 0 ? 'resumed' : 'started'}: ${input}` }));
});
