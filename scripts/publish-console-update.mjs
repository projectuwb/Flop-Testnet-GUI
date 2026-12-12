import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { decodeRelease, isAppFile } from '../windows-updater.mjs';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const git = (args, options = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', ...options });
const channel = 'refs/heads/flop-console-updates';
const args = process.argv.slice(2);
const publish = args[0] === '--publish';
if (args.length !== 1) throw new Error('Supply --publish or an output JSON filename.');

const revision = git(['rev-parse', 'HEAD']).trim();
const sequence = Number(git(['rev-list', '--count', revision]).trim());
const files = Object.fromEntries(git(['ls-tree', '-rz', revision, 'web']).split('\0').filter(Boolean).flatMap(row => {
  const [metadata, file] = row.split('\t');
  if (!isAppFile(file)) return [];
  const [mode, type, hash] = metadata.split(' ');
  if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error('Expected a regular file at ' + file);
  return [[file, git(['cat-file', 'blob', hash], { encoding: 'buffer' }).toString('base64')]];
}));
const bytes = gzipSync(JSON.stringify({ sequence, revision, files }), { level: 9 });
const content = JSON.stringify({
  format: 1, sha256: createHash('sha256').update(bytes).digest('hex'), payload: bytes.toString('base64'),
}) + '\n';
decodeRelease(content);

if (publish) {
  const previous = git(['ls-remote', '--heads', 'origin', channel]).trim().split(/\s/)[0];
  if (previous) {
    git(['fetch', '--no-tags', 'origin', channel]);
    const published = decodeRelease(git(['show', previous + ':console.json']));
    if (published.revision === revision) {
      console.log('This Console revision is already published.');
      process.exit(0);
    }
    if (published.sequence >= sequence) throw new Error('A newer Console revision is already published.');
  }
  const blob = git(['hash-object', '-w', '--stdin'], { input: content }).trim();
  const tree = git(['mktree'], { input: '100644 blob ' + blob + '\tconsole.json\n' }).trim();
  const commit = git(['commit-tree', tree, ...(previous ? ['-p', previous] : []),
    '-m', 'Publish FLOP Console ' + revision.slice(0, 8)]).trim();
  git(['push', 'origin', commit + ':' + channel], { stdio: 'inherit' });
} else {
  writeFileSync(args[0], content);
}
