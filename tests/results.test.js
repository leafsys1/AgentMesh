import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import test from 'node:test';
import {resultCreateSchema,resultEnvironment} from '../packages/contracts/results.js';
import {parseResultGitHub,readResultGitHub} from '../packages/domain/result-github.js';
import {readResultUpload} from '../packages/domain/results.js';
import {extractResultFile,prepareResultText} from '../packages/knowledge/result-extraction.js';

test('results accepts arbitrary original filenames and enforces per-file and combined bounds',()=>{
  const base={client_request_id:'123e4567-e89b-12d3-a456-426614174000',project_name:'并发测试',testers:'测试人员'};
  const schema=files=>resultCreateSchema.safeParse({...base,source:{kind:'upload',files}}).success;
  assert.ok(schema([{filename:'工程样本.unknown',bytes:64},{filename:'benchmark.xlsx',bytes:1024}]));
  assert.ok(!schema([{filename:'../附件.txt',bytes:64}]));
  assert.ok(!schema([{filename:'附件.txt',bytes:17*1024*1024}]));
  assert.ok(!schema(Array.from({length:4},(_,i)=>({filename:String(i),bytes:16*1024*1024}))));
  assert.ok(Object.keys(resultEnvironment).includes('methodology'));
});

test('original upload preserves bytes and rejects a mismatch',async()=>{
  const payload=Buffer.from([0,200,4,255]);
  assert.deepEqual(await readResultUpload(Readable.from([payload]),4),payload);
  await assert.rejects(readResultUpload(Readable.from([payload]),3),{code:'INVALID_LENGTH'});
  await assert.rejects(readResultUpload(Readable.from([payload]),5),{code:'INVALID_LENGTH'});
});

test('extracts plain text, rendered workbook cells and documents without sending unknown binary or credentials',async()=>{
  const csv='指标,值\nTPOT,2.34';
  assert.deepEqual(await extractResultFile('fixture.any',Buffer.from(csv)),{status:'extracted',text:csv});
  assert.deepEqual(await extractResultFile('compressed.data',Buffer.from([255,0,244])),{status:'unsupported'});
  assert.deepEqual(prepareResultText('{"token":"synthetic-example-value"}'),{status:'sensitive'});
  assert.deepEqual(prepareResultText('TTFT 125 ms',{limit:8}),{status:'partial',text:'TTFT 125'});
  const office=async()=>Buffer.from('<html><head><style>隐含样式</style></head><body><table><tr><td>Throughput</td><td>9.8</td></tr></table><script>ignored</script></body></html>');
  const sheet=await extractResultFile('results.xlsx',Buffer.alloc(2),{office});
  assert.equal(sheet.status,'extracted');
  assert.match(sheet.text,/Throughput \| 9\.8/);
  assert.doesNotMatch(sheet.text,/ignored|隐含样式/);
  const pdf=await extractResultFile('report.pdf',Buffer.alloc(2),{pdf:async()=>csv});
  assert.equal(pdf.text,csv);
});

test('GitHub sources constrain outbound requests and retain the original source identity',async()=>{
  for(const invalid of [
    'https://github.com.evil.example/a/b','https://user@github.com/a/b','https://github.com/a/b?token=fixture',
    'file:///a/b','https://github.com/a/b/blob/main/%2Fx','http://github.com/a/b',
  ])assert.throws(()=>parseResultGitHub(invalid),{code:'INVALID_GITHUB_LINK'});
  const link=parseResultGitHub('https://github.com/fixture/results/blob/main/evidence%20data.csv#L1');
  assert.equal(link.url,'https://github.com/fixture/results/blob/main/evidence%20data.csv');
  const simulated=await readResultGitHub({query:async()=>({rows:[]})},{id:'fixture',role:'member'},link,{
    fetcher:async (url,options)=>{
      assert.equal(new URL(url).host,'raw.githubusercontent.com');
      assert.equal(new URL(url).pathname,'/fixture/results/main/evidence%20data.csv');
      assert.equal(options.redirect,'error');
      return new Response('metric,value\nTTFT,2.2');
    },
  });
  assert.equal(simulated.mirrored,false);
  assert.equal(simulated.files[0].filename,'evidence data.csv');
  assert.match(simulated.files[0].buffer.toString(),/TTFT,2.2/);
});
