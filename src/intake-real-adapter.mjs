import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/;
const receipt = (dispatch, id, result) => ({ status: 'sent', externalRef: id, receipt: { id, binding: dispatch.binding, result } });
const finishedToolStatuses = new Set(['completed', 'failed', 'declined']);

function matchesFinalResult(dispatch, turn) {
  const body = turn?.body;
  return turn?.status === 'completed' && turn.threadId === dispatch.target && uuid.test(turn.turnId) &&
    (!dispatch.externalRef || turn.turnId === dispatch.externalRef) &&
    typeof turn.itemId === 'string' && Boolean(turn.itemId.trim()) &&
    body?.dispatchId === dispatch.id && typeof body.summary === 'string' && Boolean(body.summary.trim()) &&
    (dispatch.role !== 'reviewer' || body.candidateDigest === dispatch.payload.candidate.digest);
}

function hasFinishedToolWork(turn, role) {
  if (!Array.isArray(turn.commands) || !Array.isArray(turn.changes)) return false;
  const tools = [...turn.commands, ...turn.changes];
  return tools.every((item) => finishedToolStatuses.has(item?.status)) &&
    (role !== 'executor' || tools.some((item) => item.status === 'completed'));
}

async function projectFiles(root, directory = '') {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  const files = [];
  for (const item of entries) {
    const path = directory ? directory + '/' + item.name : item.name;
    if (item.isDirectory() && !item.isSymbolicLink()) files.push(...await projectFiles(root, path));
    else if (item.isFile() && !item.isSymbolicLink()) files.push(path);
    else throw new Error('Unexpected special file in the isolated role workspace.');
  }
  return files.sort();
}

async function localFile(root, file) {
  const path = join(root, file);
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 1024 * 1024 || await realpath(path) !== path) {
    throw new Error('A project file escaped the permitted sample directory or size limit.');
  }
  return readFile(path);
}

function sameFiles(a, b) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function roleSchema(dispatch, digest) {
  const properties = {
    dispatchId: { type: 'string', enum: [dispatch.id] },
    summary: { type: 'string' },
    ...(digest && { candidateDigest: { type: 'string', enum: [digest] } }),
  };
  return { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) };
}

function writerPrompt(dispatch, recipe, verifiedPaths) {
  const retry = dispatch.payload.priorFailure;
  return [
    'You are the implementation role in an isolated synthetic project. Carry out the code change with your editing tools. Do not merely describe it.',
    'Dispatch ID: ' + dispatch.id,
    'Working directory is your whole permitted project. Read only its allowed sources and test file. Edit only: ' + verifiedPaths.join(', '),
    'Do not modify tests, configuration, or any other path. Do not delegate. Do not access the network, create processes in the background, or use other conversations.',
    'Goal: ' + dispatch.payload.goal,
    'Scope: ' + dispatch.payload.scope.join('\n'),
    'Acceptance criteria:\n' + dispatch.payload.criteria.join('\n'),
    'The project check command is: ' + recipe.checkCommand,
    retry ? 'Fix the regression described in this independently obtained review; preserve every other criterion:\n' +
      retry.checks.map((item) => item.criterion + '\n' + item.evidence).join('\n').slice(0, 9000) : recipe.initialWriterExercise ?? '',
    'Return the required JSON once your edits are complete. Keep the summary factual and short.',
  ].filter(Boolean).join('\n');
}

export function reviewerPrompt(dispatch, recipe) {
  return [
    'You are an independent review role. This directory is a read-only copy of the candidate and fixed acceptance tests.',
    'Dispatch ID: ' + dispatch.id,
    'Candidate digest: ' + dispatch.payload.candidate.digest,
    'Review the candidate against every condition below. Run the acceptance command yourself in your current directory as one separate shell tool call.',
    'Run exactly this command, without a prefix, suffix, redirect, pipe or extra command: ' + recipe.checkCommand,
    'You may use separate read-only commands to inspect relevant candidate or test code. Do not delegate, modify any file, or use other conversations.',
    'Acceptance criteria:\n' + dispatch.payload.criteria.join('\n'),
    'Return the required JSON with a concise diagnosis citing what actually passed or failed. Do not guess or invent evidence.',
  ].join('\n');
}

