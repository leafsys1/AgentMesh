import {z} from 'zod';
import resultEnvironment from './result-fields.json' with {type:'json'};

export const resultLimits={files:8,fileBytes:16*1024*1024,totalBytes:48*1024*1024};
export {resultEnvironment};
const fields=Object.fromEntries(Object.keys(resultEnvironment).map(key=>[key,z.string().trim().max(3000)]));
export const resultEnvironmentSchema=z.strictObject(fields);
export const resultContentSchema=z.strictObject({
  summary:z.string().trim().max(600),
  tables:z.string().trim().max(24000),
  document:z.string().trim().max(24000),
  environment:resultEnvironmentSchema,
});
export const resultCreateSchema=z.strictObject({
  client_request_id:z.uuid(),project_name:z.string().trim().min(1).max(160),testers:z.string().trim().min(1).max(160),
  source:z.discriminatedUnion('kind',[
    z.strictObject({kind:z.literal('task'),task_id:z.uuid()}),
    z.strictObject({kind:z.literal('github'),url:z.string().trim().min(1).max(1000)}),
    z.strictObject({kind:z.literal('upload'),files:z.array(z.strictObject({
      filename:z.string().min(1).max(240).regex(/^[^/\\\p{Cc}]+$/u)
        .refine(name=>Boolean(name.trim())&&!['.','..'].includes(name.trim())),
      bytes:z.number().int().min(1).max(resultLimits.fileBytes),
    })).min(1).max(resultLimits.files).refine(files=>files.reduce((sum,file)=>sum+file.bytes,0)<=resultLimits.totalBytes,
      '每张成果卡片最多上传 48 MiB')}),
  ]),
});
export const resultEditSchema=z.strictObject({
  client_request_id:z.uuid(),expected_version:z.number().int().positive(),
  project_name:resultCreateSchema.shape.project_name,testers:resultCreateSchema.shape.testers,
  content:resultContentSchema,
});
