import { z } from 'zod';

export const githubRepository = z.string().trim().max(256)
  .transform(value=>{
    if(/^https:\/\//i.test(value)) {
      try {
        const url=new URL(value);
        if(url.hostname!=='github.com'||url.port||url.username||url.password) return '';
        value=url.pathname.slice(1);
      } catch { return ''; }
    }
    return value.replace(/\/$/,'').replace(/\.git$/i,'').toLowerCase();
  })
  .pipe(z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/)
    .refine(value=>!/(?:\/\.|\/\.\.)$/.test(value),'请选择 GitHub 仓库'));

export const githubCommit = z.object({
  repository:githubRepository.describe('GitHub 仓库的 owner/repo 或 HTTPS 仓库地址。'),
  sha:z.string().trim().toLowerCase().regex(/^[a-f0-9]{40}$/).describe('已推送的完整 40 位 commit SHA。'),
  branch:z.string().trim().min(1).max(160).optional(),
  committed_at:z.iso.datetime({offset:true}).describe('Git 提交时间（含时区，可用 git log -1 --format=%cI）。'),
  note:z.string().trim().max(500).optional(),
}).strict();