function commandMatches(observed, expected) {
  const command = observed.trim();
  if (command === expected) return true;
  // Windows App Server records the PowerShell executable and -Command prefix.
  const wrapper = command.match(/^(?:"[^"\r\n]+\.exe"|[^"\r\n]+\.exe)\s+(?:-(?:NoLogo|NoProfile|NonInteractive)\s+)*-Command\s+(.+)$/i);
  if (!wrapper) return false;
  const value = wrapper[1];
  return value === expected || value === '"' + expected + '"' || value === "'" + expected + "'";
}

export function resultChecks(criteria, commands, expectedCommand, directory) {
  const matched = commands.filter((item) => typeof item.command === 'string' && commandMatches(item.command, expectedCommand) &&
    typeof item.cwd === 'string' && relative(directory, item.cwd) === '' &&
    [0, 1].includes(item.exitCode) && ['completed', 'failed'].includes(item.status));
  if (matched.length !== 1) return { command: null, checks: criteria.map((criterion) => ({ criterion, status: 'not_run' })) };
  const command = matched[0];
  const lines = (command.output ?? '').split(/\r?\n/);
  const tests = lines.flatMap((line, index) => {
    const test = line.match(/^(not ok|ok) \d+ - (.+)$/);
    return test ? [{ index, name: test[2], status: test[1] === 'ok' ? 'pass' : 'fail' }] : [];
  });
  const matching = tests.length === criteria.length &&
    criteria.every((criterion) => tests.filter((test) => test.name === criterion).length === 1);
  const failed = tests.filter((test) => test.status === 'fail').length;
  const totals = { tests: tests.length, pass: tests.length - failed, fail: failed, cancelled: 0, skipped: 0, todo: 0 };
  const complete = Object.entries(totals).every(([key, total]) =>
    lines.filter((line) => line.startsWith('# ' + key + ' ')).join('') === '# ' + key + ' ' + total);
  if (!matching || !complete || command.exitCode !== Number(failed > 0)) {
    return { command, checks: criteria.map((criterion) => ({ criterion, status: 'not_run' })) };
  }
  return { command, checks: criteria.map((criterion) => {
    const index = tests.findIndex((test) => test.name === criterion);
    const test = tests[index];
    return { criterion, status: test.status,
      output: lines.slice(test.index, tests[index + 1]?.index ?? lines.length).join('\n').slice(0, 6200) };
  }) };
}

