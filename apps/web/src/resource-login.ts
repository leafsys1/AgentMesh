import type {Row} from './core';

// 命令只含地址与账号，密码和私钥单独列出，避免被 shell history 记录。
const shellQuote=(value:unknown)=>"'"+String(value??'').replaceAll("'","'\\''")+"'";
// 地址、端口、账号都是受限字符集，能直接用就不用引号，示例更易读也更易交给 Agent。
const safeToken=/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/;
const token=(value:unknown)=>safeToken.test(String(value??''))?String(value):shellQuote(value);
const field=(label:string,value:unknown)=>label+'：'+(value==null||value===''?'未配置':String(value));

export function formatResourceLogin(resource:Row):string{
  const targetKey=Boolean(resource.private_key), jumpKey=Boolean(resource.jump_private_key);
  const targetHost=String(resource.ip_address||'');
  const targetAccount=String(resource.account_name||'root');
  const targetPort=Number(resource.port||22);
  const jumpHost=String(resource.jump_host||'');
  const jumpAccount=String(resource.jump_account||'root');
  const jumpPort=Number(resource.jump_port||22);
  const auth=(password:unknown,key:unknown)=>[password?'密码':'',key?'私钥':''].filter(Boolean).join('、')||'未配置';
  const lines=[
    'AgentMesh 计算资源 SSH 登录信息（敏感信息，请仅交给可信人员或 Agent）',
    field('资源',resource.label),
    '',
    jumpHost?'【第二跳：目标机】':'【目标机】',
    field('地址',targetHost),field('端口',targetPort),field('账户',targetAccount),
    field('认证方式',auth(resource.password,resource.private_key)),
    field('登录密码',resource.password),field('私钥口令（并非登录密码）',resource.private_key_passphrase),
  ];
  if(targetKey)lines.push('目标机私钥（完整内容）：',String(resource.private_key).trimEnd());
  if(jumpHost){
    lines.push('', '【第一跳：跳板机】',field('地址',jumpHost),field('端口',jumpPort),field('账户',jumpAccount),
      field('认证方式',auth(resource.jump_password,resource.jump_private_key)),
      field('登录密码',resource.jump_password),field('私钥口令（并非登录密码）',resource.jump_private_key_passphrase));
    if(jumpKey)lines.push('跳板机私钥（完整内容）：',String(resource.jump_private_key).trimEnd());
  }
  const targetArgs=['ssh','-p',String(targetPort),'-l',token(targetAccount)];
  if(targetKey)targetArgs.push('-i','$HOME/.ssh/agentmesh-target');
  if(jumpHost){
    const proxy=['ssh','-p',String(jumpPort),'-l',token(jumpAccount)];
    if(jumpKey)proxy.push('-i','$HOME/.ssh/agentmesh-jump');
    proxy.push('-W','%h:%p',token(jumpHost));
    // ProxyCommand 由 ssh 自己再交给 /bin/sh，只对整条 -o 值加引号，里面保持可读。
    targetArgs.push('-o','"ProxyCommand='+proxy.join(' ')+'"');
  }
  targetArgs.push(token(targetHost));
  lines.push('', '【终端示例】',
    '如使用私钥，先把上面的完整私钥分别保存为 ~/.ssh/agentmesh-target、~/.ssh/agentmesh-jump（只需保存实际用到的），并执行 chmod 600。',
    '然后运行下列命令；如提示输入密码或私钥口令，分别输入对应跳的值。首次连接请核实服务器主机指纹。',
    targetArgs.join(' '),
    '如果要在 Agent 里用：把这段内容交给 Agent，或按上面的地址、端口、账号、密码和私钥自行连接，不要把它写进仓库或日志。',
    '', '以上内容包含敏感凭据。撤销群组权限不会收回已复制的内容，必要时请轮换密码和私钥。');
  return lines.join('\n');
}
