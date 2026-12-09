import { ZodError } from 'zod';

export class HubError extends Error {
  constructor(code, message, status = 409, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function ensure(condition, code, message, status = 409, details) {
  if (!condition) throw new HubError(code, message, status, details);
}

export const hidden = () => new HubError('NOT_FOUND_OR_NOT_VISIBLE','未找到或无权访问此记录',404);
export const forbid = () => new HubError('FORBIDDEN','当前角色无权执行此操作',403);

export function errorBody(error) {
  if (error instanceof HubError) return {
    status: error.status, body: {code: error.code, message: error.message, details: error.details},
  };
  if (error instanceof ZodError) {
    const fields=[...new Set(error.issues.map(issue => issue.path.join('.')).filter(Boolean))].slice(0,4);
    return {
    status: 400, body: {code: 'INVALID_INPUT',
      message: fields.length?'请核对输入字段与格式：'+fields.join('、'):'请核对输入字段与格式',
      details: error.issues.map(issue => ({field: issue.path.join('.'), rule: issue.code})).slice(0,12)},
  };
  }
  if (error.statusCode === 413) return {status:413, body:{code:'PAYLOAD_TOO_LARGE',message:'请求超过允许大小'}};
  if (error.statusCode === 400 || error.statusCode === 415) return {status:error.statusCode, body:{code:'INVALID_INPUT',message:'请求格式无效'}};
  return {status:500, body:{code:'INTERNAL_ERROR',message:'服务处理失败，请稍后重试'}};
}
