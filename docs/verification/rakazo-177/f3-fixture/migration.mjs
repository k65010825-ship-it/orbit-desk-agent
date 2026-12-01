import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
// Guard all filesystem/database access before loading product modules. Seed never
// accepts a caller-selected directory; verify accepts only its own sealed run.
const mode=process.argv[2];
if ((mode==='seed' && process.argv.length!==3) || (mode==='verify' && process.argv.length!==4) || !['seed','verify'].includes(mode)) throw Error('Usage: seed | verify RUN_DIR');
const tmp=fs.realpathSync((await import('node:os')).tmpdir());
let runDir;
if (mode==='seed') {
 runDir=fs.mkdtempSync(path.join(tmp,'opendot-f3-migration-')); fs.chmodSync(runDir,0o700);
 fs.writeFileSync(path.join(runDir,'.opendot-f3-run'),JSON.stringify({format:1,uid:process.getuid(),state:'creating',nonce:randomUUID()}),{flag:'wx',mode:0o600});
} else {
 const requested=process.argv[3]; if(!path.isAbsolute(requested)) throw Error('Run directory must be absolute');
 const st=fs.lstatSync(requested); runDir=fs.realpathSync(requested);
 if (!st.isDirectory() || st.isSymbolicLink() || st.uid!==process.getuid() || (st.mode & 0o077)!==0 || path.dirname(runDir)!==tmp || !path.basename(runDir).startsWith('opendot-f3-migration-')) throw Error('Unsafe run directory');
 const markerPath=path.join(runDir,'.opendot-f3-run'); const markerStat=fs.lstatSync(markerPath);
 if (!markerStat.isFile() || markerStat.isSymbolicLink() || markerStat.uid!==process.getuid() || (markerStat.mode & 0o077)!==0) throw Error('Unsafe run marker');
 const marker=JSON.parse(fs.readFileSync(markerPath,'utf8'));
 if(marker.format!==1 || marker.uid!==process.getuid() || marker.state!=='seeded' || typeof marker.nonce!=='string') throw Error('Run is not a completed seed');
 for(const child of ['migration-fixture.json','data/db/messages.db']) {const target=path.join(runDir,child); if(!fs.realpathSync(target).startsWith(runDir+path.sep)) throw Error('Run file escapes private directory');}
}
process.chdir(runDir);
// Ignore inherited backup settings so migrations cannot write outside this run.
const backupDir=path.join(runDir,'data','db','migration-backups');
process.env.MINICLAW_MIGRATION_BACKUP_DIR=backupDir;
const {execFileSync}=await import('node:child_process');
const repository='/work/opendot';
const expected=mode==='seed'?'97949c5388350a7456f6d368b37d20960d60b014':'741ccf91b9431255ea5116a53a7e7c92a0214292';
if(execFileSync('git',['rev-parse','HEAD'],{cwd:repository,encoding:'utf8'}).trim()!==expected) throw Error('Unexpected source commit');
execFileSync('git',['diff','--quiet'],{cwd:repository}); execFileSync('git',['diff','--cached','--quiet'],{cwd:repository});
if(mode==='verify') fs.writeFileSync(path.join(runDir,'.verify-once'),'',{flag:'wx',mode:0o600});
const require=createRequire('/work/opendot/package.json');
const Database=require('better-sqlite3');
const db=await import('/work/opendot/dist/db.js');
const homes=await import('/work/opendot/dist/personal-agent/computer-resources/home-store.js');
const goals=await import('/work/opendot/dist/personal-agent/goal-store.js');
const routines=await import('/work/opendot/dist/personal-agent/routines/routine-confirm-store.js');
const metaFile=path.resolve('migration-fixture.json');
const filename=path.resolve('data/db/messages.db');
if(mode==='seed') {
 db.initDatabase(); assert.equal(db.CURRENT_SCHEMA_VERSION,120); const now=new Date().toISOString(), owner='migration-owner', session=randomUUID();
 db.createUser({id:owner,username:owner,display_name:'Synthetic owner',password_hash:'fixture',role:'admin',status:'active',must_change_password:false,created_at:now,updated_at:now});
 db.setRegisteredGroup('web:migration-owner',{name:'Synthetic home',folder:'migration-owner',created_by:owner,executionMode:'container',added_at:now});
 const profile=db.getOrCreateDefaultAgentProfile(owner); db.assignWorkspaceAgentProfile(owner,profile.id);
 db.createAgent({id:session,chat_jid:'web:migration-owner',group_folder:'migration-owner',name:'Migration session',kind:'conversation',prompt:'',status:'idle',created_by:owner,created_at:now,completed_at:null,result_summary:null,last_im_jid:null,spawned_from_jid:null},{kind:'pi-coding-agent'});
 const home=homes.createComputerHome(session,owner,randomUUID(),true).id;
 homes.checkpointComputerHome(session,owner,home,0,randomUUID(),[{path:'state.txt',data:Buffer.from('synthetic-private-state')}]);
 const goal=goals.createPersonalGoal(owner,randomUUID(),{workspace_jid:'web:migration-owner',objective:'Synthetic routine',completion_criteria:['done'],budget_max_runs:2});
 const taskId=randomUUID(); db.createTask({id:taskId,group_folder:'migration-owner',chat_jid:'web:migration-owner',prompt:'Synthetic routine',script_command:null,schedule_type:'cron',schedule_value:'0 9 * * *',schedule_timezone:'Asia/Taipei',context_mode:'isolated',execution_type:'agent',next_run:'2027-01-01T01:00:00.000Z',status:'active',created_at:now,created_by:owner});
 const result=routines.confirmRoutine({db:routines.getRoutineDatabase(),ownerId:owner,requestId:'synthetic-migration-request',previewId:'a'.repeat(32),previewDigest:'b'.repeat(64),now,authorize:()=>{},validateFreshPreview:()=>{},validateReplay:()=>{},createExistingGoalAndTask:()=>({goalId:goal.id,taskId}),validateReceipt:()=>{}}); assert.equal(result.replayed,false);
 db.closeDatabase(); const raw=new Database(filename,{readonly:true}); const receipt=raw.prepare('SELECT * FROM routine_confirmation_receipts WHERE owner_user_id=?').get(owner); const checkpoint=raw.prepare('SELECT * FROM computer_home_checkpoints WHERE home_id=?').get(home); assert.equal(raw.prepare("SELECT value FROM router_state WHERE key='schema_version'").get().value,'120'); assert.equal(raw.pragma('integrity_check',{simple:true}),'ok'); raw.close();
 fs.writeFileSync(metaFile,JSON.stringify({owner,session,home,taskId,goalId:goal.id,receipt,checkpoint}),{flag:'wx',mode:0o600}); const markerPath=path.join(runDir,'.opendot-f3-run'); const marker=JSON.parse(fs.readFileSync(markerPath,'utf8')); marker.state='seeded'; fs.writeFileSync(markerPath,JSON.stringify(marker),{mode:0o600}); console.log('SEED_V120_OK run directory:',runDir);
} else if(mode==='verify') {
 const m=JSON.parse(fs.readFileSync(metaFile,'utf8')); db.initDatabase(); assert.equal(db.CURRENT_SCHEMA_VERSION,121); assert.equal(db.getRouterState('schema_version'),'121'); const files=homes.readComputerHomeCheckpoint(m.session,m.owner,m.home,1).files; assert.equal(files[0].path,'state.txt'); assert.equal(files[0].data.toString(),'synthetic-private-state'); assert.equal(db.getTaskById(m.taskId).schedule_timezone,'Asia/Taipei'); db.closeDatabase();
 const migrated=new Database(filename,{readonly:true}); assert.deepEqual(migrated.prepare('SELECT * FROM routine_confirmation_receipts WHERE owner_user_id=?').get(m.owner),m.receipt); assert.deepEqual(migrated.prepare('SELECT * FROM computer_home_checkpoints WHERE home_id=?').get(m.home),m.checkpoint); assert.equal(migrated.pragma('integrity_check',{simple:true}),'ok'); assert.deepEqual(migrated.pragma('foreign_key_check'),[]); migrated.close();
 const backups=fs.readdirSync(backupDir).filter(n=>n.startsWith('messages-v120-to-v121-')); assert.equal(backups.length,1); const backup=new Database(path.join(backupDir,backups[0]),{readonly:true}); assert.equal(backup.pragma('integrity_check',{simple:true}),'ok'); assert.equal(backup.prepare("SELECT value FROM router_state WHERE key='schema_version'").get().value,'120'); assert.deepEqual(backup.prepare('SELECT * FROM routine_confirmation_receipts WHERE owner_user_id=?').get(m.owner),m.receipt); assert.deepEqual(backup.prepare('SELECT * FROM computer_home_checkpoints WHERE home_id=?').get(m.home),m.checkpoint); backup.close(); console.log('MIGRATION_120_TO_121_OK decrypted Home, routine receipt, task timezone, FK, integrity and exact backup rows');
} else throw Error('bad mode');
