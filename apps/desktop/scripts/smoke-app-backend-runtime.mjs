import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { stageAppBackendRuntime } from "./stage-app-backend-runtime.mjs";
import {
  bulkFixture,
  importInput,
  schemaSql as bulkSchema,
} from "../../../packages/app-backend-runtime/scripts/bulk-fixture.mjs";

if (!["win32", "linux"].includes(process.platform))
  throw new Error("This directory smoke supports Windows and Linux.");
const require = createRequire(import.meta.url);
const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "dohc-app-runtime-fuses-"));
try {
  const electron = join(root, "electron");
  await cp(join(dirname(require.resolve("electron/package.json")), "dist"), electron, {
    recursive: true,
  });
  const resources = join(electron, "resources");
  await stageAppBackendRuntime({ destination: join(resources, "app-backend-runtime") });
  const appRoot = join(root, "app");
  await mkdir(appRoot);
  const resultPath = join(root, "result.json");
  const userData = join(root, "user-data");
  const source = `
    import {app, utilityProcess} from 'electron';
    import {join} from 'node:path';
    import {writeFileSync, mkdirSync} from 'node:fs';
    import {createHash} from 'node:crypto';
    import {DatabaseSync} from 'node:sqlite';
    import {openPersistentAppBackend} from '@dohc/app-backend-runtime/persistent';
    import {createAutomationEvaluator} from '@dohc/app-backend-runtime/automation';
    import {createDesktopAppBackendRuntime, createDesktopAppRuntimeLauncher} from ${JSON.stringify(join(desktopRoot, "src/workspaces/localAppBackendRuntime.ts"))};
    app.setPath('userData', ${JSON.stringify(userData)});
    app.whenReady().then(async()=>{
      try {
        const runtime = createDesktopAppBackendRuntime(utilityProcess, join(process.resourcesPath,'app-backend-runtime','child.mjs'));
        const tables=['items'], schemaSql='CREATE TABLE items(id TEXT PRIMARY KEY NOT NULL, value INTEGER NOT NULL);';
        const database=await runtime.initializeAppDatabase({tables,schemaSql});
        const accepted=await runtime.evaluateAppOperation({database,tables,caller:{kind:'owner'},operation:'insert',
          source:"globalThis.operations={insert(ctx){ctx.db.execute('INSERT INTO items VALUES (?, ?)',[ctx.requestId,42]);return ctx.db.query('SELECT * FROM items');}}",
          input:{},requestId:'fuse-proof',nowMs:1});
        await runtime.validateAppDatabase({database:accepted.database,tables,schemaSql});
        const hash=value=>createHash('sha256').update(value).digest('hex');
        const cursor={revision:0,digest:hash('initial')};
        const directory=join(app.getPath('userData'),'worker');mkdirSync(directory,{recursive:true});
        const config={directory,tables,schemaSql,cursor,scope:{workspaceId:'workspace',datasetId:'dataset',hostEpoch:'epoch',approvedRevisionHash:hash(schemaSql)}};
        const options={launch:createDesktopAppRuntimeLauncher(utilityProcess,false),entryPath:join(process.resourcesPath,'app-backend-runtime','persistent-child.mjs')};
        const worker=await openPersistentAppBackend(config,options);
        let persistentResult;
        let checkpoint;
        try {
          const operation={expected:cursor,caller:{kind:'owner'},operation:'insert',
            source:"globalThis.operations={insert(ctx){ctx.db.execute('INSERT INTO items VALUES (?, ?)',[ctx.requestId,43]);return ctx.db.query('SELECT * FROM items');}}",
            input:{},requestId:'persistent-fuse-proof',nowMs:1};
          const prepared=await worker.prepare(operation);
          const next=await worker.finalize({proposalId:prepared.proposalId,previousDigest:cursor.digest,revision:1,digest:hash('event'),changesetSha256:prepared.changesetSha256});
          const read=await worker.prepare({...operation,expected:next,readOnly:true,source:"globalThis.operations={insert(ctx){return ctx.db.query('SELECT * FROM items');}}"});
          persistentResult=read.result;
          checkpoint=await worker.snapshot(join(app.getPath('userData'),'checkpoint.sqlite'));
        } finally {await worker.close();}
        const recoveredDirectory=join(app.getPath('userData'),'recovered');mkdirSync(recoveredDirectory);
        const recovered=await openPersistentAppBackend({...config,directory:recoveredDirectory,checkpointPath:checkpoint.path,cursor:checkpoint.cursor},options);
        let recoveredResult;
        let sqliteMemoryRefusal;
        try {
          sqliteMemoryRefusal=await recovered.prepare({expected:checkpoint.cursor,caller:{kind:'owner'},operation:'memory',readOnly:true,
            source:"globalThis.operations={memory(ctx){return ctx.db.query('SELECT length(randomblob(285212672)) AS bytes');}}",input:{},requestId:'memory-limit',nowMs:2})
            .then(()=>null,error=>({code:error.code,refusal:error.refusal}));
          recoveredResult=(await recovered.prepare({expected:checkpoint.cursor,caller:{kind:'owner'},operation:'read',readOnly:true,
            source:"globalThis.operations={read(ctx){return ctx.db.query('SELECT * FROM items');}}",input:{},requestId:'recovered',nowMs:2})).result;
        } finally {await recovered.close();}
        const bulkDirectory=join(app.getPath('userData'),'bulk');mkdirSync(bulkDirectory,{recursive:true});
        const bulk=await openPersistentAppBackend({...config,directory:bulkDirectory,tables:['journal_lines'],schemaSql:${JSON.stringify(bulkSchema)}},options);
        let bulkResult;
        try {
          const submission={expected:cursor,profile:'bulk',caller:{kind:'owner'},operation:'importStatement',
            source:${JSON.stringify(bulkFixture)},input:${JSON.stringify(importInput)},requestId:'bulk-import',nowMs:3};
          const prepared=await bulk.prepare(submission);
          const next=await bulk.finalize({proposalId:prepared.proposalId,previousDigest:cursor.digest,revision:1,digest:hash('bulk-event'),changesetSha256:prepared.changesetSha256});
          const report={...submission,expected:next,operation:'trialBalance',input:null,readOnly:true};
          const standard=await bulk.prepare({...report,profile:undefined}).then(()=>null,error=>error.message);
          bulkResult={imported:prepared.result.length,reported:(await bulk.prepare(report)).result.length,standard};
        } finally {await bulk.close();}
        // Reapplying swapped unique values copies every record. It must fit SQLite's memory limit, which plain Node doesn't enforce.
        const swapSchema='CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT UNIQUE, a ANY, b TEXT, c TEXT) STRICT;';
        const swapResult=[];
        // The replacement character in the second run makes the replay check the table for text that isn't UTF-8.
        for(const extra of ['x',String.fromCharCode(0xfffd)]){
          const swapDirectory=join(app.getPath('userData'),'swap'+swapResult.length);mkdirSync(swapDirectory);
          const swapPath=swapDirectory+'.sqlite',seed=new DatabaseSync(swapPath);
          const text="replace(hex(zeroblob(4194304)),'0','x')";
          seed.exec(swapSchema+"INSERT INTO items VALUES (1,'a',zeroblob(12582912),NULL,NULL),(2,'b',"+text+","+text+","+text+"||'"+extra+"')");
          const session=seed.createSession();
          const swap=(first,second)=>seed.exec("UPDATE items SET value='temp' WHERE id=1;UPDATE items SET value='"+first+"' WHERE id=2;UPDATE items SET value='"+second+"' WHERE id=1;");
          swap('a','b');const changeset=session.changeset();session.close();swap('b','a');seed.close();
          const swapped=await openPersistentAppBackend({...config,directory:swapDirectory,tables:['items'],schemaSql:swapSchema,checkpointPath:swapPath},options);
          try {
            const expected=await swapped.apply({previousDigest:cursor.digest,revision:1,digest:hash('swap'),changesetSha256:hash(changeset),changeset});
            swapResult.push((await swapped.prepare({expected,caller:{kind:'owner'},operation:'read',readOnly:true,input:{},requestId:'swap-read',nowMs:4,
              source:"globalThis.operations={read(ctx){return ctx.db.query('SELECT value,length(a) AS a,length(b) AS b,length(c) AS c,substr(c,-1) AS last FROM items ORDER BY id');}}"})).result);
          } finally {await swapped.close();}
        }
        // ctx.search builds its FTS5 index with the SQLite built into this Electron, and keeps vectors beside it.
        const searchDirectory=join(app.getPath('userData'),'search');mkdirSync(searchDirectory);
        const searchSchema='CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL, emb ANY) STRICT;';
        const searcher=await openPersistentAppBackend({...config,directory:searchDirectory,tables:['notes'],schemaSql:searchSchema},options);
        let searchResult;
        try {
          const write={expected:cursor,caller:{kind:'owner'},operation:'write',input:{},requestId:'search-write',nowMs:4,
            source:"globalThis.operations={write(ctx){ctx.db.execute(\\"INSERT INTO notes VALUES ('a','Café menu','[0,1]'),('b','Café café au lait','[1,0]'),('c','Tea','[0.6,0.8]')\\");return null;}}"};
          const prepared=await searcher.prepare(write);
          const next=await searcher.finalize({proposalId:prepared.proposalId,previousDigest:cursor.digest,revision:1,digest:hash('search-event'),changesetSha256:prepared.changesetSha256});
          searchResult=(await searcher.prepare({...write,expected:next,readOnly:true,requestId:'search-read',
            source:"globalThis.operations={write(ctx){const ids=hits=>hits.map(hit=>hit.id);return [ids(ctx.search.fts('notes','CAFE')),ids(ctx.search.hybrid('notes',{query:'CAFE',column:'emb',vector:[0,2]}))];}}"})).result;
        } finally {await searcher.close();}
        // The CPU budget watch runs on a worker thread and ends the utility process from there.
        const budgetDirectory=join(app.getPath('userData'),'budget');mkdirSync(budgetDirectory);
        const budgeted=await openPersistentAppBackend({...config,directory:budgetDirectory,limits:{cpuBudgetMs:1000}},options);
        let budgetResult;
        try {
          budgetResult=await budgeted.prepare({expected:cursor,caller:{kind:'owner'},operation:'spin',readOnly:true,input:{},requestId:'budget',nowMs:3,
            source:"globalThis.operations={spin(ctx){return ctx.db.query('WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n');}}"})
            .then(()=>'finished',error=>error.code);
        } finally {await budgeted.close();}
        // The automation evaluator's worker thread, started from Electron main as the desktop starts it.
        const evaluator=createAutomationEvaluator({entryPath:join(process.resourcesPath,'app-backend-runtime','automation-worker.mjs')});
        let formulaResult;
        try {formulaResult=await evaluator.evaluate({trigger:{kind:'record-added'},person:null,now:'2026-09-25T09:30:00.000+08:00'},[{kind:'expression',source:'dateAdd(today(), 3, "days")'}]);}
        finally {await evaluator.close();}
        writeFileSync(${JSON.stringify(resultPath)},JSON.stringify({result:accepted.result,changesetBytes:accepted.changeset.byteLength,persistentResult,recoveredResult,sqliteMemoryRefusal,bulkResult,swapResult,searchResult,budgetResult,formulaResult,electron:process.versions.electron}));
        app.exit(0);
      } catch(error) {writeFileSync(${JSON.stringify(resultPath)},JSON.stringify({error:String(error)}));app.exit(1);}
    });`;
  await build({
    stdin: { contents: source, resolveDir: desktopRoot, loader: "ts" },
    outfile: join(appRoot, "main.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron"],
    logLevel: "silent",
  });
  await writeFile(
    join(appRoot, "package.json"),
    JSON.stringify({
      name: "dohc-app-runtime-smoke",
      version: "1.0.0",
      type: "module",
      main: "main.mjs",
    }),
  );
  await require("@electron/asar").createPackage(appRoot, join(resources, "app.asar"));
  const executable = join(electron, process.platform === "win32" ? "electron.exe" : "electron");
  const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");
  await flipFuses(executable, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"].includes(key.toUpperCase()),
    ),
  );
  await new Promise((resolve, reject) => {
    const child = spawn(
      executable,
      process.platform === "linux" && process.getuid() === 0 ? ["--no-sandbox"] : [],
      { env, stdio: "ignore", windowsHide: true },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 30000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", async (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) resolve();
      else
        reject(
          new Error(
            `Electron runtime smoke failed (${code}, timeout=${timedOut}): ${await readFile(resultPath, "utf8").catch(() => "no result")}`,
          ),
        );
    });
  });
  const result = JSON.parse(await readFile(resultPath, "utf8"));
  assert.deepEqual(result.result, [{ id: "fuse-proof", value: 42 }]);
  assert.ok(result.changesetBytes > 0);
  assert.deepEqual(result.persistentResult, [{ id: "persistent-fuse-proof", value: 43 }]);
  assert.deepEqual(result.recoveredResult, result.persistentResult);
  assert.deepEqual(result.sqliteMemoryRefusal, {
    code: "operation_refused",
    refusal: {
      code: "resource_limit",
      message: "SQL statement exceeded its 64 MiB SQLite memory limit.",
    },
  });
  assert.equal(result.bulkResult.imported, 2500);
  assert.equal(result.bulkResult.reported, 10_000);
  assert.match(result.bulkResult.standard, /1000 rows.*1001 rows/);
  assert.deepEqual(
    result.swapResult,
    ["x", "\uFFFD"].map((last) => [
      { value: "b", a: 12_582_912, b: null, c: null, last: null },
      { value: "a", a: 8_388_608, b: 8_388_608, c: 8_388_609, last },
    ]),
  );
  assert.deepEqual(result.searchResult, [
    ["b", "a"],
    ["a", "b", "c"],
  ]);
  assert.equal(result.budgetResult, "worker_budget");
  assert.deepEqual(result.formulaResult, [{ ok: true, value: "2026-09-28" }]);
  console.log(
    `App backend directory smoke passed: Electron ${result.electron}, RunAsNode disabled, snapshot and persistent workers in resources, persistent checkpoint restored, large records reapplied, FTS5 and hybrid search ranked, over-budget worker ended, automation formulas evaluated.`,
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
