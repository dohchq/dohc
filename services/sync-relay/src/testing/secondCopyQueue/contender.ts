import { spawnSync } from "node:child_process";

export function contender(lock: string) {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(process.argv[1]);
    try {
      db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      process.stdout.write("entered");
    }catch(error){
      if(error.errcode!==5)throw error;
      process.stdout.write("busy");
    }finally{db.close()}
  `,
      lock,
    ],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
}