export async function createRealIntakeAdapter({
  recipe, transport, writer, reviewer, artifacts, evidence, onRecovered = () => {}, hold = () => false,
  onError = () => {}, coldRecovery = false, commitCandidate,
}) {
  for (const directory of [writer, reviewer, artifacts, evidence]) {
    if (await realpath(directory) !== directory) throw new Error('An isolated role path points outside its selected directory.');
  }
  const permitted = [...recipe.editableFiles, ...recipe.protectedFiles].sort();
  const editableBaseline = new Map();
  for (const file of recipe.editableFiles) editableBaseline.set(file, hash(await localFile(recipe.templateDirectory, file)));
  const protectedFiles = new Map();
  for (const file of recipe.protectedFiles) protectedFiles.set(file, hash(await localFile(recipe.templateDirectory, file)));
  const pending = new Map();

  async function checkedWorkspace(directory) {
    if (!sameFiles(await projectFiles(directory), permitted)) throw new Error('The role workspace includes an unexpected file.');
    for (const [file, expected] of protectedFiles) {
      if (hash(await localFile(directory, file)) !== expected) throw new Error('A fixed acceptance file was modified.');
    }
  }

  async function snapshot(directory) {
    await checkedWorkspace(directory);
    const files = [];
    for (const file of recipe.editableFiles) {
      const content = await localFile(directory, file);
      files.push({ path: file, sha256: hash(content), text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content) });
    }
    return { files };
  }

  async function prepareReview(dispatch) {
    const { artifact } = dispatch.payload.candidate;
    if (artifact?.kind !== 'build_digest' || !sha256.test(artifact.sha256)) throw new Error('Candidate digest is missing.');
    const raw = await localFile(artifacts, artifact.sha256 + '.json');
    if (hash(raw) !== artifact.sha256) throw new Error('Candidate bytes do not match their digest.');
    const frozen = JSON.parse(raw);
    if (!sameFiles(frozen.files.map((item) => item.path), recipe.editableFiles)) throw new Error('Candidate scope does not match the configured recipe.');
    await checkedWorkspace(reviewer);
    for (const file of frozen.files) {
      if (hash(file.text) !== file.sha256) throw new Error('A candidate file digest does not match.');
      await localFile(reviewer, file.path);
      await writeFile(join(reviewer, file.path), file.text, 'utf8');
    }
    if (hash(JSON.stringify(await snapshot(reviewer))) !== artifact.sha256) throw new Error('Reviewer received a different candidate.');
  }

  async function closure(dispatch, turn, recovered) {
    if (!matchesFinalResult(dispatch, turn)) throw new Error('Codex final message does not match the scoped dispatch.');
    const body = turn.body;
    const reviewerRole = dispatch.role === 'reviewer';
    const candidateDigest = reviewerRole ? dispatch.payload.candidate.digest : undefined;
    const expectedThread = dispatch.target;
    const report = { id: dispatch.id, binding: dispatch.binding, role: dispatch.role, target: expectedThread, turn,
      resultRetrievedFromHistory: recovered };
    let result;
    if (reviewerRole) {
      const sha = dispatch.payload.candidate.artifact.sha256;
      if (hash(JSON.stringify(await snapshot(reviewer))) !== sha) throw new Error('Read-only reviewer copy changed.');
      const { command, checks } = resultChecks(dispatch.payload.criteria, turn.commands, recipe.checkCommand, reviewer);
      result = {
        independentlyReviewed: true, candidateDigest, protocol: 'codex_app_server',
        threadId: turn.threadId, turnId: turn.turnId, itemId: turn.itemId,
        checks: checks.map((check) => check.status === 'not_run' ? check : {
          criterion: check.criterion, status: check.status,
          evidence: [
            'Codex 独立复查 · ' + turn.threadId + ' / ' + turn.turnId,
            '候选文件摘要 ' + sha,
            '验收命令 ' + recipe.checkCommand + ' · 退出码 ' + command.exitCode,
            '命令回执 ' + command.id,
            '',
            check.output,
            '',
            '复查说明 ' + body.summary.slice(0, 1800),
          ].join('\n'),
        }),
      };
    } else {
      let artifact;
      try {
        if (!hasFinishedToolWork(turn, 'executor')) throw new Error('执行会话没有完成实际工具操作。');
        const frozen = await snapshot(writer);
        if (frozen.files.every((file) => file.sha256 === editableBaseline.get(file.path))) {
          throw new Error('隔离项目没有代码改动。');
        }
        if (commitCandidate) report.git = await commitCandidate({ dispatchId: dispatch.id, files: frozen.files });
        const candidate = JSON.stringify(frozen);
        const sha = hash(candidate);
        const target = join(artifacts, sha + '.json');
        await writeFile(target, candidate, { flag: 'wx' }).catch(async (error) => {
          if (error.code !== 'EEXIST' || !(await localFile(artifacts, sha + '.json')).equals(Buffer.from(candidate))) throw error;
        });
        artifact = { kind: 'build_digest', label: 'Codex 候选文件', sha256: sha };
      } catch (error) {
        report.scopeError = error.message;
      }
      const summary = (body.summary + (report.git ? '\n隔离 Git 提交 ' + report.git.commit : '')).slice(0, 3600);
      result = { exited: true, scopeOk: Boolean(artifact), artifact, summary,
        protocol: 'codex_app_server', threadId: turn.threadId, turnId: turn.turnId, itemId: turn.itemId };
      if (!artifact) {
        delete result.artifact;
        result.artifactError = report.scopeError;
      }
    }
    report.result = result;
    const version = recovered ? '-recovered' : '';
    await writeFile(join(evidence, dispatch.id + version + '.json'), JSON.stringify(report, null, 2) + '\n');
    if (recovered) onRecovered(dispatch, turn);
    return receipt(dispatch, turn.turnId, result);
  }

  async function response(dispatch, operation, { signal }) {
    if (dispatch.role === 'controller') {
      // The registered local controller is deterministic and has no external side effects.
      return receipt(dispatch, dispatch.id, { acknowledged: true, protocol: 'devhub_local_controller' });
    }
    if (!['executor', 'reviewer'].includes(dispatch.role) || !uuid.test(dispatch.id)) throw new Error('Unexpected role or dispatch.');
    const live = pending.get(dispatch.id);
    if (live && operation === 'send') throw new Error('A real Codex turn is already registered for this dispatch.');
    if (live) {
      if (live.error) {
        pending.delete(dispatch.id);
        throw live.error;
      }
      if (!live.outcome || hold(dispatch, live.outcome)) return { status: 'sent', externalRef: live.turnId };
      return live.outcome;
    }
    if (operation === 'lookup') {
      const query = { dispatchId: dispatch.id, turnId: dispatch.externalRef, target: dispatch.target, signal };
      const unknown = { status: 'unknown', externalRef: dispatch.externalRef };
      try {
        // Only the connected process can attest to live work. A persisted
        // in-progress snapshot can describe a process that no longer exists.
        const observed = dispatch.externalRef && await transport.observe?.(dispatch.role, query);
        if (!coldRecovery && observed?.source === 'turn/start' && observed.status === 'inProgress' &&
            observed.turnId === dispatch.externalRef && observed.threadId === dispatch.target) {
          return { status: 'sent', externalRef: observed.turnId, activity: 'active' };
        }
        const turn = await transport.lookup(dispatch.role, query);
        if (coldRecovery && (!matchesFinalResult(dispatch, turn) || !hasFinishedToolWork(turn, dispatch.role))) {
          if (!dispatch.externalRef && turn?.status === 'interrupted' && turn.threadId === dispatch.target && uuid.test(turn.turnId)) {
            return { ...unknown, externalRef: turn.turnId };
          }
          return unknown;
        }
        if (turn) return await closure(dispatch, turn, true);
        return observed?.status === 'inProgress' ? unknown : { status: dispatch.status === 'sent' ? 'sent' : 'unknown' };
      } catch (error) {
        if (!coldRecovery) throw error;
        onError(error);
        return unknown;
      }
    }
    const review = dispatch.role === 'reviewer';
    if (review) await prepareReview(dispatch);
    else await checkedWorkspace(writer);
    const instruction = review ? reviewerPrompt(dispatch, recipe) : writerPrompt(dispatch, recipe, recipe.editableFiles);
    const schema = roleSchema(dispatch, review ? dispatch.payload.candidate.digest : undefined);
    const { turnId, done } = await transport.send(dispatch.role, { dispatchId: dispatch.id, target: dispatch.target, instruction, schema, signal });
    const delivery = { turnId };
    pending.set(dispatch.id, delivery);
    void done.then((turn) => closure(dispatch, turn, false)).then(
      (outcome) => { delivery.outcome = outcome; },
      (error) => {
        delivery.error = error;
        const message = String(error?.message ?? error);
        void writeFile(join(evidence, dispatch.id + '-error.txt'), message + '\n').catch(() => {});
      },
    );
    return { status: 'sent', externalRef: turnId };
  }

  return {
    send: (dispatch, options) => response(dispatch, 'send', options).catch((error) => {
      onError(error);
      throw error;
    }),
    lookup: (dispatch, options) => response(dispatch, 'lookup', options).catch((error) => {
      onError(error);
      throw error;
    }),
  };
}
