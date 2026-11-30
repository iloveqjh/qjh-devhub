import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFeatureRefs } from '../scripts/check-feature-refs.mjs';

test('offline reference verification uses explicit repositories and pinned Git blobs across map batches', async () => {
  const temp = await realpath(tmpdir());
  const dir = await mkdtemp(join(temp, 'devhub-ref-test-'));
  const repo = join(dir, 'synthetic repo');
  const first = join(dir, 'a.json'), second = join(dir, 'b.json');
  const cli = fileURLToPath(new URL('../scripts/check-feature-refs.mjs', import.meta.url));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', '-c', 'core.hooksPath='+join(dir,'empty-hooks'),
    '-c','commit.gpgsign=false','-c','user.name=Synthetic','-c','user.email=devhub@example.invalid', ...args],
    { windowsHide:true, encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
  const manifest = (key, code) => JSON.stringify({schemaVersion:1,features:[{key,kind:'feature',name:'合成',code}]});
  try {
    await mkdir(join(repo,'src'),{recursive:true});
    git('init','--quiet');
    await writeFile(join(repo,'src','含 空格.mjs'),'PRIVATE_SENTINEL\r\n二\n三');
    await writeFile(join(repo,'src','empty.txt'),'');
    await writeFile(join(repo,'binary.txt'),Buffer.from([65,0,66]));
    await writeFile(join(repo,'pointer.bin'),'version https://git-lfs.github.com/spec/v1\noid sha256:'+'a'.repeat(64)+'\nsize 42\n');
    await writeFile(join(repo,'latin.txt'),Buffer.from([0xff,0xfe,0x78,0]));
    await writeFile(join(repo,'large.txt'),Buffer.alloc(8 * 1024 * 1024 + 1, 0x41));
    git('add','--','.');
    const data = git('hash-object','--','binary.txt');
    git('update-index','--add','--cacheinfo','120000,'+data+',synthetic-link');
    git('commit','--quiet','-m','synthetic baseline');
    const ref = git('rev-parse','HEAD');
    await writeFile(join(repo,'src','含 空格.mjs'),'改过的工作副本，仅一行\n');
    const statusBefore=git('status','--porcelain');
    const link = {path:'src/含 空格.mjs',gitRef:ref,repository:'synthetic',lineStart:2,lineEnd:3,kind:'core'};
    await writeFile(first,manifest('part',[link,{...link,repository:'',lineStart:1,lineEnd:null}]));
    await writeFile(second,manifest('other',[{...link,path:'src/empty.txt',lineStart:null,lineEnd:null}]));
    const lookup = new Map([['synthetic',repo],['',repo]]);
    const run = spawnSync(process.execPath,[cli,first,second,'--repo','synthetic='+repo,'--default-repo',repo],
      {encoding:'utf8',windowsHide:true,env:{...process.env,GIT_DIR:join(dir,'unrelated-repository')}});
    assert.equal(run.status,0,run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.totals,{manifests:2,nodes:2,references:3,verified:3,invalid:0,unchecked:0});
    assert.equal(report.references[0].lines,3);
    assert.equal(report.references[2].lines,0);
    assert.equal(report.references[0].blob,report.references[1].blob);
    assert.doesNotMatch(run.stdout,/PRIVATE_SENTINEL|工作副本|synthetic repo/);
    const entries = [
      {lineEnd:4}, {path:'missing.mjs'}, {path:'..\\external.ts'}, {gitRef:'main'}, {path:'src/empty.txt',lineStart:1,lineEnd:null},
      {gitRef:''}, {repository:'not-mapped'}, {gitRef:'f'.repeat(40)}, {path:'binary.txt'}, {path:'latin.txt'}, {path:'pointer.bin'}, {path:'synthetic-link'}, {path:'large.txt'}, {path:'src'},
    ].map(changes=>({...link,...changes}));
    await writeFile(second,manifest('mixed',entries));
    const mixed=await checkFeatureRefs([second],lookup);
    assert.equal(mixed.status,'failed');
    assert.deepEqual(mixed.references.map(row=>row.status),[...Array(5).fill('invalid'),...Array(9).fill('unchecked')]);
    assert.match(mixed.references.at(-2).reason,/8 MiB/);
    assert.match(mixed.references.at(-1).reason,/目录/);
    assert.match(mixed.references[10].reason,/LFS/);
    const noRepo=await checkFeatureRefs([first],new Map());
    assert.equal(noRepo.status,'incomplete');assert.equal(noRepo.totals.unchecked,2);
    const codeOne=spawnSync(process.execPath,[cli,first],{encoding:'utf8',windowsHide:true});
    assert.equal(codeOne.status,1);
    await writeFile(second,'{"schemaVersion":2,"schemaVersion":1,"features":[]}');
    const codeTwo=spawnSync(process.execPath,[cli,second],{encoding:'utf8',windowsHide:true});
    assert.equal(codeTwo.status,2);assert.match(codeTwo.stderr,/重复/);
    assert.equal(git('status','--porcelain'),statusBefore);
    assert.equal(git('rev-parse','HEAD'),ref);
  } finally {
    const target = await realpath(dir);
    if (dirname(target) === temp && target === dir && basename(target).startsWith('devhub-ref-test-')) await rm(target,{recursive:true,force:true,maxRetries:4});
  }
});
