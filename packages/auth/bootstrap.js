import { readFile } from 'node:fs/promises';
import { db, one, transaction } from '../database/index.js';
import { seedMember } from './index.js';
import { account,text } from '../contracts/index.js';
const [name='admin', display='部门管理员', passwordFile] = process.argv.slice(2);
if (!passwordFile) throw new Error('Usage: node packages/auth/bootstrap.js ACCOUNT DISPLAY PASSWORD_FILE');
account.parse(name);
text(30).parse(display);
const password = (await readFile(passwordFile,'utf8')).trimEnd();
if (password.length<16 || password.length>128) throw new Error('Bootstrap password must have 16–128 characters');
try {
  await transaction(async cx => {
    await cx.query("SELECT pg_advisory_xact_lock(475218889)");
    const owner = await one("SELECT id FROM members WHERE role='owner'",[],cx);
    if (owner) {
      if (owner.id!==name) throw new Error('Owner already exists');
      return;
    }
    const inserted=await seedMember(cx,{id:name,name:display,role:'owner',password});
    if (!inserted) throw new Error('This account ID is already in use');
    const group=await one("INSERT INTO groups(name,all_members) VALUES('部门全员',true) RETURNING id",[],cx);
    const project=await one("INSERT INTO projects(name,goal,owner_id) VALUES('部门共享项目','记录团队任务、产物与验收', $1) RETURNING id",[name],cx);
    await cx.query("INSERT INTO project_groups VALUES($1,$2,'contributor')",[project.id,group.id]);
    console.log('Organization initialized.');
  });
} finally { await db.end(); }
