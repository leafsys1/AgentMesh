import {many} from '../database/index.js';
import logPagination from '../contracts/log-pagination.json' with {type:'json'};

export const logPageSize=logPagination.default;

// Apply the same filters to the count and rows in one database snapshot.
export async function readLogPage(cx,query,values,{page=1,limit=logPageSize,order='id DESC'}={}) {
  const size='$'+(values.length+1)+'::bigint';
  const requested='$'+(values.length+2)+'::bigint';
  const result=await many(`WITH matching AS NOT MATERIALIZED (${query}),
    totals AS (SELECT count(*) AS total_count FROM matching),
    pages AS (SELECT total_count,GREATEST(1,(total_count+${size}-1)/${size}) AS page_count FROM totals),
    bounds AS (SELECT *,LEAST(page_count,${requested}) AS page_number FROM pages),
    page_rows AS (
      SELECT * FROM matching ORDER BY ${order} LIMIT ${size}
      OFFSET (SELECT (page_number-1)*${size} FROM bounds)
    )
    SELECT bounds.*,page_rows.* FROM bounds LEFT JOIN page_rows ON true ORDER BY ${order}`,[...values,limit,page],cx);
  const {page_number,page_count,total_count}=result[0];
  const records=result.flatMap(({page_number,page_count,total_count,...row})=>row.id==null?[]:[row]);
  return {records,pagination:{page:Number(page_number),pages:Number(page_count),total:Number(total_count),limit}};
}
